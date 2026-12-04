/**
 * 「粘贴新建」入口 —— 把 AI 对话里刚生成的东西一步变成一张卡片。
 *
 * 为什么需要它：过去要把对话里的网页变成卡片，得先在手机文件管理器里
 * 找到 Documents/webapps、新建文件、再想办法把一屏代码塞进去。这个入口
 * 把那条路压成「复制 → 切到 WAFrame → 粘贴 → 创建」。
 *
 * 三种识别（全部在前端完成，见 lib/text.ts 的 classify）：
 *   · 只贴一个网址        → 生成 meta refresh 跳转型页面（列表里带「跳转」标签）
 *   · 贴的是完整 HTML     → 原样落盘，单页型
 *   · 贴的是普通文本/说明 → 包成保留换行的页面，内容一字不丢
 *
 * 明确不做的：多文件/文件夹导入。那本来就是「文件已经在磁盘上」的形态，
 * 让用户用系统文件管理器拖进 Documents/webapps/<应用名>/ 更快也更可控。
 */

import { readText as readClipboard } from "@tauri-apps/plugin-clipboard-manager";
import { uniqueHtmlPath, writeText } from "./lib/fsx";
import { button, openSheet, toast } from "./lib/ui";
import { pushBackHandler } from "./lib/back";
import { classify, sanitizeName, type PasteKind, type PasteResult } from "./lib/text";

export interface ImportHandlers {
  /** 落盘成功：主程序负责刷新列表、必要时打开卡片 */
  onCreated: (path: string, kind: PasteKind) => void;
}

export function openImport(handlers: ImportHandlers): void {
  const content = document.createElement("div");
  content.className = "import";
  content.innerHTML = `
    <div class="import-head">
      <span class="import-label">内容</span>
      <button class="btn text small" type="button" data-act="clip">
        <svg aria-hidden="true"><use href="#ic-paste"/></svg><span>剪贴板</span>
      </button>
    </div>
    <textarea class="field import-source" rows="5" spellcheck="false" autocapitalize="off"
      autocorrect="off" autocomplete="off" placeholder="粘贴内容"></textarea>
    <p class="import-kind" data-role="kind" hidden></p>
    <label class="import-name">
      <span class="import-label">应用名</span>
      <input class="field" type="text" data-role="name" autocomplete="off" autocapitalize="off"
        spellcheck="false" placeholder="新应用" />
    </label>
  `;

  const source = content.querySelector(".import-source") as HTMLTextAreaElement;
  const nameInput = content.querySelector('[data-role="name"]') as HTMLInputElement;
  const kindEl = content.querySelector('[data-role="kind"]') as HTMLElement;

  let result: PasteResult = classify("");
  /** 用户手动改过名字之后，就不再让识别结果覆盖它 */
  let nameTouched = false;
  /** 底部「创建」按钮：先声明，applyResult 要靠它控制可用性 */
  let createBtn!: HTMLButtonElement;

  const applyResult = (next: PasteResult) => {
    result = next;
    // 空态整行不占位：没有内容时不该出现任何提示文字
    kindEl.hidden = !next.summary;
    kindEl.textContent = next.summary;
    kindEl.dataset.kind = next.html ? next.kind : "empty";
    // 没内容就点不动的「创建」，比点下去再弹一句「先粘贴点内容」干净
    createBtn.disabled = !next.html;
    if (!nameTouched && next.html) nameInput.value = next.suggestedName;
  };

  source.addEventListener("input", () => {
    applyResult(classify(source.value));
  });

  nameInput.addEventListener("input", () => {
    nameTouched = true;
  });

  content.querySelector('[data-act="clip"]')?.addEventListener("click", () => {
    void (async () => {
      try {
        const text = await readClipboard();
        if (!text || !text.trim()) {
          toast("剪贴板是空的");
          return;
        }
        // 追加而不是覆盖：用户可能已经手打了一半
        source.value = source.value ? `${source.value}\n${text}` : text;
        applyResult(classify(source.value));
        source.scrollTop = source.scrollHeight;
      } catch (error) {
        // 少数 ROM 会拦后台读剪贴板，退回手动长按粘贴
        toast(`读不到剪贴板：${String(error)}`, "error");
      }
    })();
  });

  const cancel = button("取消", "text");
  createBtn = button("创建", "filled");
  // 空态就点不动：比点下去再弹「先粘贴点内容」少一次无效交互
  createBtn.disabled = true;

  /**
   * 返回键接管（和 studio 同一套机制，见 lib/back）。
   *
   * 登记一层：粘贴框开着时返回键先关它，而不是退出应用。这一层只活到关闭为止，
   * 所以关闭时必须注销 —— 否则用户关掉浮层后再按返回，会先被一个不存在的界面吃掉一次。
   */
  let done = false;
  let offBack: (() => void) | null = null;
  const sheet = openSheet({
    title: "粘贴新建",
    content,
    actions: [cancel, createBtn],
    onClose: () => {
      // 按钮/遮罩/返回键 关闭：统一在这里注销返回键这一层
      if (done) return;
      done = true;
      offBack?.();
      offBack = null;
    },
  });

  offBack = pushBackHandler(() => {
    sheet.close();
    return false; // 这一层关掉就没了，栈位让出去
  });

  cancel.addEventListener("click", () => sheet.close());

  const create = createBtn;
  create.addEventListener("click", () => {
    void (async () => {
      if (!result.html) {
        toast("先粘贴点内容", "error");
        source.focus({ preventScroll: true });
        return;
      }
      // 创建按钮只点一次：落盘是异步的，重复点会产生 name(2).html
      create.disabled = true;
      try {
        const name = sanitizeName(nameInput.value || result.suggestedName);
        const path = await uniqueHtmlPath("webapps", name);
        await writeText(path, result.html);
        sheet.close();
        handlers.onCreated(path, result.kind);
      } catch (error) {
        create.disabled = false;
        toast(`创建失败：${String(error)}`, "error");
      }
    })();
  });

  // 自动聚焦到正文，键盘直接弹出（用户来这里就是为了粘贴）
  requestAnimationFrame(() => source.focus({ preventScroll: true }));
}
