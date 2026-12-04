#!/usr/bin/env bash
# WAFrame release 构建（最高优化 + 签名），产出可直接分发的 APK
#
#   scripts/build-release.sh              # 只打 arm64-v8a（交付机用，默认最快）
#   scripts/build-release.sh --universal  # 四个 ABI 全打（兼容老 32 位设备，慢 4 倍）
#
# 为什么走 tauri CLI 而不是直接 ./gradlew：
#   gen/android/buildSrc 里的 rustBuild* 任务实际上是调
#   `pnpm tauri android android-studio-script`，它需要一个由 tauri CLI 建立的
#   WebSocket 会话；直接跑 gradlew 会报 "failed to build WebSocket client:
#   ConnectionRefused (os error 111)"。所以必须让 CLI 当"宿主"。
#   而 WryActivity 的补丁写在 app/build.gradle.kts 的 patchWryActivity 钩子里，
#   CLI 重新生成 generated/ 之后、Kotlin 编译之前会自动重打，不会丢（见 docs/build.md 坑 #1）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

UNIVERSAL=0
for arg in "$@"; do
  [[ "$arg" == "--universal" ]] && UNIVERSAL=1
done

echo "==> 签名材料"
scripts/gen-keystore.sh

echo "==> 前端构建（tsc + vite build）"
./node_modules/.bin/tsc --noEmit
./node_modules/.bin/vite build

echo "==> Rust + Android 构建（release：opt3 / fat LTO / codegen-units=1 / panic=abort / strip）"
if [[ $UNIVERSAL -eq 1 ]]; then
  ./node_modules/.bin/tauri android build --apk
else
  ./node_modules/.bin/tauri android build --apk --target aarch64
fi

echo "==> 产物"
find src-tauri/gen/android/app/build/outputs/apk -name "*.apk" -newermt '-2 hours' \
  -printf '%T@ %s %p\n' 2>/dev/null | sort -rn | head -5 | awk '{printf "%.1f MB  %s\n", $2/1048576, $3}' || true
