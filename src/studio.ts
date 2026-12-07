/**
 * 内置编辑器（启动器本体，不是外部 webapp）。
 *
 * 定位：改 webapps 里的源码 —— 打开、改、保存、重命名、删除、新建。
 * 刻意不做的事（见 docs/studio.md）：
 *   · 不做语法高亮（手机上高亮只会拖慢输入，还要求把编辑器内核打进包体）
 *   · 不做文件树浏览（要翻深层目录请用系统文件管理器）
 *   · 不做手机 IDE（补全/多标签/项目管理）
 *
 * 全部走 Tauri 前端 + plugin-fs，没有为此新增任何 Rust/Kotlin。
 */

import { esc, icon } from "./lib/html";
import {
  baseName,
  dirName,
  join,
  listFiles,
  readText,
  removePath,
  renamePath,
  uniqueHtmlPath,
  writeText,
} from "./lib/fsx";
import type { FileEntry } from "./lib/fsx";
import { button, confirmDialog, openSheet, promptDialog, toast } from "./lib/ui";
import { blankApp, sanitizeName } from "./lib/text";
import { forgetInOrder, renameInOrder, writeOrder } from "./lib/order";
import { loadOrderedApps } from "./lib/apps";
import { ballVisible, readSettings, setBallVisible } from "./lib/settings";
import { pushBackHandler } from "./lib/back";
import { readIconDataUrl, fetchFavicon } from "./lib/icons";
import { openCropEditor } from "./crop";
import { openPaintEditor } from "./paint";
import { invoke } from "@tauri-apps/api/core";

type View = "list" | "editor";

let root: HTMLElement | null = null;
let textarea: HTMLTextAreaElement | null = null;
let statusEl: HTMLElement | null = null;
let titleEl: HTMLElement | null = null;
let subEl: HTMLElement | null = null;
let findBtn: HTMLButtonElement | null = null;
let saveBtn: HTMLButtonElement | null = null;
let moreBtn: HTMLButtonElement | null = null;
let listPane: HTMLElement | null = null;
let editPane: HTMLElement | null = null;
let findBar: HTMLElement | null = null;
let findInput: HTMLInputElement | null = null;
/** 行号栏：与 textarea 同字体行高，只同步纵向滚动 */
let gutter: HTMLElement | null = null;

let view: View = "list";
let currentPath: string | null = null;
let savedText = "";
let dirty = false;
let expanded = new Set<string>();
/**
 * 每个目录应用的可编辑文件列表缓存。
 * 不缓存的话每次展开/收起都得把所有目录重新读一遍磁盘 —— 用户报的
 * 「展开文件夹整个页面都在刷新」就是它：整表重绘 + 全量重读。
 */
let fileCache = new Map<string, Awaited<ReturnType<typeof listFiles>>>();
/** 「手动排序」模式：列表换成可排序的行，顺序直接写进 lib/order */
let sortMode = false;
let sortList: { name: string; isDir: boolean }[] = [];
/**
 * 应用名 -> 调试悬浮球是否显示（读自 .waframe/settings.json，见 lib/settings）。
 *
 * 只在每次 renderList 时整批读一次、缓存成这个 Set（只放「被关掉」的应用），
 * 行渲染是同步的字符串拼装 —— 不能为了一个 chip 逐行去 await 一次磁盘。
 * 默认显示，所以 Set 里没有 = 显示，这也正是「新应用默认有球」的实现。
 */
let ballHidden = new Set<string>();
let onClosed: (() => void) | null = null;
/** 挂在系统返回键栈上的注销函数（见 lib/back）：打开时登记，关闭时注销 */
let offBack: (() => void) | null = null;
let viewportBound = false;

// ---------------------------------------------------------------- 对外

export function studioIsOpen(): boolean {
  return root !== null;
}

/** 打开编辑器（返回键接管见 mount()：往 lib/back 的栈里登记一层） */
export function openStudio(onClose?: () => void): void {
  if (root) return;
  onClosed = onClose ?? null;
  mount();
}

export function closeStudio(): void {
  if (!root) return;
  unmount();
}

/**
 * 系统返回键（见 lib/back）走到这里，**纯界面状态，不碰 WebView 历史**：
 * 编辑态先回列表，列表态才真正关闭。
 *
 * 返回值给 lib/back 判断这一层还要不要留在栈里：
 *   true  = 还在 studio 里（从编辑器退到了列表），下次返回继续归我管
 *   false = studio 已关闭，把栈位让出去（启动器主列表 → 再按就退出应用）
 */
export function studioBack(): boolean {
  if (!root) return false;
  if (view === "editor" || sortMode) {
    if (sortMode) exitSortMode();
    else void leaveEditor();
    return true;
  }
  unmount();
  return false;
}

// ---------------------------------------------------------------- 骨架

