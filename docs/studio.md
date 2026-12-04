# 内置编辑器与粘贴新建

## 编辑器（✎）

`src/studio.ts` + `src/lib/fsx.ts`，走 `@tauri-apps/plugin-fs`，零原生代码。

- 列出 `Documents/webapps`，目录应用展开一层
- 纯 `<textarea>` + 行号栏 + 不自动换行
- 每行「⋯」：文件夹→新建/重命名/删除，文件→重命名/新建/删除
- 手动排序（只排卡片顺序，不动文件系统）
- 查找、状态栏（行·列·字符数·保存状态）
- 未保存修改时返回先确认

不做：语法高亮、文件树浏览（只下钻一层）、手机 IDE。

## 粘贴新建（📋）

`src/import.ts` + `src/lib/text.ts`。

| 粘贴内容 | 产出 |
|---|---|
| 网址 | meta refresh 跳转型页面（首行写 `<!--waframe:redirect-->` 标记） |
| 完整 HTML | 原样落盘 |
| 普通文本 | 包装成保留换行的页面 |

不做：文件夹导入（用系统文件管理器丢进 `Documents/webapps/`）。

## 返回键

前端显式栈（`src/lib/back.ts`），原生只负责转发。`routeBack()` 400ms 超时兜底。
