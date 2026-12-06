#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════
# WAFrame Issue 驱动工作流 — 状态机
#
# 设计理念：脚本是状态机，我是执行者。
#   脚本告诉我"现在该做什么"，我做完告诉脚本"done"，脚本推进到下一状态。
#   跨会话可恢复：状态持久化在 .issue-flow.state。
#
# 状态流转:
#   idle → branch → coded → tested → committed → pushed → pr → ci → merged
#   merged 是终态（发布是独立命令，不自动触发）
#
# 用法:
#   scripts/issue-flow.sh list              列出 open issue
#   scripts/issue-flow.sh start <issue>     启动工作流（拉取 issue + 建分支）
#   scripts/issue-flow.sh next              告诉下一步该做什么
#   scripts/issue-flow.sh done              标记当前步骤完成，推进状态
#   scripts/issue-flow.sh status            查看当前状态
#   scripts/issue-flow.sh abort             中止工作流
#   scripts/issue-flow.sh release           发布（打 tag + 推送，触发 Release）
# ═══════════════════════════════════════════════════════════════
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REPO="zpb911km/WAFrame"
STATE_FILE=".issue-flow.state"

# ── 状态定义 ──
STATE_IDLE=0
STATE_BRANCH=1
STATE_CODED=2
STATE_TESTED=3
STATE_COMMITTED=4
STATE_PUSHED=5
STATE_PR=6
STATE_CI=7
STATE_MERGED=8

STATE_NAMES=(
  "idle"       # 0
  "branch"     # 1  分支已创建
  "coded"      # 2  代码已修改
  "tested"     # 3  测试通过
  "committed"  # 4  已提交
  "pushed"     # 5  已推送
  "pr"         # 6  PR 已创建
  "ci"         # 7  CI 通过
  "merged"     # 8  已合并到 main（终态，发布是独立命令）
)

# ── 辅助 ──
log()  { echo "  $*"; }
ok()   { echo "✓ $*"; }
err()  { echo "✗ $*" >&2; }
info() { echo ""; echo "══ $* ══"; }