function mount(): void {
  root = document.createElement("section");
  root.className = "studio";
  root.innerHTML = `
    <header class="studio-bar">
      <button class="icon-btn" type="button" data-act="back" aria-label="返回">${icon("ic-back")}</button>
      <div class="studio-head">
        <span class="studio-title">编辑</span>
        <span class="studio-sub">Documents/webapps</span>
      </div>
      <button class="icon-btn" type="button" data-act="find" aria-label="查找" hidden>${icon("ic-search")}</button>
      <button class="icon-btn" type="button" data-act="save" aria-label="保存" hidden>${icon("ic-save")}</button>
      <button class="icon-btn" type="button" data-act="more" aria-label="更多操作">${icon("ic-more")}</button>
    </header>

    <div class="studio-pane" data-pane="list">
      <div class="studio-tools" data-role="tools">
        <button class="btn tonal" type="button" data-act="new" data-role="new">${icon("ic-new")}<span>新建网页</span></button>
        <button class="btn filled" type="button" data-act="sort-done" data-role="sort-done" hidden>完成</button>
      </div>
      <div class="studio-scroll" data-role="list"></div>
    </div>

    <div class="studio-pane" data-pane="editor" hidden>
      <div class="studio-find" data-role="find" hidden>
        <input class="studio-find-input" type="text" placeholder="查找" autocomplete="off" spellcheck="false" />
        <button class="icon-btn" type="button" data-act="find-prev" aria-label="上一个">${icon("ic-up")}</button>
        <button class="icon-btn" type="button" data-act="find-next" aria-label="下一个">${icon("ic-down")}</button>
        <button class="icon-btn" type="button" data-act="find-close" aria-label="关闭查找">${icon("ic-close")}</button>
      </div>
      <div class="studio-code-wrap">
        <div class="studio-gutter" data-role="gutter" aria-hidden="true"></div>
        <textarea class="studio-code" wrap="off" spellcheck="false" autocapitalize="off" autocorrect="off" autocomplete="off" aria-label="源码"></textarea>
      </div>
      <div class="studio-status" data-role="status"></div>
    </div>
  `;

  titleEl = root.querySelector(".studio-title");
  subEl = root.querySelector(".studio-sub");
  findBtn = root.querySelector('[data-act="find"]');
  saveBtn = root.querySelector('[data-act="save"]');
  moreBtn = root.querySelector('[data-act="more"]');
  listPane = root.querySelector('[data-pane="list"]');
  editPane = root.querySelector('[data-pane="editor"]');
  textarea = root.querySelector(".studio-code");
  statusEl = root.querySelector('[data-role="status"]');
  findBar = root.querySelector('[data-role="find"]');
  findInput = root.querySelector(".studio-find-input");
  gutter = root.querySelector('[data-role="gutter"]');

  root.addEventListener("click", onClick);
  textarea?.addEventListener("input", onInput);
  textarea?.addEventListener("keyup", updateStatus);
  textarea?.addEventListener("click", updateStatus);
  // 代码不换行，纵向滚动必须让行号跟着走；横向滚动由 textarea 自己吃下，
  // 行号栏在滚动容器之外，所以左右滑动时行号不会跟着漂 —— 这正是想要的效果。
  textarea?.addEventListener("scroll", syncGutter, { passive: true });
  findInput?.addEventListener("input", () => {
    findNext(1);
  });
  findInput?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    findNext(e.shiftKey ? -1 : 1);
  });

  // ---- 打字舒适度：三个「代码编辑器该有但 textarea 没有」的行为 ----
  // Tab：手机上其实没有 Tab 键，但外接键盘/平板上默认会把焦点跳到下一个控件，
  //      在编辑器里这是最恼人的一件事。缩进用两个空格（HTML 里也够用）。
  // Enter：延续上一行的缩进 —— 在手机上敲代码，每次回车都要自己补缩进是灾难。
  // Ctrl/Cmd+S：桌面习惯，顺手接上，省一次去点顶栏的移动。
  textarea?.addEventListener("keydown", (e) => {
    const el = textarea;
    if (!el) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void save();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      const value = el.value;
      // 有选区时整段缩进/反缩进，没选区就插入两个空格
      if (start !== end && value.slice(start, end).includes("\n")) {
        const from = value.lastIndexOf("\n", start - 1) + 1;
        const block = value.slice(from, end);
        const shift = e.shiftKey ? -2 : 2;
        const next = block
          .split("\n")
          .map((line) => (shift > 0 ? "  " + line : line.replace(/^ {1,2}/, "")))
          .join("\n");
        el.value = value.slice(0, from) + next + value.slice(end);
        el.selectionStart = from;
        el.selectionEnd = from + next.length;
      } else {
        const insert = "  ";
        el.value = value.slice(0, start) + insert + value.slice(end);
        el.selectionStart = el.selectionEnd = start + insert.length;
      }
      onInput();
      return;
    }
    if (e.key === "Enter") {
      const start = el.selectionStart ?? 0;
      const value = el.value;
      const lineStart = value.lastIndexOf("\n", start - 1) + 1;
      const indent = /^[ \t]*/.exec(value.slice(lineStart, start))?.[0] ?? "";
      if (!indent) return; // 没缩进就让浏览器走默认行为，别插一次无意义的事件
      e.preventDefault();
      const insert = "\n" + indent;
      el.value = value.slice(0, start) + insert + value.slice(start);
      el.selectionStart = el.selectionEnd = start + insert.length;
      onInput();
    }
  });

  // 浮层宿主：与启动器的 overlay 同级，但 studio 自己占满屏
  const host = document.getElementById("main-content") ?? document.body;
  host.appendChild(root);

  bindViewport();
  view = "list";
  // 返回键：studio 在栈底时按返回不会退出应用，而是先归 studio 管（编辑器→列表→关闭）
  offBack = pushBackHandler(() => studioBack());
  void renderList();
}

function unmount(): void {
  if (!root) return;
  // 注销返回键这一层。注意 studioBack() 也可能是被 lib/back 调进来的，
  // 那种情况下这里先把自己摘掉，lib/back 会发现自己不在栈顶、不再重复出栈。
  offBack?.();
  offBack = null;
  const cb = onClosed;
  onClosed = null;
  root.remove();
  root = null;
  textarea = null;
  statusEl = null;
  titleEl = null;
  subEl = null;
  findBtn = null;
  saveBtn = null;
  moreBtn = null;
  listPane = null;
  editPane = null;
  findBar = null;
  findInput = null;
  gutter = null;
  view = "list";
  currentPath = null;
  dirty = false;
  savedText = "";
  // sortMode 也要复位：它是模块级状态，漏掉就会「这次没退排序、下次一进编辑器
  // 就是排序界面」。以前 unmount 与 showListChrome 各复位一遍状态，这边少写一行
  sortMode = false;
  expanded.clear();
  cb?.();
}

/** 软键盘弹出时 WebView 不一定 resize，靠 visualViewport 把编辑区收进可见范围 */
function bindViewport(): void {
  const vv = window.visualViewport;
  if (!vv || viewportBound) return;
  viewportBound = true;
  const apply = () => {
    if (!root) return;
    root.style.height = `${vv.height}px`;
    root.style.top = `${vv.offsetTop}px`;
  };
  vv.addEventListener("resize", apply);
  apply();
}

// ---------------------------------------------------------------- 列表

