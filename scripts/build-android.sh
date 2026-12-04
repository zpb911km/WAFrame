#!/usr/bin/env bash
# WAFrame Android debug 构建（开发自测用）
#
# 为什么必须走 `tauri android build`（CLI 当宿主）而不是 `./gradlew` 直调：
#   gen/android/buildSrc 里的 rustBuild* 任务内部是
#   `pnpm tauri android android-studio-script`，它需要一个由 tauri CLI
#   建立的 WebSocket 会话；直接跑 gradlew 时没人给它这个会话，于是报
#     failed to build WebSocket client: ConnectionRefused (os error 111)
#   —— debug 和 release 都会命中（2026-11 实测，早期版本 debug 尚可直跑，现已不行）。
#
# 走 CLI 的代价是：构建末尾会重新生成 generated/ 源码（见 docs/build.md 坑 #1）。
# 该代价已被 `app/build.gradle.kts` 的 patchWryActivity 钩子抵消 —— 补丁在
# Kotlin 编译前自动重打，所以不必再为了保补丁而绕开 CLI。
#
# 用法：scripts/build-android.sh [--universal]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

UNIVERSAL=0
for arg in "$@"; do
  [[ "$arg" == "--universal" ]] && UNIVERSAL=1
done

echo "==> 前端构建 (tsc + vite build)"
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/vite build

echo "==> Rust + Android 构建（debug）"
if [[ $UNIVERSAL -eq 1 ]]; then
  ./node_modules/.bin/tauri android build --apk --debug
else
  ./node_modules/.bin/tauri android build --apk --debug --target aarch64
fi

echo "==> 产物"
find src-tauri/gen/android/app/build/outputs/apk -name "*debug*.apk" -newermt '-2 hours' \
  -printf '%T@ %s %p\n' 2>/dev/null | sort -rn | head -3 \
  | awk '{printf "%.1f MB  %s\n", $2/1048576, $3}' || true
