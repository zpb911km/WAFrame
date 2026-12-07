/**
 * 端侧自动更新：启动检查 GitHub Release（原生多源回退）+ 定时轮询 + onResume 补查；
 * 只在**确切**得知有更新时亮红点（未知/失败不亮）；结果模块级缓存供关于页直显；
 * 下载走原生后台线程（通知栏进度），完成自动调系统安装器。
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

/** 默认结果处理器（启动轮询用）：仅当**确切**得知有更新才亮红点；未知/失败一律不亮 */
let resultHandler: (info: UpdateInfo) => void = (info) => {
  if (info.has_update && !info.error) showUpdateDot();
  else hideUpdateDot();
};

/** 恢复默认处理器（关于页手动检查后调回，避免临时处理器残留给后续轮询） */
export function resetResultHandler(): void {
  resultHandler = (info) => {
    if (info.has_update && !info.error) showUpdateDot();
    else hideUpdateDot();
  };
}

/** 启动时检查更新（不阻塞首屏；有新版 → 图标红点） */
export function checkForUpdate(handler?: (info: UpdateInfo) => void): void {
  const host = window.__wfUpdateHost;
  if (!host) return; // 非 Android 环境，静默跳过

  if (handler) resultHandler = (info) => {
    handler(info);
    resetResultHandler(); // 本次结果送达后立刻恢复默认，避免临时处理器残留给轮询
  };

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

/** 最近一次**成功**的检查结果（失败/未知不缓存，关于页据此直显） */
let cachedUpdate: UpdateInfo | null = null;

/** 读取缓存结果：null = 尚未成功获取过源信息 */
export function getCachedUpdate(): UpdateInfo | null {
  return cachedUpdate;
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
  // 成功结果先落缓存（失败不覆盖旧缓存），再送处理器
  if (!info.error) cachedUpdate = info;
  // 错误也送处理器：关于页要显示「检查失败」；默认处理器（红点）自行忽略
  if (info.error) {
    resultHandler({ ...info, has_update: false });
    return;
  }
  resultHandler(info);
}

/** 定时轮询：intervalMs 毫秒查一次（默认 5 分钟）。WebView 存活期内有效 */
let pollingTimer: number | null = null;

export function startUpdatePolling(intervalMs = 5 * 60 * 1000): void {
  if (pollingTimer !== null) return; // 已启动
  pollingTimer = window.setInterval(() => {
    const host = window.__wfUpdateHost;
    if (host) {
      try {
        host.checkUpdate();
      } catch (e) {
        console.warn("update poll error:", e);
      }
    }
  }, intervalMs);
}

/** 立即补查一次（应用 onResume 时由原生调用） */
export function pollUpdateNow(): void {
  const host = window.__wfUpdateHost;
  if (host) {
    try {
      host.checkUpdate();
    } catch (e) {
      console.warn("update poll error:", e);
    }
  }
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
 * 下载并安装（关于页调用）。原生后台线程下载（通知栏进度），
 * 完成后自动调起系统安装器（应用随后被替换重启）—— 不需停留在本页。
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