save_state() {
  cat > "$STATE_FILE" <<EOF
state=$1
issue=$2
branch=$3
type=$4
title=$5
pr_number=$6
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

safe_branch_name() {
  echo "$1" | tr ' /' '__' | tr -cd 'a-zA-Z0-9_-' | head -c 30
}

ensure_desc_len() {
  local desc="$1"
  if [[ ${#desc} -lt 10 ]]; then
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

# ── start: 启动工作流 ──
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
    err "无法获取 issue #${issue}"
    exit 1
  fi

  local title type branch
  title="$(echo "$issue_data" | jq -r '.title')"
  local labels
  labels="$(echo "$issue_data" | jq -r '.labels | map(.name) | join(",")')"

  if echo "$labels" | grep -q "bug"; then
    type="fix"
  elif echo "$labels" | grep -q "feature"; then
    type="feat"
  elif echo "$labels" | grep -q "docs"; then
    type="docs"
  elif echo "$labels" | grep -q "chore"; then
    type="chore"
  else
    type="fix"
  fi

  branch="${type}/${issue}-$(safe_branch_name "$title")"

  info "issue 详情"
  echo "$issue_data" | jq -r '"  #\(.number) \(.title)\n  state: \(.state)\n  labels: \(.labels | map(.name) | join(", "))\n  body:\n\(.body)"'
  log "分支: $branch"
  log "类型: $type"

  if git show-ref --verify --quiet "refs/heads/$branch"; then
    log "分支已存在，切换到 $branch"
    git checkout "$branch" 2>/dev/null
  else
    git checkout main 2>/dev/null || git checkout master 2>/dev/null || true
    git checkout -b "$branch"
  fi

  save_state "$STATE_BRANCH" "$issue" "$branch" "$type" "$title" ""
  ok "工作流已启动：issue #${issue} → 分支 $branch"
  echo ""
  cmd_next
}

# ── next: 告诉下一步该做什么 ──
cmd_next() {
  load_state

  case "$state" in
    "$STATE_BRANCH")
      info "状态: branch — 分支已创建"
      echo ""
      echo "  ▶ 下一步：实现代码修改"
      echo "    修改 src/ 或 src-tauri/ 下的代码"
      echo "    完成后运行: scripts/issue-flow.sh done"
      echo ""
      ;;
    "$STATE_CODED")
      info "状态: coded — 代码已修改"
      echo ""
      echo "  ▶ 下一步：运行测试"
      echo "    脚本会自动运行 tsc + vite build"
      echo "    完成后运行: scripts/issue-flow.sh done"
      echo ""
      ;;
    "$STATE_TESTED")
      info "状态: tested — 测试通过"
      echo ""
      echo "  ▶ 下一步：提交"
      echo "    脚本会自动 add + commit"
      echo "    完成后运行: scripts/issue-flow.sh done"
      echo ""
      ;;
    "$STATE_COMMITTED")
      info "状态: committed — 已提交"
      echo ""
      echo "  ▶ 下一步：推送分支"
      echo "    脚本会自动 git push"
      echo "    完成后运行: scripts/issue-flow.sh done"
      echo ""
      ;;
    "$STATE_PUSHED")
      info "状态: pushed — 已推送"
      echo ""
      echo "  ▶ 下一步：创建 PR"
      echo "    脚本会自动创建 PR"
      echo "    完成后运行: scripts/issue-flow.sh done"
      echo ""
      ;;
    "$STATE_PR")
      info "状态: pr — PR 已创建 (#${pr_number})"
      echo ""
      echo "  ▶ 下一步：等待 CI 通过"
      echo "    脚本会自动轮询 CI"
      echo "    完成后运行: scripts/issue-flow.sh done"
      echo ""
      ;;
    "$STATE_CI")
      info "状态: ci — CI 已通过"
      echo ""
      echo "  ▶ 下一步：合并 PR"
      echo "    脚本会自动合并"
      echo "    完成后运行: scripts/issue-flow.sh done"
      echo ""
      ;;
    "$STATE_MERGED")
      info "状态: merged — 已合并到 main（终态）"
      echo ""
      ok "工作流完成！issue #${issue} 已合并"
      echo ""
      echo "  如需发布新版本（打 tag + Release）："
      echo "    scripts/issue-flow.sh release"
      echo ""
      echo "  清理工作流状态："
      echo "    scripts/issue-flow.sh abort"
      echo ""
      ;;
    *)
      err "未知状态: $state"
      exit 1
      ;;
  esac
}

# ── done: 标记当前步骤完成，推进状态 ──
cmd_done() {
  load_state

  case "$state" in
    "$STATE_BRANCH")
      # branch → coded: 验证有代码变更
      if [[ -z "$(git status --porcelain)" ]]; then
        err "没有待提交的变更 — 请先实现代码修改"
        exit 1
      fi
      save_state "$STATE_CODED" "$issue" "$branch" "$type" "$title" "$pr_number"
      ok "branch → coded"
      cmd_next
      ;;
    "$STATE_CODED")
      # coded → tested: 运行测试
      info "运行测试..."
      if ./node_modules/.bin/tsc --noEmit 2>&1; then
        ok "类型检查通过"
      else
        err "类型检查失败"
        exit 1
      fi
      if ./node_modules/.bin/vite build >/dev/null 2>&1; then
        ok "前端构建通过"
      else
        err "前端构建失败"
        exit 1
      fi
      save_state "$STATE_TESTED" "$issue" "$branch" "$type" "$title" "$pr_number"
      ok "coded → tested"
      cmd_next
      ;;
    "$STATE_TESTED")
      # tested → committed: 提交
      if [[ -z "$(git status --porcelain)" ]]; then
        err "没有待提交的变更"
        exit 1
      fi
      local desc
      desc="$(ensure_desc_len "$title")"
      git add -A
      git commit -m "${type}(#${issue}): ${desc}"
      ok "已提交: ${type}(#${issue}): ${desc}"
      save_state "$STATE_COMMITTED" "$issue" "$branch" "$type" "$title" "$pr_number"
      ok "tested → committed"
      cmd_next
      ;;
    "$STATE_COMMITTED")
      # committed → pushed: 推送
      git push origin "$branch" 2>&1
      ok "分支已推送"
      save_state "$STATE_PUSHED" "$issue" "$branch" "$type" "$title" "$pr_number"
      ok "committed → pushed"
      cmd_next
      ;;
    "$STATE_PUSHED")
      # pushed → pr: 创建 PR
      info "创建 PR: $branch → main"
      local pr_body
      pr_body="Closes #${issue}

