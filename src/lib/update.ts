/**
 * 端侧自动更新：启动时检查 GitHub Release，有新版则显示横幅。
 * 用户确认后调原生桥下载 APK 并调起安装。
 */

interface UpdateInfo {
  has_update: boolean;
  latest_version: string;
  latest_code: number;
  local_code: number;
  apk_url: string;
  error?: string;
}

declare global {
  interface Window {
    __wfUpdateHost?: {
      checkUpdate(): string;
      downloadAndInstall(url: string): string;
    };
  }
}

let bannerEl: HTMLElement | null = null;

/** 启动时检查更新 */
export async function checkForUpdate(): Promise<void> {
  const host = window.__wfUpdateHost;
  if (!host) return; // 非 Android 环境，静默跳过

  try {
    const raw = host.checkUpdate();
    const info: UpdateInfo = JSON.parse(raw);

    if (info.error) {
      console.warn("update check failed:", info.error);
      return;
    }
    if (!info.has_update) return;

    showBanner(info);
  } catch (e) {
    console.warn("update check error:", e);
  }
}

/** 显示更新横幅 */
function showBanner(info: UpdateInfo): void {
  // 移除旧横幅
  hideBanner();

  bannerEl = document.createElement("div");
  bannerEl.className = "update-banner";
  bannerEl.innerHTML = `
    <span class="update-text">发现新版本 ${info.latest_version}（当前 ${info.local_code}）</span>
    <button class="update-btn">更新</button>
    <button class="update-dismiss">✕</button>
  `;

  document.body.prepend(bannerEl);

  const updateBtn = bannerEl.querySelector(".update-btn") as HTMLButtonElement;
  const dismissBtn = bannerEl.querySelector(".update-dismiss") as HTMLButtonElement;

  updateBtn.addEventListener("click", () => {
    if (!info.apk_url) return;
    const host = window.__wfUpdateHost;
    if (!host) return;
    try {
      const result = JSON.parse(host.downloadAndInstall(info.apk_url));
      if (!result.ok) {
        console.error("download failed:", result.error);
        updateBtn.textContent = "下载失败";
        updateBtn.disabled = true;
      } else {
        updateBtn.textContent = "下载中…";
        updateBtn.disabled = true;
      }
    } catch (e) {
      console.error("download error:", e);
      updateBtn.textContent = "下载失败";
      updateBtn.disabled = true;
    }
  });

  dismissBtn.addEventListener("click", hideBanner);
}

function hideBanner(): void {
  if (bannerEl) {
    bannerEl.remove();
    bannerEl = null;
  }
}
