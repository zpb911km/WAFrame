package com.zpb.waframe

import android.app.Activity
import android.content.Context
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 跨应用 localStorage 网关。
 *
 * 为什么需要它：
 *   卡片按 `https://<hex(app)>.waframe.local/` 隔离 origin（architecture.md §3），
 *   于是每个应用的 localStorage 都是一座孤岛 —— 一个应用清了数据就永久没了，
 *   没有任何统一的备份/迁移入口。这个网关就是那个入口。
 *
 * 为什么不用「直接读 leveldb 文件」：
 *   `/data/data/<pkg>/app_webview/Local Storage/leveldb` 是 Chromium 的私有格式，
 *   WebView 活着时被锁、跨版本格式会变、写回极易损坏整库。宁可多花 200ms 起一个
 *   离屏 WebView，让 Chromium 自己把数据交出来。
 *
 * 做法：
 *   起一个 1×1 透明 WebView，加载该应用的虚拟域名下的**内置探针页**
 *   （`__waframe_probe.html`，由本类的 WebViewClient 直接返回，不读盘、不执行应用自己的脚本），
 *   探针页与目标应用同 origin ⇒ 它的 localStorage 就是目标应用的那一份。
 *   读：探针把整库 JSON 用 base64 交回；写：把 base64 喂回去，探针 clear + 逐条 setItem。
 *
 * 权限边界（不在这里挡，在 WebAppBridge.callerTrusted 挡）：
 *   只有虚拟域名页面能发起调用；用户点外链跳到的第三方站点一律拒绝。
 */
object StorageGateway {

    private const val TAG = "WAFrameStorage"
    const val PROBE_REL = "__waframe_probe.html"
    private const val TIMEOUT_MS = 20_000L

    // ---------------------------------------------------------------- 目录