async function renderList(): Promise<void> {
  const holder = root?.querySelector('[data-role="list"]') as HTMLElement | null;
  if (!holder) return;

  if (sortMode) {
    holder.innerHTML = `<p class="studio-state">正在读取…</p>`;
    try {
      // 用当前生效的顺序起步（含用户上次排的），不是文件系统的原始顺序
      sortList = await loadOrderedApps();
      paintSortRows();
    } catch (error) {
      holder.innerHTML = `<div class="studio-empty">
          <span class="studio-empty-title">读不到 webapps</span>
          <span class="studio-empty-body">${esc(String(error))}</span>
        </div>`;
    }
    return;
  }

  holder.innerHTML = `<p class="studio-state">正在读取…</p>`;
  try {
    // 顺序只有一份来源（lib/apps.loadOrderedApps）——和启动器卡片、手动排序页
    // 是同一个函数。以前这里自己抄了一遍「字母序 + applyOrder」，抄漏了 applyOrder，
    // 于是排完序进编辑页又变字母序；现在就算想抄漏也没有第二份可抄。
    const apps = await loadOrderedApps();

    // 悬浮球状态整批读一次（同步渲染阶段不能再 await）；读失败按"全显示"处理
    const settings = await readSettings();
    ballHidden = new Set(apps.filter((app) => !ballVisible(settings, app.name)).map((a) => a.name));

    if (apps.length === 0) {
      holder.innerHTML = `<div class="studio-empty">
          <span class="studio-empty-title">还没有任何网页</span>
          <span class="studio-empty-body">用下面的「新建网页」或启动器右下角的 + 建一个。</span>
        </div>`;
      return;
    }

    const rows: string[] = [];
    for (const app of apps) {
      if (!app.isDir) {
        rows.push(fileRowHtml(join("webapps", app.name), 0));
        continue;
      }
      // 文件列表要算一次（展开时直接复用缓存，不重复读盘）
      let files = fileCache.get(app.name);
      if (!files) {
        try {
          files = await listFiles(app.name);
        } catch {
          files = [];
        }
        fileCache.set(app.name, files);
      }
      const open = expanded.has(app.name);
      rows.push(dirRowHtml(app.name, files.length, open));
      if (!open) continue;
      for (const file of files) {
        rows.push(fileRowHtml(file.path, file.depth + 1, app.name));
      }
      if (files.length === 0) {
        rows.push(
          `<p class="studio-state indent" data-child="${esc(app.name)}">这个目录里没有可编辑的文本文件</p>`,
        );
      }
    }
    holder.innerHTML = rows.join("");
  } catch (error) {
    holder.innerHTML = `<div class="studio-empty">
        <span class="studio-empty-title">读不到 webapps</span>
        <span class="studio-empty-body">${esc(String(error))}</span>
      </div>`;
  }
}

/**
 * 展开 / 收起一个目录。
 *
 * **只动这一行和它的子行，不重绘整表** —— 用户报的「展开文件夹时整个页面都在
 * 刷新」根子就在这里：以前是 `expanded.toggle(name)` + `renderList()`，等于把
 * 列表先换成「正在读取…」再整段重建，滚动位置一起丢，视觉上就是整页闪一下。
 *
 * 现在：收起 = 删掉带 data-child 的子行；展开 = 把子行插在这一行后面。
 * 磁盘只在**第一次**展开时读一次（fileCache），之后展开/收起全是纯 DOM 操作。
 */
async function toggleDir(dirRow: HTMLElement, name: string): Promise<void> {
  const holder = root?.querySelector<HTMLElement>('[data-role="list"]');
  if (!holder) return;

  if (expanded.has(name)) {
    expanded.delete(name);
    removeChildRows(holder, name);
    paintDirRow(dirRow, name, false);
    return;
  }

  expanded.add(name);
  const cached = fileCache.get(name);
  if (cached) {
    insertChildRows(dirRow, name, cached);
    paintDirRow(dirRow, name, true);
    return;
  }

  // 首次展开：整个过程里唯一需要等磁盘的一次
  dirRow.classList.add("busy");
  let files: FileEntry[];
  try {
    files = await listFiles(name);
  } catch {
    files = [];
  }
  fileCache.set(name, files);
  dirRow.classList.remove("busy");
  // 读盘期间用户可能又点了一次（收起），或者列表被别处整体重绘过
  if (!expanded.has(name) || !dirRow.isConnected) return;
  insertChildRows(dirRow, name, files);
  paintDirRow(dirRow, name, true);
}

/** 子行都带 data-child=<父目录名>，所以收起时按它精确删，不碰别的行 */
function removeChildRows(holder: HTMLElement, name: string): void {
  for (const node of Array.from(holder.children)) {
    if ((node as HTMLElement).dataset.child === name) node.remove();
  }
}

function insertChildRows(dirRow: HTMLElement, name: string, files: FileEntry[]): void {
  // 先在游离节点里拼好，再一次性插进文档：中间态不会触发多次布局
  const staging = document.createElement("div");
  staging.innerHTML = files.length
    ? files.map((file) => fileRowHtml(file.path, file.depth + 1, name)).join("")
    : `<p class="studio-state indent" data-child="${esc(name)}">这个目录里没有可编辑的文本文件</p>`;
  const frag = document.createDocumentFragment();
  while (staging.firstChild) frag.appendChild(staging.firstChild);
  dirRow.after(frag);
}

/** 图标与 aria 状态跟着开合走（不重建行，只改这两处） */
function paintDirRow(dirRow: HTMLElement, _name: string, open: boolean): void {
  const ico = dirRow.querySelector(".studio-row-ico");
  if (ico) ico.innerHTML = icon(open ? "ic-folder-open" : "ic-folder");
  dirRow.classList.toggle("open", open);
  dirRow.setAttribute("aria-expanded", open ? "true" : "false");
}

/**
 * 每一行都带一个「⋯」。
 *
 * 为什么不是长按/侧滑：WebView 里长按要跟系统文本选择、上下文菜单抢手势，
 * 侧滑要跟滚动抢 —— 都不确定。行内按钮是文件管理器最通行、也最容易发现的模型：
 * 想对这行做什么，就在这行上找。
 */
function rowMoreHtml(kind: "file" | "dir", key: string, label: string): string {
  return `<button class="icon-btn studio-row-more" type="button" data-row="${kind}" data-key="${esc(key)}"
      aria-label="${esc(label)} 的更多操作">${icon("ic-more")}</button>`;
}

function fileRowHtml(path: string, indent: number, owner = ""): string {
  // 只有直接躺在 webapps 根下的 .html 才是「一个应用」；目录里的文件属于外层目录应用，
  // 它的球开关要跟着外面那个应用走，所以这里什么都不显示（避免两个开关说一件事）
  const appKey = owner === "" && dirName(path) === "webapps" ? baseName(path) : "";
  return `<div class="studio-row" role="button" tabindex="0" data-file="${esc(path)}"
      data-child="${esc(owner)}" style="--indent:${indent}">
      <span class="studio-row-ico">${icon("ic-file")}</span>
      <span class="studio-row-name">${esc(baseName(path))}</span>
      ${appKey && ballHidden.has(appKey) ? `<span class="studio-chip off">无悬浮球</span>` : ""}
      ${rowMoreHtml("file", path, baseName(path))}
    </div>`;
}

