/*
 * waframe_debug.js —— 卡片内调试浮层（APK 内置资产，属于软件本体）
 *
 * 为什么是 JS 而不是 Kotlin：
 *   卡片是纯 WebView。console 输出、未捕获异常、Promise rejection、CSP 违规全都是
 *   页面内部的 JS 事件，用 JS 覆写 console + 监听事件就能拿到，不需要原生转发。
 *   Kotlin 只在「连页面本身都没加载出来」时兜底（主文档 404 -> 内置错误页）。
 *
 * 注入方式：TaskActivity.serveFile() 把 HTML 的 <head> 开头插两条 <script>——
 *   先 waframe_bridge.js（提供 __waframe），再本文件。所以它在页面自己的脚本之前执行，
 *   解析期的异常也能捕获到。
 *
 * === 上一版的教训（务必保留在注释里）===
 *   上一版是「底部贴边大面板 + 悬浮球入口」，用户报了三件事：
 *     ① 面板能打开，但日志区一片空白；② 点「收起 ×」毫无反应；③ 看不见悬浮球。
 *   三者是**同一个 bug**：`.sheet { display: flex }` / `.ball { display: flex }` 是作者样式，
 *   优先级高于 UA 的 `[hidden] { display: none }` —— 所以 `sheet.hidden = true` 完全无效：
 *   面板从 ensureUI() 那一刻起就一直挂着（而 renderNow 只在 open 时才跑 ⇒ 空列表），
 *   「收起」自然没反应，悬浮球被压在 z-index 更高的面板下面所以看不见；
 *   而「复制」直接读 items 数组，于是出现「复制得到内容、界面却空白」的怪象。
 *   ⇒ 本版：**所有显示/隐藏一律走 style.display**，且补一条
 *     `[hidden] { display: none !important }` 兜底，杜绝同类问题再犯。
 *
 * === 悬浮窗交互模型 ===
 *   - 常驻入口是一颗可拖动的球（占位极小、位置记忆）；有错误时变红并显示条数。
 *   - 点球 → 展开**悬浮窗**：标题栏拖动移动、右下角把手缩放、双击标题栏最大化/还原，
 *     位置与尺寸分应用记忆（localStorage 按 origin 天然分应用）。不再是「贴边挡住整屏」的大面板。
 *   - 标题栏「—」→ 收回成球。窗口内部一切可见性都由 style.display 控制。
 *   - 底部「隐藏小球」→ 这颗球在本页不再常驻（写进 .waframe/settings.json，编辑页可再打开）；
 *     若之后出现错误，会以一个 16px 小红点露面（点它即可展开），避免"关了再也看不到"。
 *   - 标题栏「诊断」→ 同一块区域换成**诊断文本**（布局/视口/条目数/日志全文），
 *     旁边配「复制」按钮，可长按手选；「返回日志」还回去。不再是一按就闷头复制。
 *
 * 对外 API：
 *   window.__waframeDebug.push(level, message, source, line, stack)
 *   window.__waframeDebug.open() / close() / toggle() / items() / clear() / diag()
 *
 * 设计约束：
 *   1. 绝不干扰页面：只用一个 pointer-events:none 的全屏 stage 承载浮窗，页面照常可点。
 *   2. 全部 DOM 在 Shadow DOM 里，页面样式打不进来，也打不出去。
 *   3. 自身任何异常都必须吞掉，不能因为调试面板把用户的应用搞崩。
 *   4. 只在**顶层文档**建 UI：子 iframe 同样会被注入，多份浮窗叠在一起是「挡住一切」的来源。
 */
