/**
 * 系统返回键 —— **前端是唯一权威**，原生只负责"问一句、照着做"。
 *
 * 为什么不用 WebView 的 goBack() / canGoBack()：
 *   上一版就是这么做的（studio 打开时 pushState 一层 #studio，返回键 → 原生
 *   canGoBack() → goBack() → popstate → 关一层）。真机上有两个必然的坑：
 *     ① WebView 的历史是**原生**状态，和 SPA 的界面状态是两套账。切后台再切回来，
 *        WebView 被系统回收重建时历史可能是空的（canGoBack()==false），而 SPA 明明
 *        还开着编辑器 —— 于是按返回直接退出应用。
 *     ② 同一层要"抵消一次 popstate 再 pushState 回去"（编辑器退到列表但界面不动），
 *        这类操作和用户手速赛跑，连点就多退一层。
 *   现在改成：界面的每一层在 JS 里显式登记（pushBackHandler），谁在栈顶谁处理；
 *   原生只持有一个布尔值"现在有没有东西可退"，这个值由 JS 每次变化时同步过去。
 *   原生完全不碰 WebView 历史，所以历史在不在、WebView 是不是换了个实例，都不影响。
 *
 * 与网页自己的返回**不冲突**：这套机制只装在启动器(MainActivity)里。卡片是独立的
 * TaskActivity，卡片里按返回走的是网页自己的 WebView 历史 —— 网页内部能退就退，
 * 退到底了才退出卡片。
 */

/** 处理一次返回；返回 true = 本层处理完但**上面还有层**，false = 这一层已经关掉了 */
export type BackHandler = () => boolean;

const stack: BackHandler[] = [];

/**
 * 一次返回手势内不允许重入。
 * 手机上返回键/返回手势极容易连击，而"关编辑器/关浮层"都带一点异步（对话框、渲染），
 * 不挡的话一次连按会连退两层 —— 用户看到的就是"按一下退了两级"。
 */
let busy = false;

type BackHost = { setAvailable?: (available: boolean) => void };

function host(): BackHost | undefined {
  return (window as unknown as { __wfBackHost?: BackHost }).__wfBackHost;
}

/** 把"现在还能不能退"同步给原生。任何栈变化后都必须调一次，否则原生会按旧值判断。 */
export function syncBackState(): void {
  try {
    // 原生没注入（桌面浏览器 / 非 Android）时就是空操作，不影响其余逻辑
    host()?.setAvailable?.(stack.length > 0);
  } catch (error) {
    console.warn("同步返回状态失败:", error);
  }
}

/**
 * 登记一层"返回键应该先关掉我"。
 * 返回注销函数：界面自己被关掉时（比如点了弹层的取消按钮）必须调，否则这一层留在栈里，
 * 之后按返回会先被一个已经不存在的界面吃掉一次。
 */
export function pushBackHandler(handler: BackHandler): () => void {
  stack.push(handler);
  syncBackState();
  return () => {
    const index = stack.lastIndexOf(handler);
    if (index >= 0) stack.splice(index, 1);
    syncBackState();
  };
}

/**
 * 种系统的返回键入口。返回 true = 已消费（原生不要再退出应用）。
 *
 * 原生那边：有东西可退时调 `window.__wfBack()`，它返回 false 就说明 JS 这里其实
 * 已经空了（原生持有的布尔值过期），原生据此补一次真正退出 —— 自愈，不会卡死。
 */
export function handleBack(): boolean {
  if (busy) return true;
  const top = stack[stack.length - 1];
  if (!top) {
    syncBackState();
    return false;
  }
  busy = true;
  let keep: boolean;
  try {
    keep = top();
  } catch (error) {
    console.error("返回处理失败:", error);
    keep = false;
  }
  // 240ms：够长到挡住连击，又短到不影响"退一层再退一层"的正常操作
  window.setTimeout(() => {
    busy = false;
  }, 240);
  // handler 可能在自己内部把自己注销了（studio 关闭时 unmount 会调注销函数）。
  // 只在它还留在栈顶时才替它出栈，否则会误删上面一层。
  if (stack[stack.length - 1] === top && !keep) stack.pop();
  syncBackState();
  return true;
}

/** 装到 window 上：`__wfBack` 给原生调用，`__wfSyncBack` 给原生在重建/回前台后重新对齐 */
export function installBackBridge(): void {
  const w = window as unknown as Record<string, unknown>;
  w.__wfBack = () => handleBack();
  w.__wfSyncBack = () => {
    syncBackState();
    return stack.length > 0;
  };
  syncBackState();
}
