/**
 * 启动器本体的浮层组件：轻提示 / 底部表单 / 确认框 / 输入框。
 *
 * 不引 UI 框架：启动器整体是「Vite + 原生 TS，无框架」（见 docs/architecture.md 第 6 节），
 * 这里保持一致 —— 每样东西几十行，样式走 styles.css 里的 MD3 token。
 */

import { esc } from "./html";

// ---------------------------------------------------------------- 轻提示

let toastTimer = 0;

export function toast(message: string, tone: "default" | "error" = "default"): void {
  const existing = document.getElementById("wf-toast");
  if (existing) existing.remove();
  window.clearTimeout(toastTimer);

  const node = document.createElement("div");
  node.id = "wf-toast";
  node.className = `toast${tone === "error" ? " error" : ""}`;
  node.setAttribute("role", "status");
  node.textContent = message;
  document.body.appendChild(node);

  // 下一帧再加 visible，保证过渡生效
  requestAnimationFrame(() => node.classList.add("visible"));
  toastTimer = window.setTimeout(() => {
    node.classList.remove("visible");
    window.setTimeout(() => node.remove(), 220);
  }, 2200);
}

// ---------------------------------------------------------------- 通用浮层

interface OverlayHandle {
  close: () => void;
  root: HTMLElement;
}

/** 建一个带遮罩的浮层容器；点击遮罩或按 Esc 关闭 */
function mountOverlay(inner: HTMLElement, onClose?: () => void): OverlayHandle {
  const scrim = document.createElement("div");
  scrim.className = "scrim";
  scrim.appendChild(inner);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    scrim.classList.remove("visible");
    window.setTimeout(() => scrim.remove(), 200);
    onClose?.();
  };

  function onKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  }

  // 只有点在遮罩本身（而不是内容里）才关闭
  scrim.addEventListener("pointerdown", (e) => {
    if (e.target === scrim) close();
  });

  // 任何带 data-close 的元素都是关闭键（浮层头部叉叉、默认底部「关闭」）。
  // 这一条以前缺着：叉叉和「关闭」按钮长得像按钮、按下去毫无反应，
  // 用户只能绕过它们去点「取消」—— 症状就是这样报上来的。
  // 用委托而不是逐个绑：openSheet/confirmDialog/promptDialog 各自拼 HTML，
  // 逐个绑必然漏，委托一处就全覆盖。
  inner.addEventListener("click", (e) => {
    const hit = (e.target as Element | null)?.closest?.("[data-close]");
    if (!hit) return;
    e.preventDefault();
    close();
  });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(scrim);
  requestAnimationFrame(() => scrim.classList.add("visible"));

  return { close, root: inner };
}

export interface SheetOptions {
  title: string;
  subtitle?: string;
  content: HTMLElement;
  /** 底部按钮区（右对齐）；不传则只有「关闭」 */
  actions?: HTMLElement[];
  onClose?: () => void;
}

export function openSheet(options: SheetOptions): OverlayHandle {
  const sheet = document.createElement("div");
  sheet.className = "sheet";
  sheet.innerHTML = `<div class="sheet-head">
      <div class="sheet-titles">
        <span class="sheet-title">${esc(options.title)}</span>
        ${options.subtitle ? `<span class="sheet-subtitle">${esc(options.subtitle)}</span>` : ""}
      </div>
      <button class="icon-btn" type="button" data-close aria-label="关闭"><svg><use href="#ic-close"/></svg></button>
    </div>
    <div class="sheet-body"></div>
    <div class="sheet-actions"></div>`;

  (sheet.querySelector(".sheet-body") as HTMLElement).appendChild(options.content);

  const actions = sheet.querySelector(".sheet-actions") as HTMLElement;
  const list = options.actions ?? [];
  if (list.length === 0) {
    const close = button("关闭", "text");
    close.dataset.close = "";
    list.push(close);
  }
  list.forEach((node) => actions.appendChild(node));

  return mountOverlay(sheet, options.onClose);
}

/** MD3 风格按钮 */
export function button(label: string, variant: "filled" | "tonal" | "outlined" | "text" | "danger" = "filled"): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = `btn ${variant}`;
  node.textContent = label;
  return node;
}

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("div");
    dialog.className = "dialog";
    dialog.innerHTML = `<div class="dialog-title">${esc(options.title)}</div>
      ${options.message ? `<div class="dialog-body">${esc(options.message)}</div>` : ""}
      <div class="dialog-actions"></div>`;

    const actions = dialog.querySelector(".dialog-actions") as HTMLElement;
    const cancel = button(options.cancelText ?? "取消", "text");
    const confirm = button(options.confirmText ?? "确定", options.danger ? "danger" : "filled");

    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      handle.close();
      resolve(value);
    };

    cancel.addEventListener("click", () => finish(false));
    confirm.addEventListener("click", () => finish(true));
    actions.append(cancel, confirm);

    const handle = mountOverlay(dialog, () => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    });
    confirm.focus();
  });
}

export interface PromptOptions {
  title: string;
  message?: string;
  value?: string;
  placeholder?: string;
  confirmText?: string;
}

export function promptDialog(options: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => {
    const dialog = document.createElement("div");
    dialog.className = "dialog";
    dialog.innerHTML = `<div class="dialog-title">${esc(options.title)}</div>
      ${options.message ? `<div class="dialog-body">${esc(options.message)}</div>` : ""}
      <input class="field" id="wf-prompt-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false"
        placeholder="${esc(options.placeholder ?? "")}" value="${esc(options.value ?? "")}" />
      <div class="dialog-actions"></div>`;

    const input = dialog.querySelector("#wf-prompt-input") as HTMLInputElement;
    const actions = dialog.querySelector(".dialog-actions") as HTMLElement;

    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      handle.close();
      resolve(value);
    };

    const cancel = button("取消", "text");
    const confirm = button(options.confirmText ?? "确定", "filled");
    cancel.addEventListener("click", () => finish(null));
    confirm.addEventListener("click", () => finish(input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        finish(input.value);
      }
    });
    actions.append(cancel, confirm);

    const handle = mountOverlay(dialog, () => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    });

    // 自动选中文件名主干，用户直接打字就能替换
    requestAnimationFrame(() => {
      input.focus();
      const dot = input.value.lastIndexOf(".");
      input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
    });
  });
}
