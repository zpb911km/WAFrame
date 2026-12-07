package com.zpb.waframe

import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : TauriActivity() {

  companion object {
    // 与 TaskActivity.REQ_IMAGE_PICK 同值：requestCode 只是透传的 int，两个 Activity 各认各的
    private const val REQ_IMAGE_PICK = 0x7A22
    /** 图片选择器返回后 resolve 的 invoke 引用（静态持有：ROM 销毁重建 Activity 后仍可处理） */
    @Volatile
    var pendingImageInvoke: app.tauri.plugin.Invoke? = null
  }

  /**
   * 前端报告"现在还有没有界面层可以退"（见 src/lib/back.ts）。
   *
   * 这是返回键的**唯一依据** —— 不再问 WebView.canGoBack()。原因见 installBackNavigation 的注释：
   * WebView 历史和 SPA 的界面状态是两套账，切后台回来历史可能已经没了。
   * volatile：JS 通过 @JavascriptInterface 在 WebView 线程写，返回键在 UI 线程读。
   */
  @Volatile private var jsCanGoBack = false

  /** 已经挂过 JS 桥的那个 WebView 实例（WebView 被重建时要重新挂，见 ensureBackHost） */
  private var hostWebView: android.webkit.WebView? = null

  /** 是否已经开始退出：防止一次返回被重复处理成一串 finish */
  private val exiting = AtomicBoolean(false)

  /** 我们自己那条返回回调（leaveApp 里要临时关掉它，否则 onBackPressed 会递归回来） */
  private var backCallback: OnBackPressedCallback? = null

  /** 更新桥引用：通知权限结果要回传给它（Android 13+ 下载进度通知需要） */
  private var updateBridge: UpdateBridge? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    Log.i("WAF", "MainActivity onCreate")
    super.onCreate(savedInstanceState)
    installBackNavigation()
  }

  /**
   * 图片选择器（「固定到桌面」/「相册图标」的选图）结果处理。
   *
   * 为什么在 MainActivity 而不是 TaskActivity：
   *   TaskPlugin 注册在 MainActivity 上，pickImage 拿到的就是 MainActivity，
   *   旧实现却把 invoke 塞进 `(activity as? TaskActivity)?.pendingImageInvoke` ——
   *   cast 恒为 null，invoke 无人 resolve，前端 await invoke("pick_image") 永久挂起，
   *   表现为「从相册选图后应用卡死，只能杀后台」。结果处理必须跟启动者同一个 Activity。
   */
  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode != REQ_IMAGE_PICK) return
    val inv = pendingImageInvoke ?: run {
      Log.w("WAF", "image pick result with no pending invoke")
      return
    }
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
          val b64 = android.util.Base64.encodeToString(png.toByteArray(), android.util.Base64.NO_WRAP)
          out.put("dataUrl", "data:image/png;base64,$b64")
        } else {
          out.put("dataUrl", "")
        }
      } ?: out.put("dataUrl", "")
      inv.resolve(out)
    } catch (e: Exception) {
      inv.reject(e.message ?: "image pick failed")
    }
  }

  /** Android 13+ 通知权限申请结果：回传给更新桥决定是否显示进度通知 */
  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray,
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    if (requestCode == UpdateInstaller.REQ_POST_NOTIFICATIONS) {
      val granted = grantResults.firstOrNull() == android.content.pm.PackageManager.PERMISSION_GRANTED
      Log.i("WAF", "post notifications permission: $granted")
      updateBridge?.onPermissionResult(granted)
    }
  }

  override fun onResume() {
    super.onResume()
    // 本机 ROM 切后台会销毁 Activity（见 onDestroy），回来时是**新实例**，
    // 上面那个布尔值已经归零，而网页和它的界面状态还在。所以每次回前台都向前端重新对齐一次，
    // 否则"刚启动时返回有用、切后台回来返回就退出应用"。
    val wv = WryActivity.sWebView
    if (wv == null) {
      jsCanGoBack = false
      return
    }
    wv.post {
      try {
        wv.evaluateJavascript("window.__wfSyncBack ? window.__wfSyncBack() : false") { result ->
          val before = jsCanGoBack
          // __wfSyncBack 内部已经调过 setAvailable，这里只是兜底（JS 还没加载完时结果为 null）
          if (result == "true") jsCanGoBack = true else if (result == "false") jsCanGoBack = false
          if (before != jsCanGoBack) Log.i("WAF", "back: resume $before -> $jsCanGoBack")
        }
      } catch (t: Throwable) {
        Log.w("WAF", "back: resume sync failed", t)
      }
    }

    // 更新补查：切回前台时查一次（红点随时保持最新；JS 定时器在挂起期间不可靠）
    wv.post {
      try {
        wv.evaluateJavascript("window.__wfPollUpdateNow ? window.__wfPollUpdateNow() : null", null)
      } catch (t: Throwable) {
        Log.w("WAF", "update poll on resume failed", t)
      }
    }
  }

  /**
   * 返回键 / 返回手势的**唯一**处理者。
   *
   * 为什么不再用 canGoBack()/goBack()：上一版就是这么写的，真机上两个必然出问题的地方
   *   ① WebView 历史是原生状态，和 SPA 界面状态是两套账。切后台回来（本机 ROM 会销毁
   *      Activity，WebView 可能被重建/历史丢失）canGoBack() 变成 false，而编辑器明明还开着
   *      —— 按返回直接退出应用。
   *   ② studio 内部"编辑器→列表"这一层当初要靠"抵消一次 popstate 再 pushState 回去"实现，
   *      和用户手速赛跑，连点就多退一层（用户反馈：从编辑文件页返回两次应用就退了，
   *      中间少了一次"回主列表"）。
   *
   * 现在前端把每一层显式登记在 lib/back.ts 的栈里，任何变化都同步给 setAvailable()；
   * 原生只做一件事：有东西可退就调 window.__wfBack()，没有就退出。
   * 这样历史在不在、WebView 是不是换了个实例，都不影响判断。
   *
   * 唯一处理者：TauriActivity.handleBackNavigation 是 false，WryActivity 不会注册
   * 它自己那条（那正是"编辑页按返回直接退出应用"的历史原因）。
   * onBackPressedDispatcher 会按系统版本选择 OnBackPressedCallback / OnBackInvokedCallback，
   * 所以 Android 16(targetSdk 36) 的预测性返回手势也走这条。
   */
  private fun installBackNavigation() {
    val callback = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() = routeBack()
    }
    // leaveApp() 里要临时关掉它，否则 onBackPressed() 会派发回自己 —— 必须存住引用
    backCallback = callback
    // 两参数版本（这个 activity 版本没有带 priority 的三参数重载）。
    // 不担心被抢：TauriActivity.handleBackNavigation 是 false，WryActivity 根本不注册自己的回调。
    onBackPressedDispatcher.addCallback(this, callback)
  }

  /**
   * 返回键的真实决策：**无条件先问前端**。
   *
   * 为什么不先看 jsCanGoBack 那个布尔值再决定：
   *   它是"缓存"，而缓存会过期。Activity 被系统回收重建后它归零，而界面状态（studio 还开着）
   *   在 WebView 里活着 —— 以它为条件就会在"切后台再切回来"后按返回直接退出应用。
   *   所以它降级成纯日志（观察用），判断只认 window.__wfBack() 的同步回答。
   *
   * 代价是一次 evaluateJavascript 往返（毫秒级，无感）；换来的是**永远不会因为缓存过期而误退**。
   * 400ms 超时兜底：WebView 已死/页面未加载时 evaluateJavascript 可能永不回调，
   * 不能让返回键变成哑键 —— 超时就当"没东西可退"，正常退出。
   */
  private fun routeBack() {
    val wv = WryActivity.sWebView
    if (wv == null) {
      leaveApp()
      return
    }
    ensureBackHost(wv)
    // 两个回调都在 UI 线程，用普通 var 即可（evaluateJavascript 的回调也回主线程）
    var answered = false
    wv.postDelayed({
      if (!answered) {
        answered = true
        Log.w("WAF", "back: no answer from js in 400ms, exiting")
        leaveApp()
      }
    }, 400)
    wv.post {
      try {
        wv.evaluateJavascript(
          "(function(){try{return window.__wfBack?window.__wfBack():false}catch(e){return false}})()"
        ) { result ->
          if (answered) return@evaluateJavascript
          answered = true
          Log.i("WAF", "back: js answered $result")
          if (result == "false" || result == "null") leaveApp()
        }
      } catch (t: Throwable) {
        if (!answered) {
          answered = true
          Log.w("WAF", "back: __wfBack failed", t)
          leaveApp()
        }
      }
    }
  }

  /**
   * 把 JS 桥装到 WebView 上（幂等，按 WebView 实例判断）。
   *
   * 上一版漏了这一步：BackHost 类写好了却从没 addJavascriptInterface 过，
   * 于是前端 syncBackState() 每次调 __wfBackHost.setAvailable() 都是空操作 ——
   * 布尔值恒 false，按返回直接退出应用。这个坑静默（不报错、不崩），只能靠这行注释防复发。
   *
   * 装完立刻让前端重放一次当前状态：注册可能发生在界面层已经打开之后（WebView 异步创建）。
   */
  private fun ensureBackHost(wv: android.webkit.WebView) {
    if (hostWebView === wv) return
    wv.addJavascriptInterface(BackHost(), "__wfBackHost")
    // 更新桥要拿 WebView 引用：checkUpdate 在后台线程跑，结果经它 evaluateJavascript 回传
    val bridge = UpdateBridge(wv)
    updateBridge = bridge
    wv.addJavascriptInterface(bridge, "__wfUpdateHost")
    hostWebView = wv
    Log.i("WAF", "back: __wfBackHost attached")
    wv.post {
      try {
        wv.evaluateJavascript("window.__wfSyncBack ? window.__wfSyncBack() : false") { result ->
          Log.i("WAF", "back: initial sync after attach = $result")
        }
      } catch (t: Throwable) {
        Log.w("WAF", "back: initial sync failed", t)
      }
    }
  }

  /**
   * 退出应用：临时关掉自己再转交系统（直接调 finish() 会和预测性返回手势的动画打架）。
   * 关掉自己是必须的 —— 否则 onBackPressed() 又会派发回本回调，无限递归。
   */
  private fun leaveApp() {
    if (!exiting.compareAndSet(false, true)) return
    Log.i("WAF", "back: leave app")
    val cb = backCallback
    cb?.isEnabled = false
    try {
      onBackPressedDispatcher.onBackPressed()
    } finally {
      cb?.isEnabled = true
      exiting.set(false)
    }
  }

  // ---------------------------------------------------------------- 返回键桥

  /** 前端调用：`__wfBackHost.setAvailable(true/false)` */
  private inner class BackHost {
    @JavascriptInterface
    fun setAvailable(available: Boolean) {
      jsCanGoBack = available
      Log.i("WAF", "back: available=$available")
    }
  }

  /** 前端调用：`__wfUpdateHost.checkUpdate()` / `downloadAndInstall(url)` / `getLocalVersion()` */
  private inner class UpdateBridge(wv: WebView) : UpdateInstaller(this@MainActivity, wv) {}

  /**
   * 本机 ROM 在 App 切到后台的瞬间会把 Activity 以 always-finish 销毁（实测对所有 app 都这样）。
   * 而 Tauri 的 WryActivity.onDestroy 会结束 Rust 事件循环并 std::process::exit(0) —— 整个进程
   * （含 Recents 里的任务卡片）一起消失，用户看到的就是"点卡片 -> 启动器闪退"。
   *
   * 这里刻意不调用 super.onDestroy()（它里面的 native destroy()/onActivityDestroy() 就是退出开关），
   * 只用反射把 Activity 的 mCalled 置 true，绕过 ActivityThread 的 SuperNotCalledException 检查，
   * 让 Rust 运行时与进程继续存活。
   */
  override fun onDestroy() {
    Log.i("WAF", "onDestroy: keep rust runtime alive (skip super)")
    try {
      val f = android.app.Activity::class.java.getDeclaredField("mCalled")
      f.isAccessible = true
      f.setBoolean(this, true)
    } catch (t: Throwable) {
      Log.w("WAF", "mCalled patch failed", t)
    }
  }

  // ---------------------------------------------------------------- 深浅色

  /**
   * WebView 就绪的确切时机。Rust 侧创建 WebView 后会调 WryActivity.setWebView()，
   * 而 setWebView() 的末尾会回调这里 —— 此时 WryActivity.sWebView 已经赋值，
   * 是下发主题最可靠的时机（onPostResume 常常早于 WebView 创建，实测会 skip）。
   */
  override fun onWebViewCreate(webView: android.webkit.WebView) {
    super.onWebViewCreate(webView)
    Log.i("WAF", "onWebViewCreate: sync theme")
    // 返回键桥必须在这里装：这是 WebView 实例可用的最早时机。
    // 装在 onCreate 里不行 —— 那时 Rust 还没创建 WebView，sWebView 是 null。
    ensureBackHost(webView)
    syncTheme("webViewCreate")
  }

  override fun onPostResume() {
    super.onPostResume()
    syncTheme("postResume")
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    syncTheme("configChanged")
  }

  private fun isSystemDark(): Boolean =
    (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
      Configuration.UI_MODE_NIGHT_YES

  /**
   * 把系统深浅色下发给 WebView。
   *
   * 为什么不直接靠 CSS 的 prefers-color-scheme：真机实测该媒体查询**不跟随** uiMode
   * （Configuration 已是 night，媒体查询仍返回 false），页面会永远停在浅色。
   * 所以以 Configuration.uiMode 为权威，注入 data-theme；同时写 localStorage，
   * 让页面下次加载在首帧前就恢复正确配色（见 index.html 的引导脚本）。
   */
  private var themeRetries = 0

  private fun syncTheme(from: String) {
    val wv = WryActivity.sWebView
    if (wv == null) {
      // WebView 由 Rust 侧异步创建，onPostResume 常常早于它就绪；有限次重试即可
      if (themeRetries < 40) {
        themeRetries++
        window.decorView.postDelayed({ syncTheme("$from/retry$themeRetries") }, 250)
      } else {
        Log.w("WAF", "theme sync gave up ($from): webview never became ready")
      }
      return
    }
    themeRetries = 0
    val theme = if (isSystemDark()) "dark" else "light"
    val js =
      """
      (function () {
        var t = '$theme';
        document.documentElement.setAttribute('data-theme', t);
        try { localStorage.setItem('wf-theme', t); } catch (e) {}
        if (window.__wfSetTheme) { try { window.__wfSetTheme(t); } catch (e) {} }
        var mq = (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'mq-dark' : 'mq-light';
        return t + '|' + mq + '|' + document.documentElement.getAttribute('data-theme');
      })()
      """.trimIndent()

    // 0ms 命中正常路径；Activity 重建/页面仍在加载时 document 可能还没就绪，补两次
    for (delay in longArrayOf(0L, 350L, 1200L)) {
      wv.postDelayed(
        {
          try {
            wv.evaluateJavascript(js) { result -> Log.i("WAF", "theme=$theme from=$from js=$result") }
          } catch (t: Throwable) {
            Log.w("WAF", "theme sync failed ($from)", t)
          }
        },
        delay
      )
    }
  }
}
