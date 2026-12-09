/**
 * 图片查看器的缩放与平移数学（纯函数：frontend 2.13，组件只绑事件）。
 * 独立成 .ts 是因为 Node 测试不能 import 含 JSX 的 .tsx（test/image-viewer.test.mjs）。
 *
 * 参考：pi-web 上游 `components/ImagePreview.tsx`（e533d9b）只有开合、没有缩放；
 * 下面这些是按用户 2026-10-27「悬浮放大缩小」的要求补的。
 */

export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 8;
/** 按钮/键盘的缩放步长：×1.5 比 ×2 少几次点击，比 ×1.25 少一次"不够大"的来回。 */
export const ZOOM_STEP = 1.5;

export function clampZoom(scale: number): number {
  if (Number.isNaN(scale)) return 1;                  // 非法值回到"适应窗口"
  if (scale === Infinity) return ZOOM_MAX;            // ±∞ 按方向钳到界
  if (scale === -Infinity) return ZOOM_MIN;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scale));
}

export function nextZoom(scale: number, direction: 1 | -1, step = ZOOM_STEP): number {
  const raw = direction === 1 ? scale * step : scale / step;
  // 浮点会攒出 1.4999999 之类，显示与比较都难受；留两位
  return Math.round(clampZoom(raw) * 100) / 100;
}

export function zoomPercent(scale: number): string {
  return `${Math.round(scale * 100)}%`;
}

/** 图片在容器里"适应"的基础尺寸（等比、不裁切、不放超过 2 倍，避免小图糊成一片）。 */
export function fitSize(naturalW: number, naturalH: number, boxW: number, boxH: number): { w: number; h: number } {
  if (!(naturalW > 0) || !(naturalH > 0) || !(boxW > 0) || !(boxH > 0)) return { w: 0, h: 0 };
  const raw = Math.min(boxW / naturalW, boxH / naturalH);
  const scale = Math.min(raw, 2);
  return { w: Math.round(naturalW * scale), h: Math.round(naturalH * scale) };
}

/** 缩放后的实际显示尺寸（平移约束要用它）。 */
export function displaySize(fitW: number, fitH: number, scale: number): { w: number; h: number } {
  return { w: Math.round(fitW * scale), h: Math.round(fitH * scale) };
}

/**
 * 平移钳制：把图片钳回"至少还看得见一半"的范围内。
 * 图片比容器大 → 允许左右/上下各平移 (显示尺寸 - 容器)/2 + 半屏；
 * 图片没容器大 → 不允许平移（否则会被拖到看不见）。
 */
export function clampPan(offset: number, displayPx: number, boxPx: number): number {
  if (displayPx <= boxPx) return 0;
  const max = (displayPx - boxPx) / 2 + Math.min(boxPx, displayPx) / 2;
  return Math.min(max, Math.max(-max, offset));
}

/*
 * ── 双指缩放（Task 0007 · P2）────────────────────────────────────────────
 *
 * 为什么单独一档上下限（1–4），与按钮档（0.25–8）不同：
 * - **下界 1**：双指往里捏到 1 以下没有信息量 —— 图已经"适应窗口"了，再小只是留白；
 *   而且用户捏合时会顺手带动画，落到 0.6 就得再捏回来一次才能看清。
 * - **上界 4**：手机上（390 CSS px）4 倍意味着近 1600px 的图上取 390px 视野，
 *   截图里的正文正好可读；再往上（按钮可以到 8）在指纹/触屏上抖得难以对准，
 *   且已是像素插值放大的糊。上界的依据是任务书 `02-design.md` §2。
 */
export const PINCH_MIN = 1;
export const PINCH_MAX = 4;

export type Point = { x: number; y: number };

/** 两指之间的距离（px）。两指重合时为 0。 */
export function pinchDistance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 两指的中点（双指缩放时用它同时带动平移）。 */
export function pinchMidpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * 双指缩放比例：**以按下时为基准的累计比例**，不是逐帧增量。
 *
 * `zoom = 按下时的 zoom × (当前两指距离 / 按下时的距离)`，再钳到 1–4。
 * 为什么用"按下时的基准 × 比例"而不是"每帧在上一次结果上叠加"（frontend 2.37）：
 * 增量法每一帧都要拿上一帧的结果做起点，钳制一旦生效（捏到 4 倍夹住）就会丢掉
 * "原来捏了多远" —— 松开一点仍然停在 4 倍，手感粘住。累计比例是幂等的：
 * 同一个两指距离永远得到同一个缩放，前后可逆。
 *
 * 非法输入（距离为 0 / NaN）回到按下时的缩放（不炸、不跳）。
 */
export function pinchZoomOf(initialZoom: number, initialDistance: number, distance: number): number {
  if (!(initialDistance > 0) || !Number.isFinite(initialDistance)) return clampZoom(initialZoom);
  if (!Number.isFinite(distance) || distance <= 0) return clampZoom(initialZoom);
  const raw = initialZoom * (distance / initialDistance);
  // 与 `nextZoom` 同一精度：两位小数，百分比显示不会出现 149.9999%
  return Math.round(Math.min(PINCH_MAX, Math.max(PINCH_MIN, raw)) * 100) / 100;
}

