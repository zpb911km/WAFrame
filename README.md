# WAFrame

Android 原生应用：把 `Documents/webapps` 下的 HTML 小应用变成系统任务视图里的独立卡片。
每张卡片一个 Activity + 原生 WebView + 独立 origin，切回状态还在。

启动器是 Tauri（Rust + WebView），任务卡片是纯 Kotlin + 原生 WebView——Tauri 在 Android 上只有单 Activity + 单 Rust 运行时，做不了多卡片。

> 仅 Android 交付。桌面端只用于预览启动器 UI。

## 功能

- 列出/搜索/打开 webapp，每应用独立卡片（Recents 里可见）
- 卡片内 origin 隔离（`https://<hex>.waframe.local/`），localStorage 互不串
- 内置编辑器（✎）：浏览/改源码/保存/改名/删除
- 粘贴新建（📋）：贴网址→跳转型页面，贴 HTML→原样落盘
- 卡片调试浮层：console/异常/CSP 捕获，release 包可用
- 存储管理：跨应用查看/导出/导入 localStorage

## 跑起来

```bash
pnpm install

# 桌面预览（仅启动器列表 UI）
pnpm tauri dev

# Android debug
scripts/build-android.sh

# Android release（签名 + 最高优化）
scripts/build-release.sh

# 推到手机
adb -s <serial> install -r <apk>
adb -s <serial> shell am start -n com.zpb.waframe/.MainActivity
```

webapps 源目录：`~/Documents/webapps`（PC 侧）→ `/sdcard/Android/data/com.zpb.waframe/files/Documents/webapps/`（手机侧）

```bash
adb push ~/Documents/webapps/. /sdcard/Android/data/com.zpb.waframe/files/Documents/webapps/
```

## 文档

- [docs/architecture.md](docs/architecture.md) — 架构与关键机制
- [docs/build.md](docs/build.md) — 构建命令与已知陷阱
- [docs/backlog.md](docs/backlog.md) — 搁置项
- [docs/ui.md](docs/ui.md) — 启动页设计
- [docs/studio.md](docs/studio.md) — 内置编辑器
- [docs/debug.md](docs/debug.md) — 调试浮层与错误页

## 开发约定

```bash
bash scripts/init.sh   # 全新 clone 后激活钩子
```

分支：`feat/<issue>-<slug>` / `fix/<issue>-<slug>`，PR 合入 main。提交：`<type>[(scope)][(#issue)]: <描述≥10字>`。

[MIT](LICENSE)
