# AGENTS.md — WAFrame 项目 Agent 指南

> 本文件是任何 AI agent 会话的**入口索引**。新会话开始时先读此文件，即可接手项目工作。

## 项目概况

- **WAFrame**：Android 端的 HTML/CSS/JS 前端调试工作台（基于 Tauri 2 + Android）
- **仓库**：https://github.com/zpb911km/WAFrame
- **技术栈**：Tauri 2 (Rust) + React + TypeScript + Vite，Android 目标
- **交付物**：APK（arm64-v8a 精简 + universal 全量）

## 核心工作流：Issue 驱动开发

> 完整脚本：`scripts/issue-flow.sh`

### 一键全流程（推荐）

```bash
scripts/issue-flow.sh run <issue_number>
```

脚本会依次：拉取 issue → 创建分支 → 等待实现 → 测试 → 提交 → 推送 → 创建 PR。

### 分步流程

```bash
scripts/issue-flow.sh list              # 列出 open issue
scripts/issue-flow.sh start <issue>     # 拉取 issue、创建分支
# ... 实现代码修改 ...
scripts/issue-flow.sh test              # tsc + vite build
scripts/issue-flow.sh commit            # 提交（钩子验证格式）
scripts/issue-flow.sh push              # 推送分支
scripts/issue-flow.sh pr                # 创建 PR
scripts/issue-flow.sh close             # PR 合并后关闭 issue
```

### 跨会话恢复

工作流状态持久化在 `.issue-flow.state`。新会话中运行：

```bash
scripts/issue-flow.sh status   # 查看当前进度
```

即可恢复到之前的步骤继续。

## Git 约定

### 分支模型（轻量 GitFlow）

```
main（稳定线，只接受 PR 合入）
 ├─ tag v1.0.0 / v1.1.0 … = 正式发布（GitHub Release 产物）
 ├─ hotfix/19-crash       ← 从 tag 拉出，修完合回 main 再打 tag
 └─ feat/17-* / fix/19-*  ← 从 main 拉出，PR 合入 main
```

### 提交格式（commit-msg 钩子强制）

```
<type>[(scope)][(#issue)]: <描述≥10字>
type ∈ feat|fix|docs|chore|refactor|test|perf|build|ci
```

### 分支命名

分支名必须带 issue 号：`feat/17-splash`、`fix/19-crash`

## Git 钩子（已激活）

| 钩子 | 作用 |
|---|---|
| pre-commit | PII 扫描 + 版本一致性 + tsc 检查 |
| commit-msg | 提交格式验证 |
| prepare-commit-msg | 自动补全 issue 号 |
| pre-push | 拒绝直推 main + 全量构建 + PII 全历史扫描 |

钩子配置在 `.githooks/`，通过 `git config core.hooksPath .githooks` 激活。

## CI/CD

- **CI**（`.github/workflows/ci.yml`）：PR/push → tsc + lint + debug APK 构建
- **Release**（`.github/workflows/release.yml`）：tag `v*` → 签名 APK + `latest.json` 挂 GitHub Release

## 端侧自动更新

App 启动时请求 GitHub Releases API → 与本地 versionCode 比对 → 有新版则横幅提示 → 下载安装（MIUI 需引导授权）。

## 关键约束

- **仅 Android 交付**（不构建 iOS/桌面）
- **PII 零容忍**：pre-commit 钩子会拦截 adb 地址、个人路径、手机号等
- **main 禁直推**：pre-push 钩子 + GitHub 分支保护双重保障
- **签名材料不进库**：keystore 存 GitHub Secrets，`.gitignore` 已覆盖

## 常用命令

```bash
# 构建
./scripts/build-android.sh              # debug APK
./scripts/build-release.sh              # release APK（需签名材料）

# 测试
./node_modules/.bin/tsc --noEmit        # 类型检查
./node_modules/.bin/vite build          # 前端构建

# Git
git config core.hooksPath .githooks    # 激活钩子（新 clone 后执行）
scripts/init.sh                        # 初始化（钩子 + 依赖检查）
```

## 项目文档

- `README.md` — 项目说明 + 分支模型 + 钩子约定
- `CONTRIBUTING.md` — 贡献指南
- `docs/architecture.md` — 架构文档
- `docs/build.md` — 构建说明
- `docs/debug.md` — 调试指南
