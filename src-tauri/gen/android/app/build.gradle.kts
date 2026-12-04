import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// release 签名材料（scripts/build-release.sh 会在缺失时生成）。
// 不入库：签名私钥不该跟着源码走，见 docs/build.md。
val keystorePropsFile = rootProject.file("keystore.properties")
val keystoreProps = Properties().apply {
    if (keystorePropsFile.exists()) keystorePropsFile.inputStream().use { load(it) }
}

android {
    compileSdk = 36
    namespace = "com.zpb.waframe"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "true"
        applicationId = "com.zpb.waframe"
        minSdk = 24
        targetSdk = 36
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        if (keystorePropsFile.exists()) {
            create("release") {
                storeFile = rootProject.file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            // 最高性能/最小体积：R8 混淆 + 代码压缩 + 资源压缩。
            // ⚠ 依赖 app/proguard-rules.pro 里的反射存活规则（TaskPlugin / OpenTaskArgs / WebAppBridge）
            isMinifyEnabled = true
            isShrinkResources = true
            if (keystorePropsFile.exists()) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
        }
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
    buildFeatures {
        buildConfig = true
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = "tauri.build.gradle.kts")
// ── WAFrame 补丁（构建前自动重打）──────────────────────────────────────────────
// `tauri android build` 每次都会重新生成 generated/WryActivity.kt，把手工改动冲掉。
// 本机 ROM 在 App 转后台时会把 Activity 销毁（events: always-finish），Tauri 侧的
// WryActivity.onDestroy 会结束 Rust 事件循环并退出进程；重建 Activity 时再次调用
// native create() 又会撞 tao 的 ndk_context::initialize_android_context 断言
// (assertion failed: previous.is_none()) 直接 abort。
// 因此必须在 Kotlin 编译前把「运行时只初始化一次 + 复用已有 WebView」的防护补回去。
// 幂等：已打过就跳过；锚点找不到则让构建失败（绝不静默退化）。
val patchWryActivity = tasks.register("patchWryActivity") {
    val target = file("src/main/java/com/zpb/waframe/generated/WryActivity.kt")
    doLast {
        if (!target.exists()) throw GradleException("WryActivity.kt not found: $target")
        val src = target.readText()
        if (src.contains("WAFRAME_PATCHED")) {
            logger.lifecycle("[waframe] WryActivity patch: already applied")
            return@doLast
        }

        val anchorCreate = """    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        create(this)
    }"""
        val newCreate = """    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // WAFRAME_PATCHED 运行时单例守卫（详见 app/build.gradle.kts 注释）
        val cached = sWebView
        if (sRustInitialized && cached != null) {
            Logger.warn("WryActivity: re-attach existing webview, skip native create()")
            (cached.parent as? android.view.ViewGroup)?.removeView(cached)
            setContentView(cached)
            setWebView(cached)
            return
        }

        sRustInitialized = true
        create(this)
    }"""

        val anchorSetWebView = """    fun setWebView(webView: RustWebView) {
        mWebView = webView"""
        val newSetWebView = """    fun setWebView(webView: RustWebView) {
        mWebView = webView
        sWebView = webView"""

        val anchorCompanion = """    companion object {
        init {
            System.loadLibrary("waframe_lib")
        }
    }"""
        val newCompanion = """    companion object {
        /** 进程级：Rust 运行时是否已初始化（只能在进程里初始化一次） */
        var sRustInitialized = false

        /** 进程级：Rust 持有的 WebView，Activity 重建时复用 */
        var sWebView: RustWebView? = null

        init {
            System.loadLibrary("waframe_lib")
        }
    }"""

        var out = src
        val missing = mutableListOf<String>()
        fun apply(anchor: String, replacement: String, label: String) {
            if (!out.contains(anchor)) missing.add(label) else out = out.replace(anchor, replacement)
        }
        apply(anchorCreate, newCreate, "onCreate")
        apply(anchorSetWebView, newSetWebView, "setWebView")
        apply(anchorCompanion, newCompanion, "companion")

        if (missing.isNotEmpty()) {
            throw GradleException("[waframe] WryActivity 补丁锚点缺失: ${missing.joinToString()} —— 上游模板变了，请更新补丁")
        }
        target.writeText(out)
        file("build/patch_ran.txt").writeText(System.currentTimeMillis().toString())
        logger.lifecycle("[waframe] WryActivity patch: applied")
    }
}

tasks.matching { it.name.startsWith("compile") && it.name.endsWith("Kotlin") }.configureEach {
    dependsOn(patchWryActivity)
}
