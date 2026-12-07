import { readTextFile, exists, mkdir, readFile, BaseDirectory } from "@tauri-apps/plugin-fs";
import { invoke } from "@tauri-apps/api/core";
import { openImport } from "./import";
import { openStudio } from "./studio";
import { REDIRECT_MARK } from "./lib/text";
import { loadOrderedApps } from "./lib/apps";
import { readIconMap } from "./lib/icons";
import { installBackBridge } from "./lib/back";
import { checkForUpdate, handleUpdateResult, pollUpdateNow, startUpdatePolling } from "./lib/update";
import { openAbout } from "./about";

interface WebApp {
  name: string;
  is_directory: boolean;
  isLink?: boolean;
}

/** 列表缓存：进程/冷启动时先画出来，再去磁盘刷新（避免每次看到"正在加载"） */
const CACHE_KEY = "waframe.apps.v1";

let allApps: WebApp[] = [];

// ---------------------------------------------------------------- 初始化

document.addEventListener("DOMContentLoaded", () => {
  // 0) 先把返回键入口种好：在此之前原生那边"没东西可退"，按返回就是退出应用。
  //    必须在任何界面打开之前装，否则第一层打开时的同步会落空。
  installBackBridge();

  // 更新结果回调：原生 checkUpdate 在后台线程跑，完成后经这里送达（回调式，不阻塞首屏）
  (window as unknown as { __onWfUpdateResult?: (json: string) => void }).__onWfUpdateResult = (json) =>
    handleUpdateResult(json);

  // 原生 onResume（切回前台）时补查一次：JS 定时器在 WebView 挂起期间不可靠
  (window as unknown as { __wfPollUpdateNow?: () => void }).__wfPollUpdateNow = () => pollUpdateNow();

  // 启动即查 + 之后每 5 分钟轮询（结果缓存进 lib/update，红点只在确切有更新时亮）
  checkForUpdate();
  startUpdatePolling();

  const container = document.getElementById("webapps-container");
  const search = document.getElementById("search") as HTMLInputElement | null;

  // 1) 先上缓存（同步，首帧就有内容）
  const cached = readCache();
  if (cached) {
    allApps = cached;
    render(filterApps(search?.value ?? ""));
  }

  // 2) 再探测平台 / 真实扫描
  void (async () => {
    setSubtitle();
    const healthy = await ensureWebappsDir();
    if (healthy) await loadWebApps();
  })();

  document.getElementById("refresh-btn")?.addEventListener("click", (e) => {
    const btn = e.currentTarget as HTMLElement;
    btn.classList.remove("spinning");
    // 强制重排以便重复点击也能重放动画
    void btn.offsetWidth;
    btn.classList.add("spinning");
    void loadWebApps(true);
  });

  // 搜索：用 rAF 合帧，输入再快也只渲染一次
  let raf = 0;
  search?.addEventListener("input", () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      render(filterApps(search.value));
    });
  });
  search?.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && search.value) {
      search.value = "";
      render(allApps);
    }
  });

  // 事件委托：整列表只挂一组监听（含涟漪）
  container?.addEventListener("pointerdown", onPointerDown);
  container?.addEventListener("click", onClick);
  container?.addEventListener("keydown", onKeyDown);

  mountManageEntry();
});

// ---------------------------------------------------------------- 管理入口（编辑 / 粘贴新建）

/**
 * 两个入口都放在顶栏，不进卡片列表。
 *
 * 返回键语义不在这里接：studio / 粘贴框各自往 lib/back 的栈里登记一层，
 * 原生只问"现在有没有东西可退"。以前这里是 popstate → studioBack()，
 * 依赖 WebView 历史，切后台再回来会失效（历史没了），已废弃。
 */
function mountManageEntry() {
  // 关于页入口：brand-mark 本身就是按钮，这里只接点击
  document.getElementById("about-btn")?.addEventListener("click", () => {
    openAbout();
  });

  document.getElementById("studio-btn")?.addEventListener("click", () => {
    openStudio(() => {
      // 关闭时把列表刷新一遍：编辑器可能改了名、删了文件
      void loadWebApps(true);
    });
  });

  document.getElementById("import-btn")?.addEventListener("click", () => {
    openImport({
      onCreated: (path) => {
        const name = path.substring(path.lastIndexOf("/") + 1);
        void loadWebApps(true).then(() => {
          // 建完直接开卡片：粘贴网址的意图就是「现在就看」
          void openApp({ name, is_directory: false }, true);
        });
      },
    });
  });

  // 返回键由 lib/back 统一管（studio / 粘贴框各自登记一层），这里不再监听 popstate：
  // 那条链路依赖 WebView 历史，切后台回来历史没了就整条失效。
}

function setSubtitle() {
  const subtitle = document.getElementById("subtitle");
  if (subtitle) {
    subtitle.textContent = "点按打开 · 新窗口独立成卡";
  }
}

