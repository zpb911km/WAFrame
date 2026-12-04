/**
 * 「webapps 里有哪些应用、按什么顺序」——**唯一入口**。
 *
 * 为什么必须只有一个入口：
 *   启动器卡片、编辑页列表、手动排序页三处都要同一份顺序。以前三处各写一遍
 *   「readDir → 字母序 → applyOrder」，编辑页那处漏掉了 applyOrder，于是用户在
 *   排序页排好、一进编辑页又变回字母序 —— 代码看着没错，是「同一件事有三个副本」
 *   这个结构本身在制造 bug。新增任何列表都必须走这里，不许再各抄一份。
 *
 * 顺序语义见 lib/order.ts：显式排过的按序号在前，没排过的（新加的）字母序追加在后。
 */

import { listApps, type AppEntry } from "./fsx";
import { applyOrder, readOrder } from "./order";

/** 读 webapps 顶层应用，按用户排过的顺序返回（未排过 ⇒ 字母序） */
export async function loadOrderedApps(): Promise<AppEntry[]> {
  const listed = await listApps();
  // 先字母序兜底：applyOrder 只给「排过的」定位次，没排过的保持这里的相对顺序，
  // 所以这一步决定了新应用落在哪里 —— 必须和启动器、排序页看到的一致。
  listed.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  return applyOrder(listed, await readOrder());
}
