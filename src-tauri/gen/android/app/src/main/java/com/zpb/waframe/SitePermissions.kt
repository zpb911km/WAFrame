package com.zpb.waframe

import android.content.Context
import android.net.Uri

/**
 * 站点级（per origin）权限决定，三态持久化。
 *
 * 这一层解决的是「Manifest 声明」与「运行时授予」之间的第二层：
 *   Manifest 只能告诉系统「整个 WAFrame 有资格申请摄像头」，粒度是 App；
 *   而浏览器语义要求粒度是「每个站点」，且用户要能逐个撤销。
 *   所以授权的真相存在这里，Manifest 只是入场券。
 *
 * 与 WebView 自带缓存的瓜葛（重要）：
 *   Geolocation 的 retain 参数我们始终传 false，让 WebView 每次都回来问这里。
 *   否则 WebView 内部那份缓存的判定会与本决定脱钩 —— 用户撤销了却仍被放行，
 *   那是安全问题，不是小瑕疵。
 */
object SitePermissions {

    const val UNSET = 0
    const val ALLOW = 1
    const val DENY = 2

    const val CAMERA = "camera"
    const val MIC = "mic"
    const val LOCATION = "location"

    /** 全部特性，顺序即 UI 展示顺序 */
    val ALL_FEATURES = listOf(CAMERA, MIC, LOCATION)

    private const val PREFS = "waframe_site_perms"

    private fun prefs(ctx: Context) =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun get(ctx: Context, origin: String, feature: String): Int =
        prefs(ctx).getInt(key(origin, feature), UNSET)

    fun set(ctx: Context, origin: String, feature: String, decision: Int) {
        prefs(ctx).edit().putInt(key(origin, feature), decision).apply()
    }

    /** 某站点所有已决特性，供设置页展示 */
    fun decisions(ctx: Context, origin: String): Map<String, Int> {
        val out = LinkedHashMap<String, Int>()
        for (f in ALL_FEATURES) {
            val d = get(ctx, origin, f)
            if (d != UNSET) out[f] = d
        }
        return out
    }

    /** 撤销：回到每次都询问的状态 */
    fun forget(ctx: Context, origin: String, feature: String) {
        prefs(ctx).edit().remove(key(origin, feature)).apply()
    }

    /** 撤销该站点的全部决定（启动器「重置此应用授权」用） */
    fun forgetAll(ctx: Context, origin: String) {
        val e = prefs(ctx).edit()
        for (f in ALL_FEATURES) e.remove(key(origin, f))
        e.apply()
    }

    /** 清空所有站点的决定（不可撤销，UI 上有二次确认） */
    fun clearEverything(ctx: Context) {
        prefs(ctx).edit().clear().apply()
    }

    /**
     * origin 规范化：WebView 给的可能是 https://host:443/ 或末尾带斜杠，
     * 存储前统一成 scheme://host[非默认端口]，否则同一站点会存成两把钥匙，
     * 「记住」就永远命中不了。
     */
    fun normalize(raw: String): String {
        if (raw.isBlank()) return ""
        return try {
            val u = Uri.parse(raw)
            val scheme = (u.scheme ?: "https").lowercase()
            val host = u.host ?: return raw
            val port = u.port
            val isDefaultPort = (scheme == "https" && port == 443) ||
                (scheme == "http" && port == 80) || port < 0
            if (isDefaultPort) "$scheme://$host" else "$scheme://$host:$port"
        } catch (e: Exception) {
            raw
        }
    }

    private fun key(origin: String, feature: String) = "p:$origin|$feature"
}
