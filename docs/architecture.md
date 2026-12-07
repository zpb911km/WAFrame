# 架构

## 组件

| 组件 | 语言 | 角色 |
|---|---|---|
| `MainActivity : TauriActivity` | Tauri（Rust + WebView） | 启动器：列出/搜索/打开 webapp |
| `TaskActivity : AppCompatActivity` | Kotlin + 原生 WebView | 一个实例 = 一张卡片 |
| `TaskPlugin` | Kotlin（Tauri 插件） | 前端 `invoke("open_task")` → `TaskActivity.open()` |
| `WebAppBridge` | Kotlin（`@JavascriptInterface`） | 卡片内原生能力（fs/下载/剪贴板/Toast） |
| `StorageGateway` | Kotlin | 跨应用 localStorage 管理（离屏 WebView 探针） |

两个 Activity 必须在同一进程（Manifest 不写 `android:process`）——Chromium 沙箱渲染进程只允许一个 App 进程绑定。

## 卡片 = 系统 document task

`TaskActivity.open(ctx, app, newCard)`：

- `newCard=false`：查 `ActivityManager.appTasks` 找 `baseIntent.identifier == "app:$app"` 的现存任务，命中就 `moveToFront()`——原 Activity 复活，WebView 状态原样保留。
- `newCard=true`：identifier 带时间戳，走新任务。
- 两者都用 `FLAG_ACTIVITY_NEW_DOCUMENT | FLAG_ACTIVITY_MULTIPLE_TASK | FLAG_ACTIVITY_NEW_TASK` + `setIdentifier(...)`。NEW_DOCUMENT 与 MULTIPLE_TASK 必须同时置位，否则不同应用会被塞进同一张卡片。
- `android:taskAffinity=""` 切断与启动器任务栈的合并。

## Origin 隔离

页面不是 `file://`（所有页面共享 opaque origin，localStorage 会串），而是每个应用一个虚拟域名：

```
应用名 UTF-8 → hex → https://<hex>.waframe.local/
```

`WebViewClient.shouldInterceptRequest` 拦截该域名请求，路径映射到 `<externalFilesDir>/Documents/webapps/<app>/<rel>`，自己做 MIME + 防穿越（`canonicalFile` 前缀校验）。

localStorage / IndexedDB / cookie 按 origin 天然隔离。

## StorageGateway

隔离的代价：每个应用的 localStorage 成了孤岛，没有统一入口能看/备份。

方案：起一个 1×1 透明 WebView，加载目标应用域名下的内置探针页（`__waframe_probe.html`，由 `shouldInterceptRequest` 直接返回，不读盘）。探针与目标应用同 origin ⇒ 它的 `localStorage` 就是目标应用那一份。

- 数据 base64 往返（localStorage 里什么字节都有，直接拼 JS 字符串会被引号/`</`/U+2028 打断）
- 权限边界在原生：`WebAppBridge.callerTrusted()` 只看 `webView.url` 的 host 是否以 `.waframe.local` 结尾，不信 JS 自报
- 写操作先快照：import/clear 先把现状落到 `Documents/.waframe/snapshots/`，快照失败则整单取消

## 卡片存活

```kotlin
webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
```

`waivedWhenNotVisible=false`——卡片不可见时渲染进程不降级，否则切回来白屏 + 状态全丢。

渲染进程死了：`onRenderProcessGone` 返回 `true`（接管），销毁后 `recreate()` 走冷恢复分支。

## 前端

Vite + 原生 TS，无框架。`plugin-fs` 读 `Documents/webapps` 列表。唯一出口：`invoke("open_task", {app, newCard})` → `TaskPlugin` → `TaskActivity.open()`。

桌面只用于预览启动器列表 UI，`open_task` 无桌面实现。

顶栏 brand-mark（新 SVG 卡片图标）点进关于页（`src/about.ts`）：本地版本（`__wfUpdateHost.getLocalVersion()` → BuildConfig）、GitHub 仓库（`plugin-opener` 拉起浏览器）、手动检查更新。浮层走 `openSheet`，返回键经 `lib/back` 登记一层。

## 端侧更新

`UpdateInstaller.kt`（`__wfUpdateHost`）：查 GitHub Release 的 `latest.json` → 有新版则前端弹横幅 → 用户确认 → DownloadManager 下载 APK → FileProvider 调起系统安装。

两条硬约束：

- **线程**：`checkUpdate()` 是 `@JavascriptInterface`（WebView 线程），必须立即返回；网络放后台线程，结果经 `evaluateJavascript` 回传 `window.__onWfUpdateResult`。
- **大陆可用性**：github.com 直连不稳、release 资产域名基本不可达。清单走「GitHub 直连 + ghproxy 镜像前缀」多源依次尝试；APK 下载同样镜像回退（`downloadCandidates`）。GitHub 只当发布源，不当唯一分发源。