function dirRowHtml(name: string, count: number, open: boolean): string {
  return `<div class="studio-row dir${open ? " open" : ""}" role="button" tabindex="0"
      data-dir="${esc(name)}" aria-expanded="${open ? "true" : "false"}">
      <span class="studio-row-ico">${icon(open ? "ic-folder-open" : "ic-folder")}</span>
      <span class="studio-row-name">${esc(name)}</span>
      <span class="studio-chip">${count} 个文件</span>
      ${ballHidden.has(name) ? `<span class="studio-chip off">无悬浮球</span>` : ""}
      ${rowMoreHtml("dir", name, name)}
    </div>`;
}

/**
 * 「调试悬浮球」开关按钮（行菜单里的一项）。
 *
 * 语义要点：
 *   · 状态按**应用**存，不按文件 —— 卡片打开的是某个应用，球只是它的一个界面附件
 *   · 默认显示：settings.json 里没有这条记录就是显示，所以新建的应用天然有球
 *   · 点了**不关菜单**：开关类操作要能立刻看到「现在是显示还是隐藏」，关了就没法确认
 *   · 卡片那边在 visibilitychange 时会重读设置，所以切走再切回来即生效，不用杀进程
 */
function ballToggleButton(app: string): HTMLButtonElement {
  const btn = button("", "text");
  const paint = () => {
    const hidden = ballHidden.has(app);
    btn.textContent = hidden ? "调试悬浮球：已隐藏（点一下打开）" : "调试悬浮球：显示中（点一下关闭）";
  };
  paint();
  btn.addEventListener("click", () => {
    // 目标状态 = 当前的反面；hidden 是"已经关掉"，所以这里 want = hidden
    const want = ballHidden.has(app);
    btn.disabled = true;
    void (async () => {
      try {
        await setBallVisible(app, want);
        if (want) ballHidden.delete(app);
        else ballHidden.add(app);
        paint();
        paintBallChip(app);
        toast(want ? "已打开调试悬浮球（切回卡片即生效）" : "已隐藏调试悬浮球（切回卡片即生效）");
      } catch (error) {
        toast(`保存失败：${String(error)}`);
      } finally {
        btn.disabled = false;
      }
    })();
  });
  return btn;
}

/**
 * 只改这一行的「无悬浮球」标记，不重绘整表。
 *
 * 重绘会先闪一句「正在读取…」并把滚动位置拉回顶部 —— 开关这种小状态不值得。
 * 行可能有多个（同名目录行 + 展开出来的文件行不会同时命中，但顶层 html 与目录同名
 * 理论上不会发生），所以按选择器把所有命中的行都改一遍更省心。
 */
function paintBallChip(app: string): void {
  const holder = root?.querySelector<HTMLElement>('[data-role="list"]');
  if (!holder) return;
  const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(app) : app;
  const rows = holder.querySelectorAll<HTMLElement>(
    `[data-dir="${escaped}"], [data-file="webapps/${escaped}"]`,
  );
  const hidden = ballHidden.has(app);
  rows.forEach((row) => {
    const chip = row.querySelector<HTMLElement>(".studio-chip.off");
    if (hidden && !chip) {
      const mark = document.createElement("span");
      mark.className = "studio-chip off";
      mark.textContent = "无悬浮球";
      row.insertBefore(mark, row.querySelector(".studio-row-more"));
    } else if (!hidden && chip) {
      chip.remove();
    }
  });
}

/** 单行的操作菜单 —— 重命名/新建/删除都落在这里，不再需要先进排序模式 */
function openRowMenu(kind: "file" | "dir", key: string): void {
  const actions = document.createElement("div");
  actions.className = "menu-list";
  const sheet = openSheet({
    title: kind === "dir" ? key : baseName(key),
    subtitle: kind === "dir" ? "文件夹应用" : dirName(key) || "Documents/webapps",
    content: actions,
  });

  // 调试悬浮球：卡片里那颗常驻的小球，按**应用**单独记开关（.waframe/settings.json）。
  // 只有「顶层应用」才有这一项 —— 目录里的文件属于外层目录应用，不该出现第二个开关。
  const ballApp = kind === "dir" ? key : dirName(key) === "webapps" ? baseName(key) : "";
  if (ballApp) actions.append(ballToggleButton(ballApp));

  // 手绘图标：与悬浮球平级，不 pin 也能改图标（用户定稿：只想改图标不想添加快捷方式的用户需要入口）
  if (ballApp) {
    const paint = button("手绘图标", "text");
    paint.addEventListener("click", () => {
      sheet.close();
      void openPaintEditor(ballApp, () => renderList()); // 保存后刷新卡片头像
    });
    actions.append(paint);

    // 相册图标：与手绘图标平级 —— 不 pin 也能从相册选图当图标，落盘后卡片与快捷方式同步生效
    const pickAlbum = button("相册图标", "text");
    pickAlbum.addEventListener("click", async () => {
      sheet.close();
      try {
        const res = await invoke<{ dataUrl: string }>("pick_image");
        if (!res.dataUrl) {
          toast("未选择图片");
          return;
        }
        await openCropEditor(ballApp, res.dataUrl, () => renderList()); // 保存后刷新卡片头像
      } catch (e) {
        toast(`选择图片失败：${String(e)}`, "error");
      }
    });
    actions.append(pickAlbum);

    // 清除图标：删除手绘/裁切的图标文件，回到字母头像
    const clearIcon = button("清除图标", "text");
    clearIcon.addEventListener("click", async () => {
      sheet.close();
      try {
        await removePath(`.waframe/icons/${ballApp.replace(/[/\\]/g, "_")}.png`, false);
        toast("图标已清除");
      } catch {
        // 没有图标文件就当已清除
      }
      void renderList();
    });
    actions.append(clearIcon);
  }

  // 固定到桌面：与悬浮球同一批「只有顶层应用才有」的入口 —— 语义上都是应用级动作
  if (ballApp) {
    const pin = button("固定到桌面", "text");
    pin.addEventListener("click", () => {
      sheet.close();
      void openPinSheet(ballApp, kind === "dir");
    });
    actions.append(pin);
  }

  if (kind === "dir") {
    const add = button("新建网页", "text");
    add.addEventListener("click", () => {
      sheet.close();
      void newFileIn(key);
    });
    const ren = button("重命名文件夹", "text");
    ren.addEventListener("click", () => {
      sheet.close();
      void renameDir(key);
    });
    const del = button("删除文件夹", "danger");
    del.addEventListener("click", () => {
      sheet.close();
      void deleteDir(key);
    });
    actions.append(add, ren, del);
    return;
  }

  const path = key;
  const ren = button("重命名", "text");
  ren.addEventListener("click", () => {
    sheet.close();
    void renameAt(path);
  });
  const fresh = button("在同目录新建", "text");
  fresh.addEventListener("click", () => {
    sheet.close();
    void newFileIn(dirName(path));
  });
  const del = button("删除文件", "danger");
  del.addEventListener("click", () => {
    sheet.close();
    void deleteAt(path);
  });
  actions.append(ren, fresh, del);
}

