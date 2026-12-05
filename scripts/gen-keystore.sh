#!/usr/bin/env bash
# 生成 release 签名材料（幂等：已存在就跳过）
#
#   gen/android/waframe-release.jks   RSA 4096 / 10950 天
#   gen/android/keystore.properties   随机密码，chmod 600
#
# ⚠ 这两个文件不入库（见 .gitignore）。丢了 = 换签名 = 不能覆盖升级，请单独备份。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
KS_DIR="$ROOT/src-tauri/gen/android"
KS="$KS_DIR/waframe-release.jks"
PROPS="$KS_DIR/keystore.properties"

if [[ -f "$KS" && -f "$PROPS" ]]; then
  echo "==> 签名材料已存在，跳过：$KS"
  exit 0
fi

PW="$(head -c 64 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)"
keytool -genkeypair -v \
  -keystore "$KS" -alias waframe \
  -keyalg RSA -keysize 4096 -validity 10950 \
  -storetype PKCS12 \
  -storepass "$PW" -keypass "$PW" \
  -dname "CN=WAFrame, OU=Dev, O=WAFrame" >/dev/null

cat > "$PROPS" <<EOF
storeFile=waframe-release.jks
storePassword=$PW
keyAlias=waframe
keyPassword=$PW
EOF
chmod 600 "$PROPS" "$KS"
echo "==> 已生成签名材料：$KS（凭据见 keystore.properties，请备份）"
