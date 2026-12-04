package com.zpb.waframe

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.os.Build
import android.util.Base64
import android.widget.Toast
import androidx.core.content.ContextCompat

/**
 * 「固定到桌面」：把某个 webapp 页面 pin 成主屏快捷方式。
 *
 * 入口在启动器编辑页的「固定到桌面」（TaskPlugin.pinShortcut 命令），
 * 不在卡片里 —— pin 是「管理这个应用」的语义，和重命名/删除同一层。
 *
 * 图标三级优先：手绘 PNG（前端画板存 .waframe/icons/<app>.png，base64 传进来）
 * > 宿主应用图标。favicon 由前端解析并栅格化成 PNG 后同样以 base64 传来，
 * 原生不感知来源，只认「给没给图」。
 *
 * pin 下去的快捷方式是**快照**：之后页面改名/换图标，已 pin 的不会更新，
 * 也无法枚举/撤销 —— 它是用户的桌面资产，应用侧接受不可控。
 */
object ShortcutPinner {
    private const val ACTION_PIN_RESULT = "com.zpb.waframe.PIN_SHORTCUT_RESULT"
    private const val EXTRA_PIN_RESULT = "result"

    fun pin(activity: Activity, app: String, name: String, iconBase64: String?) {
        activity.runOnUiThread {
            try {
                val ctx = activity.applicationContext
                val am = ctx.getSystemService(Context.SHORTCUT_SERVICE) as? ShortcutManager
                val supported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N_MR1 &&
                    am != null && am.isRequestPinShortcutSupported
                if (supported) {
                    pinViaManager(ctx, am!!, app, name, iconBase64)
                } else {
                    pinViaBroadcast(ctx, app, name, iconBase64)
                }
            } catch (t: Throwable) {
                Toast.makeText(activity, "固定失败：${t.message ?: t.javaClass.simpleName}", Toast.LENGTH_LONG).show()
            }
        }
    }

