# WAFrame —— release(R8) 下的反射存活规则
#
# 这些类/成员全部是「用字符串名字或注解被反射调用」的，R8 默认会把它们删掉或改名：
#   · TaskPlugin     ← Rust 侧 api.register_android_plugin("com.zpb.waframe", "TaskPlugin") 按类名加载
#   · @Command 方法  ← Tauri 插件桥按注解反射调用
#   · OpenTaskArgs   ← invoke.parseArgs(...) 走 Gson，字段名必须和 JS 传的 JSON key 对齐
#   · WebAppBridge   ← WebView 通过 addJavascriptInterface 反射调用 @JavascriptInterface 方法
#
# 删了这些规则，debug 包一切正常、release 包点应用直接崩（ClassNotFoundException /
# JSON 字段全 null / 原生桥全瞎），极难排查 —— 改动前请先读 docs/build.md。

-keep class com.zpb.waframe.TaskPlugin { *; }
-keep class com.zpb.waframe.OpenTaskArgs { *; }
# WAFRAME_NEW: 站点权限撤销命令的参数 bean（invoke.parseArgs(SitePermArgs::class.java) 反射消费）
-keep class com.zpb.waframe.SitePermArgs { *; }
-keep class com.zpb.waframe.WebAppBridge { *; }

-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

-keepclassmembers class * {
    @app.tauri.annotation.Command <methods>;
}

-keepattributes *Annotation*, InnerClasses, Signature, EnclosingMethod, JavascriptInterface

# 保留行号，崩溃栈才有意义（R8 会 obfuscate 到 a.a.a，但至少行号能对上源码）
-keepattributes SourceFile, LineNumberTable
-renamesourcefileattribute SourceFile
