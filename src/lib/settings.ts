/**
 * Documents/.waframe/settings.json —— 跨「卡片」和「启动器」的应用级偏好。
 *
 * 为什么不是 localStorage：
 *   每张卡片是一个独立 WebView，localStorage 按 origin（每应用一个虚拟域名）隔离，
 *   启动器的编辑页根本读不到；反过来编辑页写的东西卡片也看不见。而「调试悬浮球
 *   开/关」这件事实质上属于**应用**，两处都得能读写 —— 所以落一个双方都能开到的
 *   普通文件。卡片侧用 __waframeNative.fs 同步读（见 assets/waframe_debug.js 的
 *   SETTINGS_PATH），本文件是启动器侧的同一份格式，两边任何一个字段都必须对得上：
 *
 *     { "debugBall": { "<应用名>": true|false } }
 *
 * 应用名 = webapps 顶层的那个条目名（"timer.html" / "editor"），与 open_task 传的
 * app 参数、卡片里的 window.__waframeAppName 完全一致 —— 三处同一把钥匙。
 *
 * 为什么不存在 webapps 里：webapps 是给用户塞网页的地方，多一个 json 会在文件管理器
 * 里碍眼、还得在内置编辑器里专门过滤。.waframe 前缀目录也顺手把「这是应用自己的
 * 状态」和「这是你的网页」分开。
 *
 * 出错策略：读不到 / 解析失败一律当「没有设置」—— 所有字段的缺省值必须等于
 * 「功能开着」，这样文件坏了、写不进去，用户看到的是默认的完整功能，而不是被静默关掉。
 */

import { BaseDirectory, exists, mkdir, readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";

const BASE = BaseDirectory.Document;
const DIR = ".waframe";
const PATH = `${DIR}/settings.json`;

export interface Settings {
  /** 应用名 -> 是否常驻调试悬浮球；没有记录 = 显示（新应用默认显示） */
  debugBall?: Record<string, boolean>;
  /** 启动器卡片的手动顺序（应用名数组）；没有记录 = 字母序 */
  order?: string[];
  /** 像素画板的 5 色调色板（hex 数组）；没有记录 = 默认五色 */
  palette?: string[];
  [key: string]: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 把文件内容洗成 Settings：debugBall/order 可能被手改坏，就地洗一遍别把脏数据往下传 */
function parseSettings(raw: string): Settings {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return {};
  const ball: Record<string, boolean> = {};
  const rawBall = parsed.debugBall;
  if (isRecord(rawBall)) {
    for (const [name, value] of Object.entries(rawBall)) {
      if (typeof value === "boolean") ball[name] = value;
    }
  }
  const order: string[] = [];
  const rawOrder = parsed.order;
  if (Array.isArray(rawOrder)) {
    for (const item of rawOrder) {
      if (typeof item === "string" && item.length > 0) order.push(item);
    }
  }
  // 调色板：只留合法 hex（#rgb/#rrggbb），最多 5 格；坏数据丢弃而不是报错
  const palette: string[] = [];
  const rawPalette = parsed.palette;
  if (Array.isArray(rawPalette)) {
    for (const item of rawPalette) {
      if (typeof item === "string" && /^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(item)) palette.push(item);
      if (palette.length >= 5) break;
    }
  }
  const out: Settings = { ...parsed };
  if (Object.keys(ball).length > 0) out.debugBall = ball;
  else delete out.debugBall;
  if (order.length > 0) out.order = order;
  else delete out.order;
  if (palette.length > 0) out.palette = palette;
  else delete out.palette;
  return out;
}

/** 读整个设置对象；文件不存在或内容坏了都返回 {}（调用方按缺省处理） */
export async function readSettings(): Promise<Settings> {
  try {
    return parseSettings(await readTextFile(PATH, { baseDir: BASE }));
  } catch {
    return {};
  }
}

/** 整体写回（保留其它字段）。失败抛错，由调用方决定怎么说给用户听 */
export async function writeSettings(next: Settings): Promise<void> {
  try {
    await mkdir(DIR, { baseDir: BASE, recursive: true });
  } catch {
    // 已存在时 mkdir recursive 一般也成功；真失败就让后面的写入报错
  }
  await writeTextFile(PATH, `${JSON.stringify(next, null, 2)}\n`, { baseDir: BASE });
}

/**
 * 读-改-写的统一入口：fn 拿到当前设置、就地改，返回写盘后的整份。
 *
 * 多个字段（debugBall、order…）挤在一个文件里，任何写入都必须先读全量再整体写回，
 * 否则「只改顺序」的写入会把「悬浮球开关」抹掉 —— 这正是 readForWrite 存在的原因：
 * 文件存在却读不出来时抛错，由调用方告诉用户「没改成」，而不是拿空对象覆盖。
 */
export async function mutateSettings(fn: (settings: Settings) => void): Promise<Settings> {
  const settings = await readForWrite();
  fn(settings);
  await writeSettings(settings);
  return settings;
}

/**
 * 读来做「读-改-写」的那一份：和 readSettings 的差别只在**出错时**。
 *
 * readSettings 出错返回 {}，那是给"显示"用的（宁可当没设置）。但拿 {} 去做
 * 读-改-写很危险：文件存在却读不出来（损坏/权限）时，写回去等于**把别的应用
 * 的开关全抹掉**。所以这里只把「文件本来就不存在」当空设置，其余情况抛出去，
 * 由调用方告诉用户"没改成"，而不是默默毁数据。
 */
async function readForWrite(): Promise<Settings> {
  let raw: string;
  try {
    raw = await readTextFile(PATH, { baseDir: BASE });
  } catch (error) {
    // 只有「文件确实不存在」才能当空设置（全新安装）；存在却读不出来就抛，
    // 让上层报"没改成"，绝不用一个空对象覆盖掉别人的开关。
    const there = await exists(PATH, { baseDir: BASE }).catch(() => false);
    if (there) throw error;
    return {};
  }
  try {
    return parseSettings(raw);
  } catch {
    // 内容本身是坏的：数据已经没了，覆盖它不算进一步损失
    return {};
  }
}

/** 本应用的悬浮球是否显示；没有记录 = true */
export function ballVisible(settings: Settings, app: string): boolean {
  const value = settings.debugBall?.[app];
  return typeof value === "boolean" ? value : true;
}

/**
 * 翻转某个应用的悬浮球开关，返回写盘后的新状态。
 *
 * 「等于默认值就删掉这条记录」：settings.json 只记**偏离默认**的东西，
 * 这样文件长期很小、也一眼能看出「谁被特意关过」，而不是躺一堆 true。
 */
export async function setBallVisible(app: string, on: boolean): Promise<boolean> {
  const settings = await readForWrite();
  const ball = { ...(settings.debugBall ?? {}) };
  if (on) delete ball[app];
  else ball[app] = false;
  const next: Settings = { ...settings };
  if (Object.keys(ball).length > 0) next.debugBall = ball;
  else delete next.debugBall;
  await writeSettings(next);
  return on;
}