/**
 * 「固定到桌面」浮层：图标预览 + 名称编辑 + 手绘入口。
 *
 * 图标三级优先在打开时就解析好（手绘 > favicon > 宿主），手绘保存后即时刷新预览；
 * 名称只作用于快捷方式（用户定稿：页面/文件名不动）。
 * 固定本身是快照语义：之后页面改名/换图标，已 pin 的不会更新 —— 浮层里明说。
 */
async function openPinSheet(app: string, isDir: boolean): Promise<void> {
  const display = app.replace(/\.html?$/i, "");
  let iconDataUrl = await readIconDataUrl(app);
  let source = "手绘图标";
  if (!iconDataUrl) {
    iconDataUrl = await fetchFavicon(app, isDir);
    source = iconDataUrl ? "页面 favicon" : "宿主应用图标";
  }

  const content = document.createElement("div");
  content.className = "pin-form";
  content.innerHTML = `
    <div class="pin-preview" data-role="preview">
      ${iconDataUrl
        ? `<img src="${iconDataUrl}" alt="">`
        : `<span class="pin-avatar">${esc(display[0]?.toUpperCase() ?? "?")}</span>`}
      <span class="pin-source" data-role="source">${esc(source)}</span>
    </div>
    <label class="pin-name-label">快捷方式名称</label>
    <input class="field" data-role="name" type="text" value="${esc(display)}" maxlength="20" />
    <p class="pin-hint">名称只改桌面快捷方式，页面名不动。固定后是快照：之后改名不会更新。</p>
  `;
  const previewBox = content.querySelector<HTMLElement>('[data-role="preview"]');
  const nameInput = content.querySelector<HTMLInputElement>('[data-role="name"]');

  /** 更新预览 + 来源标签 */
  const setPreview = (url: string | null, src: string) => {
    iconDataUrl = url;
    previewBox!.innerHTML = url
      ? `<img src="${url}" alt=""><span class="pin-source">${esc(src)}</span>`
      : `<span class="pin-avatar">${esc(display[0]?.toUpperCase() ?? "?")}</span><span class="pin-source">${esc(src)}</span>`;
  };

  /** 手绘保存后即时刷新预览 */
  const redraw = (url: string) => setPreview(url, "手绘图标");

  const actions: HTMLElement[] = [];

  const paint = button("手绘图标", "tonal");
  paint.addEventListener("click", () => {
    openPaintEditor(app, redraw);
  });
  actions.push(paint);

  // 「从相册选」：系统图片选择 + 裁切
  const pickAlbum = button("从相册选", "tonal");
  pickAlbum.addEventListener("click", async () => {
    try {
      const res = await invoke<{ dataUrl: string }>("pick_image");
      if (!res.dataUrl) {
        toast("未选择图片");
        return;
      }
      await openCropEditor(app, res.dataUrl, (cropped) => {
        setPreview(cropped, "相册图片");
      });
    } catch (e) {
      toast(`选择图片失败：${String(e)}`, "error");
    }
  });
  actions.push(pickAlbum);

  // 「清除图标」：删除手绘/裁切的图标文件，回到字母头像
  const clearIcon = button("清除图标", "text");
  clearIcon.addEventListener("click", async () => {
    try {
      await removePath(`.waframe/icons/${app.replace(/[/\\]/g, "_")}.png`, false);
      setPreview(null, "字母头像");
      toast("图标已清除");
    } catch {
      // 没有图标文件就当已清除
      setPreview(null, "字母头像");
    }
  });
  actions.push(clearIcon);

  const pin = button("固定到桌面", "filled");
  pin.addEventListener("click", () => {
    const name = nameInput!.value.trim() || display;
    void (async () => {
      try {
        await invoke("pin_shortcut", {
          app,
          name,
          iconBase64: iconDataUrl?.replace(/^data:image\/[a-z+]+;base64,/, "") ?? "",
        });
        sheet.close();
        toast("已请求固定到桌面（系统确认框同意后生效）");
      } catch (error) {
        toast(`固定失败：${String(error)}`, "error");
      }
    })();
  });

  const sheet = openSheet({
    title: `固定到桌面 · ${display}`,
    subtitle: "系统会弹确认框，点「添加」才落主屏",
    content,
    actions: [...actions, pin],
  });
}

/**
 * 落盘改名/增删之后重读列表。
 *
 * 只调 renderList 不够：文件列表有缓存（fileCache），名字一变缓存就过期，
 * 直接重绘会把已删的文件继续显示、把改过名的显示成旧名。
 */
function reloadList(): void {
  fileCache.clear();
  void renderList();
}

/** 重命名任意一个文件（行内菜单用；编辑态的「重命名」也走这一条） */
async function renameAt(path: string): Promise<void> {
  const name = baseName(path);
  const stem = name.replace(/\.[^.]+$/, "");
  const input = await promptDialog({
    title: "重命名",
    value: stem,
    message: "扩展名会保持不变。",
    confirmText: "确定",
  });
  if (input == null) return;
  const clean = sanitizeName(input);
  if (!clean || clean === stem) return;

  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".")) : ".html";
  const target = join(dirName(path), `${clean}${ext}`);
  try {
    await renamePath(path, target);
    // 名次跟着名字走：不更新顺序表的话，改个名就等于把它踢到列表末尾。
    // 只对顶层文件做 —— 顺序表里存的是顶层名字，子目录里的 baseName 可能撞上同名的顶层项。
    if (dirName(path) === "webapps") await renameInOrder(name, baseName(target));
    if (currentPath === path) {
      currentPath = target;
      if (titleEl) titleEl.textContent = baseName(target);
      if (subEl) subEl.textContent = dirName(target) || "Documents/webapps";
    }
    reloadList();
    toast(`已重命名为 ${baseName(target)}`);
  } catch (error) {
    toast(`重命名失败：${String(error)}`, "error");
  }
}

