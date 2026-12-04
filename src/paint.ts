/**
 * 像素画板（16×16）—— 手绘应用图标。
 *
 * 形态是网格而不是自由画笔：快捷方式图标只有 ~48dp，16×16 足够表达辨识度，
 * 像素风在小尺寸反而耐看；自由笔画放大后全是锯齿，撤销与配色都更难做。
 * 纯前端实现（用户定稿：不用 kt 手搓），保存走 plugin-fs 落 .waframe/icons/，
 * 启动器卡片头像与桌面快捷方式共用这一份 PNG —— 一次绘制两处生效。
 *
 * 覆盖在 pin 浮层之上：保存后只更新浮层里的预览，不重开流程。
 */

import { BaseDirectory, mkdir, writeFile } from "@tauri-apps/plugin-fs";
import { icon } from "./lib/html";
import { iconPath } from "./lib/icons";
import { pushBackHandler } from "./lib/back";
import { mutateSettings, readSettings, type Settings } from "./lib/settings";
import { toast } from "./lib/ui";

export const GRID = 16;
/** 默认 5 色：黑白打底 + 三原色方向的三个强调色；用户可逐格改（见 openPaintEditor） */
const DEFAULT_PALETTE = [
  "#111111",
  "#ffffff",
  "#e53935",
  "#43a047",
  "#1e88e5",
];
let palette: string[] = [...DEFAULT_PALETTE];

export interface PaintHandle {
  close: () => void;
}

let root: HTMLElement | null = null;
let offBack: (() => void) | null = null;

/**
 * 打开画板。
 * onSave：落盘成功后回调（dataUrl）—— 调用方拿它更新 pin 浮层的图标预览。
 * 返回的 close 可在保存前主动收起（不落盘）。
 */
