/**
 * 粘贴内容的识别与落盘内容生成。
 *
 * 三种形态（对应启动器列表里的三种应用）：
 *   redirect —— 只放一个网址：生成 meta refresh 跳转型页面。列表里会打「跳转」标签
 *               （launcher 的 isRedirectOnly 判定：文件 <400 字符且含 http-equiv=refresh）
 *   page     —— 贴进来的就是完整 HTML：原样写入
 *   text     —— 贴进来的是纯文本/说明：包装成一个完整页面（保留换行），不丢内容
 *
 * 这一切都在前端做，不需要原生参与 —— 「能前端实现的绝不放进后端」。
 */

export type PasteKind = "redirect" | "page" | "text";

export interface PasteResult {
  kind: PasteKind;
  /** 准备写入 <name>.html 的完整内容 */
  html: string;
  /** 建议的应用名（不含扩展名），用户可改 */
  suggestedName: string;
  /** 给用户看的一句话识别结果 */
  summary: string;
}

/** 整段就是一个 markdown 代码块（AI 对话里最常见的粘贴形态） */
const WHOLE_FENCE = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?```$/;

const URL_ONLY = /^https?:\/\/[^\s<>"'`]+$/i;

/**
 * 跳转型页面的身份标记。
 * 不能靠「文件长度 < 400」判跳转：URL 一长就超了（300 字符的链接能到 580）。
 * 打一个注释标记，判定变成精确匹配，也不再受 URL 长度影响。
 * 旧文件（标记出现之前生成的）仍走长度 + meta refresh 的兜底判定。
 */
export const REDIRECT_MARK = "<!--waframe:redirect-->";

const HTML_HINT = /<!doctype\s+html|<html[\s>]|<body[\s>]|<head[\s>]/i;

/** 剥掉 AI 回答里常见的 ```html 围栏。只剥「整段就是一个代码块」的情况，避免误伤正文里的代码示例 */
export function stripFence(raw: string): string {
  const trimmed = raw.trim();
  const m = WHOLE_FENCE.exec(trimmed);
  return m ? m[1].trim() : trimmed;
}

/** 文件名清洗：只保留安全字符，长度受限 */
export function sanitizeName(raw: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.html?$/i, "")
    .trim();
  return cleaned.slice(0, 40) || "新应用";
}

export function classify(raw: string): PasteResult {
  const body = stripFence(raw);

  if (!body) {
    return {
      kind: "text",
      html: "",
      suggestedName: "新应用",
      // 空态不显示识别行（用户反馈：静态提示文案太多，丑）
      summary: "",
    };
  }

  // ---- 跳转型 ----
  if (URL_ONLY.test(body)) {
    const url = body;
    // 骨架刻意压到最短：URL 只在 meta refresh 里出现一次。
    // 长 URL 会让整个文件逼近乃至超过 400 字符，所以真正的判定靠 REDIRECT_MARK —— 
    // 长度只是给「手写的跳转页」留的兜底（见 main.ts 的 isRedirectOnly）。
    const html =
      `<!DOCTYPE html>${REDIRECT_MARK}<html lang="zh-CN"><head><meta charset="utf-8">` +
      "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
      `<title>${escHtml(hostOf(url))}</title>` +
      `<meta http-equiv="refresh" content="0; url=${escAttr(url)}">` +
      "</head><body style=\"font:15px system-ui;padding:24px;color:#777;word-break:break-all\">" +
      `正在打开 ${escHtml(hostOf(url))}…` +
      "</body></html>";
    return {
      kind: "redirect",
      html,
      suggestedName: sanitizeName(nameFromUrl(url)),
      summary: "跳转型 · 打开即跳转",
    };
  }

  // ---- 单页型（已经是 HTML） ----
  if (HTML_HINT.test(body)) {
    const title = extractTitle(body);
    return {
      kind: "page",
      html: body,
      suggestedName: sanitizeName(title || "新应用"),
      // 标题已经出现在「应用名」输入框里了，这里不再重复一遍
      summary: "单页型",
    };
  }

  // ---- 纯文本：包装成页面，内容一字不丢 ----
  const title = firstLine(body);
  const html =
    "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    `<title>${escHtml(title || "文本")}</title>` +
    "<style>:root{color-scheme:light dark}" +
    "body{margin:0;padding:20px;font:16px/1.7 system-ui,-apple-system,\"Noto Sans SC\",sans-serif;max-width:760px;margin-inline:auto}" +
    "pre{white-space:pre-wrap;word-break:break-word;margin:0;font:14px/1.65 ui-monospace,\"Roboto Mono\",monospace}" +
    "</style></head><body><pre>" +
    escHtml(body) +
    "</pre></body></html>";
  return {
    kind: "text",
    html,
    suggestedName: sanitizeName(title || "新应用"),
    summary: "纯文本 · 保留换行",
  };
}

/** 新建空白应用的骨架：给内置编辑器一个能直接改的起点 */
export function blankApp(name: string): string {
  const title = name || "新应用";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${escHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; padding: 24px; font: 16px/1.7 system-ui, -apple-system, "Noto Sans SC", sans-serif; }
  h1 { font-size: 20px; margin: 0 0 8px; }
  p { color: #6b6b76; margin: 0; }
</style>
</head>
<body>
<h1>${escHtml(title)}</h1>
<p>在启动器的「编辑」里改这个文件，保存后重新打开这张卡片即可生效。</p>
</body>
</html>
`;
}

// ---------------------------------------------------------------- 内部

function escHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(value: string): string {
  return escHtml(value).replace(/'/g, "&#39;");
}

function hostOf(url: string): string {
  const m = /^https?:\/\/([^/?#]+)/i.exec(url);
  return m ? m[1].replace(/^www\./i, "") : "跳转";
}

/** URL → 应用名：host + 末段路径 */
function nameFromUrl(url: string): string {
  const host = hostOf(url);
  const path = url.replace(/^https?:\/\/[^/]+/i, "").replace(/[?#].*$/, "");
  const last = path.split("/").filter(Boolean).pop() ?? "";
  const tail = last.replace(/\.(html?|php|aspx?|jsp)$/i, "");
  return tail ? `${host}-${tail}` : host;
}

function extractTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? collapse(m[1]).slice(0, 40) : "";
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return collapse(line).slice(0, 40);
}

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
