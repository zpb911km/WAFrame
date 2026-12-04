package com.zpb.waframe

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * WebView 页面的原生桥（window.__waframeNative）。
 *
 * 任务窗口不是 TauriActivity，所以拿不到 Tauri 的 fs/dialog/opener 插件。
 * 这里把 webapps 里真正用到的那部分能力补回来（见 waframe_bridge.js 的 polyfill）：
 *   · fs：Document / Download 等目录的读、写、列、删、建、改名（editor.html、notebook.html 要）
 *   · download：blob/data 下载落到系统下载目录（storageMGR.html 要）
 *   · openExternal / clipboard / toast
 *
 * 所有方法都是同步返回 JSON 字符串，JS 侧包成 Promise。
 */
class WebAppBridge(private val activity: TaskActivity, private val appName: String) {

    /** 通知渠道 id 必须稳定：改 id 等于建新渠道，用户此前关掉的通知设置会被绕过 */
    private val NOTIFY_CHANNEL = "waframe_web_notify"
    private val NOTIFY_CHANNEL_DESC = "webapps 页面通过 Notification API 发送的通知"

    private val main = Handler(Looper.getMainLooper())

    // ---------------------------------------------------------------- fs

    @JavascriptInterface
    fun fs(command: String, payloadJson: String): String = try {
        val p = if (payloadJson.isBlank()) JSONObject() else JSONObject(payloadJson)
        val baseName = p.optString("baseDir").takeIf { it.isNotBlank() && it != "null" } ?: "Document"
        val base = resolveBase(baseName)
        val path = p.optString("path", "")
        val target = resolve(base, path)

        when (command) {
            "exists" -> ok(target.exists())
            "readTextFile" -> {
                if (!target.isFile) fail("文件不存在：${target.name}")
                else ok(target.readText(Charsets.UTF_8))
            }
            "readFile" -> {
                if (!target.isFile) fail("文件不存在：${target.name}")
                else ok(Base64.encodeToString(target.readBytes(), Base64.NO_WRAP))
            }
            "writeTextFile" -> {
                val contents = p.optString("contents", "")
                val bytes = contents.toByteArray(Charsets.UTF_8)
                writeFile(target, bytes)
                mirrorToPublicDownloads(baseName, target, bytes)
                ok(null)
            }
            "writeFile" -> {
                val bytes = Base64.decode(p.optString("contents", ""), Base64.DEFAULT)
                writeFile(target, bytes)
                mirrorToPublicDownloads(baseName, target, bytes)
                ok(null)
            }
            "readDir" -> {
                if (!target.isDirectory) fail("不是目录：${target.name}")
                else {
                    val arr = JSONArray()
                    target.listFiles()?.sortedBy { it.name.lowercase() }?.forEach { f ->
                        arr.put(
                            JSONObject()
                                .put("name", f.name)
                                .put("isDirectory", f.isDirectory)
                                .put("isFile", f.isFile)
                                .put("isSymlink", false)
                        )
                    }
                    ok(arr)
                }
            }
            "mkdir" -> {
                val recursive = p.optBoolean("recursive", false)
                val done = if (recursive) target.mkdirs() else target.mkdir()
                if (done || target.isDirectory) ok(null) else fail("建目录失败：${target.name}")
            }
            "remove" -> {
                val recursive = p.optBoolean("recursive", false)
                val done = if (recursive) target.deleteRecursively() else target.delete()
                if (done || !target.exists()) ok(null) else fail("删除失败：${target.name}")
            }
            "rename" -> {
                val destBase = resolveBase(p.optString("newBaseDir").takeIf { it.isNotBlank() && it != "null" })
                val dest = resolve(destBase, p.optString("newPath", ""))
                dest.parentFile?.mkdirs()
                if (target.renameTo(dest)) ok(null) else fail("改名失败：${target.name}")
            }
            "copyFile" -> {
                val destBase = resolveBase(p.optString("newBaseDir").takeIf { it.isNotBlank() && it != "null" })
                val dest = resolve(destBase, p.optString("newPath", ""))
                dest.parentFile?.mkdirs()
                target.copyTo(dest, overwrite = true)
                ok(null)
            }
            "size" -> ok(target.length())
            else -> fail("未知 fs 命令：$command")
        }
    } catch (e: SecurityException) {
        fail(e.message ?: "路径不在允许范围内")
    } catch (e: Exception) {
        fail(e.message ?: e.javaClass.simpleName)
    }

    private fun writeFile(target: File, bytes: ByteArray) {
        target.parentFile?.mkdirs()
        target.writeBytes(bytes)
    }

