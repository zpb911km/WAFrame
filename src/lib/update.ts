/**
 * 端侧自动更新：启动时检查 GitHub Release（原生多源回退），有新版则在
 * 主页图标上显示红点；下载/安装统一在「关于」页完成（不再用横幅）。
 *
 * 线程模型：原生 checkUpdate() 立即返回（queued），网络在原生后台线程跑，
 * 结果经 window.__onWfUpdateResult(json) 回传 —— 不阻塞首屏。
 */

interface UpdateInfo {
  has_update: boolean;
  latest_version: string;
  latest_code: number;
  local_version: string;
  local_code: number;
  apk_url: string;
  error?: string;
  /** 安装事件（install_opened / install_failed），非检查结果 */
  event?: string;
}

declare global {
  interface Window {
    __wfUpdateHost?: {
      checkUpdate(): string;
      downloadAndInstall(url: string): string;
      getLocalVersion(): string;
    };
    /** 原生检查完成后回传（JSON 字符串） */
    __onWfUpdateResult?: (json: string) => void;
  }
}

/** 结果处理器：启动检查默认走红点；关于页手动检查时临时替换 */
let resultHandler: (info: UpdateInfo) => void = showUpdateDot;

/** 启动时检查更新（不阻塞首屏；有新版 → 图标红点） */
export function checkForUpdate(handler?: (info: UpdateInfo) => void): void {
  const host = window.__wfUpdateHost;
  if (!host) return; // 非 Android 环境，静默跳过

  if (handler) resultHandler = handler;

  try {
    host.checkUpdate(); // 立即返回，结果异步回传
  } catch (e) {
    console.warn("update check error:", e);
    handler?.({
      has_update: false,
      latest_version: "",
      latest_code: 0,
      local_version: "",
      local_code: 0,
      apk_url: "",
      error: String(e),
    });
  }
}

/** 结果入口：原生后台线程完成后调用 */
export function handleUpdateResult(json: string): void {
  let info: UpdateInfo;
  try {
    info = JSON.parse(json);
  } catch (e) {
    console.warn("update result parse error:", e);
    return;
  }
  // 安装事件（install_opened / install_failed）：走独立通道，不当 UpdateInfo
  if (typeof info.event === "string") {
    installListener?.(info.event, info.error);
    return;
  }
  // 错误也送处理器：关于页要显示「检查失败」；默认处理器（红点）自行忽略
  if (info.error) {
    resultHandler({ ...info, has_update: false });
    return;
  }
  resultHandler(info);
}

/** 安装事件监听（关于页下载流程用；install_opened / install_failed） */
let installListener: ((event: string, error?: string) => void) | null = null;

export function setInstallListener(fn: ((event: string, error?: string) => void) | null): void {
  installListener = fn;
}

/** 主页图标红点：有新版时挂上（点图标进关于页完成更新） */
export function showUpdateDot(): void {
  const btn = document.getElementById("about-btn");
  if (btn) btn.classList.add("has-update");
}

/** 无新版 / 检查失败：撤掉红点 */
export function hideUpdateDot(): void {
  const btn = document.getElementById("about-btn");
  if (btn) btn.classList.remove("has-update");
}

/**
 * 下载并安装（关于页调用）。DownloadManager 在原生侧排队，
 * 成功后原生直接调起系统安装器（应用随后被替换重启）。
 * 返回 ok=false 时带 error，供页面提示重试。
 */
export function downloadUpdate(apkUrl: string): { ok: boolean; error?: string } {
  const host = window.__wfUpdateHost;
  if (!host || !apkUrl) return { ok: false, error: "no apk url" };
  try {
    return JSON.parse(host.downloadAndInstall(apkUrl));
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}