export async function openPaintEditor(app: string, onSave: (dataUrl: string) => void): Promise<PaintHandle> {
  if (root) return { close: () => {} };
  // 调色板是全局偏好（settings.json），每次打开时读一次：别的入口改过色，这里立刻跟上
  try {
    const settings: Settings = await readSettings();
    if (settings.palette && settings.palette.length > 0) palette = [...settings.palette];
  } catch {
    // 读不到就用默认五色，不挡画板
  }

  // null = 透明（橡皮）；字符串 = 该格固化的实际色值（改调色板不影响已画像素）
  const cells: (string | null)[] = new Array(GRID * GRID).fill(null);
  const history: (string | null)[][] = [];
  let color: string | null = DEFAULT_PALETTE[1]; // 默认白色：画板背景是深色，白笔最顺手的起手；null = 橡皮
  let activeIdx = 1; // 当前选中的调色板下标（用于高亮）
  let painting = false;

  root = document.createElement("section");
  root.className = "paint";
  root.innerHTML = `
    <header class="paint-bar">
      <button class="icon-btn" type="button" data-act="back" aria-label="返回">${icon("ic-back")}</button>
      <div class="paint-head">
        <span class="paint-title">手绘图标</span>
        <span class="paint-sub">${GRID}×${GRID} · 保存后同时用于卡片与桌面</span>
      </div>
      <span class="paint-spacer"></span>
    </header>
    <div class="paint-body">
      <canvas class="paint-grid" width="${GRID * 20}" height="${GRID * 20}"></canvas>
      <div class="paint-side">
        <div class="paint-preview-wrap">
          <canvas class="paint-preview" width="${GRID * 4}" height="${GRID * 4}"></canvas>
          <span class="paint-preview-label">桌面效果</span>
        </div>
        <div class="paint-palette" data-role="palette"></div>
        <div class="paint-actions">
          <button class="btn tonal" type="button" data-act="undo">撤销</button>
          <button class="btn tonal" type="button" data-act="clear">清空</button>
        </div>
      </div>
    </div>
    <footer class="paint-foot">
      <button class="btn text" type="button" data-act="cancel">取消</button>
      <button class="btn filled" type="button" data-act="save" disabled>保存图标</button>
    </footer>
  `;

  const canvas = root.querySelector<HTMLCanvasElement>(".paint-grid")!;
  const preview = root.querySelector<HTMLCanvasElement>(".paint-preview")!;
  const paletteEl = root.querySelector<HTMLElement>('[data-role="palette"]')!;
  const saveBtn = root.querySelector<HTMLButtonElement>('[data-act="save"]')!;
  const ctx = canvas.getContext("2d")!;
  const pctx = preview.getContext("2d")!;

  // 调色板：5 个可自定义色槽（点色块选色，点角上的 ✎ 改色）+ 橡皮（最后一个）
  palette.forEach((hex, i) => {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "paint-swatch" + (i === activeIdx ? " active" : "");
    sw.style.background = hex;
    sw.setAttribute("aria-label", `颜色 ${i + 1}`);
    sw.addEventListener("click", () => {
      color = palette[i];
      activeIdx = i;
      paletteEl.querySelectorAll(".paint-swatch").forEach((n) => n.classList.remove("active"));
      sw.classList.add("active");
    });
    // 改色：原生取色器（input type=color），改完落 settings.json
    const edit = document.createElement("button");
    edit.type = "button";
    edit.className = "paint-swatch-edit";
    edit.innerHTML = icon("ic-edit");
    edit.setAttribute("aria-label", `修改颜色 ${i + 1}`);
    edit.addEventListener("click", (e) => {
      e.stopPropagation();
      const input = document.createElement("input");
      input.type = "color";
      input.value = hex;
      input.addEventListener("input", () => {
        palette[i] = input.value;
        sw.style.background = input.value;
        // 已画像素固化了色值，改调色板不影响已画内容
      });
      input.addEventListener("change", () => void persistPalette());
      input.click();
    });
    sw.appendChild(edit);
    paletteEl.appendChild(sw);
  });
  const eraser = document.createElement("button");
  eraser.type = "button";
  eraser.className = "paint-swatch eraser";
  eraser.innerHTML = `${icon("ic-close")}<span>橡皮</span>`;
  eraser.addEventListener("click", () => {
    color = null; // null = 橡皮模式，paintAt 会把格子置 null
    paletteEl.querySelectorAll(".paint-swatch").forEach((n) => n.classList.remove("active"));
    eraser.classList.add("active");
  });
  paletteEl.appendChild(eraser);

  /** 网格坐标 -> 单元格下标；越界返回 null */
  function cellAt(event: PointerEvent): number | null {
    const rect = canvas.getBoundingClientRect();
    const x = Math.floor(((event.clientX - rect.left) / rect.width) * GRID);
    const y = Math.floor(((event.clientY - rect.top) / rect.height) * GRID);
    if (x < 0 || y < 0 || x >= GRID || y >= GRID) return null;
    return y * GRID + x;
  }

  function paintAt(cell: number) {
    if (cells[cell] === color) return;
    history.push(cells.slice());
    if (history.length > 60) history.shift();
    cells[cell] = color;
    draw();
  }

  function draw() {
    const cell = 20;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    // 棋盘底：透明格看得见，画的时候不猜
    for (let y = 0; y < GRID; y++) {
      for (let x = 0; x < GRID; x++) {
        ctx.fillStyle = (x + y) % 2 === 0 ? "#2b2b33" : "#22222a";
        ctx.fillRect(x * cell, y * cell, cell, cell);
      }
    }
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (c === null) continue;
      ctx.fillStyle = c;
      ctx.fillRect((i % GRID) * cell, Math.floor(i / GRID) * cell, cell, cell);
    }
    // 网格线
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.lineWidth = 1;
    for (let i = 0; i <= GRID; i++) {
      ctx.beginPath();
      ctx.moveTo(i * cell + 0.5, 0);
      ctx.lineTo(i * cell + 0.5, GRID * cell);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i * cell + 0.5);
      ctx.lineTo(GRID * cell, i * cell + 0.5);
      ctx.stroke();
    }
    // 预览同步（4px/格，最近邻放大就是像素风）
    pctx.clearRect(0, 0, preview.width, preview.height);
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (c === null) continue;
      pctx.fillStyle = c;
      pctx.fillRect((i % GRID) * 4, Math.floor(i / GRID) * 4, 4, 4);
    }
    saveBtn.disabled = !cells.some((c) => c !== null);
  }

  // 指针绘制：按住拖动连续上色（手机没有 hover，只有 down/move）
  canvas.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    painting = true;
    canvas.setPointerCapture(e.pointerId);
    const cell = cellAt(e);
    if (cell !== null) paintAt(cell);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!painting) return;
    const cell = cellAt(e);
    if (cell !== null) paintAt(cell);
  });
  const stop = () => {
    painting = false;
  };
  canvas.addEventListener("pointerup", stop);
  canvas.addEventListener("pointercancel", stop);

  root.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "undo") {
      const prev = history.pop();
      if (prev) {
        for (let i = 0; i < cells.length; i++) cells[i] = prev[i];
        draw();
      }
    } else if (act === "clear") {
      history.push([...cells]);
      cells.fill(null);
      draw();
    } else if (act === "cancel") {
      close();
    } else if (act === "save") {
      void save();
    } else if (act === "back") {
      close();
    }
  });

  async function persistPalette() {
    try {
      await mutateSettings((s) => {
        s.palette = [...palette];
      });
    } catch {
      // 调色板存不下不挡画图：本次会话内新色照样能用
    }
  }

  async function save() {
    // 512×512 导出（32px/格）：原生图标位图用这个尺寸，网格层只负责编辑
    const out = document.createElement("canvas");
    out.width = out.height = 512;
    const octx = out.getContext("2d")!;
    octx.imageSmoothingEnabled = false;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (c === null) continue;
      octx.fillStyle = c;
      octx.fillRect((i % GRID) * 32, Math.floor(i / GRID) * 32, 32, 32);
    }
    const dataUrl = out.toDataURL("image/png");
    try {
      const bytes = dataUrlToBytes(dataUrl);
      await mkdir(".waframe/icons", { baseDir: BaseDirectory.Document, recursive: true });
      await writeFile(iconPath(app), bytes, { baseDir: BaseDirectory.Document });
      toast(`已保存 ${app} 的手绘图标（卡片与桌面同步生效）`);
      onSave(dataUrl);
      close();
    } catch (error) {
      toast(`保存失败：${String(error)}`, "error");
    }
  }

  document.body.appendChild(root);
  offBack = pushBackHandler(() => {
    close();
    return false; // 画板是浮层，关闭后让下一层（pin 浮层/启动器）继续接管返回键
  });
  draw();

  function close() {
    if (!root) return;
    offBack?.();
    offBack = null;
    root.remove();
    root = null;
  }

  return { close };
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}