${title}

此 PR 由 issue #${issue} 驱动。"

      local pr_output
      pr_output="$(gh pr create --title "${type}(#${issue}): ${title}" --body "$pr_body" --base main --head "$branch" 2>&1)" || {
        err "PR 创建失败: $pr_output"
        echo ""
        echo "  请手动创建 PR："
        echo "  https://github.com/${REPO}/pull/new/${branch}?base=main&head=${branch}"
        echo "  PR 标题: ${type}(#${issue}): ${title}"
        echo "  PR 正文: Closes #${issue}"
        echo "  创建后运行: scripts/issue-flow.sh done"
        exit 1
      }
      local pr_num
      pr_num="$(echo "$pr_output" | grep -oP 'pull/\K[0-9]+' | head -1)"
      if [[ -z "$pr_num" ]]; then
        pr_num="$(gh pr list --head "$branch" --json number --jq '.[0].number' 2>/dev/null || echo "")"
      fi
      save_state "$STATE_PR" "$issue" "$branch" "$type" "$title" "${pr_num:-0}"
      ok "PR 已创建: #${pr_num:-?}"
      cmd_next
      ;;
    "$STATE_PR")
      # pr → ci: 轮询 CI
      info "等待 CI 通过..."
      local pr_num="$pr_number"
      if [[ -z "$pr_num" || "$pr_num" == "0" ]]; then
        err "PR 编号未知，无法等待 CI"
        exit 1
      fi

      local max_wait=300
      local waited=0
      local ci_status
      while [[ $waited -lt $max_wait ]]; do
        ci_status="$(gh pr checks "$pr_num" --json bucket 2>/dev/null || echo '[]')"
        local pending
        pending="$(echo "$ci_status" | jq '[.[] | select(.bucket=="pending")] | length' 2>/dev/null || echo "1")"
        local fail
        fail="$(echo "$ci_status" | jq '[.[] | select(.bucket=="fail")] | length' 2>/dev/null || echo "0")"

        if [[ "$fail" -gt 0 ]]; then
          err "CI 有失败检查"
          echo "$ci_status" | jq -r '.[] | select(.bucket=="fail") | "  ✗ \(.name)"'
          echo ""
          echo "  CI 失败，请修复后重新推送，再运行: scripts/issue-flow.sh done"
          exit 1
        fi

        if [[ "$pending" -eq 0 ]]; then
          ok "CI 全部通过"
          break
        fi

        printf "  等待中... (%ds)  pending=%s fail=%s\n" "$waited" "$pending" "$fail"
        sleep 10
        waited=$((waited + 10))
      done

      if [[ $waited -ge $max_wait ]]; then
        err "CI 等待超时（5 分钟）"
        echo "  请手动检查: https://github.com/${REPO}/pull/${pr_num}/checks"
        echo "  CI 通过后运行: scripts/issue-flow.sh done"
        exit 1
      fi

      save_state "$STATE_CI" "$issue" "$branch" "$type" "$title" "$pr_num"
      ok "pr → ci"
      cmd_next
      ;;
    "$STATE_CI")
      # ci → merged: 合并 PR
      info "合并 PR #${pr_number}..."
      if gh pr merge "$pr_number" --squash --delete-branch 2>&1; then
        ok "PR #${pr_number} 已合并（squash）"
      else
        err "合并失败"
        echo "  请手动合并: https://github.com/${REPO}/pull/${pr_number}"
        echo "  合并后运行: scripts/issue-flow.sh done"
        exit 1
      fi
      git checkout main 2>/dev/null || true
      git pull origin main 2>/dev/null || true
      save_state "$STATE_MERGED" "$issue" "$branch" "$type" "$title" "$pr_number"
      ok "ci → merged"
      cmd_next
      ;;
    "$STATE_MERGED")
      info "已合并，无需进一步操作"
      echo ""
      echo "  如需发布: scripts/issue-flow.sh release"
      echo "  清理状态: scripts/issue-flow.sh abort"
      ;;
    *)
      err "未知状态: $state"
      exit 1
      ;;
  esac
}

