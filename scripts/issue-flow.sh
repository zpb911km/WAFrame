#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════
# WAFrame Issue 工作流脚本
# 从 GitHub Issue 拉取 → 分支 → 实现 → 测试 → 提交 → 推送 → PR
#
# 设计目标：在没有上下文的情况下，任何会话都能跑完整个工作流。
#   状态持久化在 .issue-flow.state，跨会话可恢复。
#
# 用法:
#   scripts/issue-flow.sh list              列出 open issue
#   scripts/issue-flow.sh start <issue>     拉取 issue、创建分支
#   scripts/issue-flow.sh test              运行类型检查 + 前端构建
#   scripts/issue-flow.sh commit            提交（钩子自动验证格式）
#   scripts/issue-flow.sh push              推送当前分支
#   scripts/issue-flow.sh pr                创建 PR（失败则提示手动）
#   scripts/issue-flow.sh status            查看当前工作流状态
#   scripts/issue-flow.sh close             关闭 issue（PR 合并后）
#   scripts/issue-flow.sh run <issue>       一键全流程（自动模式）
# ═══════════════════════════════════════════════════════════════
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REPO="zpb911km/WAFrame"
STATE_FILE=".issue-flow.state"

# ── 辅助 ──
log()  { echo "  $*"; }
ok()   { echo "✓ $*"; }
err()  { echo "✗ $*" >&2; }
info() { echo ""; echo "── $* ──"; }

save_state() {
  cat > "$STATE_FILE" <<EOF
issue=$1
branch=$2
type=$3
title=$4
EOF
}

load_state() {
  if [[ ! -f "$STATE_FILE" ]]; then
    err "无工作流状态（先运行 scripts/issue-flow.sh start <issue>）"
    exit 1
  fi
  source "$STATE_FILE"
}

cleanup_state() {
  rm -f "$STATE_FILE"
}

# 从 title 生成安全的分支名片段
safe_branch_name() {
  local title="$1"
  # 取前 30 字符，替换非法字符
  echo "$title" | tr ' /' '__' | tr -cd 'a-zA-Z0-9_-' | head -c 30
}