async function ensureWebappsDir(): Promise<boolean> {
  try {
    const ok = await exists("./webapps", { baseDir: BaseDirectory.Document });
    if (!ok) await mkdir("webapps", { baseDir: BaseDirectory.Document });
    return true;
  } catch (error) {
    console.error("检查 webapps 目录失败:", error);
    renderMessage("无法访问 Documents/webapps", String(error));
    return false;
  }
}

// ---------------------------------------------------------------- 数据

/**
 * 卡片列表 = 顺序的唯一来源（lib/apps.loadOrderedApps）。
 * 启动器只把 AppEntry 翻译成自己的卡片结构，**不再自己排一遍**：
 * 以前这里和编辑页各写一遍排序，编辑页那处抄漏了 applyOrder，
 * 于是同一份数据在两个页面是两种顺序。
 */
async function scanWebapps(): Promise<WebApp[]> {
  const ordered = await loadOrderedApps();
  return ordered.map((a) => ({ name: a.name, is_directory: a.isDir }));
}

function readCache(): WebApp[] | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return parsed.filter((a) => a && typeof a.name === "string");
  } catch {
    return null;
  }
}

function writeCache(apps: WebApp[]) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(apps));
  } catch {
    // 配额/host 限制，忽略
  }
}

async function loadWebApps(fromUser = false) {
  const container = document.getElementById("webapps-container");
  if (!container) return;

  if (allApps.length === 0) {
    renderMessage(fromUser ? "正在重新扫描…" : "正在加载应用…");
  }

  try {
    const scanned = await scanWebapps();

    // 「纯跳转型」应用（内容只有一条 meta refresh）异步标记，全部出结果后只重绘一次
    // —— 旧实现每扫到一个就整表重绘，27 个应用会白白重绘几十次。
    const marks = await Promise.all(scanned.map((app) => (app.is_directory ? false : isRedirectOnly(app.name))));
    marks.forEach((isLink, i) => (scanned[i].isLink = isLink));

    // 手绘图标与跳转标记同批加载：都在重绘前准备好，render 一次成型
    await loadIconUrls(scanned);

    // 顺序已经在 scanWebapps 里定好了（含用户的手动排序），这里只保存与重绘。
    // 以前这里再 applyOrder 一次 —— 顺序被排两遍，就是「顺序逻辑有多个副本」的由来。
    allApps = scanned;
    writeCache(allApps);
    render(filterApps((document.getElementById("search") as HTMLInputElement)?.value ?? ""));
  } catch (error) {
    console.error("加载 Web 应用列表失败:", error);
    if (allApps.length === 0) renderMessage("加载应用列表失败", String(error));
  } finally {
    container.setAttribute("aria-busy", "false");
  }
}

async function isRedirectOnly(name: string): Promise<boolean> {
  try {
    const text = await readTextFile(`webapps/${name}`, { baseDir: BaseDirectory.Document });
    // 优先认标记：「粘贴新建」生成的跳转页都带它，判定与 URL 长度无关。
    // 兜底照顾手写的老文件 —— 短 + 含 meta refresh 就算跳转。
    if (text.includes(REDIRECT_MARK)) return true;
    return text.length < 400 && /http-equiv=["']?refresh/i.test(text);
  } catch {
    return false;
  }
}

function filterApps(query: string): WebApp[] {
  const q = query.trim().toLowerCase();
  if (!q) return allApps;
  return allApps.filter((a) => a.name.toLowerCase().includes(q));
}

// ---------------------------------------------------------------- 渲染

/** 稳定的应用色相（0-359），用于 tonal 图标底色 */
function hueOf(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

function displayName(name: string): string {
  return name.replace(/\.html?$/i, "");
}

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;"
  );
}

function icon(id: string): string {
  return `<svg aria-hidden="true"><use href="#${id}"/></svg>`;
}

function rowHtml(app: WebApp, index: number): string {
  const label = displayName(app.name);
  const glyph = (label.trim()[0] ?? "?").toUpperCase();

  // 手绘图标优先（.waframe/icons/<app>.png）：一次绘制，卡片与桌面快捷方式两处生效
  const iconUrl = iconUrls.get(app.name);
  const avatar = iconUrl
    ? `<span class="app-avatar has-icon" aria-hidden="true"><img src="${iconUrl}" alt=""></span>`
    : `<span class="app-avatar" style="--hue:${hueOf(app.name)}" aria-hidden="true">${esc(glyph)}</span>`;

  let support = "Web 应用";
  const chips: string[] = [];
  if (app.is_directory) chips.push(`<span class="chip dir">${icon("ic-folder")}文件夹</span>`);
  if (app.isLink) chips.push(`<span class="chip link">${icon("ic-link")}跳转</span>`);
  if (!app.is_directory && !app.isLink) support = "单页应用";
  if (app.is_directory) support = "文件夹应用";

  const supportHtml = chips.length
    ? `<span class="app-support">${chips.join("")}</span>`
    : `<span class="app-support">${esc(support)}</span>`;

  const openTitle = "打开（已有任务则切过去）";
  const newTitle = "新开一个独立任务卡片";

  return `<div class="app-row" role="button" tabindex="0" data-index="${index}" aria-label="${esc(label)}">
      ${avatar}
      <span class="app-text">
        <span class="app-name">${esc(label)}</span>
        ${supportHtml}
      </span>
      <span class="row-actions">
        <button class="icon-btn tonal" type="button" data-act="open" data-index="${index}" title="${openTitle}" aria-label="${openTitle}">${icon("ic-play")}</button>
        <button class="icon-btn outlined" type="button" data-act="new" data-index="${index}" title="${newTitle}" aria-label="${newTitle}">${icon("ic-new")}</button>
      </span>
    </div>`;
}