/** 删除任意一个文件（行内菜单用） */
async function deleteAt(path: string): Promise<void> {
  const name = baseName(path);
  const ok = await confirmDialog({
    title: `删除 ${name}？`,
    message: "这个文件会从磁盘删掉，无法撤销。",
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await removePath(path, false);
    // 只有直接躺在 webapps 根下的文件才可能有卡片顺序记录
    const dir = dirName(path);
    if (dir === "" || dir === "webapps") await forgetInOrder(name);
    if (currentPath === path) showListChrome();
    else reloadList();
    toast(`已删除 ${name}`);
  } catch (error) {
    toast(`删除失败：${String(error)}`, "error");
  }
}

/** 重命名文件夹：展开状态、卡片顺序、正打开的文件路径都跟着换名 */
async function renameDir(name: string): Promise<void> {
  const input = await promptDialog({
    title: "重命名文件夹",
    value: name,
    message: "文件夹里所有文件的路径都会跟着变。",
    confirmText: "确定",
  });
  if (input == null) return;
  const clean = sanitizeName(input);
  if (!clean || clean === name) return;

  try {
    await renamePath(join("webapps", name), join("webapps", clean));
    if (expanded.delete(name)) expanded.add(clean);
    await renameInOrder(name, clean);
    const prefix = `webapps/${name}/`;
    if (currentPath && currentPath.startsWith(prefix)) {
      currentPath = `webapps/${clean}/${currentPath.slice(prefix.length)}`;
    }
    reloadList();
    toast(`已重命名为 ${clean}`);
  } catch (error) {
    toast(`重命名失败：${String(error)}`, "error");
  }
}

/** 删除整个文件夹（recursive 由 deleteApp 负责） */
async function deleteDir(name: string): Promise<void> {
  await deleteApp(name, true);
}

// ---------------------------------------------------------------- 状态判据

/**
 * 「现在是在编辑某个文件」——菜单分组、排序入口、顶栏标题都用它。
 *
 * 为什么必须收成一个函数：这两个判断以前在 openMoreMenu 里写了三遍
 * （`view === "editor" && !!currentPath`、标题、副标题），而「能不能进排序」
 * 在菜单里用 `!editing`、在 enterSortMode 里又写了 `view !== "list"`。
 * 同一件事两套谓词 = 迟早一处改了另一处没改，表现为「菜单给了、点了没反应」
 * 或「编辑页冒出排序入口」。现在两处共用字面同一个谓词，不一致在结构上就不可能。
 */
function isEditing(): boolean {
  return view === "editor" && currentPath !== null;
}

/** 能否进排序模式：只有列表态、且不在排序中。菜单项与守卫共用它 */
function canSort(): boolean {
  return view === "list" && !sortMode;
}

// ---------------------------------------------------------------- 手动排序

/**
 * 排序模式：只调整**启动器卡片的排列顺序**，不动文件系统。
 *
 * 为什么用 ↑↓ 按钮而不是长按拖动：
 *   · 拖动在 WebView 里要自己处理触摸/滚动冲突，手机上极易误触成滚动
 *   · ↑↓ 每一下都是确定性的一步，可撤销（反向再按一次），无障碍属性也天然正确
 * 顺序存 Documents/.waframe/settings.json（见 lib/order.ts），启动器下次刷新即生效。
 */
/** 工具条只有两种形态：平时给「新建网页」，排序时给「完成」 */
function setToolsMode(sorting: boolean): void {
  const fresh = root?.querySelector<HTMLElement>('[data-role="new"]');
  const done = root?.querySelector<HTMLElement>('[data-role="sort-done"]');
  if (fresh) fresh.hidden = sorting;
  if (done) done.hidden = !sorting;
}

/**
 * 进排序模式。
 *
 * **只能从列表态进** —— 排序排的是列表，编辑文件时手边出现这个入口，只会把
 * 用户引向「点开 → 发现还要先保存 → 回列表」的白绕一圈（用户反馈）。
 * 所以编辑态的「更多」菜单里没有这一项；这里加硬守卫，防止以后从别处调用时
 * 悄悄把背后那个未保存的编辑器关掉。
 */
async function enterSortMode(): Promise<void> {
  if (!canSort()) return;
  sortMode = true;
  currentPath = null;
  if (titleEl) titleEl.textContent = "手动排序";
  if (subEl) subEl.textContent = "调完点「完成」";
  if (findBtn) findBtn.hidden = true;
  if (saveBtn) saveBtn.hidden = true;
  if (moreBtn) moreBtn.hidden = true;
  if (findBar) findBar.hidden = true;
  setToolsMode(true);
  void renderList();
}

function exitSortMode(): void {
  sortMode = false;
  setToolsMode(false);
  showListChrome();
}

function paintSortRows(): void {
  const holder = root?.querySelector('[data-role="list"]') as HTMLElement | null;
  if (!holder) return;
  if (sortList.length === 0) {
    holder.innerHTML = `<div class="studio-empty">
        <span class="studio-empty-title">还没有任何网页</span>
        <span class="studio-empty-body">先建一个，再回来排序。</span>
      </div>`;
    return;
  }
  holder.innerHTML =
    `<p class="studio-state">这个顺序就是启动器卡片的排列顺序</p>` + sortList.map(sortRowHtml).join("");
}

/**
 * 排序行：只有 ↑↓。
 *
 * 以前每行还挂一个「删除」，那是把两件事混在一处 —— 排序时手边最不该出现的就是
 * 删除键（连点两下 ↑↓ 的误触代价是删掉一个应用）。删除已经回到每行的「⋯」里。
 */
function sortRowHtml(app: { name: string; isDir: boolean }, index: number): string {
  const first = index === 0;
  const last = index === sortList.length - 1;
  return `<div class="studio-row sort">
      <span class="studio-row-ico">${icon(app.isDir ? "ic-folder" : "ic-file")}</span>
      <span class="studio-row-name">${esc(app.name)}</span>
      <button class="icon-btn" type="button" data-sort="up" data-name="${esc(app.name)}"
        aria-label="上移 ${esc(app.name)}" ${first ? "disabled" : ""}>${icon("ic-up")}</button>
      <button class="icon-btn" type="button" data-sort="down" data-name="${esc(app.name)}"
        aria-label="下移 ${esc(app.name)}" ${last ? "disabled" : ""}>${icon("ic-down")}</button>
    </div>`;
}

function moveSort(name: string, delta: number): void {
  const from = sortList.findIndex((a) => a.name === name);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= sortList.length) return;
  const next = sortList.slice();
  [next[from], next[to]] = [next[to], next[from]];
  sortList = next;
  paintSortRows();
  // 先画后写：落盘是异步的，排序手感不能等文件写完才动
  void writeOrder(sortList.map((a) => a.name));
}

/**
 * 删掉一个应用（文件或整个文件夹），并把它的顺序记录一起清掉。
 *
 * 只按名字操作、不依赖 currentPath：行内菜单、编辑态菜单都走这一条，
 * 免得「删哪个」取决于当时恰好打开着谁。
 */
