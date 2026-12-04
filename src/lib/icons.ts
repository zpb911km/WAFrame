/**
 * 应用图标管线（启动器侧）。
 *
 * 三级优先：手绘 PNG（.waframe/icons/<app>.png）> favicon（页面自己声明的 icon）> 字母头像。
 * 手绘存在磁盘上，启动器卡片与桌面快捷方式共用同一份 —— 「一次绘制两处生效」。
 *
 * 为什么图标也放 .waframe 而不是 webapps：webapps 是用户的网页，图标是应用的
 * 附属资产，混进去会在文件管理器里碍眼（同 settings.json 的理由）。
 */

import {
  BaseDirectory,
  readFile,
  readDir,
  readTextFile,
} from "@tauri-apps/plugin-fs";

const BASE = BaseDirectory.Document;
const ICON_DIR = ".waframe/icons";

/** 应用名 -> 图标文件名（应用名是 webapps 顶层条目，不含路径分隔符） */
export function iconFileName(app: string): string {
  return `${app.replace(/[/\\]/g, "_")}.png`;
}

export function iconPath(app: string): string {
  return `${ICON_DIR}/${iconFileName(app)}`;
}

/** 批量判断哪些应用有手绘图标（一次 readDir，不逐应用 exists） */
export async function readIconMap(names: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const entries = await readDir(ICON_DIR, { baseDir: BASE });
    const have = new Set(entries.map((e) => e.name));
    for (const name of names) {
      if (have.has(iconFileName(name))) map.set(name, iconPath(name));
    }
  } catch {
    // 目录不存在 = 没人画过图标，正常态
  }
  return map;
}

/** 读手绘图标为 data URL（卡片头像与 pin 传图共用） */
export async function readIconDataUrl(app: string): Promise<string | null> {
  try {
    const bytes = await readFile(iconPath(app), { baseDir: BASE });
    return `data:image/png;base64,${bytesToBase64(bytes)}`;
  } catch {
    return null;
  }
}

/** Uint8Array -> base64（plugin-fs 的二进制读取结果） */
function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/**
 * 拉取页面自己的 favicon（pin 时自动尝试）。
 *
 * 只认主文档声明的 <link rel="icon">（含 shortcut icon），不猜 favicon.ico ——
 * 猜出来的多半是 404 或一张错图，不如老实用字母头像。
 * SVG 无法直接给原生当图标（BitmapFactory 不吃 svg），在 canvas 里栅格化成 PNG。
 * 外链（http/https/data）不碰：那是页面的事，pin 用本地素材更可控。
 */
export async function fetchFavicon(app: string, isDir: boolean): Promise<string | null> {
  try {
    const docPath = isDir ? `webapps/${app}/index.html` : `webapps/${app}`;
    const html = await readTextFile(docPath, { baseDir: BASE });
    const href = parseIconHref(html);
    if (!href) return null;
    const abs = resolveAsset(docPath, href);
    if (!abs) return null;
    const bytes = await readFile(abs, { baseDir: BASE });
    const mime = guessMime(abs);
    const dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`;
    return mime.includes("svg") ? await rasterize(dataUrl) : dataUrl;
  } catch {
    return null;
  }
}

/** 提取主文档声明的 icon href；rel="icon" 优先于 rel="shortcut icon"，外链不认 */
function parseIconHref(html: string): string | null {
  const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const found: { href: string; shortcut: boolean }[] = [];
  for (const tag of links) {
    if (!/\brel\s*=\s*["']?[^"'>]*\bicon\b/i.test(tag)) continue;
    const href = /\bhref\s*=\s*["']([^"']+)/i.exec(tag)?.[1];
    if (!href || /^(https?:|data:|blob:)/i.test(href)) continue;
    found.push({ href, shortcut: /shortcut/i.test(tag) });
  }
  if (found.length === 0) return null;
  found.sort((a, b) => Number(a.shortcut) - Number(b.shortcut));
  return found[0].href;
}

/** 相对主文档解析资源路径；越出 webapps 或解析失败返回 null（中文路径保留，只防 .. 穿越） */
function resolveAsset(docPath: string, href: string): string | null {
  const clean = href.split("?")[0].split("#")[0];
  const baseDir = docPath.includes("/") ? docPath.slice(0, docPath.lastIndexOf("/")) : "webapps";
  const abs = clean.startsWith("/") ? `webapps/${clean.slice(1)}` : `${baseDir}/${clean}`;
  if (!abs.startsWith("webapps/") || abs.split("/").some((s) => s === "..")) return null;
  return abs;
}

function guessMime(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return (
    {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      svg: "image/svg+xml",
      ico: "image/x-icon",
    } as Record<string, string>
  )[ext] ?? "application/octet-stream";
}

/** SVG data URL -> PNG data URL（canvas 栅格化，交给原生当图标用） */
function rasterize(dataUrl: string): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 128;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0, 128, 128);
        resolve(canvas.toDataURL("image/png"));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}