#!/usr/bin/env bash
# ── 全新 clone 后的一次性初始化 ──
# 激活仓库钩子（core.hooksPath 写入 .git/config，任何会话/checkout 自动生效）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

git config core.hooksPath .githooks

echo "✓ 钩子已激活：core.hooksPath = .githooks"
echo "✓ 生效钩子：$(ls .githooks | grep -vE 'patterns|whitelist' | tr '\n' ' ')"
echo ""
echo "约定速览："
echo "  分支：feat/<issue>-<slug> | fix/<issue>-<slug>，从 main 拉出，PR 合入"
echo "  提交：<type>(#<issue>)?: <描述≥10字>（分支带 issue 号时自动补全）"
echo "  直推 main/master 会被 pre-push 拒绝；tag 只允许 vX.Y.Z"
echo "  紧急旁路：WAFRAME_HOOKS=0 git push（每次旁路都该是刻意的）"