async function deleteApp(name: string, isDir: boolean): Promise<void> {
  const ok = await confirmDialog({
    title: `删除 ${name}？`,
    message: isDir ? "整个文件夹连同里面的文件都会被删掉，无法撤销。" : "这个网页文件会从磁盘删掉，无法撤销。",
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    // 文件夹必须 recursive，否则删到一半报错、列表还剩一行幽灵
    await removePath(join("webapps", name), isDir);
    expanded.delete(name);
    // 顺序记录里也去掉它：不留幽灵条目（名字以后被复用时不会莫名跳到旧位置）
    await forgetInOrder(name);
    if (sortMode) sortList = sortList.filter((a) => a.name !== name);
    if (isDir && currentPath && currentPath.startsWith(`webapps/${name}/`)) showListChrome();
    else reloadList();
    toast(`已删除 ${name}`);
  } catch (error) {
    toast(`删除失败：${String(error)}`, "error");
  }
}


async function openFile(path: string): Promise<void> {
  if (!textarea || !root) return;
  try {
    const text = await readText(path);
    currentPath = path;
    savedText = text;
    dirty = false;
    textarea.value = text;
    view = "editor";
    (listPane as HTMLElement).hidden = true;
    (editPane as HTMLElement).hidden = false;
    (findBar as HTMLElement).hidden = true;
    if (titleEl) titleEl.textContent = baseName(path);
    if (subEl) subEl.textContent = dirName(path) || "Documents/webapps";
    if (saveBtn) saveBtn.hidden = false;
    if (moreBtn) moreBtn.hidden = false;
    if (findBtn) findBtn.hidden = false;
    updateSaveState();
    updateStatus();
    textarea.scrollTop = 0;
    updateGutter();
    textarea.focus({ preventScroll: true });
  } catch (error) {
    toast(`打不开这个文件：${String(error)}`, "error");
  }
}

function onInput(): void {
  if (!textarea) return;
  // 行号只跟行数有关，但重建成本极低（一次字符串拼接），直接每次重建，
  // 省掉「行数变了才刷新」的条件判断与随之而来的边界 bug（粘贴/撤销都会改行数）
  updateGutter();
  const changed = textarea.value !== savedText;
  if (changed !== dirty) {
    dirty = changed;
    updateSaveState();
  }
  updateStatus();
}

function updateSaveState(): void {
  if (!saveBtn) return;
  saveBtn.classList.toggle("filled", dirty);
  saveBtn.classList.toggle("dirty", dirty);
}

/**
 * 行号栏。
 *
 * 用一次性 textContent（"1\n2\n3…"）而不是每行一个 span：万行文件也只创建
 * 一个文本节点，输入时重建的成本只在字符串拼接上。行高与 textarea 完全一致
 * （都取 --studio-code-line，见 styles.css），所以不需要逐行对位。
 *
 * 配合 textarea 的 wrap="off"：一条逻辑行 = 一条视觉行，行号与内容自然对齐。
 * 一旦允许换行，行号就必须按视觉行算，那套逻辑复杂度是另一个量级 —— 而
 * 「代码不折行」本来就是写代码时更舒服的行为。
 */
function updateGutter(): void {
  if (!gutter || !textarea) return;
  const lines = (textarea.value.match(/\n/g)?.length ?? 0) + 1;
  // 末尾多留一行空白，滚到底时最后一个行号不会贴边被裁
  let out = "";
  for (let i = 1; i <= lines; i += 1) out += i === 1 ? String(i) : `\n${i}`;
  gutter.textContent = out;
  syncGutter();
}

function syncGutter(): void {
  if (!gutter || !textarea) return;
  gutter.scrollTop = textarea.scrollTop;
}

function updateStatus(): void {
  if (!textarea || !statusEl) return;
  const value = textarea.value;
  const pos = textarea.selectionStart ?? 0;
  const before = value.slice(0, pos);
  const line = (before.match(/\n/g)?.length ?? 0) + 1;
  const col = pos - (before.lastIndexOf("\n") + 1) + 1;
  const kb = value.length >= 1024 ? `${(value.length / 1024).toFixed(1)} KB` : `${value.length} 字符`;
  statusEl.innerHTML = `<span>行 ${line} · 列 ${col}</span><span>${kb}</span><span class="${
    dirty ? "dirty" : "clean"
  }">${dirty ? "未保存" : "已保存"}</span>`;
}

async function save(): Promise<void> {
  if (!textarea || !currentPath) return;
  try {
    await writeText(currentPath, textarea.value);
    savedText = textarea.value;
    dirty = false;
    updateSaveState();
    updateStatus();
    toast("已保存 · 重新打开卡片即可看到效果");
  } catch (error) {
    toast(`保存失败：${String(error)}`, "error");
  }
}

/**
 * 离开编辑器（回列表）：有未保存修改要先问。
 *
 * `asking` 防重入：对话框是异步的，用户在对话框上再按一次返回键时
 * lib/back 的 240ms 防连击已经过期，会再进来把第二个对话框叠上去。
 */
let asking = false;
async function leaveEditor(): Promise<void> {
  if (asking) return;
  if (dirty) {
    asking = true;
    try {
      const ok = await confirmDialog({
        title: "放弃未保存的修改？",
        message: "当前文件的改动还没有写回磁盘。",
        confirmText: "放弃",
        danger: true,
      });
      if (!ok) return;
    } finally {
      asking = false;
    }
  }
  showListChrome();
}

/**
 * 回到列表态并复位顶栏 —— 「离开编辑器」和「删掉当前文件」共用。
 * 之所以抽出来：这两条路径以前各自 reset 一遍状态，漏一处就会留下
 * 「保存按钮还在但没文件可存」这种幽灵 UI。
 */
function showListChrome(): void {
  view = "list";
  currentPath = null;
  dirty = false;
  savedText = "";
  if (listPane) listPane.hidden = false;
  if (editPane) editPane.hidden = true;
  if (findBtn) findBtn.hidden = true;
  if (saveBtn) saveBtn.hidden = true;
  // 「更多」在列表态也要在：手动排序、删除都从这里进（用户反馈三点点了没反应，
  // 根子在 CSS 让 hidden 失效 + 菜单要求 currentPath，两处都已修）
  if (moreBtn) moreBtn.hidden = false;
  setToolsMode(false);
  if (titleEl) titleEl.textContent = "编辑";
  if (subEl) subEl.textContent = "Documents/webapps";
  if (findBar) findBar.hidden = true;
  // 走 reloadList 而不是 renderList：从编辑器回来时磁盘可能已被别的入口改过
  // （行内菜单删除/改名），只重绘不复位缓存会留下幽灵行
  reloadList();
}

// ---------------------------------------------------------------- 更多操作

/**
 * 高级功能列表。条目随状态变化：
 *   · 列表态 → 只给「手动排序」（没有选中文件，重命名/删除无从谈起）
 *   · 编辑态 → 只给文件级动作：重命名 / 在同目录新建 / 删除文件
 * 以前它 `if (!currentPath) return`：列表态点三点毫无反应，用户就是这么报上来的。
 *
 * 排序**只在列表态**出现：排序是列表级操作，在编辑页把它摆在手边，
 * 只会诱导用户点开后发现还得先保存、再回列表，白绕一圈（用户反馈）。
 */
function openMoreMenu(): void {
  if (sortMode) return;

  const actions = document.createElement("div");
  actions.className = "menu-list";

  // 判据只有 isEditing() 一处。排序项出现条件与 enterSortMode 的守卫是同一个
  // canSort() —— 不会出现「菜单里有、点下去被守卫挡回」的空转项。
  const editing = isEditing();

  if (canSort()) {
    const sort = button("手动排序", "text");
    sort.addEventListener("click", () => {
      sheet.close();
      enterSortMode();
    });
    actions.append(sort);
  }

  if (editing && currentPath) {
    const path = currentPath;
    const rename = button("重命名", "text");
    const fresh = button("在同目录新建", "text");
    const remove = button("删除文件", "danger");
    rename.addEventListener("click", () => {
      sheet.close();
      void renameCurrent();
    });
    fresh.addEventListener("click", () => {
      sheet.close();
      void newFileIn(dirName(path));
    });
    remove.addEventListener("click", () => {
      sheet.close();
      void deleteCurrent();
    });
    actions.append(rename, fresh, remove);
  }

  const sheet = openSheet({
    title: editing && currentPath ? baseName(currentPath) : "更多操作",
    subtitle: editing && currentPath ? dirName(currentPath) || "Documents/webapps" : editing ? "" : "排卡片顺序、删网页",
    content: actions,
  });
}

/** 编辑态的「重命名」＝对当前文件走一遍 renameAt，逻辑只有一份 */
async function renameCurrent(): Promise<void> {
  if (!currentPath) return;
  await renameAt(currentPath);
}

/** 编辑态的「删除文件」＝对当前文件走一遍 deleteAt（会顺带回列表） */
async function deleteCurrent(): Promise<void> {
  if (!currentPath) return;
  await deleteAt(currentPath);
}

async function newFileIn(dir: string): Promise<void> {
  const input = await promptDialog({
    title: "新建网页",
    message: "会生成一个可以直接改的最小 HTML 骨架。",
    placeholder: "应用名",
    value: "",
    confirmText: "创建",
  });
  if (input == null) return;
  const name = sanitizeName(input || "新应用");
  try {
    const path = await uniqueHtmlPath(dir || "webapps", name);
    await writeText(path, blankApp(name));
    // 列表里把这个应用展开，新建的文件一眼可见（dir 为空是 webapps 根，无需展开）
    if (dir) expanded.add(baseName(dir));
    await openFile(path);
    toast(`已创建 ${baseName(path)}`);
  } catch (error) {
    toast(`创建失败：${String(error)}`, "error");
  }
}

// ---------------------------------------------------------------- 查找

function findNext(direction: 1 | -1): void {
  if (!textarea || !findInput) return;
  const needle = findInput.value;
  if (!needle) return;
  const value = textarea.value;
  const from = (textarea.selectionStart ?? 0) + (direction > 0 ? 1 : 0);
  let index = direction > 0 ? value.indexOf(needle, from) : value.lastIndexOf(needle, Math.max(0, from - 2));
  if (index < 0) {
    // 绕回另一头，符合编辑器惯例
    index = direction > 0 ? value.indexOf(needle) : value.lastIndexOf(needle);
  }
  if (index < 0) {
    toast("没有找到", "error");
    return;
  }
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(index, index + needle.length);

  // 把选中位置滚到可视区中间（textarea 没有 scrollIntoView，只能估算行高）
  const line = (value.slice(0, index).match(/\n/g)?.length ?? 0);
  const lineHeight = 20;
  textarea.scrollTop = Math.max(0, line * lineHeight - textarea.clientHeight / 2);
}

// ---------------------------------------------------------------- 事件

function onClick(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  const act = target.closest<HTMLElement>("[data-act]")?.dataset.act;

  switch (act) {
    case "back":
      // 与系统返回键走同一条路径：编辑器→列表→关闭，语义只能有一份
      studioBack();
      return;
    case "sort-done":
      exitSortMode();
      return;
    case "save":
      void save();
      return;
    case "more":
      openMoreMenu();
      return;
    case "find":
      if (findBar && findBar.hidden) {
        findBar.hidden = false;
        findInput?.focus({ preventScroll: true });
        // 有选区就把它当查找词，省一次输入
        const selected = textarea?.value.slice(textarea.selectionStart ?? 0, textarea.selectionEnd ?? 0) ?? "";
        if (findInput && selected && !selected.includes("\n")) findInput.value = selected;
      } else {
        if (findBar) findBar.hidden = true;
        textarea?.focus({ preventScroll: true });
      }
      return;
    case "new":
      void newFileIn("");
      return;
    case "find-prev":
      findNext(-1);
      return;
    case "find-next":
      findNext(1);
      return;
    case "find-close":
      if (findBar) findBar.hidden = true;
      if (findInput) findInput.value = "";
      textarea?.focus({ preventScroll: true });
      return;
  }

  // 行内「⋯」优先：它嵌在 data-file / data-dir 的行里，不先拦就会被行点击吃掉
  const moreHit = target.closest<HTMLElement>("[data-row]");
  if (moreHit) {
    event.stopPropagation();
    openRowMenu(moreHit.dataset.row as "file" | "dir", moreHit.dataset.key!);
    return;
  }

  const sortHit = target.closest<HTMLElement>("[data-sort]");
  if (sortHit) {
    const name = sortHit.dataset.name!;
    const kind = sortHit.dataset.sort;
    if (kind === "up") moveSort(name, -1);
    else if (kind === "down") moveSort(name, 1);
    return;
  }

  const dirRow = target.closest<HTMLElement>("[data-dir]");
  if (dirRow) {
    void toggleDir(dirRow, dirRow.dataset.dir!);
    return;
  }

  const fileRow = target.closest<HTMLElement>("[data-file]");
  if (fileRow) {
    const path = fileRow.dataset.file!;
    if (path.endsWith("/")) return;
    void openFile(path);
  }
}
