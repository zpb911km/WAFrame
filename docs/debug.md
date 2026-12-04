# 卡片调试浮层与内置错误页

## 调试浮层

`assets/waframe_debug.js`，随 APK 分发。注入在 `<head>` 开头，排在 bridge 之后、页面脚本之前。

捕获 console / 未捕获异常 / unhandledrejection / CSP 违规。release 包可用（不依赖 `setWebContentsDebuggingEnabled`）。

全部 DOM 在 Shadow DOM 里，自身异常吞掉，无错误时不显示。

API：`window.__waframeDebug.push/open/close/toggle/items/clear/enabled`

三个视图：日志 / 诊断 / 存储。存储视图可导出 JSON 到 `Documents/.waframe/dumps/`。

## 内置错误页

`assets/waframe_error.html`。主文档加载失败时返回（子资源 404 不替换）。

| 情况 | 说明 |
|---|---|
| 应用不在 webapps 里 | 被删除或改名，回启动器刷新 |
| 目录没有 index.html | 目录型应用必须有 index.html |
| 文件被改名/不存在 | 用启动器编辑看目录里还剩什么 |
