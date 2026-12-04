# 贡献指南

## 分支模型

- `main` 是稳定线，**只接受 PR 合入**（本地 pre-push 与 GitHub 分支保护双重拦截直推）
- 新功能/修复从 `main` 拉分支：`feat/<issue>-<slug>` / `fix/<issue>-<slug>` / `hotfix/<issue>-<slug>`
- 正式发布 = 打 tag `vX.Y.Z`，release workflow 自动构建签名 APK 并挂到 GitHub Release

## 提交信息

```
<type>[(scope)][(#issue)]: <描述至少10字>
```

type ∈ `feat|fix|docs|chore|refactor|test|perf|build|ci`

分支名带 issue 号时，prepare-commit-msg 钩子会自动补全 `(#issue)`。

## 本地开发

```bash
npm install
npm run dev          # 前端开发
npm run tauri dev    # 完整应用
bash scripts/init.sh # 激活仓库钩子（全新 clone 后一次）
```

## PR 检查清单

- [ ] CI 全绿（tsc + 前端构建）
- [ ] 提交信息合规
- [ ] 无 PII（钩子会扫，模式库见 `.githooks/pii-patterns.txt`）
- [ ] 版本号三处一致（tauri.conf.json / Cargo.toml / package.json）
