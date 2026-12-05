package com.zpb.waframe

import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.util.Log
import android.webkit.JavascriptInterface
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File

/**
 * 端侧自动更新：检查 GitHub Release → 下载 APK → 调起系统安装器。
 *
 * 不走 Tauri 官方 updater 插件（不支持 Android），自研轻量方案。
 * 前端通过 __wfUpdateHost 调用，返回 JSON 字符串。
 */
open class UpdateInstaller(private val context: Context) {

    @JavascriptInterface
    fun checkUpdate(): String {
        return try {
            val url = "https://github.com/zpb911km/WAFrame/releases/latest/download/latest.json"
            val conn = (java.net.URL(url).openConnection() as java.net.HttpURLConnection).apply {
                connectTimeout = 8000
                readTimeout = 8000
                setRequestProperty("Accept", "application/json")
                connect()
            }
            if (conn.responseCode != 200) {
                return JSONObject().put("error", "HTTP ${conn.responseCode}").toString()
            }
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            conn.disconnect()

            val info = JSONObject(body)
            val latestCode = info.optInt("version_code", 0)
            val localCode = BuildConfig.VERSION_CODE
            val hasUpdate = latestCode > localCode

            JSONObject()
                .put("has_update", hasUpdate)
                .put("latest_version", info.optString("version", ""))
                .put("latest_code", latestCode)
                .put("local_code", localCode)
                .put("apk_url", info.optString("apk_url", ""))
                .toString()
        } catch (t: Throwable) {
            Log.w("WAF", "checkUpdate failed", t)
            JSONObject().put("error", t.message ?: "unknown").toString()
        }
    }

    @JavascriptInterface
    fun downloadAndInstall(apkUrl: String): String {
        return try {
            // 清理旧下载
            val dm = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            val request = DownloadManager.Request(Uri.parse(apkUrl)).apply {
                setTitle("WAFrame 更新")
                setDescription("正在下载 ${apkUrl.substringAfterLast('/')}")
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
                setDestinationInExternalFilesDir(context, Environment.DIRECTORY_DOWNLOADS, "waframe-update.apk")
            }
            val downloadId = dm.enqueue(request)

            // 注册广播接收器，下载完成后调起安装
            val receiver = object : android.content.BroadcastReceiver() {
                override fun onReceive(c: Context, intent: Intent) {
                    val id = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1)
                    if (id != downloadId) return
                    c.unregisterReceiver(this)

                    val query = DownloadManager.Query().setFilterById(downloadId)
                    val cursor = dm.query(query)
                    if (!cursor.moveToFirst()) {
                        cursor.close()
                        Log.e("WAF", "download cursor empty")
                        return
                    }
                    val status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))
                    if (status != DownloadManager.STATUS_SUCCESSFUL) {
                        cursor.close()
                        Log.e("WAF", "download failed, status=$status")
                        return
                    }
                    val uriStr = cursor.getString(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_LOCAL_URI))
                    cursor.close()

                    installApk(c, Uri.parse(uriStr))
                }
            }
            context.registerReceiver(receiver, android.content.IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE))

            JSONObject().put("ok", true).put("download_id", downloadId).toString()
        } catch (t: Throwable) {
            Log.e("WAF", "downloadAndInstall failed", t)
            JSONObject().put("ok", false).put("error", t.message ?: "unknown").toString()
        }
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
        } catch (t: Throwable) {
            Log.w("WAF", "install intent failed, may need MIUI permission", t)
        }
    }
}