/**
 * 应用名 -> 图标 blob URL。
 *
 * 用 blob URL 而不是 data URL：27 个应用时 data URL 会把整页字符串撑到几 MB，
 * blob URL 是引用，读一次内存一份。每批刷新时回收上一批，避免泄漏。
 */
let iconUrls = new Map<string, string>();
let liveIconUrls: Set<string> | null = null;

async function loadIconUrls(apps: WebApp[]): Promise<void> {
  const paths = await readIconMap(apps.map((a) => a.name));
  if (liveIconUrls) {
    for (const url of liveIconUrls) URL.revokeObjectURL(url);
  }
  const next = new Map<string, string>();
  const alive = new Set<string>();
  for (const [app, path] of paths) {
    try {
      const bytes = await readFile(path, { baseDir: BaseDirectory.Document });
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      next.set(app, url);
      alive.add(url);
    } catch {
      // 单个图标读失败不影响其它应用，退回字母头像即可
    }
  }
  iconUrls = next;
  liveIconUrls = alive;
}

function renderMessage(title: string, detail?: string) {
  const container = document.getElementById("webapps-container");
  if (!container) return;
  container.innerHTML = `<div class="empty">
      <span class="empty-icon">${icon("ic-logo")}</span>
      <span class="empty-title">${esc(title)}</span>
      ${detail ? `<span class="empty-body">${esc(detail)}</span>` : ""}
    </div>`;
}

function render(apps: WebApp[]) {
  const container = document.getElementById("webapps-container");
  if (!container) return;

  if (allApps.length === 0) {
    container.innerHTML = `<div class="empty">
        <span class="empty-icon">${icon("ic-folder")}</span>
        <span class="empty-title">还没有任何 Web 应用</span>
        <span class="empty-body">把 HTML 文件或文件夹放进 <code>Documents/webapps</code>，再点右上角刷新。</span>
      </div>`;
    return;
  }

  if (apps.length === 0) {
    container.innerHTML = `<div class="empty">
        <span class="empty-icon">${icon("ic-search")}</span>
        <span class="empty-title">没有匹配的应用</span>
        <span class="empty-body">换个关键词试试，或按 Esc 清空搜索。</span>
      </div>`;
    return;
  }

  // 单次 innerHTML 写入 + 事件委托：比逐节点 createElement 快一个数量级
  container.innerHTML = apps.map(rowHtml).join("");
  container.setAttribute("aria-busy", "false");
}

// ---------------------------------------------------------------- 交互

function onPointerDown(e: PointerEvent) {
  const host = (e.target as HTMLElement).closest<HTMLElement>(".app-row, .icon-btn");
  if (!host) return;
  const rect = host.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height) * 2;
  const ripple = document.createElement("span");
  ripple.className = "ripple";
  ripple.style.width = ripple.style.height = `${size}px`;
  ripple.style.left = `${e.clientX - rect.left - size / 2}px`;
  ripple.style.top = `${e.clientY - rect.top - size / 2}px`;
  host.appendChild(ripple);
  ripple.addEventListener("animationend", () => ripple.remove(), { once: true });
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key !== "Enter" && e.key !== " ") return;
  const row = (e.target as HTMLElement).closest<HTMLElement>(".app-row");
  if (!row) return;
  e.preventDefault();
  const app = filterApps((document.getElementById("search") as HTMLInputElement)?.value ?? "")[
    Number(row.dataset.index)
  ];
  if (app) void openApp(app, false);
}

function onClick(e: MouseEvent) {
  const target = e.target as HTMLElement;
  const row = target.closest<HTMLElement>(".app-row");
  if (!row) return;

  const visible = filterApps((document.getElementById("search") as HTMLInputElement)?.value ?? "");
  const app = visible[Number(row.dataset.index)];
  if (!app) return;

  const actionBtn = target.closest<HTMLElement>("[data-act]");
  void openApp(app, actionBtn?.dataset.act === "new");
}

// ---------------------------------------------------------------- 启动

async function openApp(app: WebApp, newCard: boolean) {
  try {
    // 「打开已有」若命中现存卡片，系统会直接把那张卡提到前台，状态原样保留
    await invoke("open_task", { app: app.name, newCard });
  } catch (error) {
    // 桌面（tauri dev / vite）会走到这里：open_task 无桌面实现。
    // 保留这个分支只为桌面能调列表 UI，卡片窗口仅 Android 提供。
    console.error("open_task 失败:", error);
    renderMessage("卡片窗口仅 Android 可用", "桌面只能预览启动器列表");
  }
}
