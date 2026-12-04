/**
 * HTML 字符串工具：启动器与内置视图共用。
 *
 * 为什么用字符串拼 HTML 而不是 createElement：列表一次渲染几十条，
 * innerHTML 一趟写入比逐节点创建快一个数量级（见 docs/ui.md 的性能取舍）。
 */

const ESC_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ESC_MAP[c]);
}

/** 引用 index.html 里的内联图标精灵 */
export function icon(id: string): string {
  return `<svg aria-hidden="true"><use href="#${id}"/></svg>`;
}
