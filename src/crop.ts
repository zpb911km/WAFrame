/**
 * 图片裁切编辑器（pin 图标用）。
 *
 * 交互：图片可拖拽平移、双指缩放；裁切框固定（512×512 圆角方形遮罩）。
 * 纯前端 canvas 实现，导出 512×512 PNG。
 *
 * 覆盖在 pin 浮层之上：保存后只更新浮层里的预览，不重开流程。
 */

import { BaseDirectory, mkdir, writeFile } from "@tauri-apps/plugin-fs";
import { icon } from "./lib/html";
import { iconPath } from "./lib/icons";
import { pushBackHandler } from "./lib/back";
import { toast } from "./lib/ui";

const OUTPUT_SIZE = 512;
const RADIUS_RATIO = 0.33; // 圆角半径比例（与字母图标一致）

export interface CropHandle {
  close: () => void;
}

let root: HTMLElement | null = null;
let offBack: (() => void) | null = null;

/**
 * 打开裁切编辑器。
 * @param dataUrl 待裁切的图片 data URL
 * @param onSave 裁切成功后回调（dataUrl: 512×512 PNG）
 */
export async function openCropEditor(
  app: string,
  dataUrl: string,
  onSave: (croppedUrl: string) => void,
): Promise<CropHandle> {
  if (root) return { close: () => {} };

  let img: HTMLImageElement | null = null;
  let imgW = 0;
  let imgH = 0;
  // 变换参数：offset 是图片中心相对于画布中心的偏移，scale 是缩放
  let offsetX = 0;
  let offsetY = 0;
  let scale = 1;
  let minScale = 1;
  let maxScale = 8;

  // 触摸状态
  let touchState: { mode: string; startX: number; startY: number; startOffsetX: number; startOffsetY: number; startScale: number; dist: number } | null = null;

  root = document.createElement("section");
  root.className = "paint crop";
  root.innerHTML = `
    <header class="paint-bar">
      <button class="icon-btn" type="button" data-act="back" aria-label="返回">${icon("ic-back")}</button>
      <div class="paint-head">
        <span class="paint-title">裁切图标</span>
        <span class="paint-sub">拖拽移动 · 双指缩放</span>
      </div>
      <span class="paint-spacer"></span>
    </header>
    <div class="crop-body">
      <canvas class="crop-canvas" width="360" height="360"></canvas>
      <div class="crop-side">
        <div class="paint-preview-wrap">
          <canvas class="paint-preview" width="64" height="64"></canvas>
          <span class="paint-preview-label">桌面效果</span>
        </div>
        <div class="crop-actions">
          <button class="btn tonal" type="button" data-act="reset">重置</button>
        </div>
      </div>
    </div>
    <footer class="paint-foot">
      <button class="btn text" type="button" data-act="cancel">取消</button>
      <button class="btn filled" type="button" data-act="save">确认裁切</button>
    </footer>
  `;

  const canvas = root.querySelector<HTMLCanvasElement>(".crop-canvas")!;
  const preview = root.querySelector<HTMLCanvasElement>(".paint-preview")!;
  const ctx = canvas.getContext("2d")!;
  const pctx = preview.getContext("2d")!;

  // 加载图片
  await new Promise<void>((resolve) => {
    const image = new Image();
    image.onload = () => {
      img = image;
      imgW = image.naturalWidth;
      imgH = image.naturalHeight;
      // 初始缩放：让图片短边填满画布
      const fitScale = OUTPUT_SIZE / Math.min(imgW, imgH);
      scale = minScale = fitScale;
      maxScale = fitScale * 5;
      offsetX = 0;
      offsetY = 0;
      draw();
      resolve();
    };
    image.onerror = () => resolve();
    image.src = dataUrl;
  });

  function draw() {
    if (!img) return;
    const cw = canvas.width;
    const ch = canvas.height;
    ctx.clearRect(0, 0, cw, ch);
    ctx.fillStyle = "#1a1a22";
    ctx.fillRect(0, 0, cw, ch);

    // 绘制图片（居中 + offset + scale）
    const drawW = imgW * scale;
    const drawH = imgH * scale;
    const drawX = (cw - drawW) / 2 + offsetX;
    const drawY = (ch - drawH) / 2 + offsetY;
    ctx.drawImage(img, drawX, drawY, drawW, drawH);

    // 半透明遮罩 + 裁切框
    ctx.save();
    // 裁切框区域（正方形，居中）
    const frameSize = Math.min(cw, ch) - 20;
    const frameX = (cw - frameSize) / 2;
    const frameY = (ch - frameSize) / 2;
    const radius = frameSize * RADIUS_RATIO;

    // 先画全屏遮罩
    ctx.fillStyle = "rgba(0,0,0,0.55)";
    ctx.fillRect(0, 0, cw, ch);

    // 用 destination-out 挖出裁切框（圆角）
    ctx.globalCompositeOperation = "destination-out";
    const path = new Path2D();
    path.roundRect(frameX, frameY, frameSize, frameSize, radius);
    ctx.fill(path);
    ctx.restore();

    // 裁切框边框
    ctx.strokeStyle = "rgba(255,255,255,0.8)";
    ctx.lineWidth = 2;
    ctx.stroke(path);

    // 预览
    drawPreview();
  }

  function drawPreview() {
    if (!img) return;
    pctx.clearRect(0, 0, preview.width, preview.height);
    // 从裁切框区域采样到预览
    const frameSize = Math.min(canvas.width, canvas.height) - 20;
    const frameX = (canvas.width - frameSize) / 2;
    const frameY = (canvas.height - frameSize) / 2;
    // 先把画布内容画到临时 canvas，再裁切框区域缩放到预览
    const tmp = document.createElement("canvas");
    tmp.width = frameSize;
    tmp.height = frameSize;
    const tctx = tmp.getContext("2d")!;
    tctx.drawImage(canvas, frameX, frameY, frameSize, frameSize, 0, 0, frameSize, frameSize);
    pctx.drawImage(tmp, 0, 0, frameSize, frameSize, 0, 0, preview.width, preview.height);
  }

  // 触摸事件
  function onPointerDown(e: PointerEvent) {
    e.preventDefault();
    if (e.pointerType === "touch" && (e as any).isPrimary === false) return;
    canvas.setPointerCapture(e.pointerId);
    touchState = {
      mode: "pan",
      startX: e.clientX,
      startY: e.clientY,
      startOffsetX: offsetX,
      startOffsetY: offsetY,
      startScale: scale,
      dist: 0,
    };
  }

  function onPointerMove(e: PointerEvent) {
    if (!touchState) return;
    if (touchState.mode === "pan") {
      const dx = e.clientX - touchState.startX;
      const dy = e.clientY - touchState.startY;
      offsetX = touchState.startOffsetX + dx;
      offsetY = touchState.startOffsetY + dy;
      draw();
    } else if (touchState.mode === "pinch" && e.pointerType === "touch") {
      // 双指缩放由 onTouchMove 处理
    }
  }

  // 双指缩放（touch 事件）
  function onTouchStart(e: TouchEvent) {
    e.preventDefault();
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      touchState = {
        mode: "pinch",
        startX: (e.touches[0].clientX + e.touches[1].clientX) / 2,
        startY: (e.touches[0].clientY + e.touches[1].clientY) / 2,
        startOffsetX: offsetX,
        startOffsetY: offsetY,
        startScale: scale,
        dist: Math.hypot(dx, dy),
      };
    } else if (e.touches.length === 1) {
      touchState = {
        mode: "pan",
        startX: e.touches[0].clientX,
        startY: e.touches[0].clientY,
        startOffsetX: offsetX,
        startOffsetY: offsetY,
        startScale: scale,
        dist: 0,
      };
    }
  }

  function onTouchMove(e: TouchEvent) {
    e.preventDefault();
    if (!touchState) return;
    if (touchState.mode === "pinch" && e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      const ratio = dist / touchState.dist;
      scale = Math.max(minScale, Math.min(maxScale, touchState.startScale * ratio));
      draw();
    } else if (touchState.mode === "pan" && e.touches.length === 1) {
      const dx = e.touches[0].clientX - touchState.startX;
      const dy = e.touches[0].clientY - touchState.startY;
      offsetX = touchState.startOffsetX + dx;
      offsetY = touchState.startOffsetY + dy;
      draw();
    }
  }

  function onTouchEnd(e: TouchEvent) {
    if (e.touches.length === 0) {
      touchState = null;
    } else if (e.touches.length === 1 && touchState?.mode === "pinch") {
      // 从双指切回单指
      touchState = {
        mode: "pan",
        startX: e.touches[0].clientX,
        startY: e.touches[0].clientY,
        startOffsetX: offsetX,
        startOffsetY: offsetY,
        startScale: scale,
        dist: 0,
      };
    }
  }

  canvas.addEventListener("touchstart", onTouchStart, { passive: false });
  canvas.addEventListener("touchmove", onTouchMove, { passive: false });
  canvas.addEventListener("touchend", onTouchEnd);
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", () => { touchState = null; });
  canvas.addEventListener("pointercancel", () => { touchState = null; });

  root.addEventListener("click", (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (act === "reset") {
      const fitScale = OUTPUT_SIZE / Math.min(imgW, imgH);
      scale = minScale = fitScale;
      maxScale = fitScale * 5;
      offsetX = 0;
      offsetY = 0;
      draw();
    } else if (act === "cancel" || act === "back") {
      close();
    } else if (act === "save") {
      void save();
    }
  });

  async function save() {
    if (!img) return;
    // 从裁切框区域导出 512×512
    const out = document.createElement("canvas");
    out.width = out.height = OUTPUT_SIZE;
    const octx = out.getContext("2d")!;

    // 计算源裁切区域（裁切框在画布上的位置 → 对应图片的像素区域）
    const frameSize = Math.min(canvas.width, canvas.height) - 20;
    const frameX = (canvas.width - frameSize) / 2;
    const frameY = (canvas.height - frameSize) / 2;

    // 图片在画布上的绘制参数
    const drawW = imgW * scale;
    const drawH = imgH * scale;
    const drawX = (canvas.width - drawW) / 2 + offsetX;
    const drawY = (canvas.height - drawH) / 2 + offsetY;

    // 裁切框在图片上的源区域
    const srcX = (frameX - drawX) / scale;
    const srcY = (frameY - drawY) / scale;
    const srcW = frameSize / scale;
    const srcH = frameSize / scale;

    octx.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);

    const dataUrl = out.toDataURL("image/png");
    try {
      const bytes = dataUrlToBytes(dataUrl);
      await mkdir(".waframe/icons", { baseDir: BaseDirectory.Document, recursive: true });
      await writeFile(iconPath(app), bytes, { baseDir: BaseDirectory.Document });
      toast("图标已裁切保存");
      onSave(dataUrl);
      close();
    } catch (error) {
      toast(`保存失败：${String(error)}`, "error");
    }
  }

  document.body.appendChild(root);
  offBack = pushBackHandler(() => {
    close();
    return false;
  });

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