(function () {
  "use strict";

  if (window.__waframeDebug) return;

  var MAX_ITEMS = 400;
  var SETTINGS_PATH = ".waframe/settings.json";
  var RECT_KEY = "wf-debug-rect";
  var BALL_KEY = "wf-debug-ball";

  var appName = (function () {
    try { return String(window.__waframeAppName || ""); } catch (e) { return ""; }
  })();
  var isTop = (function () {
    try { return window.top === window; } catch (e) { return false; }
  })();

  var items = [];
  var errorCount = 0;
  var isOpen = false;
  var ballOn = true;      // 本页是否常驻悬浮球（存 settings.json，编辑页可切）
  var onlyErrors = false;
  var follow = true;      // 日志列表是否跟随到底
  var renderQueued = false;

  var host = null;
  var root = null;
  var stage = null;
  var win = null;
  var head = null;
  var listEl = null;
  var diagWrap = null;
  var diagBox = null;
  var diagOn = false;
  var storeWrap = null;
  var storeList = null;
  var storeHint = null;
  var storeOn = false;
  var storeKeys = [];     // 最近一次读到的本地键值，导出/复制都用它（避免与界面不同步）
  var countEl = null;
  var ball = null;
  var ballNum = null;
  var dot = null;
  var toastEl = null;
  var toastTimer = 0;
  var hideBtn = null;

  var rect = { x: 0, y: 0, w: 0, h: 0 };
  var ballPos = { x: 0, y: 0 };
  var dragState = null;    // 窗口拖动
  var resizeState = null;  // 窗口缩放
  var ballDrag = null;     // 球拖动

  // ---------------------------------------------------------------- 设置（分应用）
  //
  // 状态必须存在**卡片和启动器都能读**的地方：卡片的 localStorage 按 origin 隔离，
  // 启动器的编辑页碰不到。所以统一落在 Documents/.waframe/settings.json，
  // 卡片走 __waframeNative.fs（同步），启动器走 @tauri-apps/plugin-fs。

  function nfs(command, payload) {
    var N = window.__waframeNative;
    if (!N || typeof N.fs !== "function") return null;
    try { return JSON.parse(N.fs(command, JSON.stringify(payload || {}))); } catch (e) { return null; }
  }

  function readSettings() {
    var r = nfs("readTextFile", { path: SETTINGS_PATH, baseDir: "Document" });
    if (!r || !r.ok) return null;
    try { return JSON.parse(r.v) || {}; } catch (e) { return null; }
  }

  /** 未记录 = 默认显示（新应用默认有球） */
  function readBallFlag() {
    var s = readSettings();
    if (!s || !s.debugBall || typeof s.debugBall !== "object") return true;
    var v = s.debugBall[appName];
    return typeof v === "boolean" ? v : true;
  }

  /**
   * 写开关。与启动器侧（src/lib/settings.ts）同一条规矩：**只记偏离默认的值**，
   * 打开（=默认）就删掉这条记录 —— 文件长期只有几行，一眼能看出谁被特意关过。
   */
  function writeBallFlag(on) {
    var s = readSettings();
    if (s === null) {
      // 文件存在却读不出来（损坏/权限）时**绝不能**拿空对象写回去 —— 那会顺手抹掉
      // 别的应用的开关。只有"本来就不存在"才是可以安全写入的空设置。
      var e = nfs("exists", { path: SETTINGS_PATH, baseDir: "Document" });
      if (e && e.v === true) return false;
      s = {};
    }
    if (!s.debugBall || typeof s.debugBall !== "object") s.debugBall = {};
    if (on) delete s.debugBall[appName];
    else s.debugBall[appName] = false;
    var r = nfs("writeTextFile", {
      path: SETTINGS_PATH,
      baseDir: "Document",
      contents: JSON.stringify(s, null, 2)
    });
    return !!(r && r.ok);
  }

  // ---------------------------------------------------------------- 工具

  function pad(n) { return n < 10 ? "0" + n : "" + n; }

  function stamp() {
    var d = new Date();
    return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
  }

  /** 任意值 -> 可读字符串（对象走 JSON，循环引用不炸） */
  function fmt(value) {
    if (typeof value === "string") return value;
    if (value == null) return String(value);
    if (value instanceof Error) return value.stack || value.message || String(value);
    try {
      if (typeof value === "object") {
        return JSON.stringify(value, function (k, v) {
          if (typeof v === "function") return "[Function]";
          if (v instanceof Error) return v.message;
          return v;
        }, 2);
      }
      return String(value);
    } catch (e) {
      return Object.prototype.toString.call(value);
    }
  }

  function clip(text) {
    text = String(text || "");
    return text.length > 2000 ? text.slice(0, 2000) + "\n…（已截断）" : text;
  }

  function vw() {
    return window.innerWidth ||
      (document.documentElement && document.documentElement.clientWidth) || 360;
  }

  function vh() {
    return window.innerHeight ||
      (document.documentElement && document.documentElement.clientHeight) || 640;
  }

  function rectOf(el) {
    if (!el) return "null";
    try {
      var r = el.getBoundingClientRect();
      return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)].join(",");
    } catch (e) { return "err"; }
  }

  // ---------------------------------------------------------------- 记录

  function push(level, message, source, line, stack) {
    try {
      var entry = {
        t: stamp(),
        level: level || "log",
        msg: clip(message),
        src: String(source || ""),
        line: Number(line) || 0,
        stack: clip(stack || "")
      };
      items.push(entry);
      if (items.length > MAX_ITEMS) items.shift();
      if (entry.level === "error") errorCount++;
      if (isOpen) scheduleRender();
      // 球上的错误计数要在面板没开时也更新
      if (entry.level === "error") paint();
    } catch (e) {}
  }

  // ---------------------------------------------------------------- 捕获

  function hookConsole() {
    var levels = ["log", "info", "warn", "error", "debug"];
    for (var i = 0; i < levels.length; i++) {
      (function (name) {
        var original = console[name];
        if (typeof original !== "function") return;
        console[name] = function () {
          try { original.apply(console, arguments); } catch (e) {}
          try {
            var parts = [];
            for (var j = 0; j < arguments.length; j++) parts.push(fmt(arguments[j]));
            push(name, parts.join(" "), "", 0, "");
          } catch (e) {}
        };
      })(levels[i]);
    }
  }

  function hookErrors() {
    window.addEventListener("error", function (event) {
      try {
        var target = event.target;
        if (target && target !== window && target.tagName) {
          var url = target.src || target.href || "";
          push("error", "资源加载失败：<" + String(target.tagName).toLowerCase() + "> " + url, "", 0, "");
          return;
        }
        push("error", event.message || "脚本错误", event.filename || "", event.lineno || 0,
          event.error && event.error.stack);
      } catch (e) {}
    }, true);

    window.addEventListener("unhandledrejection", function (event) {
      try {
        var reason = event.reason;
        push("error", "未处理的 Promise 拒绝：" + fmt(reason), "", 0, reason && reason.stack);
      } catch (e) {}
    });

    document.addEventListener("securitypolicyviolation", function (event) {
      try {
        push("warn", "CSP 拦截：" + (event.violatedDirective || "") + " → " + (event.blockedURI || ""), "", 0, "");
      } catch (e) {}
    });
  }

  // ---------------------------------------------------------------- 样式

  var CSS = [
    ":host, :root { all: initial; }",
    "* { box-sizing: border-box; }",
    "[hidden] { display: none !important; }",
    // 全屏 stage 只负责定位与层级：pointer-events:none 保证页面照常可点可滚
    ".stage { position: fixed; left: 0; top: 0; right: 0; bottom: 0;",
    "  z-index: 2147483647; pointer-events: none;",
    "  font: 400 13px/1.45 Roboto, 'Noto Sans SC', system-ui, sans-serif; }",
    ".ball { position: absolute; pointer-events: auto; display: flex; align-items: center; justify-content: center;",
    "  width: 46px; height: 46px; border-radius: 50%; border: 0; padding: 0;",
    "  background: rgba(70,74,96,.55); color: #fff;",
    "  font: 700 13px/1 Roboto, 'Noto Sans SC', system-ui, sans-serif;",
    "  box-shadow: 0 2px 10px rgba(0,0,0,.35);",
    "  touch-action: none; user-select: none; -webkit-user-select: none;",
    "  -webkit-tap-highlight-color: transparent; cursor: pointer; }",
    ".ball.err { background: rgba(179,38,30,.92); }",
    ".ball .num { font-variant-numeric: tabular-nums; margin-left: 1px; }",
    ".dot { position: absolute; pointer-events: auto; width: 16px; height: 16px; border-radius: 50%;",
    "  border: 0; padding: 0; background: rgba(179,38,30,.55);",
    "  touch-action: none; -webkit-tap-highlight-color: transparent; cursor: pointer; }",
    ".win { position: absolute; pointer-events: auto; display: flex; flex-direction: column;",
    "  background: #14141a; color: #e6e5ee; border: 1px solid rgba(255,255,255,.13);",
    "  border-radius: 14px; box-shadow: 0 12px 36px rgba(0,0,0,.55); overflow: hidden; }",
    ".head { display: flex; align-items: center; gap: 1px; padding: 5px 5px 5px 12px;",
    "  background: rgba(255,255,255,.04); border-bottom: 1px solid rgba(255,255,255,.08);",
    "  flex: 0 0 auto; cursor: move; touch-action: none; }",
    ".title { flex: 1 1 auto; font-weight: 600; font-size: 12.5px; white-space: nowrap;",
    "  overflow: hidden; text-overflow: ellipsis; }",
    ".bad { color: #ff9d97; font-weight: 500; margin-left: 4px; }",
    ".btn { appearance: none; border: 0; background: transparent; color: #c8c6d4;",
    "  font: inherit; font-size: 12px; padding: 7px 8px; border-radius: 8px;",
    "  cursor: pointer; -webkit-tap-highlight-color: transparent; }",
    ".btn:active { background: rgba(255,255,255,.14); }",
    ".btn.p { color: #c0c4ff; }",
    ".btn.x { color: #ff9d97; }",
    ".list { flex: 1 1 auto; overflow-y: auto; overscroll-behavior: contain;",
    "  -webkit-overflow-scrolling: touch; padding: 2px 0; }",
    ".row { padding: 6px 12px; border-bottom: 1px solid rgba(255,255,255,.05); }",
    ".row:active { background: rgba(255,255,255,.06); }",
    ".meta { display: flex; gap: 6px; align-items: baseline; font-size: 10.5px;",
    "  color: #8a8896; margin-bottom: 1px; }",
    ".lv { font-weight: 700; letter-spacing: .3px; }",
    ".lv.error { color: #ff9d97; }",
    ".lv.warn { color: #f0c674; }",
    ".lv.info { color: #86c8ff; }",
    ".lv.log, .lv.debug { color: #9d9bab; }",
    ".txt { font-family: ui-monospace, 'JetBrains Mono', 'Roboto Mono', monospace;",
    "  font-size: 11.5px; white-space: pre-wrap; word-break: break-word;",
    "  max-height: 4.6em; overflow: hidden; }",
    ".row.open .txt { max-height: none; }",
    ".empty { padding: 24px 12px; text-align: center; color: #7e7c8b; font-size: 12px; }",
    // 诊断视图：与日志列表互斥占同一块区域。用 textarea 而不是 pre 就为了
    // 长按能选中、且安卓 WebView 里 textarea 自带滚动与选择手柄，比手搓选区稳。
    ".diag { flex: 1 1 auto; display: none; flex-direction: column; min-height: 0; }",
    ".diagbox { flex: 1 1 auto; min-height: 0; width: 100%; resize: none;",
    "  border: 0; outline: 0; padding: 8px 10px; margin: 0;",
    "  background: #0d0d12; color: #d8d7e3;",
    "  font: 11.5px/1.5 ui-monospace, 'JetBrains Mono', 'Roboto Mono', monospace;",
    "  white-space: pre; overflow: auto; -webkit-user-select: text; user-select: text; }",
    ".diagfoot { flex: 0 0 auto; display: flex; align-items: center; gap: 6px;",
    "  padding: 4px 8px; border-top: 1px solid rgba(255,255,255,.08);",
    "  font-size: 11.5px; color: #9d9bab; }",
    ".diagfoot .sp { flex: 1 1 auto; }",
    ".foot { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; padding: 4px 8px;",
    "  border-top: 1px solid rgba(255,255,255,.08); font-size: 11.5px; color: #9d9bab; }",
    ".foot .sp { flex: 1 1 auto; }",
    ".chk { display: flex; align-items: center; gap: 5px; }",
    ".chk input { width: 14px; height: 14px; accent-color: #c0c4ff; }",
    ".grip { position: absolute; right: 0; bottom: 0; width: 28px; height: 28px;",
    "  touch-action: none; cursor: nwse-resize; }",
    ".grip:before { content: ''; position: absolute; right: 5px; bottom: 5px; width: 11px; height: 11px;",
    "  border-right: 2px solid rgba(255,255,255,.32); border-bottom: 2px solid rgba(255,255,255,.32);",
    "  border-bottom-right-radius: 3px; }",
    ".toast { position: absolute; left: 50%; transform: translateX(-50%); bottom: 16%;",
    "  background: rgba(20,20,26,.95); color: #fff; padding: 9px 14px; border-radius: 10px;",
    "  font-size: 12.5px; pointer-events: none; box-shadow: 0 6px 20px rgba(0,0,0,.5);",
    "  max-width: 80vw; text-align: center; }"
  ].join("\n");

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function toast(msg) {
    try {
      if (!stage) return;
      if (!toastEl) {
        toastEl = el("div", "toast");
        stage.appendChild(toastEl);
      }
      toastEl.textContent = String(msg || "");
      toastEl.style.display = "block";
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(function () {
        if (toastEl) toastEl.style.display = "none";
      }, 1800);
    } catch (e) {}
  }

  // ---------------------------------------------------------------- 几何

  function defaultRect() {
    var W = vw(), H = vh();
    var w = Math.max(220, Math.min(W - 16, 460));
    var h = Math.max(150, Math.round(H * 0.42));
    return { x: Math.round((W - w) / 2), y: Math.round(H * 0.16), w: w, h: h };
  }

  function clampRect(r) {
    var W = vw(), H = vh();
    var w = Math.max(200, Math.min(r.w, W - 8));
    var h = Math.max(120, Math.min(r.h, H - 8));
    var x = Math.max(4 - w + 40, Math.min(r.x, W - 44));
    var y = Math.max(0, Math.min(r.y, H - 44));
    return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
  }

  function loadRect() {
    try {
      var s = JSON.parse(localStorage.getItem(RECT_KEY) || "null");
      if (s && typeof s.w === "number" && s.w > 0 && typeof s.h === "number") return clampRect(s);
    } catch (e) {}
    return defaultRect();
  }

  function applyRect() {
    if (!win) return;
    rect = clampRect(rect);
    win.style.left = rect.x + "px";
    win.style.top = rect.y + "px";
    win.style.width = rect.w + "px";
    win.style.height = rect.h + "px";
  }

  function saveRect() {
    try { localStorage.setItem(RECT_KEY, JSON.stringify(rect)); } catch (e) {}
  }

  function defaultBallPos() {
    return { x: Math.max(6, vw() - 56), y: Math.max(6, vh() - 56) };
  }

  function clampBall(p) {
    var W = vw(), H = vh();
    return {
      x: Math.round(Math.max(4, Math.min(p.x, W - 50))),
      y: Math.round(Math.max(4, Math.min(p.y, H - 50)))
    };
  }

  function loadBallPos() {
    try {
      var s = JSON.parse(localStorage.getItem(BALL_KEY) || "null");
      if (s && typeof s.x === "number" && typeof s.y === "number") return clampBall(s);
    } catch (e) {}
    return defaultBallPos();
  }

  function applyBallPos() {
    ballPos = clampBall(ballPos);
    try {
      if (ball) { ball.style.left = ballPos.x + "px"; ball.style.top = ballPos.y + "px"; }
      if (dot) { dot.style.left = (ballPos.x + 15) + "px"; dot.style.top = (ballPos.y + 15) + "px"; }
    } catch (e) {}
  }

  function saveBallPos() {
    try { localStorage.setItem(BALL_KEY, JSON.stringify(ballPos)); } catch (e) {}
  }

  // ---------------------------------------------------------------- 建 UI

  function ensureUI() {
    if (host) return true;
    if (!isTop) return false;
    try {
      if (!document.body && !document.documentElement) return false;
      host = el("div", "__wf_dbg_host");
      host.style.cssText = "all:initial;";
      root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;

      var style = document.createElement("style");
      style.textContent = CSS;
      root.appendChild(style);

      stage = el("div", "stage");
      root.appendChild(stage);

      // ---- 悬浮球（常驻入口）----
      ball = el("button", "ball");
      ball.type = "button";
      ball.style.display = "none";     // 一切可见性都靠 display，绝不用 hidden
      ball.appendChild(el("span", "mark", "调"));
      ballNum = el("span", "num", "");
      ball.appendChild(ballNum);
      attachBallDrag(ball);
      stage.appendChild(ball);

      // ---- 暂停/隐藏态的小红点（只在"球被关掉但出了错误"时出现）----
      dot = el("button", "dot");
      dot.type = "button";
      dot.title = "调试有错误，点击查看";
      dot.style.display = "none";
      dot.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        openPanel();
      });
      stage.appendChild(dot);

      // ---- 悬浮窗 ----
      win = el("div", "win");
      win.style.display = "none";

      head = el("div", "head");
      var title = el("div", "title");
      var titleText = el("span", null, "调试");
      title.appendChild(titleText);
      countEl = el("span", "bad", "");
      title.appendChild(countEl);
      head.appendChild(title);

      var btnDiag = el("button", "btn", "诊断");
      btnDiag.type = "button";
      btnDiag.addEventListener("click", function () { setDiagOn(true); });
      head.appendChild(btnDiag);

      var btnStore = el("button", "btn", "存储");
      btnStore.type = "button";
      btnStore.addEventListener("click", function () { setStoreOn(true); });
      head.appendChild(btnStore);

      var btnCopy = el("button", "btn p", "复制");
      btnCopy.type = "button";
      btnCopy.addEventListener("click", function () { copyAll(); });
      head.appendChild(btnCopy);

      var btnClear = el("button", "btn", "清空");
      btnClear.type = "button";
      btnClear.addEventListener("click", function () { clearAll(); });
      head.appendChild(btnClear);

      var btnFold = el("button", "btn x", "—");
      btnFold.type = "button";
      btnFold.title = "收起为悬浮球";
      btnFold.addEventListener("click", function () { closePanel(); });
      head.appendChild(btnFold);

      attachWinDrag(head);
      win.appendChild(head);

      listEl = el("div", "list");
      listEl.addEventListener("scroll", function () {
        try {
          var gap = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight;
          follow = gap < 24;
        } catch (e) {}
      }, { passive: true });
      win.appendChild(listEl);

      // ---- 诊断视图（与日志列表互斥，占同一块区域）----
      // 为什么不直接「点诊断=复制到剪贴板」了事：手机上复制成功与否完全看不见，
      // 剪贴板还可能被输入法/远程桌面截走。把文本**摆在眼前**、旁边配一颗复制按钮，
      // 用户才能确认「内容是我想要的」再走下一步（发给我 / 粘到别处）。
      diagWrap = el("div", "diag");
      diagWrap.style.display = "none";
      diagBox = document.createElement("textarea");
      diagBox.className = "diagbox";
      diagBox.readOnly = true;
      diagBox.spellcheck = false;
      diagBox.setAttribute("wrap", "off");
      diagWrap.appendChild(diagBox);

      var diagFoot = el("div", "diagfoot");
      var diagHint = el("span", null, "诊断");
      diagFoot.appendChild(diagHint);
      diagFoot.appendChild(el("div", "sp"));

      var diagCopy = el("button", "btn p", "复制");
      diagCopy.type = "button";
      diagCopy.addEventListener("click", function () {
        writeClipboard(diagBox.value, function (ok) {
          toast(ok ? "诊断信息已复制" : "复制失败（可长按文本手选）");
        });
      });
      diagFoot.appendChild(diagCopy);

      var diagBack = el("button", "btn", "返回日志");
      diagBack.type = "button";
      diagBack.addEventListener("click", function () { setDiagOn(false); });
      diagFoot.appendChild(diagBack);

      diagWrap.appendChild(diagFoot);
      win.appendChild(diagWrap);

      // ---- 存储视图（与日志/诊断互斥，占同一块区域）----
      // 为什么放在调试面板里：localStorage 按 origin 隔离，页面自己是最方便看自己那份数据的地方。
      // 「导出」走原生 storageSaveSelf 落到 Documents/.waframe/dumps/，
      // 和跨应用导出同一套落点，用户在一个地方就能找全所有应用的备份。
      storeWrap = el("div", "diag");
      storeWrap.style.display = "none";

      storeList = el("div", "list");
      storeWrap.appendChild(storeList);

      var storeFoot = el("div", "diagfoot");
      storeHint = el("span", null, "本地存储");
      storeFoot.appendChild(storeHint);
      storeFoot.appendChild(el("div", "sp"));

      var storeExport = el("button", "btn p", "导出 JSON");
      storeExport.type = "button";
      storeExport.addEventListener("click", function () { exportStore(); });
      storeFoot.appendChild(storeExport);

      var storeCopy = el("button", "btn", "复制");
      storeCopy.type = "button";
      storeCopy.addEventListener("click", function () { copyStore(); });
      storeFoot.appendChild(storeCopy);

      var storeRefresh = el("button", "btn", "刷新");
      storeRefresh.type = "button";
      storeRefresh.addEventListener("click", function () { renderStore(); });
      storeFoot.appendChild(storeRefresh);

      var storeBack = el("button", "btn", "返回日志");
      storeBack.type = "button";
      storeBack.addEventListener("click", function () { setStoreOn(false); });
      storeFoot.appendChild(storeBack);

      storeWrap.appendChild(storeFoot);
      win.appendChild(storeWrap);

      var foot = el("div", "foot");
      var chk = el("label", "chk");
      var cb = document.createElement("input");
      cb.type = "checkbox";
      cb.addEventListener("change", function () {
        onlyErrors = !!cb.checked;
        renderNow();
      });
      chk.appendChild(cb);
      chk.appendChild(el("span", null, "只看错误"));
      foot.appendChild(chk);
      foot.appendChild(el("div", "sp"));

      hideBtn = el("button", "btn", ballOn ? "隐藏小球" : "显示小球");
      hideBtn.type = "button";
      hideBtn.addEventListener("click", function () { setBallOn(!ballOn, true); });
      foot.appendChild(hideBtn);
      win.appendChild(foot);

      var grip = el("div", "grip");
      attachWinResize(grip);
      win.appendChild(grip);

      stage.appendChild(win);

      (document.body || document.documentElement).appendChild(host);

      rect = loadRect();
      applyRect();
      ballPos = loadBallPos();
      applyBallPos();
      return true;
    } catch (e) {
      host = null;
      return false;
    }
  }

  // ---------------------------------------------------------------- 显隐（唯一出口）

  function paint() {
    if (!ensureUI()) return;
    try {
      var showWin = isOpen;
      var showBall = !isOpen && ballOn;
      var showDot = !isOpen && !ballOn && errorCount > 0;

      win.style.display = showWin ? "flex" : "none";
      ball.style.display = showBall ? "flex" : "none";
      dot.style.display = showDot ? "block" : "none";
      // 日志 / 诊断 / 存储三视图互斥：同一个位置只能摆一个，否则内容会互相挤扁
      var view = diagOn ? "diag" : (storeOn ? "store" : "log");
      if (listEl) listEl.style.display = view === "log" ? "block" : "none";
      if (diagWrap) diagWrap.style.display = view === "diag" ? "flex" : "none";
      if (storeWrap) storeWrap.style.display = view === "store" ? "flex" : "none";

      ball.className = "ball" + (errorCount > 0 ? " err" : "");
      ballNum.textContent = errorCount > 0 ? String(errorCount) : "";
      if (hideBtn) hideBtn.textContent = ballOn ? "隐藏小球" : "显示小球";
      if (countEl) countEl.textContent = errorCount > 0 ? errorCount + " 个错误" : "";
    } catch (e) {}
  }

  function setBallOn(on, notify) {
    ballOn = !!on;
    var ok = writeBallFlag(ballOn);
    paint();
    if (notify) {
      if (ballOn) toast("本页已常驻悬浮球");
      else toast(ok ? "本页已隐藏悬浮球（编辑页可再打开）" : "已隐藏（设置写入失败，重开卡片后可能复原）");
    }
  }

  function openPanel() {
    if (!ensureUI()) return;
    isOpen = true;
    follow = true;
    paint();
    renderNow();
  }

  function closePanel() {
    isOpen = false;
    // 收起时退回日志视图：下次点球打开的是日志，不是上次残留的诊断文本/存储列表
    diagOn = false;
    storeOn = false;
    paint();
  }

  function togglePanel() {
    if (isOpen) closePanel(); else openPanel();
  }

  // ---------------------------------------------------------------- 渲染

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    raf(function () {
      renderQueued = false;
      if (isOpen) renderNow();
    });
  }

  function renderNow() {
    if (!listEl) return;
    try {
      var shown = [];
      for (var i = 0; i < items.length; i++) {
        if (!onlyErrors || items[i].level === "error") shown.push(items[i]);
      }
      listEl.textContent = "";
      if (!shown.length) {
        listEl.appendChild(el("div", "empty", onlyErrors ? "没有错误" : "暂无日志"));
      } else {
        for (var j = 0; j < shown.length; j++) listEl.appendChild(rowEl(shown[j]));
        if (follow) listEl.scrollTop = listEl.scrollHeight;
      }
      if (countEl) countEl.textContent = errorCount > 0 ? errorCount + " 个错误" : "";
    } catch (e) {}
  }

  function rowEl(entry) {
    var row = el("div", "row");
    var meta = el("div", "meta");
    meta.appendChild(el("span", "lv " + entry.level, entry.level.toUpperCase()));
    meta.appendChild(el("span", null, entry.t));
    if (entry.src) {
      var where = entry.src;
      var slash = where.lastIndexOf("/");
      if (slash >= 0 && where.length - slash < 60) where = "…" + where.slice(slash);
      meta.appendChild(el("span", null, where + (entry.line ? ":" + entry.line : "")));
    }
    row.appendChild(meta);
    row.appendChild(el("div", "txt", entry.msg + (entry.stack && entry.stack !== entry.msg ? "\n" + entry.stack : "")));
    row.addEventListener("click", function () { row.classList.toggle("open"); });
    return row;
  }

  function clearAll() {
    items.length = 0;
    errorCount = 0;
    paint();
    renderNow();
    toast("已清空");
  }

  // ---------------------------------------------------------------- 复制 / 诊断

  function writeClipboard(text, done) {
    try {
      if (window.__waframe && window.__waframe.clipboard && window.__waframe.clipboard.writeText) {
        window.__waframe.clipboard.writeText(text);
        if (done) done(true);
        return;
      }
    } catch (e) {}
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(
          function () { if (done) done(true); },
          function () { if (done) done(false); }
        );
        return;
      }
    } catch (e) {}
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:0;";
      (document.body || document.documentElement).appendChild(ta);
      ta.select();
      var ok = document.execCommand("copy");
      ta.remove();
      if (done) done(!!ok);
      return;
    } catch (e) {}
    if (done) done(false);
  }

  function copyAll() {
    var lines = [];
    for (var i = 0; i < items.length; i++) {
      var e = items[i];
      var where = e.src ? "  (" + e.src + (e.line ? ":" + e.line : "") + ")" : "";
      lines.push("[" + e.t + "][" + e.level + "] " + e.msg + where);
      if (e.stack && e.stack !== e.msg) lines.push(e.stack);
    }
    writeClipboard(lines.join("\n") || "（无日志）", function (ok) {
      toast(ok ? "已复制 " + items.length + " 条" : "复制失败");
    });
  }

  /**
   * 诊断：把「日志一条不少地复制出去」还不够 —— 上一版正是「条目在、界面空」，
   * 所以这里把面板自身的布局事实一起带走：矩形、display、行数、滚动位置、视口。
   */
  function buildDiag() {
    var L = [];
    L.push("=== WAFrame 调试诊断 ===");
    L.push("app      : " + (appName || "(unknown)"));
    L.push("顶层文档 : " + isTop);
    L.push("url      : " + location.href);
    L.push("UA       : " + navigator.userAgent);
    L.push("viewport : " + vw() + "x" + vh() + "  dpr=" + (window.devicePixelRatio || 1));
    L.push("screen   : " + (window.screen ? screen.width + "x" + screen.height : "?"));
    L.push("items    : " + items.length + "   errors=" + errorCount);
    L.push("球状态   : ballOn=" + ballOn + " open=" + isOpen + " follow=" + follow);
    L.push("窗口 rect: " + [rect.x, rect.y, rect.w, rect.h].join(","));
    L.push("窗口实测 : " + rectOf(win) + "  display=" + (win ? win.style.display : "-"));
    L.push("头部实测 : " + rectOf(head));
    L.push("列表实测 : " + rectOf(listEl) + "  display=" + (listEl ? listEl.style.display : "-"));
    L.push("列表滚动 : " + (listEl ? listEl.scrollTop + "/" + listEl.scrollHeight + " client=" + listEl.clientHeight : "-"));
    L.push("列表行数 : " + (listEl ? listEl.children.length : -1));
    L.push("原生桥   : " + (window.__waframeNative ? "yes" : "no"));
    L.push("存储网关 : " + (window.__waframe && window.__waframe.storage ? "yes" : "no"));
    try {
      var n = 0, total = 0;
      for (var i = 0; i < localStorage.length; i++) {
        n++;
        var v = localStorage.getItem(localStorage.key(i));
        total += byteSize(v == null ? "" : String(v));
      }
      L.push("本地存储 : " + n + " 项 / " + sizeLabel(total) + "  (origin=" + location.origin + ")");
    } catch (e) {
      L.push("本地存储 : 读取失败 " + e);
    }
    L.push("设置文件 : " + (readSettings() ? "可读" : "不可读或不存在（此时默认=显示）"));
    L.push("");
    L.push("--- 日志 ---");
    for (var i = 0; i < items.length; i++) {
      var e = items[i];
      L.push("[" + e.t + "][" + e.level + "] " + e.msg + (e.src ? "  (" + e.src + (e.line ? ":" + e.line : "") + ")" : ""));
      if (e.stack && e.stack !== e.msg) L.push(e.stack);
    }
    return L.join("\n");
  }

  function copyDiag() {
    writeClipboard(buildDiag(), function (ok) {
      toast(ok ? "诊断信息已复制" : "复制失败");
    });
  }

  /**
   * 诊断视图开关。
   *
   * 进：现算一次文本（每次都要重算 —— 视口/行数/滚动位置是"现在"的事实，
   *     缓存成旧值就正好把要排查的渲染怪事掩盖掉）。
   * 出：不重算，直接把区域还给日志列表。
   */
  function setDiagOn(on) {
    diagOn = !!on;
    if (diagOn) storeOn = false;      // 三视图互斥
    try {
      if (diagOn && diagBox) {
        diagBox.value = buildDiag();
        diagBox.scrollTop = 0;
      }
    } catch (e) {}
    paint();
  }

  // ---------------------------------------------------------------- 存储视图
  //
  // 看的是**本页面自己 origin 的** localStorage。跨应用的那一套在 storageMGR 里
  // （走 __waframe.storage.exportApp/importApp，原生起离屏 WebView 到对方的 origin 上跑）。
  // 这里只做「自己这份」的查看与导出 —— 不绕远路，也不需要额外开销。

  /** 当前 origin 的 localStorage，按 key 排好序 */
  function snapshotLocal() {
    var out = [];
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        var v = localStorage.getItem(k);
        out.push({ k: k == null ? "" : String(k), v: v == null ? "" : String(v) });
      }
    } catch (e) {}
    out.sort(function (a, b) { return a.k < b.k ? -1 : a.k > b.k ? 1 : 0; });
    return out;
  }

  function byteSize(s) {
    try { return new Blob([s]).size; } catch (e) { return s.length; }
  }

  function sizeLabel(bytes) {
    if (bytes > 1024 * 1024) return (bytes / 1024 / 1024).toFixed(2) + " MB";
    if (bytes > 1024) return (bytes / 1024).toFixed(1) + " KB";
    return bytes + " B";
  }

  function storeJson() {
    var o = {};
    for (var i = 0; i < storeKeys.length; i++) o[storeKeys[i].k] = storeKeys[i].v;
    return JSON.stringify(o, null, 2);
  }

  function renderStore() {
    if (!storeList) return;
    try {
      storeKeys = snapshotLocal();
      storeList.textContent = "";
      var total = 0;
      for (var i = 0; i < storeKeys.length; i++) {
        var it = storeKeys[i];
        var bytes = byteSize(it.v);
        total += bytes;
        var row = el("div", "row");
        var meta = el("div", "meta");
        var name = it.k.length > 44 ? it.k.slice(0, 44) + "…" : it.k;
        meta.appendChild(el("span", "lv info", name || "(空键)"));
        meta.appendChild(el("span", null, sizeLabel(bytes)));
        row.appendChild(meta);
        // 预览截断，点开看全文（.row.open .txt 的 max-height:none 已在样式里）
        var preview = it.v.length > 300 ? it.v.slice(0, 300) + " …" : it.v;
        row.appendChild(el("div", "txt", preview || "(空值)"));
        row.addEventListener("click", function () { this.classList.toggle("open"); });
        storeList.appendChild(row);
      }
      if (!storeKeys.length) {
        storeList.appendChild(el("div", "empty", "本应用没有 localStorage 数据"));
      }
      if (storeHint) {
        storeHint.textContent = storeKeys.length
          ? storeKeys.length + " 项 · " + sizeLabel(total)
          : "本地存储";
      }
      storeList.scrollTop = 0;
    } catch (e) {}
  }

  function setStoreOn(on) {
    storeOn = !!on;
    if (storeOn) diagOn = false;      // 三视图互斥
    if (storeOn) renderStore();
    paint();
  }

  function exportStore() {
    try {
      var api = window.__waframe && window.__waframe.storage;
      if (!api || !api.saveSelf) { toast("当前环境没有存储网关"); return; }
      renderStore();                  // 导出前重读，保证落盘的是界面上的这份
      Promise.resolve(api.saveSelf(storeJson())).then(
        function (r) { toast("已导出 " + (r && r.path ? r.path : "到 Documents/.waframe/dumps/")); },
        function (e) { toast("导出失败：" + (e && e.message ? e.message : e)); }
      );
    } catch (e) {
      toast("导出失败：" + e);
    }
  }

  function copyStore() {
    try {
      renderStore();
      writeClipboard(storeJson(), function (ok) {
        toast(ok ? "已复制 localStorage JSON（" + storeKeys.length + " 项）" : "复制失败");
      });
    } catch (e) {
      toast("复制失败：" + e);
    }
  }

  // ---------------------------------------------------------------- 交互：拖动 / 缩放

  function attachWinDrag(node) {
    if (!node || !window.PointerEvent) return;
    node.addEventListener("pointerdown", function (e) {
      if (e.target && e.target.closest && e.target.closest(".btn")) return; // 点按钮不算拖动
      dragState = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: rect.x, oy: rect.y };
      try { node.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });
    node.addEventListener("pointermove", function (e) {
      if (!dragState || dragState.id !== e.pointerId) return;
      rect.x = dragState.ox + (e.clientX - dragState.sx);
      rect.y = dragState.oy + (e.clientY - dragState.sy);
      applyRect();
      e.preventDefault();
    });
    node.addEventListener("pointerup", function (e) {
      if (dragState && dragState.id === e.pointerId) { dragState = null; saveRect(); }
    });
    node.addEventListener("pointercancel", function () { dragState = null; });
  }

  function attachWinResize(node) {
    if (!node || !window.PointerEvent) return;
    node.addEventListener("pointerdown", function (e) {
      resizeState = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ow: rect.w, oh: rect.h };
      try { node.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
      e.stopPropagation();
    });
    node.addEventListener("pointermove", function (e) {
      if (!resizeState || resizeState.id !== e.pointerId) return;
      rect.w = resizeState.ow + (e.clientX - resizeState.sx);
      rect.h = resizeState.oh + (e.clientY - resizeState.sy);
      applyRect();
      e.preventDefault();
    });
    node.addEventListener("pointerup", function (e) {
      if (resizeState && resizeState.id === e.pointerId) { resizeState = null; saveRect(); }
    });
    node.addEventListener("pointercancel", function () { resizeState = null; });
  }

  function attachBallDrag(node) {
    if (!node || !window.PointerEvent) return;
    var moved = false;
    node.addEventListener("pointerdown", function (e) {
      ballDrag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: ballPos.x, oy: ballPos.y };
      moved = false;
      try { node.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });
    node.addEventListener("pointermove", function (e) {
      if (!ballDrag || ballDrag.id !== e.pointerId) return;
      var dx = e.clientX - ballDrag.sx;
      var dy = e.clientY - ballDrag.sy;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) moved = true;
      ballPos.x = ballDrag.ox + dx;
      ballPos.y = ballDrag.oy + dy;
      applyBallPos();
      e.preventDefault();
    });
    node.addEventListener("pointerup", function (e) {
      if (!ballDrag || ballDrag.id !== e.pointerId) return;
      ballDrag = null;
      if (moved) { saveBallPos(); return; }
      // 没拖动 = 点击
      openPanel();
    });
    node.addEventListener("pointercancel", function () { ballDrag = null; });
  }

  // ---------------------------------------------------------------- 启动

  function boot() {
    try {
      ballOn = readBallFlag();
      if (!isTop) return;              // 子 iframe 只记录，不建 UI
      if (!ensureUI()) {
        // 极早期的 documentElement 也可能不完整：下一帧再试
        setTimeout(boot, 120);
        return;
      }
      paint();
    } catch (e) {}
  }

  // 编辑页改了开关、卡片切回前台时同步一次（不用重开卡片）
  try {
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) return;
      try {
        var next = readBallFlag();
        if (next !== ballOn) { ballOn = next; paint(); }
      } catch (e) {}
    });
  } catch (e) {}

  // 转屏 / 键盘弹出：把窗口拉回可视区
  try {
    window.addEventListener("resize", function () {
      try { applyRect(); applyBallPos(); } catch (e) {}
    });
  } catch (e) {}

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  hookConsole();
  hookErrors();

  window.__waframeDebug = {
    push: push,
    open: openPanel,
    close: closePanel,
    toggle: togglePanel,
    items: function () { return items.slice(); },
    clear: clearAll,
    diag: buildDiag,
    store: function () { return snapshotLocal(); },
    exportStore: exportStore,
    setBall: function (on) { setBallOn(on, true); }
  };
})();