# ── bump_version: 同步版本号到三个文件 ──
bump_version() {
  local new_ver="$1"
  sed -i "s/\"version\": \"[0-9.]*\"/\"version\": \"${new_ver}\"/" package.json
  sed -i "s/\"version\": \"[0-9.]*\"/\"version\": \"${new_ver}\"/" src-tauri/tauri.conf.json
  sed -i "s/^version = \"[0-9.]*\"/version = \"${new_ver}\"/" src-tauri/Cargo.toml
  ok "版本号已同步 → ${new_ver}"
}

# ── publish: 发布（打 tag + 推送 + 等待 Release）──
# 可独立使用（无需 issue 工作流状态），也可从 release 命令调用
cmd_publish() {
  local bump_type="${1:-patch}"
  local latest_tag
  latest_tag="$(git describe --tags --abbrev=0 2>/dev/null || echo "v0.0.0")"
  local major minor patch
  major="$(echo "$latest_tag" | sed 's/v\([0-9]*\)\.\([0-9]*\)\.\([0-9]*\)/\1/')"
  minor="$(echo "$latest_tag" | sed 's/v\([0-9]*\)\.\([0-9]*\)\.\([0-9]*\)/\2/')"
  patch="$(echo "$latest_tag" | sed 's/v\([0-9]*\)\.\([0-9]*\)\.\([0-9]*\)/\3/')"

  case "$bump_type" in
    major) major=$((major + 1)); minor=0; patch=0 ;;
    minor) minor=$((minor + 1)); patch=0 ;;
    patch) patch=$((patch + 1)) ;;
    *) err "未知 bump 类型: $bump_type（用 major/minor/patch）"; exit 1 ;;
  esac
  local new_tag="v${major}.${minor}.${patch}"

  info "版本: $latest_tag → $new_tag (bump: $bump_type)"

  bump_version "${new_tag#v}"

  git add -A
  git commit -m "chore(release): 版本号 → ${new_tag}"

  # 走 PR 推 main（遵守分支保护）
  local rel_branch="release/${new_tag}"
  git checkout -b "$rel_branch"
  git push origin "$rel_branch" 2>&1
  local pr_output
  pr_output="$(gh pr create --title "chore(release): ${new_tag}" --body "版本号同步至 ${new_tag}" --base main --head "$rel_branch" 2>&1)" || true
  local pr_num
  pr_num="$(echo "$pr_output" | grep -oP 'pull/\K[0-9]+' | head -1)"
  if [[ -z "$pr_num" ]]; then
    pr_num="$(gh pr list --head "$rel_branch" --json number --jq '.[0].number' 2>/dev/null || echo "0")"
  fi

  info "等待 PR #${pr_num:-?} CI..."
  local max_wait=300 waited=0
  while [[ $waited -lt $max_wait ]]; do
    local fail pending
    fail="$(gh pr checks "$pr_num" --json bucket 2>/dev/null | jq '[.[] | select(.bucket=="fail")] | length' 2>/dev/null || echo "1")"
    pending="$(gh pr checks "$pr_num" --json bucket 2>/dev/null | jq '[.[] | select(.bucket=="pending")] | length' 2>/dev/null || echo "1")"
    [[ "$fail" -gt 0 ]] && { err "CI 失败"; exit 1; }
    [[ "$pending" -eq 0 ]] && break
    printf "  等待... (%ds)\n" "$waited"; sleep 10; waited=$((waited + 10))
  done

  info "合并 PR #${pr_num:-?}..."
  gh pr merge "$pr_num" --merge --delete-branch 2>&1 || { err "合并失败"; exit 1; }
  git checkout main 2>/dev/null || true
  git pull origin main 2>/dev/null || true

  info "打 tag ${new_tag}..."
  git tag "$new_tag"
  git push origin "$new_tag" 2>&1

  info "等待 Release workflow..."
  local run_id
  run_id="$(gh run list --workflow=Release --branch "$new_tag" --json databaseId --jq '.[0].databaseId' 2>/dev/null || echo "")"
  if [[ -n "$run_id" ]]; then
    gh run watch "$run_id" --exit-status 2>&1 || { err "Release workflow 失败"; exit 1; }
  fi

  ok "发布完成: ${new_tag}"
  log "Release: https://github.com/${REPO}/releases/tag/${new_tag}"
}