    fun documentsDir(ctx: Context): File =
        ctx.getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS) ?: File(ctx.filesDir, "Documents")

    /** 手动导出的落点：用户点「导出」时生成的文件 */
    fun dumpsDir(ctx: Context) = File(documentsDir(ctx), ".waframe/dumps")

    /** 写入前自动快照的落点，跟 dumps 分开，免得用户以为快照是自己导的东西 */
    fun snapshotsDir(ctx: Context) = File(documentsDir(ctx), ".waframe/snapshots")

    fun stamp(): String = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())

    fun relPath(ctx: Context, f: File): String =
        f.absolutePath.removePrefix(documentsDir(ctx).absolutePath).trimStart('/')

    private fun safeName(app: String): String =
        app.replace(Regex("[\\\\/:*?\"<>|\\s]"), "_")

    // ---------------------------------------------------------------- 应用列表

    /**
     * webapps 目录里的应用名：子目录（目录应用）与 .html 单文件应用。
     * 与启动器列表同源（都是同一个目录），不需要额外维护一份清单。
     */
    fun listApps(ctx: Context): List<String> {
        val root = TaskActivity.webappsRoot(ctx)
        val out = ArrayList<String>()
        val files = root.listFiles() ?: return out
        for (f in files) {
            val name = f.name
            if (name.startsWith(".")) continue
            if (f.isDirectory) {
                out.add(name)
            } else if (name.endsWith(".html", ignoreCase = true)) {
                out.add(name.substring(0, name.length - 5))
            }
        }
        out.sort()
        return out
    }

    // ---------------------------------------------------------------- 对外动作

    /** 导出到 `.waframe/dumps/` */
    fun export(activity: Activity, app: String, done: (JSONObject) -> Unit) {
        ProbeRun(activity, app, "export", null, done).start()
    }

    /**
     * 只读查看：把整库 JSON 直接带回来，不落盘。
     * 落盘留给「导出」；这里要的是内容本身（面板要渲染键值，光有路径没用）。
     */
    fun read(activity: Activity, app: String, done: (JSONObject) -> Unit) {
        ProbeRun(activity, app, "read", null, done).start()
    }

    /** 先快照、再整库覆盖 */
    fun importAll(activity: Activity, app: String, jsonText: String, done: (JSONObject) -> Unit) {
        ProbeRun(activity, app, "import", jsonText, done).start()
    }

    /** 先快照、再清空 */
    fun clear(activity: Activity, app: String, done: (JSONObject) -> Unit) {
        ProbeRun(activity, app, "clear", null, done).start()
    }

    /** 页面自己导自己（调试面板）：数据已经在 JS 手里，不必再起 WebView */
    fun saveSelf(activity: Activity, app: String, base64Json: String): JSONObject = try {
        val text = String(Base64.decode(base64Json, Base64.NO_WRAP), Charsets.UTF_8)
        val f = writeDump(activity, app, text)
        JSONObject()
            .put("ok", true)
            .put("path", relPath(activity, f))
            .put("bytes", text.toByteArray(Charsets.UTF_8).size)
            .put("count", countKeys(text))
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("e", e.message ?: "保存失败")
    }

    private fun writeDump(ctx: Context, app: String, text: String): File {
        val dir = dumpsDir(ctx)
        dir.mkdirs()
        val f = File(dir, "${safeName(app)}-${stamp()}.json")
        f.writeText(text, Charsets.UTF_8)
        return f
    }

    private fun writeSnapshot(ctx: Context, app: String, reason: String, text: String): File {
        val dir = snapshotsDir(ctx)
        dir.mkdirs()
        val f = File(dir, "${safeName(app)}-before-$reason-${stamp()}.json")
        f.writeText(text, Charsets.UTF_8)
        return f
    }

    private fun countKeys(json: String): Int = try {
        JSONObject(json).length()
    } catch (e: Exception) {
        -1
    }

    // ---------------------------------------------------------------- 探针页

    /**
     * 探针页**只做三件事**：读全库、整库覆盖、清空。
     * 它刻意什么都不渲染、不引入任何外部资源 —— 起它的唯一目的是拿到那个 origin 的存储句柄。
     * 数据一律走 base64：localStorage 里什么字节都可能有，直接拼进 JS 字符串会被引号/换行打断。
     */
    private val PROBE_HTML = """
<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>waframe-storage-probe</title></head><body><script>
(function () {
  "use strict";
  // UTF-8 ⇄ base64：不用 unescape(encodeURIComponent(...))，那个遇到孤立代理项会直接抛
  // URIError，整库都导不出来。TextEncoder 会把不可编码的码点替换成 U+FFFD —— 有损但不中断。
  // 分块 fromCharCode 是为了避免逐字节字符串拼接在 MB 级数据上退化成 O(n²)。
  function b64(s) {
    var bytes = new TextEncoder().encode(s), out = "", CH = 8192;
    for (var i = 0; i < bytes.length; i += CH) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(out);
  }
  function unb64(s) {
    var bin = atob(s), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }
  function host() { return window.__wfProbeHost; }
  window.__wfProbe = {
    exportAll: function () {
      var o = {};
      try {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          o[k] = localStorage.getItem(k);
        }
      } catch (e) { host().error("读 localStorage 失败：" + e); return; }
      try { host().data(b64(JSON.stringify(o))); }
      catch (e) { host().error("序列化失败：" + e); }
    },
    applyImport: function (encoded) {
      try {
        var o = JSON.parse(unb64(encoded));
        localStorage.clear();
        for (var k in o) {
          if (Object.prototype.hasOwnProperty.call(o, k)) localStorage.setItem(k, String(o[k]));
        }
        host().done(localStorage.length);
      } catch (e) { host().error("写入失败：" + e); }
    },
    clearAll: function () {
      try { localStorage.clear(); host().done(0); }
      catch (e) { host().error("清空失败：" + e); }
    }
  };
})();
</script></body></html>
""".trimIndent()

    private fun probeResponse(): WebResourceResponse {
        val headers = mutableMapOf(
            "Cache-Control" to "no-store",
            "Content-Type" to "text/html; charset=utf-8"
        )
        return WebResourceResponse(
            "text/html", "utf-8", 200, "OK", headers,
            ByteArrayInputStream(PROBE_HTML.toByteArray(Charsets.UTF_8))
        )
    }

    // ---------------------------------------------------------------- 执行器

    /**
     * 一次探针会话。状态机只有三态，但共用同一份加载成本：
     *   export       → exportAll → 落 dumps → 结束
     *   import/clear → exportAll → 落 snapshots（**写前快照**）→ applyImport/clearAll → 结束
     * 快照与写入共用一次 WebView，省掉一次 300ms 装载。
     */
    private class ProbeRun(
        private val activity: Activity,
        private val app: String,
        private val mode: String,
        private val importText: String?,
        private val done: (JSONObject) -> Unit
    ) {
        private val main = Handler(Looper.getMainLooper())
        private var container: FrameLayout? = null
        private var webView: WebView? = null
        private var finished = false
        private val timeout = Runnable { fail("超时：目标应用的存储没有在 ${TIMEOUT_MS / 1000} 秒内响应") }

        fun start() {
            if (Looper.myLooper() != Looper.getMainLooper()) {
                main.post { start() }
                return
            }
            if (finished) return
            try {
                val host = TaskActivity.hostFor(app)
                val box = FrameLayout(activity)
                // 1×1 且全透明：必须真的挂到 window 上，否则部分 ROM 不会为它创建渲染进程，
                // JS 根本不跑（这是「未 attach 的 WebView 能不能用」的唯一可靠答案：别赌）
                box.alpha = 0f
                activity.addContentView(box, FrameLayout.LayoutParams(1, 1))
                container = box

                val wv = WebView(activity)
                webView = wv
                with(wv.settings) {
                    javaScriptEnabled = true
                    domStorageEnabled = true
                    allowFileAccess = false
                    allowContentAccess = false
                    cacheMode = WebSettings.LOAD_NO_CACHE
                    mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                }
                wv.addJavascriptInterface(ProbeHost(), "__wfProbeHost")
                wv.webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(
                        view: WebView,
                        request: WebResourceRequest
                    ): WebResourceResponse? {
                        val u = request.url ?: return null
                        if (u.host == host && u.path == "/$PROBE_REL") return probeResponse()
                        return null
                    }

                    override fun onPageFinished(view: WebView, url: String?) {
                        super.onPageFinished(view, url)
                        if (finished) return
                        if (url == null || !url.contains(PROBE_REL)) return
                        requestExport()
                    }
                }
                box.addView(wv, FrameLayout.LayoutParams(1, 1))
                wv.loadUrl("https://$host/$PROBE_REL")
                main.postDelayed(timeout, TIMEOUT_MS)
            } catch (e: Exception) {
                fail("启动探针失败：${e.message}")
            }
        }

        private fun requestExport() {
            try {
                webView?.evaluateJavascript("window.__wfProbe && __wfProbe.exportAll()", null)
            } catch (e: Exception) {
                fail("导出调用失败：${e.message}")
            }
        }

        // ---- 探针回调（跑在 WebView 的 JS 线程，必须 post 回主线程再碰 WebView）

        inner class ProbeHost {
            @JavascriptInterface
            fun data(base64Json: String) {
                main.post { onExported(base64Json) }
            }

            @JavascriptInterface
            fun done(count: Int) {
                main.post { onWritten(count) }
            }

            @JavascriptInterface
            fun error(message: String) {
                main.post { fail(message) }
            }
        }

        private fun onExported(base64Json: String) {
            if (finished) return
            val text = try {
                String(Base64.decode(base64Json, Base64.NO_WRAP), Charsets.UTF_8)
            } catch (e: Exception) {
                fail("解码失败：${e.message}"); return
            }

            if (mode == "export") {
                try {
                    val f = writeDump(activity, app, text)
                    succeed(
                        JSONObject()
                            .put("path", relPath(activity, f))
                            .put("count", countKeys(text))
                            .put("bytes", text.toByteArray(Charsets.UTF_8).size)
                    )
                } catch (e: Exception) {
                    fail("写文件失败：${e.message}")
                }
                return
            }

            if (mode == "read") {
                succeed(
                    JSONObject()
                        .put("json", text)
                        .put("count", countKeys(text))
                        .put("bytes", text.toByteArray(Charsets.UTF_8).size)
                )
                return
            }

            // import / clear：先落快照，再动数据。顺序不能反 —— 反了就没有「后悔药」了
            val snapshotPath = try {
                relPath(activity, writeSnapshot(activity, app, mode, text))
            } catch (e: Exception) {
                fail("快照写入失败，已取消（未改动任何数据）：${e.message}")
                return
            }

            if (mode == "clear") {
                snapshot = snapshotPath
                try {
                    webView?.evaluateJavascript("window.__wfProbe && __wfProbe.clearAll()", null)
                } catch (e: Exception) {
                    fail("清空调用失败：${e.message}")
                }
                return
            }

            val payload = importText ?: ""
            // 先把快照记下来，写失败时也要能告诉用户「快照在哪」
            snapshot = snapshotPath
            try {
                val b64 = Base64.encodeToString(payload.toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
                webView?.evaluateJavascript("window.__wfProbe && __wfProbe.applyImport('$b64')", null)
            } catch (e: Exception) {
                fail("写入调用失败：${e.message}")
            }
        }

        private var snapshot: String? = null

        private fun onWritten(count: Int) {
            if (finished) return
            succeed(
                JSONObject()
                    .put("count", count)
                    .put("snapshot", snapshot ?: JSONObject.NULL)
            )
        }

        private fun succeed(extra: JSONObject) {
            if (finished) return
            finished = true
            extra.put("ok", true).put("app", app).put("mode", mode)
            cleanup()
            done(extra)
        }

        private fun fail(message: String) {
            if (finished) return
            finished = true
            Log.w(TAG, "[$app/$mode] $message")
            cleanup()
            done(JSONObject().put("ok", false).put("app", app).put("mode", mode).put("e", message))
        }

        private fun cleanup() {
            try { main.removeCallbacks(timeout) } catch (e: Exception) {}
            try {
                container?.let {
                    it.removeAllViews()
                    (it.parent as? android.view.ViewGroup)?.removeView(it)
                }
            } catch (e: Exception) {
                Log.w(TAG, "remove probe container failed", e)
            }
            try { webView?.destroy() } catch (e: Exception) {}
            container = null
            webView = null
        }
    }
}
