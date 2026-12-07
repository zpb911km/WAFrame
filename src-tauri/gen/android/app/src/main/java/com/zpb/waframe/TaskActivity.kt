package com.zpb.waframe

import android.Manifest
import android.app.ActivityManager
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient.FileChooserParams
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.CheckBox
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream

/**
 * 一个 TaskActivity == 系统任务视图里的一张卡片。
 * 每个实例内嵌一个原生 WebView，加载 Documents/webapps 下的某个 html 应用。
 *
 * 之所以不复用 TauriActivity：Tauri 在 Android 上是「单 Activity + 单 Rust 运行时（进程级全局单例）」，
 * 第二个 TauriActivity 实例会撞 AppHandle/窗口 label/IPC 单例。所以任务窗口用纯 WebView。
 *
 * 每个应用使用独立虚拟域名 https://<hex(appName)>.waframe.local/，
 * 这样 localStorage / IndexedDB 天然按 origin 隔离，不会互相串数据。
 */
class TaskActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_APP = "app"
        const val EXTRA_TASK_ID = "task_id"
        /** 从桌面快捷方式进入：返回键直接退出卡片，不走 WebView 历史 */
        const val EXTRA_PINNED = "pinned"
        /** 点击系统通知带回的通知 tag，供 onNewIntent/onCreate 回灌页面的 notification.onclick */
        const val EXTRA_NOTIFY_TAG = "notify_tag"
        const val HOST_SUFFIX = ".waframe.local"
        private const val PREFS = "waframe_tasks"
        private const val BRIDGE_URL = "__waframe_bridge.js"
        private const val BRIDGE_ASSET = "waframe_bridge.js"

        /** 卡片内调试浮层（随 APK 分发）。注入在页面自身脚本之前，解析期异常也接得住 */
        private const val DEBUG_ASSET = "waframe_debug.js"
        private const val DEBUG_URL = "__waframe_debug.js"

        /** 主文档加载失败时的内置错误页 —— 比 Chromium 的 ERR_NAME_NOT_RESOLVED 有用得多 */
        private const val ERROR_ASSET = "waframe_error.html"
        /** 站点级授权层向系统申请运行时权限用的 requestCode */
        private const val REQ_RUNTIME = 0x7A1F
        /** 通知权限（POST_NOTIFICATIONS）单独一路，避免和站点授权的 runtimeContinuation 串台 */
        private const val REQ_NOTIFY = 0x7A20
        /** 系统「打开文件」选择器 */
        private const val REQ_FILE_CHOOSER = 0x7A21
        /** 系统图片选择器（pin 图标用） */
        private const val REQ_IMAGE_PICK = 0x7A22

        /**
         * WebView 初始化前的进程级一次性设置。
         *
         * 注意：TaskActivity 与 Tauri Launcher 现在**同进程**，所以绝不能调
         * WebView.setDataDirectorySuffix()——那会把整个进程（含 Launcher）的 WebView 数据目录
         * 挪到别处，启动器自己的 localStorage 就"丢"了。数据隔离靠每个应用独立的虚拟域名
         * origin 实现，不靠进程/数据目录。
         */
        @Volatile
        private var webViewInited = false

        private fun ensureWebViewDataDir() {
            if (webViewInited) return
            try {
                // 进程级开关，任何时候调都安全（重复调用无副作用）
                if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
            } catch (e: Exception) {
                // 忽略：设置失败不影响主流程
            }
            webViewInited = true
        }

        /** 应用名 -> 合法域名标签（hex，避免中文/rets 非法字符） */
        fun hostFor(app: String): String {
            val hex = app.toByteArray(Charsets.UTF_8).joinToString("") { "%02x".format(it) }
            return hex + HOST_SUFFIX
        }

        fun appFromHost(host: String): String? {
            if (!host.endsWith(HOST_SUFFIX)) return null
            val hex = host.removeSuffix(HOST_SUFFIX)
            if (hex.isEmpty() || hex.length % 2 != 0) return null
            return try {
                val bytes = ByteArray(hex.length / 2) {
                    hex.substring(it * 2, it * 2 + 2).toInt(16).toByte()
                }
                String(bytes, Charsets.UTF_8)
            } catch (e: Exception) {
                null
            }
        }

        fun webappsRoot(ctx: Context): File {
            val external = ctx.getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS)
            val base = external ?: File(ctx.filesDir, "Documents")
            return File(base, "webapps")
        }

        fun open(ctx: Context, app: String, newCard: Boolean) {
            val identifier = if (newCard) "app:$app#${System.currentTimeMillis()}" else "app:$app"

            // 「打开已有」：先自己找现存的卡片任务，把它提到前台。
            // 不依赖系统的 document 复用语义（各 ROM 行为不一致），命中就是原 Activity 实例复活，
            // WebView 状态原样保留，连重载都不会发生。
            if (!newCard) {
                val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                val hit = try {
                    am?.appTasks?.firstOrNull { it.taskInfo?.baseIntent?.identifier == identifier }
                } catch (e: Exception) {
                    null
                }
                if (hit != null) {
                    try {
                        hit.moveToFront()
                        return
                    } catch (e: Exception) {
                        android.util.Log.w("WAFrame", "moveToFront failed, fallback to new task", e)
                    }
                }
            }

            val intent = Intent(ctx, TaskActivity::class.java).apply {
                putExtra(EXTRA_APP, app)
                // NEW_DOCUMENT 与 MULTIPLE_TASK 必须同时置位：AOSP 的 Intent.isDocument() 判定两者都在，
                // 少一个就退化成普通启动 —— 实测只给 NEW_DOCUMENT 时，不同应用会被塞进同一张卡片(task sz=2)。
                addFlags(
                    Intent.FLAG_ACTIVITY_NEW_DOCUMENT or
                        Intent.FLAG_ACTIVITY_MULTIPLE_TASK or
                        Intent.FLAG_ACTIVITY_NEW_TASK
                )
                // 唯一标识决定这张卡片是谁（复用/新开都靠它 + 上面的 appTasks 查找）
                setIdentifier(identifier)
                putExtra(EXTRA_TASK_ID, identifier)
            }
            ctx.startActivity(intent)
        }

        /**
         * 打开系统图片选择器，选中后 resolve invoke（返回 base64 PNG）。
         * 由 TaskPlugin.pickImage 调用 —— 此时 activity 是注册 TaskPlugin 的 MainActivity。
         * invoke 必须交给发起 startActivityForResult 的那个 Activity 持有并处理，
         * 否则结果回来时无人 resolve，前端 await 永久挂起（曾经的真实卡死根因）。
         */
        fun startImagePicker(activity: android.app.Activity, invoke: app.tauri.plugin.Invoke) {
            val intent = Intent(Intent.ACTION_PICK).apply {
                setType("image/*")
            }
            (activity as? TaskActivity)?.pendingImageInvoke = invoke
            (activity as? MainActivity)?.let { MainActivity.pendingImageInvoke = invoke }
            activity.startActivityForResult(intent, REQ_IMAGE_PICK)
        }
    }

    private lateinit var webView: WebView
    private lateinit var appName: String
    private var taskId: String = ""

    // ---- 站点级权限授权层（第二层）----
    // 权限弹窗必须串行：同一时刻只有一个对话框，其余排队，否则两个对话框会互相 dismiss
    private val askQueue = ArrayDeque<() -> Unit>()
    private var askRunning = false
    private var promptDialog: AlertDialog? = null
    // 系统运行时权限是异步回调，用这个续接「拿到系统结果之后该干什么」
    private var runtimeContinuation: ((Boolean) -> Unit)? = null
    // 通知权限走独立的一路：Web Notification.requestPermission() 的 Promise 靠它回灌页面。
    // 与 runtimeContinuation 分开是因为两者可能同时发生（摄像头授权中又去点通知授权）。
    private var notifyPermContinuation: ((Boolean) -> Unit)? = null
    // 网页 <input type=file> 的回调，选中/取消后必须 onReceiveValue 归还，否则该 input 永久失效
    private var filePathCallback: android.webkit.ValueCallback<Array<Uri?>?>? = null
    /** 图片选择器返回后 resolve 的 invoke 引用 */
    private var pendingImageInvoke: app.tauri.plugin.Invoke? = null
    // 上一次文件选择的 params（accept / 多选），只为诊断 dump 留着 —— 回调时 WebView 不会再给
    private var lastChooserParams: FileChooserParams? = null
    // 点击系统通知带回、但页面还没加载完、暂时无法回灌 onclick 的 tag；onPageFinished 后再注入
    private var pendingNotifyTag: String? = null
    // 定位的 WebView 回调：onGeolocationPermissionsHidePrompt 要靠它做配对收尾
    private var pendingGeoOrigin: String? = null
    private var pendingGeoCallback: GeolocationPermissions.Callback? = null
    // 当前弹窗涉及的 origin，用于 onPermissionRequestCanceled 精确取消
    private var promptingOrigin: String? = null
    // 在途的网络下载 id：完成广播回来时只认自己发出去的那些
    private val pendingDownloads = mutableSetOf<Long>()
    private var downloadReceiver: android.content.BroadcastReceiver? = null
    // 打开卡片那一刻应用入口文件（index.html / 单文件应用本体）的修改时间。
    // onResume 时对一下：文件被改过就带防缓存参数重载，否则编辑器保存后切回卡片还是老页面。
    private var loadedDocMs = 0L
    // 当前页面 URL 自跟踪。HyperOS 上 webView.url 恒为 null（实测坐实的坑），
    // onResume 的 mtime 检测因此静默失效 —— issue「跳转缓存」的根因之一。
    // 改由导航回调（shouldInterceptRequest 主文档 + onPageStarted）维护，不依赖 getter。
    private var currentUrl: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        appName = intent.getStringExtra(EXTRA_APP) ?: run { finish(); return }
        taskId = intent.getStringExtra(EXTRA_TASK_ID) ?: "app:$appName"
        // 桌面快捷方式进入：back 直接退出卡片，不走 WebView 历史。
        // pin 的语义是"把这张页面放到主屏"，用户从桌面点进来再按返回，
        // 预期是回到桌面而不是卡片内部的历史浏览。
        val fromPinned = intent.getBooleanExtra(EXTRA_PINNED, false)

        ensureWebViewDataDir()

        // 卡片底色跟随系统深浅色（与前端 MD3 --surface 同色）：页面自己没铺满时不会露出刺眼的白底
        val night = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
        val surface = if (night) 0xFF131318.toInt() else 0xFFFBF8FF.toInt()

        val root = FrameLayout(this).apply { setBackgroundColor(surface) }
        webView = WebView(this).apply { setBackgroundColor(surface) }
        root.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        setContentView(root)

        // 任务窗口没有 Tauri 运行时 -> 没有 fs/dialog/opener 插件。
        // 原生桥只补 webapps 里真正用到的那部分（见 assets/waframe_bridge.js）。
        webView.addJavascriptInterface(WebAppBridge(this, appName), "__waframeNative")
        webView.addJavascriptInterface(UpdateInstaller(this, webView), "__wfUpdateHost")

        // 关键：卡片被切到后台后，渲染进程（sandboxed_process）默认是 RENDERER_PRIORITY_WAIVED，
        // 各家 ROM 的省电策略会在 2 秒内直接把它杀掉 —— 用户切回来就是「白屏 + 页面重载 + 状态全丢」。
        // 声明成 IMPORTANT 且「不可见时也不降级」，渲染进程才留得住（实测 ColorOS 有效）。
        // waivedWhenNotVisible = false：卡片不可见时也不降级为 WAIVED，否则省电策略会立刻回收渲染进程
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        }

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = false
            // 定位：默认就是 true，但显式写出来。
            // 它只管「WebView 允不允许网页用定位」，真正弹不弹框在我们的回调里，系统权限另说。
            setGeolocationEnabled(true)
            // 页面自身是 https origin，但部分应用会加载 http:// 的 CDN / 自建云同步脚本
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            // 跳过 HTTP 磁盘缓存：所有请求（含跳转到的外部目标站）每次都从网络取最新。
            // 背景：跳转型应用（如探测页）跳到外部站点后，目标页响应走真实网络栈会被
            // Chromium HTTP cache 缓存——服务器不发 Cache-Control 时按 Last-Modified 启发式
            // 缓存很久（用户实测「非常古老的版本」）。本地虚拟域名资源走 shouldInterceptRequest，
            // 本来就不进 HTTP 缓存，不受此设置影响。cookie/localStorage/IndexedDB 也不受影响。
            cacheMode = WebSettings.LOAD_NO_CACHE
        }

        webView.webViewClient = object : WebViewClient() {
            /** 每次主文档导航提交时记 URL：外部跳转（探测页 → 目标站）也走这里，
             *  不依赖 HyperOS 上恒为 null 的 webView.url getter */
            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                if (url != null) currentUrl = url
            }

            /** 页面就绪后再回灌通知点击：冷启动时 evaluateJavascript 太早会打空 */
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                pendingNotifyTag?.let {
                    pendingNotifyTag = null
                    deliverNotifyClick(it)
                }
            }

            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val url = request.url
                val host = url.host ?: return null
                if (!host.endsWith(HOST_SUFFIX)) return null // 外部资源交给网络栈
                val app = appFromHost(host) ?: return null
                if (request.isForMainFrame) currentUrl = url.toString()
                val rel = (url.path ?: "/").trimStart('/').ifEmpty { "index.html" }
                val served = serveAsset(app, rel)
                // 主文档拿不到（应用被删、目录里没有 index.html、文件被改名）：
                // 给一个能看懂的内置错误页，而不是「网页无法打开 / ERR_NAME_NOT_RESOLVED」。
                // 子资源缺失仍返回 null，交给 WebView 走网络栈报 404 —— 那是正常诊断信号。
                if (served == null && request.isForMainFrame) return errorPage(app, rel)
                return served
            }

            /**
             * 渲染进程还是死了（省电策略/内存压力/页面自身崩溃）：
             * 默认行为是整个 App 一起崩掉。这里接管，把卡片原地恢复到上次的 URL，
             * 至少不弹「WAFrame 屡次停止运行」，用户切回来看到的是自己的应用而不是崩溃框。
             */
            override fun onRenderProcessGone(
                view: WebView,
                detail: RenderProcessGoneDetail
            ): Boolean {
                android.util.Log.w(
                    "WAFrame",
                    "renderer gone: crash=${detail.didCrash()} card=$taskId"
                )
                // 返回 true = 由我们处理，必须销毁这个已失效的 WebView
                (view.parent as? ViewGroup)?.removeView(view)
                view.destroy()
                if (!isFinishing && !isDestroyed) {
                    // recreate() 会走 onCreate 的冷恢复分支，按 prefs 里记的 URL 重新加载
                    runOnUiThread { recreate() }
                }
                return true
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            /**
             * 网页 <input type="file">：WebView 默认空实现，点了没反应。这里接系统文件选择器，
             * 选中结果由 onActivityResult 交回 filePathCallback —— 不归还的话这个 input 会永久失效。
             * 只处理「打开文档」；capture（拍照/录像）交给 generated 的 Tauri 客户端那套，卡片里暂不需要。
             */
            override fun onShowFileChooser(
                view: WebView,
                callback: android.webkit.ValueCallback<Array<Uri?>?>,
                params: FileChooserParams
            ): Boolean {
                // 上一个还没归还就先取消（用户连续点两次 input）
                filePathCallback?.onReceiveValue(null)
                filePathCallback = callback
                lastChooserParams = params
                return try {
                    val intent = buildPickerIntent(params)
                    startActivityForResult(intent, REQ_FILE_CHOOSER)
                    toastLong("已打开选择器（type=${intent.type}）")
                    true
                } catch (e: Exception) {
                    // ACTION_OPEN_DOCUMENT 都不认的 ROM：退回 WebView 自带的那份
                    android.util.Log.w("WAFrame", "file chooser launch failed, fallback to createIntent", e)
                    try {
                        val fallback = params.createIntent()
                        startActivityForResult(fallback, REQ_FILE_CHOOSER)
                        toastLong("退回系统选择器（type=${fallback.type}）")
                        return true
                    } catch (e2: Exception) {
                        android.util.Log.w("WAFrame", "file chooser launch failed", e2)
                        filePathCallback = null
                        callback.onReceiveValue(null)
                        toastLong("打开选择器失败：" + (e2.message ?: e2.javaClass.simpleName))
                        return false
                    }
                }
            }

            /**
             * 页面 console 镜像到 logcat。
             *
             * 卡片里的日志只能靠网页自己的调试浮层看 —— 万一浮层自己出问题（上一版就这样：
             * 条目在、界面空），就再也没有第二条通道了。这里给 logcat 开一条：
             *   adb logcat -s WAFrame-console
             * 调试浮层的 4 个症状一次定位，靠的就是它 + 浮层里的「诊断」按钮。
             */
            override fun onConsoleMessage(msg: android.webkit.ConsoleMessage): Boolean {
                val level = when (msg.messageLevel()) {
                    android.webkit.ConsoleMessage.MessageLevel.ERROR -> android.util.Log.ERROR
                    android.webkit.ConsoleMessage.MessageLevel.WARNING -> android.util.Log.WARN
                    else -> android.util.Log.INFO
                }
                android.util.Log.println(
                    level, "WAFrame-console",
                    "[$appName] ${msg.message()}  (${msg.sourceId()}:${msg.lineNumber()})"
                )
                return true
            }

            override fun onReceivedTitle(view: WebView, title: String?) {
                if (!title.isNullOrBlank()) setRecentsTitle(title)
            }

            /**
             * getUserMedia。
             *
             * 父类 WebChromeClient 的实现是直接 request.deny() —— 这就是「网页要摄像头、
             * 一声不响就失败」的来源。此处接管：先问用户（记到 SitePermissions），
             * 拿到同意后再去要 Android 运行时权限，最后才 grant。
             *
             * 顺序不能颠倒：如果系统还没授 CAMERA 就 grant，WebView 会在拿流时失败，
             * 页面上表现为 getUserMedia 直接 reject，用户却已经点过「允许」，非常困惑。
             */
            override fun onPermissionRequest(request: PermissionRequest) {
                handleWebPermissionRequest(request)
            }

            /** 页面自己撤销了采集（导航离开、停止播放）：把对应弹窗按拒绝收尾，别留悬空窗口 */
            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                val o = request.origin?.toString()?.let { SitePermissions.normalize(it) }
                if (o != null && o == promptingOrigin) {
                    promptDialog?.dismiss()
                }
            }

            /**
             * Geolocation。
             *
             * 父类实现是空方法，既不 grant 也不 deny，callback 永不回调 —— 请求挂死，
             * 页面看起来就像被拒绝。接管之后照样先问用户、再要系统权限。
             *
             * retain 参数固定传 false：让 WebView 不要自己缓存这个决定，
             * 每次都回来问我们。「记住」由 SitePermissions 单独负责，避免两份状态打架
             * （否则用户撤销了授权，WebView 那份缓存还会继续放行）。
             */
            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: GeolocationPermissions.Callback?
            ) {
                if (origin == null || callback == null) return
                pendingGeoOrigin = origin
                pendingGeoCallback = callback
                askSitePermission(origin, listOf(SitePermissions.LOCATION)) { allowed ->
                    if (pendingGeoCallback === callback) {
                        pendingGeoCallback = null
                        pendingGeoOrigin = null
                    }
                    android.util.Log.i("WAFrame", "geolocation origin=$origin allow=$allowed")
                    callback.invoke(origin, allowed, false)
                }
            }

            /** WebView 要求收起刚才那个定位询问（页面已离开/被取消）：按拒绝收尾，否则回调悬空 */
            override fun onGeolocationPermissionsHidePrompt() {
                val cb = pendingGeoCallback
                if (cb != null) {
                    val o = pendingGeoOrigin ?: ""
                    pendingGeoCallback = null
                    pendingGeoOrigin = null
                    cb.invoke(o, false, false)
                }
                promptDialog?.dismiss()
            }
        }

        // 下载分流：三种来源的落点各不相同，但都必须**用户能看见、点完有反馈**
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            when {
                // blob:/data: 是页面内存里的数据，DownloadManager 抓不到 —— 只能回页面里自己取
                url.startsWith("blob:") || url.startsWith("data:") ->
                    downloadInMemory(url, contentDisposition, mimeType)
                // 卡片自己的虚拟域名：这不是真实网络地址，DownloadManager 会 ERR_NAME_NOT_RESOLVED
                Uri.parse(url).host?.endsWith(HOST_SUFFIX) == true ->
                    downloadLocal(url, contentDisposition, mimeType)
                else -> downloadRemote(url, userAgent, contentDisposition, mimeType)
            }
        }

        // 返回键：先在页面内回退，到根了才结束这张卡片；从桌面快捷方式进来则直接退出
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (fromPinned) finish()
                else if (webView.canGoBack()) webView.goBack()
                else finish()
            }
        })

        updateTaskDescription(appName)

        // 冷恢复：进程被杀后重新进来，回到上次的 URL
        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val remembered = if (savedInstanceState == null) prefs.getString("url:$taskId", null) else null
        // 记住的 URL 是外链（跳转型应用已跳到目标站）而入口文件在那之后又被改过：
        // 直接恢复旧外链 = 展示旧跳转目标，入口页根本不会被重新加载（issue「跳转缓存」根因之二）。
        // 此时改从入口页重新进入，让页面重新探测/计算新目标。
        val rememberedStale = remembered != null &&
            !remembered.contains(HOST_SUFFIX) &&
            appEntryMs(appName) > prefs.getLong("urlms:$taskId", 0L)
        // 冷启动（点通知时卡片不在后台）：通知 tag 随 intent 进来，先记下，等页面加载完再回灌 onclick
        pendingNotifyTag = intent.getStringExtra(EXTRA_NOTIFY_TAG)
        // 记下入口文件此刻的修改时间：onResume 时文件被改过就重载（防"编辑后切回卡片还是老页面"）
        loadedDocMs = appEntryMs(appName)
        if (remembered != null && !rememberedStale && !isEntryLevelUrl(remembered)) {
            webView.loadUrl(remembered)
        } else {
            // 入口页一律 path-bust：/_e/<入口mtime> 使缓存键（path）必然变化。
            // 实测：该 WebView 的缓存按 URL path 键控、查询参数 bust 无效（等价于「改名才有效」），
            // path 变化是唯一可靠的绕缓存手段，且旧缓存条目自然作废（卸载保留数据也无害）。
            webView.loadUrl(entryUrl(appName))
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        // 卡片在后台、点通知把它带回前台：新 intent 带着 tag，页面已在前台，回灌立即生效
        intent.getStringExtra(EXTRA_NOTIFY_TAG)?.let { deliverNotifyClick(it) }
    }

    /** 把通知点击回灌给页面的 notification.onclick（tag 精确对应那一条 Notification 实例） */
    private fun deliverNotifyClick(tag: String) {
        if (tag.isEmpty()) return
        val js = "window.__waframeNotifyClick && window.__waframeNotifyClick(${org.json.JSONObject.quote(tag)});"
        webView.evaluateJavascript(js, null)
    }

    /** 系统「打开文件」选择器返回：把结果交回网页的 <input type=file>；取消也要交 null */
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        // 图片选择器（pin 图标）
        if (requestCode == REQ_IMAGE_PICK) {
            val inv = pendingImageInvoke ?: return
            pendingImageInvoke = null
            val out = app.tauri.plugin.JSObject()
            if (resultCode != android.app.Activity.RESULT_OK || data?.data == null) {
                out.put("dataUrl", "")
                inv.resolve(out)
                return
            }
            try {
                val uri = data.data!!
                contentResolver.openInputStream(uri)?.use { input ->
                    val bytes = input.readBytes()
                    val bmp = android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                    if (bmp != null) {
                        val png = java.io.ByteArrayOutputStream()
                        bmp.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, png)
                        val b64 = Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP)
                        out.put("dataUrl", "data:image/png;base64,$b64")
                    } else {
                        out.put("dataUrl", "")
                    }
                } ?: out.put("dataUrl", "")
                inv.resolve(out)
            } catch (e: Exception) {
                inv.reject(e.message ?: "image pick failed")
            }
            return
        }
        if (requestCode != REQ_FILE_CHOOSER) return
        val cb = filePathCallback ?: return
        filePathCallback = null

        val ok = resultCode == android.app.Activity.RESULT_OK
        val uris = if (ok) extractPickedUris(data) else emptyList()
        val dump = dumpPicker(resultCode, data, uris)
        android.util.Log.i("WAFrame", "file chooser result\n$dump")

        // 弹窗只在**看起来不对**的时候自己跳出来，正常选完只给一句带文件名的 toast。
        // 理由：这张弹窗是给"取证"用的，正常使用时每次上传都糊一脸没人受得了；
        // 而真出问题时（解析成 0 个 / 拿到 Uri 却读不了）它正好把需要的形状摆到眼前。
        // 完整 dump 无论如何都进 logcat（adb logcat -s WAFrame），不依赖用户操作。
        if (!ok) {
            toastLong("已取消选择")
        } else if (uris.isEmpty()) {
            toastLong("选择结果里没有文件")
            showDiagnostics("文件选择诊断 · 解析到 0 个", dump)
        } else if (uris.any { !isReadable(it) }) {
            val got = uris.joinToString("、") { displayNameOf(it) }
            toastLong("选中 $got，但读不了（看诊断）")
            showDiagnostics("文件选择诊断 · 读不了", dump)
        } else {
            val got = uris.joinToString("、") { displayNameOf(it) }
            toastLong("已选择：" + (if (got.length > 40) got.take(40) + "…" else got))
        }

        try {
            cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
        } catch (e: Exception) {
            android.util.Log.w("WAFrame", "file chooser callback failed", e)
        }
    }

    // ══════════════════════ 文件选择（含小米兼容与诊断）══════════════════════
    //
    // 症状：点上传 → 选择器弹了 → 选完提示 "picked 0 file(s)"。
    // 两个已知坑：
    //   ① 发送端：params.createIntent() 把 <input accept=".inknote,.json"> 原样塞进
    //      type / EXTRA_MIME_TYPES。".inknote" 不是合法 MIME，小米的选择器据此筛成空列表。
    //   ② 返回端：FileChooserParams.parseResult() 只认 data.getData() / getClipData()，
    //      且对 file:// 还校验路径存在；MIUI 可能把结果放在 EXTRA_STREAM，或给一个
    //      当前进程读不了的 file:// 路径 → 解析成空数组 → 网页拿到 0 个文件。
    // 对策：自己造 Intent（一律 */*，只有全部 accept 可翻译成合法 MIME 时才过滤）、
    //      自己按 clipData → data → EXTRA_STREAM 三条路取 Uri、不做事前存在性校验，
    //      并把每个 Uri 的真实可读性一起 dump 出来（诊断版据此定案）。

    /**
     * 自建「打开文档」Intent。
     *
     * 核心决定：**默认 type 就写通配的 "星号斜杠星号"，不做任何过滤**。自定义扩展名（.inknote）没有对应 MIME，任何过滤都会
     * 把用户的文件藏起来 —— 宁可让用户多看见几个文件，也不能让想选的文件根本不出现。
     */
    private fun buildPickerIntent(params: FileChooserParams): Intent {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
        }
        val mimes = LinkedHashSet<String>()
        var allMapped = true
        for (raw in params.acceptTypes ?: emptyArray()) {
            val token = raw.trim().lowercase()
            when {
                token.isEmpty() || token == "*/*" -> Unit
                token.startsWith(".") -> {
                    val mime = android.webkit.MimeTypeMap.getSingleton()
                        .getMimeTypeFromExtension(token.substring(1))
                    if (mime != null) mimes.add(mime) else allMapped = false
                }
                token.contains("/") -> mimes.add(token)
                else -> allMapped = false
            }
        }
        // 只有全部类型都能翻译成合法 MIME 才加过滤；否则保持 */*（否则自定义扩展名会被筛掉）
        if (allMapped && mimes.isNotEmpty()) {
            intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
        }
        return intent
    }

    /** 三条路取 Uri：clipData → data → EXTRA_STREAM（不信任 AOSP 的 parseResult） */
    private fun extractPickedUris(data: Intent?): List<Uri> {
        val out = ArrayList<Uri>()
        if (data == null) return out
        try {
            data.clipData?.let { clip ->
                for (i in 0 until clip.itemCount) clip.getItemAt(i)?.uri?.let { out.add(it) }
            }
            if (out.isEmpty()) data.data?.let { out.add(it) }
            if (out.isEmpty()) {
                @Suppress("DEPRECATION")
                val single: Uri? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    data.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    data.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri
                }
                single?.let { out.add(it) }

                // 泛型参数必须显式给（getParcelableArrayListExtra<Uri>）：老 API 的 T 无从
                // 推断，写成 `... as? ArrayList<Uri>` 编译器会报 "Not enough information to
                // infer type variable T"。显式指定后返回的就是 ArrayList<Uri>?，不用再强转。
                @Suppress("DEPRECATION")
                val many: List<*>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    data.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    data.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
                }
                many?.forEach { if (it is Uri) out.add(it) }
            }
        } catch (e: Exception) {
            android.util.Log.w("WAFrame", "extractPickedUris failed", e)
        }
        return out.distinct()
    }

    /** 从 Uri 取用户看得见的名字；取不到就退回路径最后一段（toast 里要能认出选了哪个文件） */
    private fun displayNameOf(uri: Uri): String {
        try {
            contentResolver.query(uri, null, null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val ni = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                    if (ni >= 0) c.getString(ni)?.takeIf { it.isNotBlank() }?.let { return it }
                }
            }
        } catch (e: Exception) {
            /* 落到下面的兜底 */
        }
        return uri.lastPathSegment?.substringAfterLast('/') ?: uri.toString()
    }

    /** 当前进程到底能不能读这个 Uri —— 决定「要不要把诊断弹窗糊到用户脸上」 */
    private fun isReadable(uri: Uri): Boolean = try {
        contentResolver.openAssetFileDescriptor(uri, "r")?.use { true } ?: false
    } catch (e: Exception) {
        false
    }

    /** 单个 Uri 的真实事实：display name / size / 当前进程能不能读 */
    private fun uriFacts(uri: Uri): String {
        val sb = StringBuilder()
        sb.append("  uri=").append(uri).append('\n')
        sb.append("    scheme=").append(uri.scheme).append(" authority=").append(uri.authority).append('\n')
        var name = "?"
        var size = -1L
        try {
            contentResolver.query(uri, null, null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val ni = c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                    if (ni >= 0) name = c.getString(ni) ?: "?"
                    val si = c.getColumnIndex(android.provider.OpenableColumns.SIZE)
                    if (si >= 0) size = c.getLong(si)
                }
            }
        } catch (e: Exception) {
            sb.append("    query 失败：").append(e.message).append('\n')
        }
        sb.append("    name=").append(name).append(" size=").append(size).append('\n')
        var readable = false
        try {
            contentResolver.openAssetFileDescriptor(uri, "r")?.use { readable = true }
        } catch (e: Exception) {
            sb.append("    打开失败：").append(e.message).append('\n')
        }
        sb.append("    可读=").append(readable).append('\n')
        return sb.toString()
    }

    /** 把整次选择的形状摊开：resultCode / action / type / clipData / extras / 每个 Uri 的事实 */
    private fun dumpPicker(resultCode: Int, data: Intent?, uris: List<Uri>): String {
        val sb = StringBuilder()
        sb.append("app=").append(appName).append('\n')
        sb.append("resultCode=").append(resultCode)
        when (resultCode) {
            android.app.Activity.RESULT_OK -> sb.append(" (OK)")
            android.app.Activity.RESULT_CANCELED -> sb.append(" (CANCELED)")
            else -> sb.append(" (FIRST_USER)")
        }
        sb.append('\n')
        lastChooserParams?.let { p ->
            sb.append("acceptTypes=").append((p.acceptTypes ?: emptyArray()).joinToString(",")).append('\n')
            sb.append("mode=").append(p.mode)
                .append(" 多选=").append(p.mode == FileChooserParams.MODE_OPEN_MULTIPLE).append('\n')
        }
        sb.append("action=").append(data?.action).append("  type=").append(data?.type).append('\n')
        sb.append("data=").append(data?.data?.toString() ?: "null").append('\n')
        sb.append("clipData 项=").append(data?.clipData?.itemCount ?: 0).append('\n')
        val extras = data?.extras
        if (extras != null) {
            val keys = extras.keySet().joinToString(", ") { k ->
                k + ":" + (extras.get(k)?.javaClass?.simpleName ?: "null")
            }
            sb.append("extras={").append(keys).append("}\n")
        } else {
            sb.append("extras=null\n")
        }
        sb.append("解析到 uri 数=").append(uris.size).append('\n')
        uris.forEach { sb.append(uriFacts(it)) }
        sb.append("SDK=").append(Build.VERSION.SDK_INT)
            .append(" 设备=").append(Build.MANUFACTURER).append(' ').append(Build.MODEL).append('\n')
        return sb.toString()
    }

    private fun toastLong(msg: String) {
        try {
            android.widget.Toast.makeText(this, msg, android.widget.Toast.LENGTH_LONG).show()
        } catch (e: Exception) {
            /* 卡片已销毁 */
        }
    }

    /** 可选中、可一键复制的诊断弹窗（toast 太短，装不下 Intent 的形状） */
    private fun showDiagnostics(title: String, body: String) {
        try {
            val tv = android.widget.TextView(this).apply {
                text = body
                setTextIsSelectable(true)
                textSize = 10.5f
                typeface = android.graphics.Typeface.MONOSPACE
                setPadding(18, 12, 18, 6)
            }
            val scroll = android.widget.ScrollView(this).apply { addView(tv) }
            MaterialAlertDialogBuilder(this)
                .setTitle(title)
                .setView(scroll)
                .setPositiveButton("复制") { _, _ ->
                    try {
                        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
                        cm.setPrimaryClip(android.content.ClipData.newPlainText("WAFrame 诊断", body))
                        toastLong("诊断信息已复制")
                    } catch (e: Exception) {
                        android.util.Log.w("WAFrame", "copy diagnostics failed", e)
                    }
                }
                .setNegativeButton("关闭", null)
                .show()
        } catch (e: Exception) {
            android.util.Log.w("WAFrame", "showDiagnostics failed", e)
        }
    }

    override fun onPause() {
        super.onPause()
        webView.onPause()
        webView.url?.let {
            // 记住"用户最后在哪"：虚拟域名页面和外部 http(s) 站点都记（外部站点不在 HOST_SUFFIX 内，
            // 早期只记虚拟域名，导致 408学习 这类会跳外链的应用冷恢复后回到首页而不是原页）。
            if ((it.startsWith("https://") || it.startsWith("http://")) && it != "about:blank") {
                getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putString("url:$taskId", it)
                    // 同一刻记入口文件 mtime：冷恢复时据此判断「记住的外链是否已过时」
                    .putLong("urlms:$taskId", appEntryMs(appName))
                    .apply()
            }
        }
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        // 卡片在后台时文件被编辑过：清缓存后重载。
        // 该 WebView 的缓存按 URL path 键控（查询参数 bust 无效，实测确认），
        // 入口页一律走 path-bust（/_e/<mtime>，path 必然变化）。currentUrl 来自导航回调自跟踪，
        // 不依赖 HyperOS 上恒为 null 的 webView.url。
        val current = currentUrl
        val now = appEntryMs(appName)
        if (current != null && now > loadedDocMs) {
            loadedDocMs = now
            webView.clearCache(true)
            if (current.contains(HOST_SUFFIX) && !isEntryLevelUrl(current)) {
                // 仍在虚拟域名子页面：重载当前页，位置不变内容最新
                webView.loadUrl(current)
            } else {
                // 入口页或已跳外链：path-bust 重进入口页，重新走跳转逻辑（条件跳转重新探测）
                webView.loadUrl(entryUrl(appName))
            }
        }
    }

    /** 应用入口文件（目录应用=index.html，单文件应用=本体）的修改时间；读不到返回 0 */
    private fun appEntryMs(app: String): Long {
        return try {
            val webapps = webappsRoot(this).canonicalFile
            val entry = File(webapps, app).canonicalFile
            val file = if (entry.isDirectory) File(entry, "index.html") else entry
            if (file.isFile) file.lastModified() else 0L
        } catch (e: Exception) {
            0L
        }
    }

    /** 入口页 path-bust URL：https://<host>/_e/<入口mtime>。
     *  实测该 WebView 的缓存按 URL path 键控（查询参数 bust 无效，等价于「改名才有效」），
     *  path 随内容 mtime 变化 → 缓存键必然 miss；旧版本遗留的缓存条目自然作废。 */
    private fun entryUrl(app: String): String =
        "https://${hostFor(app)}/_e/${appEntryMs(app)}"

    /** URL 是否停留在应用入口级（/ 或 /index.html 或 bust 形式 /_e/<ms>）；子页面不算 */
    private fun isEntryLevelUrl(url: String): Boolean {
        val path = Uri.parse(url).path ?: return false
        return path == "/" || path == "/index.html" || path.startsWith("/_e/")
    }

    override fun onDestroy() {
        // 卡片要走了：任何还挂着的询问都必须给出明确答复，
        // 否则 WebView 那边的回调对象悬空（页面会永远停在「等着弹框」的状态）。
        promptDialog?.dismiss()
        promptDialog = null
        runtimeContinuation?.invoke(false)
        runtimeContinuation = null
        notifyPermContinuation?.invoke(false)
        notifyPermContinuation = null
        // 页面销毁时取消在途的文件选择，否则下一个 <input file> 会因为回调没归还而失效
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        pendingGeoCallback?.invoke(pendingGeoOrigin ?: "", false, false)
        pendingGeoCallback = null
        pendingGeoOrigin = null;

        // 下载完成广播：卡片走了就没人接，必须注销，否则泄漏 Activity
        downloadReceiver?.let { rx ->
            try {
                unregisterReceiver(rx)
            } catch (e: Exception) {
                // 已注销/从未注册成功
            }
        }
        downloadReceiver = null
        pendingDownloads.clear()

        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.destroy()
        super.onDestroy()
    }

    // ══════════════════════ 站点级权限授权层（第二层）══════════════════════

    /**
     * getUserMedia 的入口。
     *
     * WebView 把「视频/音频」抽象成 resource 字符串，我们要把它们翻译成
     * Android 运行时权限，再在用户同意之后把原 resource 数组交还给 WebView。
     */
    private fun handleWebPermissionRequest(request: PermissionRequest) {
        val originRaw = request.origin?.toString() ?: ""
        val resources = request.resources ?: emptyArray()

        android.util.Log.i("WAFrame", "getUserMedia 请求 origin=$originRaw resources=${resources.joinToString()}")

        val features = LinkedHashSet<String>()
        val passThrough = mutableListOf<String>()
        for (r in resources) {
            when (r) {
                PermissionRequest.RESOURCE_VIDEO_CAPTURE ->
                    features.add(SitePermissions.CAMERA)

                PermissionRequest.RESOURCE_AUDIO_CAPTURE ->
                    features.add(SitePermissions.MIC)

                // 受保护媒体（EME / DRM）：跟隐私无关，浏览器同样静默放行，
                // 走弹框只会让视频站点多一次莫名点击
                PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID ->
                    passThrough.add(r)

                else -> passThrough.add(r)
            }
        }

        if (features.isEmpty()) {
            val only = passThrough.toTypedArray()
            if (only.isEmpty()) request.deny() else request.grant(only)
            return
        }

        askSitePermission(originRaw, features.toList()) { allowed ->
            if (!allowed) {
                request.deny()
                return@askSitePermission
            }
            val grant = mutableListOf<String>()
            if (features.contains(SitePermissions.CAMERA)) {
                grant.add(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
            }
            if (features.contains(SitePermissions.MIC)) {
                grant.add(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
            }
            grant.addAll(passThrough)
            if (grant.isEmpty()) request.deny() else request.grant(grant.toTypedArray())
        }
    }

    /**
     * 三层漏斗：
     *   1. 该站点对这个能力已经「拒绝」过 → 静默拒绝（不再骚扰用户）；
     *   2. 已经「允许」过 → 不弹框，但要复核系统运行时权限（用户可能在系统设置里收回了）；
     *   3. 没决定过 → 弹框问，问完按用户的「记住」选项落库。
     */
    private fun askSitePermission(
        originRaw: String,
        features: List<String>,
        onDecision: (Boolean) -> Unit
    ) {
        val origin = SitePermissions.normalize(originRaw)
        if (features.isEmpty()) {
            onDecision(true)
            return
        }

        val anyDenied = features.any {
            SitePermissions.get(this, origin, it) == SitePermissions.DENY
        }
        if (anyDenied) {
            onDecision(false)
            return
        }

        val undecided = features.filter {
            SitePermissions.get(this, origin, it) == SitePermissions.UNSET
        }
        if (undecided.isEmpty()) {
            requestRuntimeThen(features, onDecision)
            return
        }

        enqueueAsk { showPermissionDialog(origin, undecided, onDecision) }
    }

    private fun showPermissionDialog(
        origin: String,
        features: List<String>,
        onDecision: (Boolean) -> Unit
    ) {
        if (isFinishing || isDestroyed) {
            onDecision(false)
            finishAsk()
            return
        }

        val host = Uri.parse(origin).host ?: origin
        val firstParty = appFromHost(host) == appName
        val shownName = if (firstParty) appName else host
        val what = features.joinToString("、") { featureLabel(it) }

        val remember = CheckBox(this).apply {
            text = "记住我的选择（下次不再询问）"
            isChecked = true
            val pad = (16 * resources.displayMetrics.density).toInt()
            setPadding(pad, 0, pad, 0)
        }

        promptingOrigin = origin
        var decided: Boolean? = null

        promptDialog = MaterialAlertDialogBuilder(this)
            .setTitle(
                if (firstParty) "允许「$shownName」使用$what？"
                else "允许 $shownName 使用$what？"
            )
            .setMessage(
                if (firstParty)
                    "这项能力由网页直接调用，不会传给其他应用。拒绝后页面里相关功能会拿不到数据，其余功能不受影响。"
                else
                    "这是一个外部站点（不是你的本地应用）。允许它，就等于让它能访问本机的$what。"
            )
            .setView(remember)
            .setPositiveButton("允许") { _, _ -> decided = true }
            .setNegativeButton("拒绝") { _, _ -> decided = false }
            .setOnDismissListener {
                promptDialog = null
                promptingOrigin = null
                val allow = decided ?: false
                android.util.Log.i(
                    "WAFrame",
                    "sitePrompt origin=$origin allow=$allow remember=${remember.isChecked} features=${features.joinToString()}"
                )

                if (remember.isChecked) {
                    for (f in features) {
                        SitePermissions.set(
                            this,
                            origin,
                            f,
                            if (allow) SitePermissions.ALLOW else SitePermissions.DENY
                        )
                    }
                }

                if (!allow) {
                    onDecision(false)
                    finishAsk()
                } else {
                    requestRuntimeThen(features) { granted ->
                        onDecision(granted)
                        finishAsk()
                    }
                }
            }
            .create()
            .also { it.setCanceledOnTouchOutside(false) }

        // 默认焦点落在「允许」：遥控器/键盘的回车就是回答这个询问，
        // 不必先用方向键在控件里摸一遍（也顺带让自动化测试能确定性触发）
        promptDialog?.setOnShowListener { d ->
            (d as? AlertDialog)?.getButton(AlertDialog.BUTTON_POSITIVE)?.requestFocus()
        }
        promptDialog?.show()
    }

    /** 用户点了「允许」还不够——Android 自己还有一道，必须在 grant 之前拿到 */
    private fun requestRuntimeThen(features: List<String>, onResult: (Boolean) -> Unit) {
        val missing = androidPermsFor(features).filter {
            checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            onResult(true)
            return
        }
        android.util.Log.i("WAFrame", "runtime 申请 $missing")
        runtimeContinuation = onResult
        requestPermissions(missing.toTypedArray(), REQ_RUNTIME)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        val granted = grantResults.isNotEmpty() &&
            grantResults.all { it == PackageManager.PERMISSION_GRANTED }
        if (requestCode == REQ_NOTIFY) {
            val cb = notifyPermContinuation
            notifyPermContinuation = null
            android.util.Log.i("WAFrame", "notify 权限回调 granted=$granted")
            cb?.invoke(granted)
            return
        }
        if (requestCode != REQ_RUNTIME) return
        val cb = runtimeContinuation ?: return
        runtimeContinuation = null
        android.util.Log.i("WAFrame", "runtime 回调 granted=$granted")
        cb(granted)
    }

    /** 由 WebAppBridge.requestNotificationPermission() 调用 */
    fun requestNotifyPermission() {
        notifyPermContinuation = { granted -> onNotifyPermissionResult(granted) }
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFY)
    }

    /**
     * 通知权限拿到结果（或老系统直接 granted）后回灌页面。
     * 走独立 JS 回调而不是复用 __waframeNative 上的 Promise 续接槽，避免与 fs/download 的 call() 混。
     */
    fun onNotifyPermissionResult(granted: Boolean) {
        val value = if (granted) "granted" else "denied"
        val js = "window.__waframeNotifyPerm && window.__waframeNotifyPerm(${org.json.JSONObject.quote(value)});"
        webView.evaluateJavascript(js, null)
    }

    private fun androidPermsFor(features: Collection<String>): List<String> {
        val out = LinkedHashSet<String>()
        if (features.contains(SitePermissions.CAMERA)) out.add(Manifest.permission.CAMERA)
        if (features.contains(SitePermissions.MIC)) out.add(Manifest.permission.RECORD_AUDIO)
        if (features.contains(SitePermissions.LOCATION)) {
            out.add(Manifest.permission.ACCESS_FINE_LOCATION)
            out.add(Manifest.permission.ACCESS_COARSE_LOCATION)
        }
        return out.toList()
    }

    private fun featureLabel(f: String): String = when (f) {
        SitePermissions.CAMERA -> "摄像头"
        SitePermissions.MIC -> "麦克风"
        SitePermissions.LOCATION -> "位置信息"
        else -> f
    }

    private fun enqueueAsk(show: () -> Unit) {
        askQueue.addLast(show)
        pumpAsk()
    }

    private fun pumpAsk() {
        if (askRunning || isFinishing || isDestroyed) return
        val next = askQueue.removeFirstOrNull() ?: return
        askRunning = true
        next()
    }

    private fun finishAsk() {
        askRunning = false
        pumpAsk()
    }

    /** Recents 卡片标题 + 每个应用一个稳定配色 */
    private fun updateTaskDescription(title: String) {
        val color = Color.HSVToColor(floatArrayOf((appName.hashCode() and 0x7fffffff) % 360f, 0.45f, 0.55f))
        val desc = ActivityManager.TaskDescription(title, null, color)
        setTaskDescription(desc)
    }

    /** 供原生桥调用：页面内换路由时改卡片标题 */
    fun setRecentsTitle(title: String) = updateTaskDescription(title)

    /**
     * 页面当前的 URL。桥用它做来源判定（只有虚拟域名页面算「本地应用」）：
     * 用户点外链跳进第三方站点后，桥依然在，不能让它接着用 fs/storage 这些能力。
     */
    fun currentWebViewUrl(): String? = try {
        if (::webView.isInitialized) webView.url else null
    } catch (e: Exception) {
        null
    }

    /** 供桥回调把结果送回页面（storage 网关是异步的，必须先拿到这个实例） */
    fun taskWebView(): WebView? = try {
        if (::webView.isInitialized) webView else null
    } catch (e: Exception) {
        null
    }

    // ---- 资源服务：把 /storage/.../Documents/webapps/<app>/… 映射到虚拟域名 ----

    private fun serveAsset(app: String, rel: String): WebResourceResponse? {
        if (rel == BRIDGE_URL) return serveAssetScript(BRIDGE_ASSET)
        if (rel == DEBUG_URL) return serveAssetScript(DEBUG_ASSET)
        // path-bust 前缀剥离：/_e/<mtime>（入口）与 /_e/<mtime>/<rel>（子资源）
        val realRel = if (rel.startsWith("_e/")) {
            val rest = rel.removePrefix("_e/")
            if (rest.all { it.isDigit() }) "index.html" else rest
        } else rel
        return try {
            val webapps = webappsRoot(this).canonicalFile
            val appEntry = File(webapps, app).canonicalFile
            // 目录应用 -> 在其内部找；单文件应用 -> 在其同级目录找
            val base = if (appEntry.isDirectory) appEntry else appEntry.parentFile ?: return null
            val target = File(base, realRel).canonicalFile
            if (!target.path.startsWith(base.path)) return null // 防路径穿越
            val file = if (target.isDirectory) File(target, "index.html") else target
            if (!file.isFile) {
                if (!appEntry.isDirectory && realRel == "index.html") return serveFile(appEntry)
                return null
            }
            serveFile(file)
        } catch (e: Exception) {
            null
        }
    }

    private fun serveFile(file: File): WebResourceResponse? {
        if (!file.isFile) return null
        val mime = mimeFor(file.name)
        val headers = mutableMapOf(
            "Cache-Control" to "no-cache",
            "Access-Control-Allow-Origin" to "*"
        )
        val bytes = if (mime == "text/html") {
            // 注入桥脚本：必须在页面自己的脚本之前执行，所以插在 <head> 开头
            injectBridge(file.readText(Charsets.UTF_8)).toByteArray(Charsets.UTF_8)
        } else {
            file.readBytes()
        }
        return WebResourceResponse(mime, charsetFor(mime), 200, "OK", headers, ByteArrayInputStream(bytes))
    }

    /** 从 APK assets 直接吐出脚本（bridge / debug 共用） */
    private fun serveAssetScript(name: String): WebResourceResponse? = try {
        val bytes = assets.open(name).readBytes()
        val headers = mutableMapOf(
            "Cache-Control" to "no-cache",
            "Access-Control-Allow-Origin" to "*"
        )
        WebResourceResponse("application/javascript", "utf-8", 200, "OK", headers, ByteArrayInputStream(bytes))
    } catch (e: Exception) {
        null
    }

    /**
     * 主文档加载失败时的内置错误页。
     *
     * 判定顺序：应用整个不在 → 目录里没入口 → 文件被改名。
     * 这三种以前在手机上长得一模一样（Chromium 的「网页无法打开」），
     * 用户没法判断到底是文件没了还是应用挂了。
     */
    private fun errorPage(app: String, rel: String): WebResourceResponse? = try {
        val appEntry = File(webappsRoot(this), app)
        val reason: String
        val hint: String
        when {
            !appEntry.exists() -> {
                reason = "这个应用已经不在 Documents/webapps 里了（被删除或改名）。"
                hint = "回启动器点一下刷新；这张卡片可以直接关掉。"
            }
            appEntry.isDirectory -> {
                reason = "应用目录里找不到入口文件 index.html。"
                hint = "用启动器的「编辑」看一眼目录里还剩下什么；<b>目录型应用必须有 index.html</b> 才能作为入口。"
            }
            else -> {
                reason = "找不到请求的这个文件。"
                hint = "用启动器的「编辑」检查文件是否还在，或者重新导入一次。"
            }
        }
        val html = assets.open(ERROR_ASSET).bufferedReader(Charsets.UTF_8).use { it.readText() }
            .replace("{{APP}}", htmlEscape(app))
            .replace("{{REL}}", htmlEscape("/" + rel))
            .replace("{{REASON}}", reason)
            .replace("{{HINT}}", hint)
        val headers = mutableMapOf("Cache-Control" to "no-cache")
        WebResourceResponse(
            "text/html", "utf-8", 404, "Not Found", headers,
            ByteArrayInputStream(html.toByteArray(Charsets.UTF_8))
        )
    } catch (e: Exception) {
        null
    }

    private fun htmlEscape(value: String): String = value
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")

    private fun injectBridge(html: String): String {
        val tag = buildString {
            append("<script src=\"/").append(BRIDGE_URL).append("\"></script>")
            append("<script>window.__waframeAppName=")
            append(org.json.JSONObject.quote(appName))
            append(";</script>")
            // 调试浮层紧跟桥之后：它要用 __waframe.clipboard 复制日志，
            // 同时必须仍在页面自身脚本之前执行（console 覆写要赶在应用代码跑起来之前生效）
            append("<script src=\"/").append(DEBUG_URL).append("\"></script>")
        }
        val head = Regex("<head[^>]*>", RegexOption.IGNORE_CASE).find(html)
        if (head != null) {
            val cut = head.range.last + 1
            return html.substring(0, cut) + tag + html.substring(cut)
        }
        // 没有 <head> 的极简页面（AI 生成的一行 HTML 很常见）：
        // 绝不能把 <script> 直接顶到最前面 —— 任何内容出现在 <!DOCTYPE> 之前都会让
        // 浏览器退回 quirks 模式，盒模型和行高全变。所以先保住 doctype，再插入。
        val doctype = Regex("<!doctype[^>]*>", RegexOption.IGNORE_CASE).find(html)
        return if (doctype != null) {
            val cut = doctype.range.last + 1
            html.substring(0, cut) + tag + html.substring(cut)
        } else {
            tag + html
        }
    }

    // ══════════════════════ 下载（三条来源，一个落点）══════════════════════
    //
    // 这里以前是「点下载，然后什么都没有」：落点写进了 App 私有区
    // (/Android/data/com.zpb.waframe/files/Download) —— Android 11+ 的文件管理器直接进不去；
    // 完成提示只靠 DownloadManager 的通知，而通知要 POST_NOTIFICATIONS 运行时授权，
    // 没授权就全程静默；blob:/data: 被直接 return 丢弃；异常还被空 catch 吞掉。
    // 四条原因叠起来 = 用户不知道下没下、下到哪了。现在统一：公共「下载」目录 + toast 报名字。

    /** 网络真实地址：交给系统 DownloadManager（它有自己的一套存储权限，能写公共目录） */
    private fun downloadRemote(url: String, userAgent: String?, contentDisposition: String?, mimeType: String?) {
        val name = resolveDownloadName(url, contentDisposition, mimeType)
        val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
        // 公共「下载」目录：文件管理器里一眼能看到。Q+ 由 DownloadManager 自己授权，
        // 不需要我们申请存储权限；更老的系统若写公共目录被拒，退回 App 自己的下载目录
        // ——但这必须**说出来**，否则又变成"下到哪了都不知道"。
        try {
            watchDownload(dm.enqueue(buildDownloadRequest(url, name, userAgent, mimeType, public = true)))
            nativeToast("开始下载 $name")
            return
        } catch (e: Exception) {
            android.util.Log.w("WAFrame", "public download failed, fallback to app dir", e)
        }
        try {
            watchDownload(dm.enqueue(buildDownloadRequest(url, name, userAgent, mimeType, public = false)))
            nativeToast("开始下载 $name（存到 App 内部的下载目录）")
        } catch (e: Exception) {
            nativeToast("下载失败：${e.message ?: "无法开始下载"}")
        }
    }

    private fun buildDownloadRequest(
        url: String,
        name: String,
        userAgent: String?,
        mimeType: String?,
        public: Boolean
    ): DownloadManager.Request = DownloadManager.Request(Uri.parse(url)).apply {
        mimeType?.takeIf { it.isNotBlank() }?.let { setMimeType(it) }
        userAgent?.let { addRequestHeader("User-Agent", it) }
        setTitle(name)
        setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
        if (public) {
            setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        } else {
            setDestinationInExternalFilesDir(this@TaskActivity, Environment.DIRECTORY_DOWNLOADS, name)
        }
    }

    /**
     * blob:/data: —— 网页在内存里现生成的字节。
     *
     * 原生侧拿不到 blob 的内容，只能回到**页面自己的上下文**里 fetch，转 base64 交给桥落盘。
     * 之所以两边都能覆盖：外部站点的 blob 也一样 fetch 得到（blob 与创建它的页面同源）。
     */
    private fun downloadInMemory(url: String, contentDisposition: String?, mimeType: String?) {
        val name = resolveDownloadName(url, contentDisposition, mimeType)
        val js = buildString {
            append("(function(){")
            append("var n=").append(org.json.JSONObject.quote(name)).append(';')
            append("var m=").append(org.json.JSONObject.quote(mimeType ?: "")).append(';')
            append("var u=").append(org.json.JSONObject.quote(url)).append(';')
            append("function say(t){try{__waframeNative.toast(t)}catch(e){}}")
            append("fetch(u).then(function(r){return r.arrayBuffer()})")
            append(".then(function(b){")
            append("var a=new Uint8Array(b);")
            // base64 走分块拼接：一次性 String.fromCharCode.apply 大数组会爆栈
            append("if(a.length>64*1024*1024){say('文件太大（>64MB），请在电脑上处理');return}")
            append("var s='',C=0x8000;for(var i=0;i<a.length;i+=C){s+=String.fromCharCode.apply(null,a.subarray(i,i+C))}")
            append("__waframeNative.download(n,m,btoa(s))")
            append("}).catch(function(e){say('下载失败：'+((e&&e.message)||e))})")
            append("})()")
        }
        webView.evaluateJavascript(js, null)
    }

    /**
     * 卡片虚拟域名下的文件：这是 Documents/webapps 里的本地文件，不是网络资源。
     *
     * 以前这里直接把 https://<hex>.waframe.local/… 丢给 DownloadManager，必然解析失败、
     * 用户也看不到任何提示。现在直接从磁盘读，走同一套公共 Downloads 落点。
     */
    private fun downloadLocal(url: String, contentDisposition: String?, mimeType: String?) {
        val uri = Uri.parse(url)
        val app = uri.host?.let { appFromHost(it) }
        if (app == null) {
            nativeToast("下载失败：认不出这张卡片的网址")
            return
        }
        val rel = uri.path?.trimStart('/')?.ifBlank { null } ?: "index.html"
        val name = resolveDownloadName(url, contentDisposition, mimeType)
        try {
            val webapps = webappsRoot(this).canonicalFile
            val entry = File(webapps, app).canonicalFile
            val base = if (entry.isDirectory) entry else entry.parentFile
                ?: throw IllegalStateException("找不到应用目录")
            val target = File(base, rel).canonicalFile
            if (!target.path.startsWith(base.path)) throw IllegalStateException("路径不合法")
            val file = if (target.isDirectory) File(target, "index.html") else target
            if (!file.isFile) throw IllegalStateException("文件已不存在")
            val safeName = WebAppBridge.saveToDownloads(this, name, mimeFor(file.name), file.readBytes())
            nativeToast("已保存 $safeName 到「下载」")
        } catch (e: Exception) {
            nativeToast("下载失败：${e.message ?: "读不到文件"}")
        }
    }

    /**
     * 下载名推断：Content-Disposition 的 filename > URL 末段（像文件名才用）> 按 MIME 猜扩展名。
     * blob:/data: 的 URL 末段是一串 uuid，直接用会得到 "9f3a-…-b2" 这种名字，所以要跳过。
     */
    private fun resolveDownloadName(url: String, contentDisposition: String?, mimeType: String?): String {
        contentDisposition
            ?.let { Regex("filename\\*?=[\"']?(?:[^\"';]*'[^\"']*'[^\"']*'?)?([^\";']+)[\"']?").find(it) }
            ?.groupValues?.getOrNull(1)
            ?.let { raw ->
                val decoded = try {
                    java.net.URLDecoder.decode(raw.trim(), "UTF-8")
                } catch (e: Exception) {
                    raw.trim()
                }
                if (decoded.isNotBlank()) return decoded.replace(Regex("[/\\\\:*?\"<>|]"), "_")
            }
        // 只有真实地址的末段才有意义：blob:/data: 的末段是 uuid 或整坨 base64（还带点），
        // 直接拿来当文件名会得到「9f3a-…-b2」或几百字符的乱码
        val scheme = runCatching { Uri.parse(url).scheme }.getOrNull()?.lowercase()
        val usableTail = scheme != null && scheme != "blob" && scheme != "data"
        val tail = if (usableTail) runCatching { Uri.parse(url).lastPathSegment }.getOrNull() else null
        if (tail != null && tail.contains('.') && tail.length <= 120) {
            return tail.substringBefore('?').replace(Regex("[/\\\\:*?\"<>|]"), "_")
        }
        val ext = when (mimeType?.substringBefore(';')?.trim()?.lowercase()) {
            "text/html" -> "html"
            "text/plain" -> "txt"
            "text/csv" -> "csv"
            "application/json" -> "json"
            "application/pdf" -> "pdf"
            "image/png" -> "png"
            "image/jpeg" -> "jpg"
            "image/gif" -> "gif"
            "image/webp" -> "webp"
            "image/svg+xml" -> "svg"
            "application/javascript", "text/javascript" -> "js"
            "text/css" -> "css"
            "application/zip" -> "zip"
            else -> "bin"
        }
        return "下载_" + System.currentTimeMillis() + "." + ext
    }

    /** 记住这次下载 id，完成时 toast（不依赖通知权限，ROM 关掉通知也照样知道结果） */
    private fun watchDownload(id: Long) {
        pendingDownloads.add(id)
        if (downloadReceiver != null) return
        val rx = object : android.content.BroadcastReceiver() {
            override fun onReceive(ctx: Context, intent: Intent) {
                val done = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L)
                if (!pendingDownloads.remove(done)) return
                val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                try {
                    dm.query(DownloadManager.Query().setFilterById(done))?.use { c ->
                        if (!c.moveToFirst()) return
                        val title = c.getString(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TITLE)) ?: "文件"
                        val ok = c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS)) ==
                            DownloadManager.STATUS_SUCCESSFUL
                        nativeToast(if (ok) "已保存 $title 到「下载」" else "下载失败：$title")
                    }
                } catch (e: Exception) {
                    // 查询失败不该再抛到系统广播里
                }
            }
        }
        try {
            // HarmonyOS 回移植了 Android 14 的强制要求：不论 SDK_INT 多少都必须显式指定
            registerReceiver(rx, android.content.IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE), Context.RECEIVER_EXPORTED)
            downloadReceiver = rx
        } catch (e: Exception) {
            // 注册不上就只剩开始那份 toast，不影响下载本身
        }
    }

    private fun nativeToast(message: String) {
        runOnUiThread {
            try {
                android.widget.Toast.makeText(this, message, android.widget.Toast.LENGTH_SHORT).show()
            } catch (e: Exception) {
                // 窗口已销毁时 toast 会失败，忽略
            }
        }
    }

    private fun mimeFor(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
        "html", "htm" -> "text/html"
        "css" -> "text/css"
        "js", "mjs" -> "application/javascript"
        "json" -> "application/json"
        "svg" -> "image/svg+xml"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "gif" -> "image/gif"
        "webp" -> "image/webp"
        "ico" -> "image/x-icon"
        "woff" -> "font/woff"
        "woff2" -> "font/woff2"
        "ttf" -> "font/ttf"
        "otf" -> "font/otf"
        "wasm" -> "application/wasm"
        "txt", "md" -> "text/plain"
        "csv" -> "text/csv"
        "xml" -> "application/xml"
        "map" -> "application/json"
        else -> "application/octet-stream"
    }

    private fun charsetFor(mime: String): String? =
        if (mime.startsWith("text/") || mime == "application/javascript" || mime == "application/json" || mime == "image/svg+xml")
            "utf-8" else null
}