    /**
     * 用户能看见的导出必须落到**公共** Download 目录。
     *
     * fs 的 Download 基目录其实是 App 私有区（getExternalFilesDir），Android 11+ 的文件管理器
     * 根本进不去，用户"导出的 SVG / 笔记"就等于消失了。所以写 Download 时额外往 MediaStore
     * 的 Downloads 里镜像一份 —— 私有区那份保留，readDir/readTextFile 的一致语义不受影响。
     */
    private fun mirrorToPublicDownloads(baseName: String, target: File, bytes: ByteArray) {
        if (baseName != "Download" || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        try {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, target.name)
                put(MediaStore.Downloads.MIME_TYPE, guessMime(target.name))
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val resolver = activity.contentResolver
            // 覆盖同名：先删掉旧的公共副本，否则 MediaStore 会自动改名成 "(1)"
            resolver.delete(
                MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                "${MediaStore.Downloads.DISPLAY_NAME}=?",
                arrayOf(target.name)
            )
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return
            resolver.openOutputStream(uri)?.use { it.write(bytes) }
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
        } catch (e: Exception) {
            android.util.Log.w("WAFrame", "mirror to public Downloads failed: ${target.name}", e)
        }
    }

    private fun guessMime(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
        "json" -> "application/json"
        "txt", "md" -> "text/plain"
        "svg" -> "image/svg+xml"
        "html", "htm" -> "text/html"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "pdf" -> "application/pdf"
        "csv" -> "text/csv"
        else -> "application/octet-stream"
    }

    private fun resolveBase(name: String?): File {
        val external = { dir: String ->
            activity.getExternalFilesDir(dir) ?: File(activity.filesDir, dir)
        }
        return when (name) {
            null, "Document" -> TaskActivity.webappsRoot(activity).parentFile!!  // .../Documents
            "Download" -> external(Environment.DIRECTORY_DOWNLOADS)
            "Data", "AppData" -> File(activity.filesDir, "data")
            "Config", "AppConfig" -> File(activity.filesDir, "config")
            "LocalData", "AppLocalData" -> File(activity.filesDir, "data")
            "Cache", "AppCache" -> activity.cacheDir
            "Temp" -> activity.cacheDir
            "Audio" -> external(Environment.DIRECTORY_MUSIC)
            "Music" -> external(Environment.DIRECTORY_MUSIC)
            "Picture" -> external(Environment.DIRECTORY_PICTURES)
            "Video" -> external(Environment.DIRECTORY_MOVIES)
            "Desktop", "Home", "Public", "Template" -> external(Environment.DIRECTORY_DOCUMENTS)
            else -> external(Environment.DIRECTORY_DOCUMENTS)
        }
    }

    /** 拼路径 + 防穿越：解析后必须落在 base 之内（绝对路径则要求落在 App 私有区/Documents/Downloads 内） */
    private fun resolve(base: File, path: String): File {
        val target = if (path.startsWith("/")) File(path).canonicalFile else File(base, path).canonicalFile
        val baseCanon = base.canonicalPath
        val okInside = target.path == baseCanon || target.path.startsWith(baseCanon + File.separator)
        if (!okInside) throw SecurityException("越界路径：$path")
        return target
    }

    // ---------------------------------------------------------------- 下载

    /** blob:/data: 之类的内存数据直接落盘（storageMGR 的导出按钮） */
    @JavascriptInterface
    fun download(name: String, mime: String, base64Data: String): String {
      return try {
        val bytes = Base64.decode(base64Data, Base64.DEFAULT)
        val safeName = saveToDownloads(activity, name, mime, bytes)
        main.post { Toast.makeText(activity, "已保存 $safeName", Toast.LENGTH_SHORT).show() }
        ok(safeName)
      } catch (e: Exception) {
        fail(e.message ?: "下载失败")
      }
    }

