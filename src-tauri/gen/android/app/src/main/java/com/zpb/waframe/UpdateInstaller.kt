package com.zpb.waframe

import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * 端侧自动更新：检查 GitHub Release → 下载 APK → 调起系统安装器。
 *
 * 不走 Tauri 官方 updater 插件（不支持 Android），自研轻量方案。
 * 前端通过 __wfUpdateHost 调用。
 *
 * 大陆可用性：github.com 直连时通时断，release 资产域名
 * objects.githubusercontent.com 基本不可达 —— 所以清单（latest.json）
 * 走「GitHub 直连 + ghproxy 镜像前缀」多源依次尝试，APK 下载同样镜像回退。
 * GitHub 只当发布源，不当唯一分发源。
 *
 * 线程模型（重要）：checkUpdate 是 @JavascriptInterface，它跑在 **WebView 线程**上。
 * 上一版在这里同步做网络（8s 超时），正是「打开应用卡一下」的根因 ——
 * JavascriptInterface 的返回值必须同步给 JS，于是网络一慢整个 WebView 就冻住。
 * 现在立即返回，网络放后台线程，结果经 evaluateJavascript 回调给 JS。
 */
open class UpdateInstaller(
    private val context: Context,
    /** 回传结果用的 WebView（MainActivity 挂桥时传入；未就绪为 null，静默跳过） */
    private val webView: WebView?,
) {

    @JavascriptInterface
    fun getLocalVersion(): String = JSONObject()
        .put("version_name", BuildConfig.VERSION_NAME)
        .put("version_code", BuildConfig.VERSION_CODE)
        .toString()

    /**
     * 启动/手动检查更新。立即返回（queued），结果经
     * window.__onWfUpdateResult(json) 送达 —— 前端注册该回调即可。
     */
    @JavascriptInterface
    fun checkUpdate(): String {
        val wv = webView
        if (wv == null) {
            return JSONObject().put("error", "webview not ready").toString()
        }
        Thread {
            val result = try {
                fetchManifest()
            } catch (t: Throwable) {
                Log.w(TAG, "checkUpdate failed", t)
                JSONObject().put("error", t.message ?: "unknown").toString()
            }
            postResult(wv, result)
        }.start()
        return JSONObject().put("queued", true).toString()
    }

    /** 把结果送回 JS。JSON 整体转义后拼进字符串字面量 */
    private fun postResult(wv: WebView, json: String) {
        wv.post {
            try {
                val escaped = json.replace("\\", "\\\\").replace("\"", "\\\"")
                wv.evaluateJavascript(
                    "(window.__onWfUpdateResult && window.__onWfUpdateResult('$escaped'))",
                    null,
                )
            } catch (t: Throwable) {
                Log.w(TAG, "postResult failed", t)
            }
        }
    }

    /** 多源取清单：任一成功即用；全挂抛最后一个异常 */
    private fun fetchManifest(): String {
        var lastErr: Throwable? = null
        for (base in MANIFEST_URLS) {
            try {
                val info = JSONObject(openJson(base))
                // 版本比较用**字符串判等**，不用 version_code 数值比较：
                // release.yml 的编号方案（1.0.2 → 1*10000+0*100+2 = 10002）与
                // build.gradle 的 versionCode（1000001）是两套账，数值比较必然失真
                // （实测：GitHub v1.0.2 / code 10002 < 本地 1000001，永远报"已是最新"）。
                // 认定 GitHub release 必然是最新的：版本字符串不等即有更新。
                val latestVer = info.optString("version", "").trim().removePrefix("v").removePrefix("V")
                val localVer = BuildConfig.VERSION_NAME.trim().removePrefix("v").removePrefix("V")
                val hasUpdate = latestVer.isNotBlank() && latestVer != localVer
                return JSONObject()
                    .put("has_update", hasUpdate)
                    .put("latest_version", info.optString("version", ""))
                    .put("latest_code", info.optInt("version_code", 0))
                    .put("local_version", localVer)
                    .put("local_code", BuildConfig.VERSION_CODE)
                    .put("apk_url", info.optString("apk_url", ""))
                    .toString()
            } catch (t: Throwable) {
                Log.i(TAG, "manifest miss: $base (${t.message})")
                lastErr = t
            }
        }
        throw lastErr ?: IllegalStateException("all manifest sources failed")
    }

    /**
     * 打开 URL 并**手动**跟随重定向（最多 5 跳）。
     * 为什么手动跟：HttpURLConnection 默认自动跟 302 到 objects.githubusercontent.com，
     * 那域名在大陆基本不可达 —— 自动跟等于卡到超时。手动跟至少每个源各自
     * 在自己的超时内失败，能快速轮到下一个镜像。
     */
    private fun openJson(url: String): String {
        var current = url
        repeat(5) {
            val conn = (URL(current).openConnection() as HttpURLConnection).apply {
                connectTimeout = CONNECT_TIMEOUT
                readTimeout = READ_TIMEOUT
                instanceFollowRedirects = false
                // GitHub 会拦空 UA（403），必须带
                setRequestProperty("User-Agent", UA)
                setRequestProperty("Accept", "application/json")
                // identity：别让中间层 gzip 我们没打算解的内容
                setRequestProperty("Accept-Encoding", "identity")
                connect()
            }
            when (conn.responseCode) {
                in 200..299 -> {
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    conn.disconnect()
                    return body
                }
                in 301..308 -> {
                    val loc = conn.getHeaderField("Location")
                    conn.disconnect()
                    if (loc.isNullOrBlank()) error("redirect without Location @ $current")
                    // 支持相对路径 Location
                    current = URL(URL(current), loc).toString()
                }
                else -> {
                    val code = conn.responseCode
                    conn.disconnect()
                    error("HTTP $code @ $current")
                }
            }
        }
        error("too many redirects: $url")
    }

    /**
     * 下载并安装。apk_url 原样优先；GitHub 直连时镜像前缀依次回退 ——
     * DownloadManager 自己跟重定向，镜像 URL 直连镜像域名即可。
     */
    @JavascriptInterface
    fun downloadAndInstall(apkUrl: String): String {
        return try {
            val urls = downloadCandidates(apkUrl)
            if (urls.isEmpty()) {
                return JSONObject().put("ok", false).put("error", "no apk url").toString()
            }
            val dm = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager

            // 队列状态：当前下标与 downloadId。接收器在主线程回调，
            // 失败就推进下标换下一个镜像，全部失败才放弃。
            val queue = object {
                var index = 0
                var downloadId = -1L
            }
            val receiver = object : android.content.BroadcastReceiver() {
                override fun onReceive(c: Context, intent: Intent) {
                    val id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L)
                    if (id != queue.downloadId) return
                    val dm = c.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                    val cursor = dm.query(DownloadManager.Query().setFilterById(id))
                    if (!cursor.moveToFirst()) {
                        cursor.close()
                        Log.e(TAG, "download cursor empty")
                        return
                    }
                    val status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
                    if (status == DownloadManager.STATUS_SUCCESSFUL) {
                        val uriStr = cursor.getString(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI))
                        cursor.close()
                        c.unregisterReceiver(this)
                        installApk(c, Uri.parse(uriStr))
                        return
                    }
                    val reason = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON))
                    cursor.close()
                    Log.w(TAG, "download failed status=$status reason=$reason, next mirror")
                    if (queue.index + 1 >= urls.size) {
                        c.unregisterReceiver(this)
                        Log.e(TAG, "all download mirrors failed")
                        return
                    }
                    queue.index = queue.index + 1
                    queue.downloadId = enqueue(c, dm, urls[queue.index])
                }
            }
            // Android 13+ 要求动态注册 receiver 必须显式声明导出标志；
            // ACTION_DOWNLOAD_COMPLETE 来自系统 DownloadManager，用 NOT_EXPORTED（安全且仍能收到）
            context.registerReceiver(
                receiver,
                android.content.IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE),
                Context.RECEIVER_NOT_EXPORTED,
            )
            queue.downloadId = enqueue(context, dm, urls[0])

            JSONObject().put("ok", true).put("download_id", queue.downloadId).toString()
        } catch (t: Throwable) {
            Log.e(TAG, "downloadAndInstall failed", t)
            JSONObject().put("ok", false).put("error", t.message ?: "unknown").toString()
        }
    }

    private fun enqueue(c: Context, dm: DownloadManager, url: String): Long {
        val request = DownloadManager.Request(Uri.parse(url)).apply {
            setTitle("WAFrame 更新")
            setDescription("正在下载 ${url.substringAfterLast('/')}")
            setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
            setDestinationInExternalFilesDir(c, Environment.DIRECTORY_DOWNLOADS, "waframe-update.apk")
        }
        return dm.enqueue(request)
    }

    /** 原 URL 在前，GitHub 直连则镜像前缀依次追加 */
    private fun downloadCandidates(apkUrl: String): List<String> {
        val urls = mutableListOf(apkUrl)
        if (apkUrl.startsWith("https://github.com/")) {
            urls.addAll(MIRROR_PREFIXES.map { "$it$apkUrl" })
        }
        return urls
    }

    private fun installApk(context: Context, uri: Uri) {
        val apkFile = File(uri.path ?: return)
        val apkUri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(apkUri, "application/vnd.android.packagearchive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        // MIUI 等 ROM 可能需要引导用户开启"安装未知应用"权限
        try {
            context.startActivity(intent)
            // 通知前端：安装器已打开（应用随后被替换重启）
            webView?.let {
                postResult(it, JSONObject().put("event", "install_opened").toString())
            }
        } catch (t: Throwable) {
            Log.w(TAG, "install intent failed, may need MIUI permission", t)
            webView?.let {
                postResult(it, JSONObject().put("event", "install_failed").put("error", t.message).toString())
            }
        }
    }

    companion object {
        private const val TAG = "WAF"
        private const val UA = "WAFrame-Updater/1.0 (Android)"
        private const val CONNECT_TIMEOUT = 8000
        private const val READ_TIMEOUT = 8000

        /** 清单地址：GitHub 直连在前（能直连就最快），镜像依次回退 */
        private val MANIFEST_URLS = listOf(
            "https://github.com/zpb911km/WAFrame/releases/latest/download/latest.json",
            "https://ghfast.top/https://github.com/zpb911km/WAFrame/releases/latest/download/latest.json",
            "https://gh-proxy.com/https://github.com/zpb911km/WAFrame/releases/latest/download/latest.json",
            "https://ghproxy.net/https://github.com/zpb911km/WAFrame/releases/latest/download/latest.json",
        )

        /** ghproxy 类镜像前缀：apk_url 是 github.com 时拼出来做下载回退 */
        private val MIRROR_PREFIXES = listOf(
            "https://ghfast.top/",
            "https://gh-proxy.com/",
            "https://ghproxy.net/",
        )
    }
}