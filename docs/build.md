# 构建

```bash
scripts/build-android.sh        # debug
scripts/build-release.sh        # release（签名 + 最高优化）
scripts/build-release.sh --universal  # 四个 ABI（慢 4 倍）
```

必须由 tauri CLI 当宿主（直接 `./gradlew` 会报 WebSocket ConnectionRefused）。

签名：`scripts/gen-keystore.sh` 生成 keystore + properties（不入库）。丢了 = 换签名 = 不能覆盖升级。

ABI：只打 arm64-v8a。
