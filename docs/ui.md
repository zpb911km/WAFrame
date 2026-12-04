# 启动页 UI

Material Design 3，深浅色跟随系统。

## 色彩

`src/styles.css` 的 `:root`（明色）+ `:root[data-theme="dark"]`（暗色）。

主题由原生侧注入（`MainActivity` 读 `Configuration.uiMode` → `window.__wfSetTheme`），不靠 `prefers-color-scheme`（Android WebView 媒体查询不跟随系统 uiMode）。

| 角色 | 明色 | 暗色 |
|---|---|---|
| surface | `#fbf8ff` | `#131318` |
| surface-container-low | `#f5f2fb` | `#1b1b21` |
| primary | `#4b57c8` | `#c0c4ff` |

应用图标：MD3 tonal container，按应用名哈希取色相。

## 布局

- 搜索栏：56dp、全圆角，聚焦时 primary 内描边
- 列表行：72dp、20dp 圆角、无投影
- 图标按钮：40~44dp，tonal（▶）/ outlined（⧉）
- 涟漪 + state layer

## 性能

一次 `innerHTML` + 事件委托、`Promise.all` 后单次重绘、列表缓存、`content-visibility: auto`、搜索合帧、图标 sprite 内联。