# 确保 commit 描述 ≥10 字（钩子要求）
ensure_desc_len() {
  local desc="$1"
  if [[ ${#desc} -lt 10 ]]; then
    # 不足 10 字时补 "（issue 修复）"
    local suffix="（issue 修复）"
    while [[ ${#desc} -lt 10 ]]; do
      desc="${desc}${suffix}"
      suffix=""
    done
  fi
  echo "$desc"
}

# ── list: 列出 open issue ──
cmd_list() {
  info "open issue 列表"
  gh issue list --state open --limit 20 --json number,title,labels \
    --jq '.[] | "\(.number)\t\(.title)\t\(.labels | map(.name) | join(","))"'
}

# ── start: 拉取 issue、创建分支 ──
cmd_start() {
  local issue="${1:-}"
  if [[ -z "$issue" ]]; then
    err "用法: scripts/issue-flow.sh start <issue_number>"
    exit 1
  fi

  info "拉取 issue #${issue}"
  local issue_data
  issue_data="$(gh issue view "$issue" --json number,title,body,labels,state 2>/dev/null)"
  if [[ -z "$issue_data" ]]; then
    err "无法获取 issue #${issue}（可能不存在或无权限）"
    exit 1
  fi

  local title type branch
  title="$(echo "$issue_data" | jq -r '.title')"
  local labels
  labels="$(echo "$issue_data" | jq -r '.labels | map(.name) | join(",")')"

  # 判断类型
  if echo "$labels" | grep -q "bug"; then
    type="fix"
  elif echo "$labels" | grep -q "feature"; then
    type="feat"
  elif echo "$labels" | grep -q "docs"; then
    type="docs"
  else
    type="fix"
  fi

  branch="${type}/${issue}-$(safe_branch_name "$title")"

  info "issue 详情"
  echo "$issue_data" | jq -r '"  #\(.number) \(.title)\n  state: \(.state)\n  labels: \(.labels | map(.name) | join(", "))\n  body:\n\(.body)"'
  log "分支: $branch"
  log "类型: $type"

  # 创建分支（从 main 拉出）
  if git show-ref --verify --quiet "refs/heads/$branch"; then
    log "分支已存在，切换到 $branch"
    git checkout "$branch"
  else
    git checkout main 2>/dev/null || git checkout master 2>/dev/null || true
    git checkout -b "$branch"
  fi

  save_state "$issue" "$branch" "$type" "$title"
  ok "工作流已启动：issue #${issue} → 分支 $branch"
  echo ""
  echo "  下一步：实现代码修改，然后运行："
  echo "    scripts/issue-flow.sh test    # 验证"
  echo "    scripts/issue-flow.sh commit  # 提交"
  echo "    scripts/issue-flow.sh push    # 推送"
  echo "    scripts/issue-flow.sh pr      # 创建 PR"
}

# ── test: 运行类型检查 + 前端构建 ──
cmd_test() {
  info "运行测试"
  ./node_modules/.bin/tsc --noEmit && ok "类型检查通过" || { err "类型检查失败"; exit 1; }
  ./node_modules/.bin/vite build >/dev/null 2>&1 && ok "前端构建通过" || { err "前端构建失败"; exit 1; }
  ok "全部测试通过"
}

# ── commit: 提交（钩子自动验证格式）──
cmd_commit() {
  load_state
  info "提交到 $branch"

  if [[ -z "$(git status --porcelain)" ]]; then
    err "没有待提交的变更"
    exit 1
  fi

  local desc
  desc="$(ensure_desc_len "$title")"

  git add -A
  # 不使用 --no-verify：让 commit-msg 钩子验证格式
  git commit -m "${type}(#${issue}): ${desc}"
  ok "已提交: ${type}(#${issue}): ${desc}"
}

# ── push: 推送分支 ──
cmd_push() {
  load_state
  info "推送分支 $branch"
  git push origin "$branch" 2>&1
  ok "分支已推送"
  echo ""
  echo "  下一步：创建 PR"
  echo "    scripts/issue-flow.sh pr"
}

# ── pr: 创建 PR ──
cmd_pr() {
  load_state
  info "创建 PR: $branch → main"

  local pr_body
  pr_body="Closes #${issue}

${title}

此 PR 由 issue #${issue} 驱动。"

  if gh pr create --title "${type}(#${issue}): ${title}" --body "$pr_body" --base main --head "$branch" 2>&1; then
    ok "PR 已创建"
  else
    err "PR 创建失败（PAT 可能缺 Pull requests 权限）"
    echo ""
    echo "  请手动创建 PR："
    echo "  https://github.com/${REPO}/pull/new/${branch}?base=main&head=${branch}"
    echo ""
    echo "  PR 标题: ${type}(#${issue}): ${title}"
    echo "  PR 正文: Closes #${issue}"
  fi
}

# ── status: 查看当前工作流状态 ──
cmd_status() {
  if [[ ! -f "$STATE_FILE" ]]; then
    err "无工作流状态"
    exit 1
  fi
  source "$STATE_FILE"
  info "工作流状态"
  log "issue: #${issue} - ${title}"
  log "分支: $branch"
  log "类型: $type"
  log "当前分支: $(git branch --show-current)"
  if git show-ref --verify --quiet "refs/remotes/origin/$branch"; then
    log "远程分支: 已推送"
  else
    log "远程分支: 未推送"
  fi
  local unpushed
  unpushed="$(git log --oneline origin/main..HEAD 2>/dev/null | wc -l || echo 0)"
  log "本地未推送提交: ${unpushed}"
}

# ── close: 关闭 issue（PR 合并后）──
cmd_close() {
  load_state
  info "关闭 issue #${issue}"
  gh issue close "$issue" 2>&1 && ok "issue #${issue} 已关闭" || err "关闭失败（可能已关闭或无权限）"
  cleanup_state
  ok "工作流完成"
}

# ── run: 一键全流程（自动模式）──
cmd_run() {
  local issue="${1:-}"
  if [[ -z "$issue" ]]; then
    err "用法: scripts/issue-flow.sh run <issue_number>"
    exit 1
  fi

  info "一键工作流: issue #${issue}"

  # Step 1: start
  cmd_start "$issue"
  echo ""

  # Step 2: 提示实现代码
  info "请实现代码修改，完成后按 Enter 继续..."
  read -r

  # Step 3: test
  cmd_test
  echo ""

  # Step 4: commit
  cmd_commit
  echo ""

  # Step 5: push
  cmd_push
  echo ""

  # Step 6: pr
  cmd_pr
  echo ""

  info "工作流完成"
  log "PR 已创建，等待 CI 和 review"
  log "合并后运行: scripts/issue-flow.sh close  # 关闭 issue"
}

# ── 主入口 ──
case "${1:-}" in
  list)   cmd_list ;;
  start)  cmd_start "${2:-}" ;;
  test)   cmd_test ;;
  commit) cmd_commit ;;
  push)   cmd_push ;;
  pr)     cmd_pr ;;
  status) cmd_status ;;
  close)  cmd_close ;;
  run)    cmd_run "${2:-}" ;;
  *)
    echo "WAFrame Issue 工作流"
    echo ""
    echo "用法: scripts/issue-flow.sh <command> [args]"
    echo ""
    echo "命令:"
    echo "  list              列出 open issue"
    echo "  start <issue>     拉取 issue、创建分支"
    echo "  test              运行类型检查 + 前端构建"
    echo "  commit            提交（钩子自动验证格式）"
    echo "  push              推送当前分支"
    echo "  pr                创建 PR（失败则提示手动）"
    echo "  status            查看当前工作流状态"
    echo "  close             关闭 issue（PR 合并后）"
    echo "  run <issue>       一键全流程（交互式）"
    echo ""
    echo "典型流程（分步）:"
    echo "  scripts/issue-flow.sh list              # 找 issue"
    echo "  scripts/issue-flow.sh start 17          # 拉取并建分支"
    echo "  # ... 实现代码修改 ..."
    echo "  scripts/issue-flow.sh test              # 验证"
    echo "  scripts/issue-flow.sh commit            # 提交"
    echo "  scripts/issue-flow.sh push              # 推送"
    echo "  scripts/issue-flow.sh pr                # 创建 PR"
    echo "  scripts/issue-flow.sh close             # 关闭 issue"
    echo ""
    echo "典型流程（一键）:"
    echo "  scripts/issue-flow.sh run 17            # 全流程"
    exit 1
    ;;
esac