    /**
     * 快捷方式点击后要打开的卡片 intent：与 TaskActivity.open(app, false) 完全同形
     * （flags + identifier "app:$app"），系统据 identifier 命中同一张 document task ——
     * pin 的入口和从启动器打开的是同一张卡，已开着的会被提到前台而不是新造一张。
     */
    private fun cardIntent(ctx: Context, app: String): Intent =
        Intent(ctx, TaskActivity::class.java).apply {
            action = "com.zpb.waframe.OPEN_APP"
            putExtra(TaskActivity.EXTRA_APP, app)
            putExtra(TaskActivity.EXTRA_TASK_ID, "app:$app")
            putExtra(TaskActivity.EXTRA_PINNED, true)
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_DOCUMENT or
                    Intent.FLAG_ACTIVITY_MULTIPLE_TASK or
                    Intent.FLAG_ACTIVITY_NEW_TASK
            )
            setIdentifier("app:$app")
        }

    /** 标准路径：requestPinShortcut（API 25+）。系统会弹确认框，用户点「添加」才落主屏 */
    private fun pinViaManager(
        ctx: Context,
        am: ShortcutManager,
        app: String,
        name: String,
        iconBase64: String?,
    ) {
        val bitmap = decodeIcon(iconBase64)
        val icon = when {
            // 26+ 走 adaptive：启动器按自己的蒙版裁，更像「原生应用图标」
            bitmap != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ->
                IconCompat.adaptive(bitmap)
            bitmap != null -> IconCompat.bitmap(bitmap)
            else -> IconCompat.adaptive(letterIconBitmap(name))
        }
        val shortcut = ShortcutInfo.Builder(ctx, "pin:$app")
            .setShortLabel(name)
            .setLongLabel(name)
            .setIntent(cardIntent(ctx, app))
            .setIcon(icon)
            .build()

        // requestPinShortcut 返回 true 只代表「请求送达」，用户点没点「添加」要靠
        // callback 才知道 —— 动态注册一个一次性 receiver 收结果，给用户一个确定答复
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(rctx: Context, rintent: Intent) {
                runCatching { rctx.unregisterReceiver(this) }
            }
        }
        // HarmonyOS 回移植了 Android 14 的强制要求：不论 SDK_INT 多少都必须显式指定
        ContextCompat.registerReceiver(ctx, receiver, IntentFilter(ACTION_PIN_RESULT), ContextCompat.RECEIVER_NOT_EXPORTED)
        val pi = PendingIntent.getBroadcast(
            ctx,
            app.hashCode(),
            Intent(ACTION_PIN_RESULT),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        am.requestPinShortcut(shortcut, pi.intentSender)
    }

    /**
     * 降级路径：INSTALL_SHORTCUT 广播（deprecated，但很多国产启动器只认它）。
     * 无系统确认框 —— 部分启动器直接落主屏，部分静默失败，发完给个提示让用户看桌面。
     */
    private fun pinViaBroadcast(ctx: Context, app: String, name: String, iconBase64: String?) {
        val bmp = decodeIcon(iconBase64) ?: letterIconBitmap(name)
        val shortcut = Intent("com.android.launcher.action.INSTALL_SHORTCUT").apply {
            putExtra(Intent.EXTRA_SHORTCUT_NAME, name)
            putExtra(Intent.EXTRA_SHORTCUT_INTENT, cardIntent(ctx, app))
            putExtra(Intent.EXTRA_SHORTCUT_ICON, bmp)
        }
        ctx.sendBroadcast(shortcut)
    }

    /** 生成与主页列表一致的字母图标 Bitmap（供 broadcast 路径使用） */
    private fun letterIconBitmap(name: String): Bitmap {
        val hue = name.toHue()
        val bg = hslToColor(hue, 0.64f, 0.91f)
        val fg = hslToColor(hue, 0.52f, 0.31f)
        val bmp = Bitmap.createBitmap(108, 108, Bitmap.Config.ARGB_8888)
        Canvas(bmp).apply {
            drawColor(Color.TRANSPARENT)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG)
            paint.color = bg
            val rect = android.graphics.RectF(0f, 0f, 108f, 108f)
            val radius = 108f * 0.33f
            val path = android.graphics.Path().apply {
                addRoundRect(rect, radius, radius, android.graphics.Path.Direction.CW)
            }
            drawPath(path, paint)
            val label = name.replace(Regex("\\.html?$", RegexOption.IGNORE_CASE), "").trim()
            val ch = (label.firstOrNull() ?: '?').uppercaseChar().toString()
            val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = fg
                textSize = 56f
                textAlign = Paint.Align.CENTER
            }
            val fm = textPaint.fontMetrics
            drawText(ch, 54f, 54f - (fm.ascent + fm.descent) / 2f, textPaint)
        }
        return bmp
    }

    private fun String.toHue(): Float {
        var h = 0
        for (i in 0 until length) h = (h * 31 + this[i].code) % 360
        return h.toFloat()
    }

    private fun hslToColor(h: Float, s: Float, l: Float): Int {
        val c = (1 - kotlin.math.abs(2 * l - 1)) * s
        val hp = h / 60
        val x = c * (1 - kotlin.math.abs(hp % 2 - 1))
        val (r1, g1, b1) = when {
            hp < 1 -> Triple(c, x, 0f)
            hp < 2 -> Triple(x, c, 0f)
            hp < 3 -> Triple(0f, c, x)
            hp < 4 -> Triple(0f, x, c)
            hp < 5 -> Triple(x, 0f, c)
            else -> Triple(c, 0f, x)
        }
        val m = l - c / 2
        return Color.argb(
            255,
            ((r1 + m) * 255).toInt().coerceIn(0, 255),
            ((g1 + m) * 255).toInt().coerceIn(0, 255),
            ((b1 + m) * 255).toInt().coerceIn(0, 255),
        )
    }

    /** 前端传来的 PNG（data URL 的纯 base64 部分或裸 base64 都吃）；坏图/没传都当没有 */
    private fun decodeIcon(base64: String?): Bitmap? {
        if (base64.isNullOrBlank()) return null
        return try {
            val raw = base64.removePrefix("data:image/png;base64,")
            val bytes: ByteArray = Base64.decode(raw, Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
        } catch (t: Throwable) {
            null
        }
    }
}

/** Icon 包装：adaptive / bitmap 分流 */
private object IconCompat {
    fun adaptive(bitmap: Bitmap) =
        android.graphics.drawable.Icon.createWithAdaptiveBitmap(bitmap)

    fun bitmap(bitmap: Bitmap) = android.graphics.drawable.Icon.createWithBitmap(bitmap)
}