# ── release: 发布（由 issue 工作流触发）──
cmd_release() {
  load_state
  if [[ "$state" != "$STATE_MERGED" ]]; then
    err "发布需要工作流处于 merged 状态（先完成 issue 工作流）"
    exit 1
  fi
  local bump_type="patch"
  [[ "$type" == "feat" ]] && bump_type="minor"
  cmd_publish "$bump_type"
  cleanup_state
  ok "工作流状态已清理"
}

# ── status: 查看当前状态 ──
cmd_status() {
  if [[ ! -f "$STATE_FILE" ]]; then
    ok "无活跃工作流（idle）"
    exit 0
  fi
  source "$STATE_FILE"
  local state_name="${STATE_NAMES[$state]:-unknown}"
  info "工作流状态: $state_name"
  log "issue: #${issue} - ${title}"
  log "分支: $branch"
  log "类型: $type"
  log "PR: #${pr_number:-未创建}"
  log "当前分支: $(git branch --show-current 2>/dev/null || echo '?')"
}

# ── abort: 中止工作流 ──
cmd_abort() {
  if [[ -f "$STATE_FILE" ]]; then
    cleanup_state
    ok "工作流已中止"
  else
    ok "无活跃工作流"
  fi
}

# ── 主入口 ──
case "${1:-}" in
  list)    cmd_list ;;
  start)   cmd_start "${2:-}" ;;
  next)    cmd_next ;;
  done)    cmd_done ;;
  release) cmd_release ;;
  publish)  cmd_publish "${2:-patch}" ;;
  status)  cmd_status ;;
  abort)   cmd_abort ;;
  *)
    cat <<EOF
WAFrame Issue 驱动工作流 — 状态机

用法: scripts/issue-flow.sh <command> [args]

命令:
  list              列出 open issue
  start <issue>     启动工作流（拉取 issue + 建分支）
  next              告诉下一步该做什么
  done              标记当前步骤完成，推进状态
  release           发布（由 issue 工作流触发，feat→minor / fix→patch）
  publish [type]    独立发布（major/minor/patch，默认 patch）
  status            查看当前状态
  abort             中止工作流

典型流程:
  scripts/issue-flow.sh list              # 找 issue
  scripts/issue-flow.sh start 17          # 启动工作流
  # ... 实现代码修改 ...
  scripts/issue-flow.sh done              # 测试+提交+推送+PR+CI+合并
  # 合并后停住，等你决定是否发布
  scripts/issue-flow.sh release           # 需要发布时手动触发
  scripts/issue-flow.sh abort             # 清理状态

独立发布（无需 issue）:
  scripts/issue-flow.sh publish patch     # 发补丁版
  scripts/issue-flow.sh publish minor     # 发功能版

跨会话恢复:
  scripts/issue-flow.sh status            # 查看状态
  scripts/issue-flow.sh next              # 继续
EOF
    exit 1
    ;;
esac