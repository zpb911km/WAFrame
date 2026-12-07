package com.zpb.waframe

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * 端侧自动更新：检查 GitHub Release → 后台下载 APK（通知栏进度）→ 调起系统安装器。
 *
 * 不走 Tauri 官方 updater 插件（不支持 Android），自研轻量方案。
 * 前端通过 __wfUpdateHost 调用。
 *
 * 下载不依赖页面：后台线程下载 + NotificationCompat 进度通知（Android 13+ 运行时
 * 申请 POST_NOTIFICATIONS），完成自动调系统安装器 —— 下载中可以离开「关于」页。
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
     * 下载并安装（关于页调用）。**后台线程下载 + 通知栏进度**，完成自动调系统安装器 ——
     * 全程不依赖 WebView/页面生命周期：下载中可以随便离开关于页。
     * 返回 ok=false 时带 error，供页面提示重试。
     */
    @JavascriptInterface
    fun downloadAndInstall(apkUrl: String): String {
        return try {
            val urls = downloadCandidates(apkUrl)
            if (urls.isEmpty()) {
                return JSONObject().put("ok", false).put("error", "no apk url").toString()
            }
            // Android 13+ 通知需运行时权限：先申请，授权后再开始下载（进度通知）
            if (Build.VERSION.SDK_INT >= 33 && !NotificationManagerCompat.from(context).areNotificationsEnabled()) {
                permissionCallback = { granted -> beginDownload(urls, notify = granted) }
                requestPostNotifications()
                return JSONObject().put("ok", true).put("pending_permission", true).toString()
            }
            beginDownload(urls, notify = NotificationManagerCompat.from(context).areNotificationsEnabled())
            JSONObject().put("ok", true).toString()
        } catch (t: Throwable) {
            Log.e(TAG, "downloadAndInstall failed", t)
            JSONObject().put("ok", false).put("error", t.message ?: "unknown").toString()
        }
    }

    /** 通知权限申请结果（MainActivity.onRequestPermissionsResult 回传） */
    fun onPermissionResult(granted: Boolean) {
        val cb = permissionCallback
        permissionCallback = null
        cb?.invoke(granted)
    }

    private fun requestPostNotifications() {
        val act = context as? android.app.Activity
        if (act == null) {
            permissionCallback?.invoke(false)
            permissionCallback = null
            return
        }
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            androidx.core.app.ActivityCompat.requestPermissions(
                act, arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), REQ_POST_NOTIFICATIONS,
            )
        }
    }

    /** 后台线程下载：镜像依次回退；notify=true 时进度走通知栏 */
    private fun beginDownload(urls: List<String>, notify: Boolean) {
        Thread {
            var lastErr: Throwable? = null
            for (url in urls) {
                try {
                    downloadOne(url, notify)
                    return@Thread
                } catch (t: Throwable) {
                    Log.w(TAG, "download miss: $url (${t.message})")
                    lastErr = t
                }
            }
            Log.e(TAG, "all download mirrors failed")
            postEvent("download_failed", lastErr?.message)
        }.start()
    }

    /** 下载单个源到 cacheDir/waframe-update.apk，成功即调安装器 */
    private fun downloadOne(url: String, notify: Boolean) {
        val outFile = File(context.cacheDir, "waframe-update.apk")
        var conn: HttpURLConnection? = null
        try {
            conn = openDownloadConnection(url)
            val total = conn.contentLengthLong
            conn.inputStream.use { input ->
                outFile.outputStream().use { output ->
                    val buf = ByteArray(64 * 1024)
                    var read = 0L
                    var lastPct = -1
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        output.write(buf, 0, n)
                        read += n
                        if (notify) {
                            val pct = if (total > 0) ((read * 100) / total).toInt() else -1
                            if (pct != lastPct) {
                                lastPct = pct
                                postProgress(pct, read, total)
                            }
                        }
                    }
                }
            }
        } finally {
            conn?.disconnect()
        }
        if (notify) cancelProgressNotification()
        installApk(outFile)
    }

    /** 下载连接：手动跟重定向（最多 5 跳），避免自动跟到不可达的 objects.githubusercontent.com */
    private fun openDownloadConnection(url: String): HttpURLConnection {
        var current = url
        repeat(5) {
            val conn = (URL(current).openConnection() as HttpURLConnection).apply {
                connectTimeout = CONNECT_TIMEOUT
                readTimeout = READ_TIMEOUT
                instanceFollowRedirects = false
                setRequestProperty("User-Agent", UA)
                setRequestProperty("Accept-Encoding", "identity")
                connect()
            }
            when (conn.responseCode) {
                in 200..299 -> return conn
                in 301..308 -> {
                    val loc = conn.getHeaderField("Location")
                    conn.disconnect()
                    if (loc.isNullOrBlank()) error("redirect without Location @ $current")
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

    /** 进度通知（Android 13+ 权限已授予才显示） */
    private fun postProgress(pct: Int, read: Long, total: Long) {
        try {
            ensureNotificationChannel()
            val text = if (total > 0) "$pct%" else formatSize(read)
            val builder = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_sys_download)
                .setContentTitle("WAFrame 更新")
                .setOnlyAlertOnce(true)
                .setOngoing(true)
            if (total > 0) {
                builder.setProgress(100, pct, false).setContentText("正在下载 $text")
            } else {
                builder.setProgress(0, 0, true).setContentText("正在下载…")
            }
            notificationManager().notify(NOTIF_ID, builder.build())
        } catch (t: Throwable) {
            Log.w(TAG, "progress notification failed", t)
        }
    }

    private fun cancelProgressNotification() {
        try {
            notificationManager().cancel(NOTIF_ID)
        } catch (t: Throwable) {
            Log.w(TAG, "cancel notification failed", t)
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            val nm = notificationManager()
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, "应用更新", NotificationManager.IMPORTANCE_LOW).apply {
                        description = "WAFrame 更新下载进度"
                    },
                )
            }
        }
    }

    private fun notificationManager() =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    private fun formatSize(bytes: Long): String {
        val kb = bytes / 1024.0
        return if (kb < 1024) String.format("%.0f KB", kb) else String.format("%.1f MB", kb / 1024.0)
    }

    /** 原 URL 在前，GitHub 直连则镜像前缀依次追加 */
    private fun downloadCandidates(apkUrl: String): List<String> {
        val urls = mutableListOf(apkUrl)
        if (apkUrl.startsWith("https://github.com/")) {
            urls.addAll(MIRROR_PREFIXES.map { "$it$apkUrl" })
        }
        return urls
    }

    private fun installApk(apkFile: File) {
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
            postEvent("install_opened", null)
        } catch (t: Throwable) {
            Log.w(TAG, "install intent failed, may need MIUI permission", t)
            postEvent("install_failed", t.message)
        }
    }

    /** 通知权限回调（申请结果到达前挂起） */
    private var permissionCallback: ((Boolean) -> Unit)? = null

    private fun postEvent(event: String, error: String?) {
        webView?.let {
            postResult(it, JSONObject().put("event", event).put("error", error ?: "").toString())
        }
    }

    companion object {
        private const val TAG = "WAF"
        private const val UA = "WAFrame-Updater/1.0 (Android)"
        private const val CONNECT_TIMEOUT = 8000
        private const val READ_TIMEOUT = 8000

        /** POST_NOTIFICATIONS 运行时申请码（MainActivity.onRequestPermissionsResult 匹配用） */
        const val REQ_POST_NOTIFICATIONS = 4101

        private const val CHANNEL_ID = "waframe_update"
        private const val NOTIF_ID = 4100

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