/**
 * 主页卡片的手动顺序。
 *
 * 为什么存 Documents/.waframe/settings.json（和悬浮球开关同一个文件）而不是 localStorage：
 *   · 排序是「应用级偏好」，和 debugBall 一样属于启动器/编辑器共管的状态，放同一个
 *     文件里才有单一事实来源，也顺手跟着设置一起被备份/迁移
 *   · localStorage 按 origin 隔离，启动器、编辑器、卡片各是各的 —— 哪天排序要在
 *     卡片侧或 storageMGR 里被读到，localStorage 就是死路；设置文件双方都开得到
 *
 * 顺序语义：显式排过的按序号在前，没排过（新加的）的按原有顺序追加在后。
 * 用稳定排序实现，所以「没排过的那些」之间仍是字母序。
 */

import { mutateSettings, readSettings, type Settings } from "./settings";

/** 旧版 localStorage key：一次性迁移用，迁完即删（留着会和新来源打架） */
const LEGACY_KEY = "waframe.order.v1";

/** 读手动顺序；文件里没有（或读失败）返回 []，调用方按「字母序」处理 */
export async function readOrder(): Promise<string[]> {
  await migrateLegacy();
  return (await readSettings()).order ?? [];
}

/** 写手动顺序。失败不抛：排序只是偏好，存不下就当没排过，不打断用户 */
export async function writeOrder(names: string[]): Promise<void> {
  try {
    await mutateSettings((settings) => {
      settings.order = names;
    });
  } catch {
    // 读不出来/写不进去：界面上的顺序照旧，内存里这份排过就先用着
  }
}

/**
 * 改名后把顺序表里的旧名原地换成新名。
 *
 * 为什么不是「删旧名 + 追加新名」：那会让刚改过名的应用跳到列表末尾 ——
 * 用户只是换个名字，排好的位置不该动。原地替换才保住名次。
 * 没排过（不在表里）就什么都不做，交给「未排过 ⇒ 字母序」的默认语义。
 */
export async function renameInOrder(from: string, to: string): Promise<void> {
  if (from === to) return;
  const order = await readOrder();
  const at = order.indexOf(from);
  if (at < 0) return;
  order[at] = to;
  await writeOrder(order);
}

/** 删掉一个顶层应用后，把它的名次记录一起清掉（不清就留一条指向不存在项的死记录） */
export async function forgetInOrder(name: string): Promise<void> {
  const order = await readOrder();
  if (!order.includes(name)) return;
  await writeOrder(order.filter((n) => n !== name));
}

/** 按保存的顺序重排；返回新数组，不改入参。order 由调用方先 await readOrder() */
export function applyOrder<T extends { name: string }>(items: readonly T[], order: readonly string[]): T[] {
  if (order.length === 0) return items.slice();
  const rank = new Map(order.map((name, index) => [name, index]));
  const weight = (name: string) => rank.get(name) ?? Number.MAX_SAFE_INTEGER;
  // Array.prototype.sort 是稳定排序：weight 相同（都是未排名）时保持原顺序
  return items.slice().sort((a, b) => weight(a.name) - weight(b.name));
}

/**
 * 一次性迁移：老版本把顺序存在 localStorage（key = LEGACY_KEY）里。
 * 设置文件还没记过顺序、而 localStorage 里有一份有效数据时，把它搬进 settings.json
 * 并删掉旧 key。两边都有时以设置文件为准（localStorage 那份可能是迁移前的残留）。
 */
async function migrateLegacy(): Promise<void> {
  let legacy: string[] | null = null;
  try {
    const raw = localStorage.getItem(LEGACY_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      legacy = parsed.filter((n): n is string => typeof n === "string" && n.length > 0);
      if (legacy.length === 0) legacy = null;
    }
  } catch {
    return; // 旧数据坏了：不当顺序用，也别让迁移本身报错
  }
  if (!legacy) return;
  let settings: Settings;
  try {
    settings = await readSettings();
  } catch {
    return;
  }
  if ((settings.order ?? []).length > 0) {
    localStorage.removeItem(LEGACY_KEY); // 新来源已有数据，旧的清掉免得日后混淆
    return;
  }
  try {
    await mutateSettings((s) => {
      s.order = legacy;
    });
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    // 写不进设置文件：留着旧 key，下次启动再试，不阻塞读顺序
  }
}