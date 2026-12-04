/**
 * Documents/webapps 的文件操作（启动器本体使用）。
 *
 * 全部走 @tauri-apps/plugin-fs —— 这是 Tauri 前端自带的文件能力，
 * 不需要为「读一个文本文件」写一行 Rust 或 Kotlin。
 * 路径一律相对于 BaseDirectory.Document，与原生侧 TaskActivity.webappsRoot()
 * 指向同一个目录（externalFilesDir/Documents/webapps），所以编辑完立刻生效。
 */

import {
  BaseDirectory,
  exists,
  mkdir,
  readDir,
  readTextFile,
  remove,
  rename,
  writeTextFile,
} from "@tauri-apps/plugin-fs";

const BASE = BaseDirectory.Document;
const ROOT = "webapps";

/** 能在内置编辑器里打开的文本类扩展名 */
const TEXT_EXT = new Set([
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "json",
  "md",
  "txt",
  "svg",
  "xml",
  "csv",
  "ts",
  "map",
]);

export interface AppEntry {
  /** 相对 webapps 的名字，如 "timer.html" / "editor" */
  name: string;
  isDir: boolean;
}

export interface FileEntry {
  /** 展示用文件名 */
  name: string;
  /** 相对 Documents 的完整路径，如 "webapps/editor/index.html" */
  path: string;
  /** 所在 webapps 内的子目录深度，用于缩进展示 */
  depth: number;
}

export function join(...parts: string[]): string {
  return parts.filter((p) => p !== "").join("/");
}

export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i + 1).toLowerCase();
}

export function isTextFile(name: string): boolean {
  return TEXT_EXT.has(extOf(name));
}

export function baseName(path: string): string {
  return path.substring(path.lastIndexOf("/") + 1);
}

export function dirName(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** 列出 webapps 下的应用（与启动器列表同源） */
export async function listApps(): Promise<AppEntry[]> {
  const entries = await readDir(ROOT, { baseDir: BASE });
  return entries
    .filter((e) => e.isDirectory || /\.html?$/i.test(e.name))
    .map((e) => ({ name: e.name, isDir: !!e.isDirectory }));
}

/** 列出一个应用里可编辑的文件；目录应用再往下走一层（index.html + 资源目录） */
export async function listFiles(app: string): Promise<FileEntry[]> {
  const appPath = join(ROOT, app);
  const out: FileEntry[] = [];

  const visit = async (dirPath: string, depth: number) => {
    let entries;
    try {
      entries = await readDir(dirPath, { baseDir: BASE });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory) {
        // 只下钻一层：手机上的编辑器不是文件管理器，再深就该去文件管理器了
        if (depth < 1) await visit(join(dirPath, e.name), depth + 1);
        continue;
      }
      if (!isTextFile(e.name)) continue;
      out.push({ name: e.name, path: join(dirPath, e.name), depth });
    }
  };

  await visit(appPath, 0);
  return out;
}

export async function readText(path: string): Promise<string> {
  return readTextFile(path, { baseDir: BASE });
}

export async function writeText(path: string, text: string): Promise<void> {
  const dir = dirName(path);
  if (dir) {
    try {
      await mkdir(dir, { baseDir: BASE, recursive: true });
    } catch {
      // 已存在时 mkdir recursive 一般也会成功；真失败就让后面的写入报错
    }
  }
  await writeTextFile(path, text, { baseDir: BASE });
}

export async function removePath(path: string, recursive: boolean): Promise<void> {
  await remove(path, { baseDir: BASE, recursive });
}

export async function renamePath(from: string, to: string): Promise<void> {
  // plugin-fs 2.x 的 rename 用两个独立的 baseDir（不是单个 baseDir）
  await rename(from, to, { oldPathBaseDir: BASE, newPathBaseDir: BASE });
}

export async function existsPath(path: string): Promise<boolean> {
  try {
    return await exists(path, { baseDir: BASE });
  } catch {
    return false;
  }
}

/**
 * 在 dir 下找一个不冲突的文件名：name.html → name(2).html → name(3).html
 * 返回完整相对路径（含 .html 扩展名）
 */
export async function uniqueHtmlPath(dir: string, name: string): Promise<string> {
  const clean = name.replace(/\.html?$/i, "");
  for (let i = 1; i < 100; i++) {
    const candidate = join(dir, `${clean}${i === 1 ? "" : `(${i})`}.html`);
    if (!(await existsPath(candidate))) return candidate;
  }
  return join(dir, `${clean}-${Date.now()}.html`);
}