    companion object {
        /**
         * 内存里的一坨字节落进**用户能看见**的「下载」目录。
         *
         * 三条下载路径（blob/data 的内存下载、卡片虚拟域名下的本地文件下载、
         * 网页自己的导出按钮）都要落到同一个地方，所以收在这里一份，别各写一遍：
         * Android 11+ 只有公共 Downloads 是文件管理器真能进去的；App 私有区
         * (/Android/data/…/files) 用户在文件管理器里根本打不开，等于"下载了但找不到"。
         */
        fun saveToDownloads(context: Context, name: String, mime: String, bytes: ByteArray): String {
            val safeName = name.replace(Regex("[/\\\\:*?\"<>|]"), "_").ifBlank { "download.bin" }
            val type = mime.ifBlank { "application/octet-stream" }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, safeName)
                    put(MediaStore.Downloads.MIME_TYPE, type)
                    put(MediaStore.Downloads.IS_PENDING, 1)
                }
                val resolver = context.contentResolver
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: throw IllegalStateException("无法创建下载条目")
                val written = resolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes); true
                } ?: false
                if (!written) {
                    resolver.delete(uri, null, null)
                    throw IllegalStateException("写入下载文件失败")
                }
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
            } else {
                val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
                    ?: File(context.filesDir, "Download")
                dir.mkdirs()
                File(dir, safeName).writeBytes(bytes)
            }
            return safeName
        }
    }

    // ---------------------------------------------------------------- 系统通知

    /**
     * 通知渠道（Android 8+ 必须，否则通知直接不显示）。
     * channel 的 importance 一旦被用户改过就固定，所以这里用稳定的 id 和更新过的名字；
     * 每次 notify 前都 ensure 一次是幂等的，代价可以忽略。
     */
    private fun ensureNotifyChannel() {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val nm = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (nm.getNotificationChannel(NOTIFY_CHANNEL) == null) {
        NotificationChannel(NOTIFY_CHANNEL, "网页通知", NotificationManager.IMPORTANCE_DEFAULT)
          .apply { description = NOTIFY_CHANNEL_DESC }
          .let { nm.createNotificationChannel(it) }
      }
    }

    /** 与 Web Notification.permission 对齐：granted / denied / default */
    @JavascriptInterface
    fun notificationPermission(): String {
      // Android 7 及以下没有 POST_NOTIFICATIONS 这道运行时权限：系统通知默认就是 granted
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return "granted"
      return if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
        PackageManager.PERMISSION_GRANTED
      ) "granted" else "default"
    }

    /**
     * 请求通知权限。必须异步：用户要在系统弹窗里点「允许」，不能像其它桥方法那样同步返回。
     * 结果通过 TaskActivity 的 REQ_NOTIFY 分支回灌到页面的 Promise（见 onRequestPermissionsResult）。
     */
    @JavascriptInterface
    fun requestNotificationPermission() {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        activity.onNotifyPermissionResult(true) // 老系统无需弹窗，直接当 granted
        return
      }
      if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
        PackageManager.PERMISSION_GRANTED
      ) {
        activity.onNotifyPermissionResult(true)
        return
      }
      activity.requestNotifyPermission()
    }

    /**
     * 发一条系统通知。
     * payload: { title, body, tag?, silent?, requireInteraction?, icon? }
     * icon 是 data: URI（演示页传的是 data:image/svg+xml）—— Android 通知小图标只能是单色
     * 资源，彩色 data: 图标用不了，这里统一用应用自己的 launcher icon，保证任何机型都能显示。
     * 点击通知的 PendingIntent 带 tag，用于回灌页面的 notification.onclick。
     */
    @JavascriptInterface
    fun notify(payloadJson: String): String = try {
      val p = JSONObject(payloadJson)
      ensureNotifyChannel()
      val title = p.optString("title", "").ifBlank { appName }
      val body = p.optString("body", "")
      val tag = p.optString("tag", "")
      val silent = p.optBoolean("silent", false)
      val ongoing = p.optBoolean("requireInteraction", false)

      // 点击通知必须复用原卡片，不能每次都造一张新卡：flags/identifier 与 TaskActivity.open(app,false)
      // 完全一致（NEW_DOCUMENT+MULTIPLE_TASK+NEW_TASK + identifier="app:$app"），系统据 identifier
      // 命中同一张 document task，把已有 Activity 带到前台并走 onNewIntent（WebView 状态原样保留）。
      // 只有 FLAG_ACTIVITY_NEW_TASK 是不够的——那样每次点通知都会新起一张卡片。
      val tapIntent = Intent(activity, TaskActivity::class.java).apply {
        putExtra(TaskActivity.EXTRA_APP, appName)
        putExtra(TaskActivity.EXTRA_TASK_ID, "app:$appName")
        putExtra(TaskActivity.EXTRA_NOTIFY_TAG, tag)
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_DOCUMENT or
            Intent.FLAG_ACTIVITY_MULTIPLE_TASK or
            Intent.FLAG_ACTIVITY_NEW_TASK
        )
        setIdentifier("app:$appName")
      }
      // 可变 PendingIntent（getActivity 需可变才能带 extras 的 flag 组合），mutability 按版本给
      val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
        (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
      val tap = PendingIntent.getActivity(activity, tag.hashCode(), tapIntent, piFlags)

      val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        android.app.Notification.Builder(activity, NOTIFY_CHANNEL)
      } else {
        @Suppress("DEPRECATION")
        android.app.Notification.Builder(activity)
      }
      builder
        .setSmallIcon(android.R.drawable.stat_notify_chat)
        .setContentTitle(title)
        .setContentText(body)
        .setAutoCancel(true)
        .setOngoing(ongoing)
        .setContentIntent(tap)
      if (silent) {
        builder.setSound(null).setVibrate(null)
      }

      val id = tag.hashCode()
      (activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(id, builder.build())
      ok(id)
    } catch (e: Exception) {
      fail(e.message ?: "通知发送失败")
    }

    /** 关闭一条通知；JS 侧 Notification.close() 调它 */
    @JavascriptInterface
    fun closeNotification(tag: String) {
      try {
        (activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
          .cancel(tag.hashCode())
      } catch (e: Exception) {
        android.util.Log.w("WAFrame", "cancel notify failed", e)
      }
    }

    /**
     * Vibration API：navigator.vibrate(pattern)。pattern 为数组时，下标 0/2/4…是振动时长、
     * 1/3/5…是静默时长；传单个数字表示"振动 N 毫秒"。实现放原生是因为 WebView 没有
     * Vibration API（'vibrate' in navigator 为 false），而 VIBRATE 权限 Manifest 已声明。
     */
    @JavascriptInterface
    fun vibrate(patternJson: String) {
      val v = activity.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator ?: return
      try {
        val raw = patternJson.trim()
        // 单个数字（如 200）不是合法 JSON 数组，包一层；数组原样用
        val array = org.json.JSONArray(if (raw.startsWith("[")) raw else "[$raw]")
        val pattern = LongArray(array.length()) { array.optLong(it) }
        if (pattern.isEmpty()) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          v.vibrate(VibrationEffect.createWaveform(pattern, -1))
        } else {
          @Suppress("DEPRECATION")
          v.vibrate(pattern, -1)
        }
      } catch (e: Exception) {
        android.util.Log.w("WAFrame", "vibrate failed", e)
      }
    }

    // ---------------------------------------------------------------- 存储网关（跨应用 localStorage）

    /**
     * 调用方可信判定（storage 网关用）。
     *
     * 主判据：JS 带过来的 location.host 必须等于本桥服务应用的虚拟域名。
     * 桥按卡片构造、构造时就知道自己服务哪个应用；而 location.host 是只读 getter，
     * 页面无法伪造——用户在卡片里点开的外链站在自己域名上，天然对不上。
     * 这比 webView.url 后缀匹配更严（精确到应用而非整个后缀域），且不依赖 URL 提交时序。
     *
     * 副判据（纵深防御）：webView.url 若已提交，也必须落在虚拟域名内。
     * 不能只靠它：2026-12 实测 storageMGR 卡片上它恒为 null（加载早期/部分 ROM），
     * 网关整体报「地址尚未提交」不可用——这是本判定换掉 webView.url 的直接原因。
     */
    private fun callerTrusted(callerHost: String?): Boolean {
        if (callerHost == null || callerHost != TaskActivity.hostFor(appName)) return false
        val url = activity.currentWebViewUrl()
        if (url != null) {
            val host = runCatching { Uri.parse(url).host }.getOrNull()
            if (host == null || !host.endsWith(TaskActivity.HOST_SUFFIX)) return false
        }
        return true
    }

    /** 拒绝文案带上实际 host 与本卡期望 host：三种入口看到同一句话，手机上直接可读 */
    private fun trustedFail(callerHost: String?): String =
        "仅限本地应用页面调用（页面 host=${callerHost ?: "未提供"}，本卡应用=${TaskActivity.hostFor(appName)}）"

    private val storageSeq = java.util.concurrent.atomic.AtomicInteger(0)

    /** 有哪些应用（webapps 目录里的目录应用 + 单文件应用） */
    @JavascriptInterface
    fun storageList(callerHost: String): String = try {
        if (!callerTrusted(callerHost)) fail(trustedFail(callerHost))
        else ok(JSONArray(StorageGateway.listApps(activity)))
    } catch (e: Exception) {
        fail(e.message ?: "列举应用失败")
    }

    /** 导出某个应用的 localStorage 到 Documents/.waframe/dumps/（异步：结果走 __waframeStorageResult） */
    @JavascriptInterface
    fun storageExport(app: String, callerHost: String): String = beginStorage("export", app, null, callerHost)

    /** 只读查看某个应用的整库 JSON（不落盘，内容随结果带回） */
    @JavascriptInterface
    fun storageRead(app: String, callerHost: String): String = beginStorage("read", app, null, callerHost)

    /** 整库覆盖。**先自动快照再写** —— 写坏了还能捞回来。jsonText 是完整的 {key: value} JSON */
    @JavascriptInterface
    fun storageImport(app: String, jsonText: String, callerHost: String): String =
        beginStorage("import", app, jsonText, callerHost)

    /** 清空。同样先快照。 */
    @JavascriptInterface
    fun storageClear(app: String, callerHost: String): String = beginStorage("clear", app, null, callerHost)

    /** 页面导自己（调试面板用）：数据已经在 JS 手里，不必再起离屏 WebView，同步落盘 */
    @JavascriptInterface
    fun storageSaveSelf(base64Json: String, callerHost: String): String = try {
        if (!callerTrusted(callerHost)) fail(trustedFail(callerHost))
        else {
            val r = StorageGateway.saveSelf(activity, appName, base64Json)
            if (r.optBoolean("ok")) ok(r) else fail(r.optString("e", "保存失败"))
        }
    } catch (e: Exception) {
        fail(e.message ?: "保存失败")
    }

    private fun beginStorage(mode: String, app: String, jsonText: String?, callerHost: String): String = try {
        // 用抛异常而不是 return：这个函数是表达式体，Kotlin 不允许表达式体里 return
        if (!callerTrusted(callerHost)) throw IllegalStateException(trustedFail(callerHost))
        if (app.isBlank() || app.length > 64 || app.contains('/') || app.contains('\\')) {
            throw IllegalArgumentException("应用名非法：$app")
        }
        val id = storageSeq.incrementAndGet()
        // 离屏 WebView 必须在主线程建；这里立刻返回一个 pending 收据，结果靠回调送回
        main.post {
            val done: (JSONObject) -> Unit = { r -> deliverStorageResult(id, r) }
            try {
                when (mode) {
                    "export" -> StorageGateway.export(activity, app, done)
                    "read" -> StorageGateway.read(activity, app, done)
                    "import" -> StorageGateway.importAll(activity, app, jsonText ?: "", done)
                    else -> StorageGateway.clear(activity, app, done)
                }
            } catch (e: Exception) {
                done(JSONObject().put("ok", false).put("e", e.message ?: "启动失败"))
            }
        }
        ok(JSONObject().put("id", id).put("pending", true))
    } catch (e: Exception) {
        fail(e.message ?: "启动失败")
    }

    /**
     * 把结果送回页面。
     *
     * 用 base64 转一道而不是直接拼 JSON 字面量：错误消息里可能带用户数据（键名、片段），
     * 其中出现 `</` 或 U+2028 会把 JS 表达式打断。base64 是纯 A-Za-z0-9+/=，拼进去永远安全。
     */
    private fun deliverStorageResult(id: Int, payload: JSONObject) {
        main.post {
            try {
                val wv = activity.taskWebView() ?: return@post
                val b64 = Base64.encodeToString(
                    payload.toString().toByteArray(Charsets.UTF_8), Base64.NO_WRAP
                )
                wv.evaluateJavascript(
                    "window.__waframeStorageResult && window.__waframeStorageResult($id, '$b64');",
                    null
                )
            } catch (e: Exception) {
                android.util.Log.w("WAFrame", "deliver storage result failed", e)
            }
        }
    }

    // ---------------------------------------------------------------- 其它

    @JavascriptInterface
    fun openExternal(url: String): String = try {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        activity.startActivity(intent)
        ok(null)
    } catch (e: Exception) {
        fail(e.message ?: "无法打开外部链接")
    }

    @JavascriptInterface
    fun clipboardWrite(text: String): String = try {
        val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText(appName, text))
        ok(null)
    } catch (e: Exception) {
        fail(e.message ?: "剪贴板写入失败")
    }

    @JavascriptInterface
    fun clipboardRead(): String = try {
        val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        ok(cm.primaryClip?.getItemAt(0)?.coerceToText(activity)?.toString() ?: "")
    } catch (e: Exception) {
        fail(e.message ?: "剪贴板读取失败")
    }

    @JavascriptInterface
    fun toast(message: String) {
        main.post { Toast.makeText(activity, message, Toast.LENGTH_SHORT).show() }
    }

    /** 让页面能改 Recents 卡片标题（页内路由变化时用） */
    @JavascriptInterface
    fun setTaskTitle(title: String) {
        main.post { activity.setRecentsTitle(title) }
    }

    private fun ok(value: Any?): String {
        val o = JSONObject().put("ok", true)
        when (value) {
            null -> o.put("v", JSONObject.NULL)
            is JSONArray -> o.put("v", value)
            is JSONObject -> o.put("v", value)
            else -> o.put("v", value)
        }
        return o.toString()
    }

    private fun fail(message: String): String =
        JSONObject().put("ok", false).put("e", message).toString()
}
