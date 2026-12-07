/**
 * 关于页 —— 顶栏 brand-mark 的落点。
 *
 * 风格与「粘贴新建」一致：openSheet 浮层 + lib/back 返回键栈，
 * 不引 UI 框架（docs/architecture.md 第 6 节的无框架约定）。
 *
 * 内容三块：本地版本（原生 BuildConfig）、GitHub 仓库、手动检查更新。
 * 打开即读 lib/update 的缓存结果直显（启动轮询已备好，进页零等待）；
 * 有新版直接给下载按钮，下载走原生后台线程 + 通知栏进度，完成自动调系统安装器。
 */

import { openSheet, toast } from "./lib/ui";
import { pushBackHandler } from "./lib/back";
import {
  checkForUpdate,
  downloadUpdate,
  getCachedUpdate,
  hideUpdateDot,
  setInstallListener,
  showUpdateDot,
} from "./lib/update";
import { openUrl } from "@tauri-apps/plugin-opener";

const REPO_URL = "https://github.com/zpb911km/WAFrame";

type UpdateInfo = {
  has_update: boolean;
  latest_version: string;
  latest_code: number;
  local_version: string;
  local_code: number;
  apk_url: string;
  error?: string;
};

export function openAbout(): void {
  const content = document.createElement("div");
  content.className = "about";
  content.innerHTML = `
    <div class="about-head">
      <span class="about-mark" aria-hidden="true"><svg><use href="#ic-logo"/></svg></span>
      <div class="about-text">
        <div class="about-name">WAFrame</div>
        <div class="about-tagline">便携 Web 应用基座</div>
      </div>
    </div>
    <dl class="about-meta">
      <div class="about-row"><dt>版本</dt><dd data-role="version">读取中…</dd></div>
      <div class="about-row"><dt>仓库</dt><dd class="about-repo">zpb911km/WAFrame</dd></div>
    </dl>
    <div class="about-status" data-role="status" hidden></div>
    <button class="btn contained" type="button" data-act="download" hidden>下载更新</button>
    <div class="about-actions">
      <button class="btn tonal" type="button" data-act="check">检查更新</button>
      <button class="btn outlined" type="button" data-act="repo">GitHub 仓库</button>
    </div>
  `;

  const versionEl = content.querySelector('[data-role="version"]') as HTMLElement;
  const statusEl = content.querySelector('[data-role="status"]') as HTMLElement;
  const checkBtn = content.querySelector('[data-act="check"]') as HTMLButtonElement;
  const downloadBtn = content.querySelector('[data-act="download"]') as HTMLButtonElement;
  const repoBtn = content.querySelector('[data-act="repo"]') as HTMLButtonElement;

  // 本地版本：原生 BuildConfig（桌面预览无桥，退回包版本并注明）
  void (async () => {
    const host = window.__wfUpdateHost;
    if (!host) {
      versionEl.textContent = "桌面预览（无版本桥）";
      return;
    }
    try {
      const info = JSON.parse(host.getLocalVersion());
      versionEl.textContent = `${info.version_name} · build ${info.version_code}`;
    } catch {
      versionEl.textContent = "版本读取失败";
    }
  })();

  repoBtn.addEventListener("click", () => {
    void openUrl(REPO_URL).catch(() => toast("打不开链接，可手动访问 github.com/zpb911km/WAFrame"));
  });

  const setStatus = (text: string, tone: "default" | "update" | "error" = "default") => {
    statusEl.hidden = false;
    statusEl.textContent = text;
    statusEl.dataset.tone = tone;
  };

  /** 把检查结果渲染到页面（有更新→直接给下载；无更新→已是最新；失败→提示重试） */
  const renderUpdateResult = (info: UpdateInfo) => {
    if (info.error) {
      setStatus("检查失败，稍后再试", "error");
      return;
    }
    if (!info.has_update) {
      downloadBtn.hidden = true;
      hideUpdateDot(); // 复查无更新：撤掉可能残留的红点
      setStatus(`已是最新版本（${info.latest_version || "当前"}）`);
      return;
    }
    // 有新版：直接给下载按钮（后台下载+通知栏进度，不需要守在页面）
    showUpdateDot();
    downloadBtn.hidden = false;
    downloadBtn.dataset.apkUrl = info.apk_url;
    downloadBtn.textContent = `下载更新 ${info.latest_version}`;
    setStatus(`发现新版本 ${info.latest_version}（当前 ${info.local_version}）`, "update");
  };

  // 打开即读缓存：启动轮询已把结果备好，进页零等待直显；
  // 缓存未就绪（首次冷启动）才显示检查中并现场查一次
  const cached = getCachedUpdate();
  if (cached) {
    renderUpdateResult(cached);
  } else {
    checkBtn.disabled = true;
    setStatus("正在检查更新…");
    checkForUpdate(renderUpdateResult);
  }

  checkBtn.addEventListener("click", () => {
    checkBtn.disabled = true;
    downloadBtn.hidden = true;
    setStatus("正在检查更新…");
    // 原生立即返回，结果经 __onWfUpdateResult → handleUpdateResult 送达
    checkForUpdate((info: UpdateInfo) => {
      checkBtn.disabled = false;
      renderUpdateResult(info);
    });
  });

  downloadBtn.addEventListener("click", () => {
    const apkUrl = downloadBtn.dataset.apkUrl;
    if (!apkUrl) return;
    downloadBtn.disabled = true;
    downloadBtn.textContent = "下载中…";
    setStatus("正在下载 APK（镜像回退中）…");
    // 安装器打开/失败由原生事件回传（DownloadManager 完成后触发）
    setInstallListener((event, error) => {
      if (event === "install_opened") {
        setStatus("安装器已打开，应用即将重启", "update");
        toast("安装器已打开");
      } else if (event === "install_failed") {
        downloadBtn.disabled = false;
        downloadBtn.textContent = "重新下载";
        setStatus(`打开安装器失败：${error ?? "未知错误"}（可能需开启「安装未知应用」权限）`, "error");
      }
    });
    const result = downloadUpdate(apkUrl);
    if (result.ok) {
      // 已入队：真实完成状态由 install 事件送达
      setStatus("下载中，完成后将自动打开安装器…");
    } else {
      setInstallListener(null);
      downloadBtn.disabled = false;
      downloadBtn.textContent = "重新下载";
      setStatus(`下载失败：${result.error ?? "未知错误"}，可重试`, "error");
    }
  });

  // 返回键接管（同 import/studio）：关于页开着时返回先关它
  let done = false;
  let offBack: (() => void) | null = null;
  const sheet = openSheet({
    title: "关于 WAFrame",
    content,
    onClose: () => {
      if (done) return;
      done = true;
      offBack?.();
      offBack = null;
    },
  });

  offBack = pushBackHandler(() => {
    sheet.close();
    return false;
  });
}