package com.zpb.waframe

import android.app.Activity
import android.content.Intent
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

/**
 * Launcher(Tauri 前端) -> 原生 TaskActivity 的通道。
 * JS: invoke("open_task", { app: "timer.html", newCard: false })
 *
 * 另外两条命令给「站点权限」做撤销出口（site_permissions / revoke_site_permission）。
 * 没有它们，用户在卡片里误点一次「拒绝 + 记住」就再也回不来 —— 弹框会一直静默拒绝，
 * 而他连自己在哪儿拒过都看不见。浏览器都有一把这样的钥匙，我们也得有。
 */
@TauriPlugin
class TaskPlugin(private val activity: Activity) : Plugin(activity) {

    @Command
    fun openTask(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(OpenTaskArgs::class.java)
            if (args.app.isBlank()) {
                invoke.reject("app is required")
                return
            }
            activity.runOnUiThread {
                TaskActivity.open(
                    activity,
                    args.app,
                    args.newCard
                )
            }
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject(e.message ?: "openTask failed")
        }
    }

    /**
     * 查询该应用自己的 origin 上有哪些已决权限。
     * 返回 { origin, camera, mic, location }，取值 0=未询问 1=允许 2=拒绝。
     */
    @Command
    fun sitePermissions(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(SitePermArgs::class.java)
            if (args.app.isBlank()) {
                invoke.reject("app is required")
                return
            }
            val origin = originOf(args.app)
            val decided = SitePermissions.decisions(activity, origin)
            val out = JSObject()
            out.put("origin", origin)
            for (feature in SitePermissions.ALL_FEATURES) {
                out.put(feature, decided[feature] ?: SitePermissions.UNSET)
            }
            invoke.resolve(out)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "sitePermissions failed")
        }
    }

    /**
     * 撤销授权，回到「下次再问」。
     *   app 非空 + feature 非空 -> 只清这一项
     *   app 非空 + feature 空   -> 清该应用的全部
     *   app 为空                -> 清全部站点（危险操作，前端二次确认）
     */
    @Command
    fun revokeSitePermission(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(SitePermArgs::class.java)
            if (args.app.isBlank()) {
                SitePermissions.clearEverything(activity)
            } else {
                val origin = originOf(args.app)
                if (args.feature.isBlank()) {
                    SitePermissions.forgetAll(activity, origin)
                } else {
                    SitePermissions.forget(activity, origin, args.feature)
                }
            }
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject(e.message ?: "revokeSitePermission failed")
        }
    }

    /**
     * 「固定到桌面」：把这个应用 pin 成主屏快捷方式。
     *
     * iconBase64：手绘 PNG 或栅格化后的 favicon（data:image/png;base64,... 或裸 base64），
     * 空 = 用宿主应用图标。native 侧不感知图标来源，只认给没给图。
     * 名称只作用于快捷方式（用户定稿：页面/文件名不动）。
     */
    @Command
    fun pinShortcut(invoke: Invoke) {
        try {
            // 手动解析 JSON，绕过 Jackson/Kotlin 反序列化问题
            val json = invoke.getRawArgs()
            val obj = org.json.JSONObject(json)
            val app = obj.optString("app", "")
            val name = obj.optString("name", "")
            val iconBase64 = obj.optString("iconBase64", "")
            if (app.isBlank()) {
                invoke.reject("app is required")
                return
            }
            ShortcutPinner.pin(activity, app, name.ifBlank { app }, iconBase64)
            invoke.resolve()
        } catch (e: Exception) {
            invoke.reject(e.message ?: "pinShortcut failed")
        }
    }

    /**
     * 打开系统图片选择器，返回选中图片的 base64（PNG）。
     * 用 ActivityResultContracts.PickVisualMedia（AndroidX），兼容 API 19+。
     */
    @Command
    fun pickImage(invoke: Invoke) {
        try {
            val activity = this.activity
            activity.runOnUiThread {
                TaskActivity.startImagePicker(activity, invoke)
            }
        } catch (e: Exception) {
            invoke.reject(e.message ?: "pickImage failed")
        }
    }

    /** 应用名 -> 它被分配到的虚拟域名 origin（与 TaskActivity 里加载的完全一致） */
    private fun originOf(app: String): String =
        SitePermissions.normalize("https://" + TaskActivity.hostFor(app))
}

class OpenTaskArgs {
    var app: String = ""
    var newCard: Boolean = false
}

class SitePermArgs {
    var app: String = ""
    var feature: String = ""
}
