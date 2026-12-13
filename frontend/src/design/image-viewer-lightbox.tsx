import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { useDialogFocus } from "./overlay";
import {
  clampZoom, clampPan, displaySize, fitSize, nextZoom, pinchDistance, pinchMidpoint,
  pinchZoomOf, zoomPercent,
} from "./image-zoom";
import type { Point } from "./image-zoom";
import { fileNameOf } from "./image-url";
import { AppIcon } from "./icons";

/**
 * 图片查看器灯箱（悬浮放大缩小）——用户 2026-10-27 要求：
 * 点图片不要新开页面，就是在当前页面浮出来，并且能放大缩小。
 *
 * 参考（动机见括号）：
 * - pi-web 上游 `components/ImagePreview.tsx`（e533d9b）：点击 → 原生 `<dialog>` 全屏浮层、
 *   Esc/点背景/关闭按钮关闭、触发器是 button（`cursor: zoom-in`）。我们照抄这部分交互契约。
 * - pi-web **没有**缩放；用户明确要求放大看细节，所以补滚轮/按钮/键盘缩放 + 拖动平移。
 * - 双指缩放（Task 0007 · P2）与保存（P3）是手机上的缺口：PWA 直开没有浏览器的图片菜单。
 *
 * 缩放数学是纯函数（`clampZoom` / `pinchZoomOf` 等）：可穷举单测，组件只负责绑定事件（frontend 2.13）。
 *
 * 为什么单独一个文件（Task 0013 首屏下沉-1）：灯箱**只在点击后挂载**，首屏永远看不见它，
 * 但旧形态与 ImageTrigger 同模块静态进 entry（实测 7.3 KB raw ≈ 2.4 KB gzip，占首屏预算 1%）。
 * 拆出去后由 `image-viewer.tsx` 的 `lazy(() => import(...))` 按需加载；
 * 契约锁在 `frontend/test/lazy-panels.mjs` 的 PANELS 清单里（不在首屏、有独立动态 chunk）。
 */

/**
 * 静止态的过渡：**手势外**才生效，手势期间逐帧写 DOM 并置 `none`（frontend 2.19）。
 * 抽成常量是因为提交那一刻要把 `transition` 手工恢复成"React 会写的那一份"——
 * 见 `commit()` 的注释（内联样式一旦被写脏，React 的 style diff 不会再写回来）。
 */
const IDLE_TRANSITION = "transform 120ms, width 120ms, height 120ms";

/** 手势进行中的一次交互（单指拖动 / 双指缩放）。松手提交一次，期间只写 DOM。 */
type Gesture =
  | { kind: "pan"; x: number; y: number; panX: number; panY: number }
  | { kind: "pinch"; distance: number; mid: Point; zoom: number; panX: number; panY: number };

export function ImageViewer({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [natural, setNatural] = useState<{ w: number; h: number } | undefined>();
  const panelRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });

  /*
   * 手势的三份 ref（都不进 React 状态，理由见 frontend 2.19）：
   * - `pointers`：按下的指针（手机双指 = 两个 pointerId）
   * - `gesture`：这次手势的**起点快照**（按下时的 pan/zoom 与两指距离）
   * - `live`：手势当前画在屏幕上的值；松手时把它提交成状态
   */
  const pointersRef = useRef(new Map<number, Point>());
  const gestureRef = useRef<Gesture | undefined>(undefined);
  const liveRef = useRef({ zoom: 1, pan: { x: 0, y: 0 } });
  const frameRef = useRef(0);

  // 焦点陷阱 + Esc 关闭 + 锁背景滚动 + 关闭后还焦点（模态契约，闸 3）
  useDialogFocus(panelRef, onClose);

  const measure = () => {
    const node = boxRef.current;
    if (node === null) return;
    setBox({ w: node.clientWidth, h: node.clientHeight });
  };
  useEffect(() => { measure(); const onResize = () => measure(); window.addEventListener("resize", onResize); return () => window.removeEventListener("resize", onResize); }, []);

  const fit = natural !== undefined ? fitSize(natural.w, natural.h, box.w, box.h) : { w: 0, h: 0 };
  const shown = displaySize(fit.w, fit.h, zoom);

  // 状态是"提交后的值"；手势期间的当前值在 liveRef —— 两者在松手那一刻对齐。
  useEffect(() => { liveRef.current = { zoom, pan }; }, [zoom, pan]);
  useEffect(() => () => { if (frameRef.current !== 0) window.cancelAnimationFrame(frameRef.current); }, []);

  const setZoomClamped = (next: number) => {
    const z = clampZoom(next);
    setZoom(z);
    // 放大级别变了 → 平移可能越界（图片变小回不来），重新钳一次
    setPan((current) => ({
      x: clampPan(current.x, fit.w * z, box.w),
      y: clampPan(current.y, fit.h * z, box.h),
    }));
  };

  const reset = () => { setZoom(1); setPan({ x: 0, y: 0 }); };

  /** 手势期间把当前值画到 DOM（一帧最多一次）。 */
  const paint = (nextZoomValue: number, nextPan: Point) => {
    const node = imgRef.current;
    if (node === null) return;
    node.style.transition = "none";
    node.style.width = `${Math.round(fit.w * nextZoomValue)}px`;
    node.style.height = `${Math.round(fit.h * nextZoomValue)}px`;
    node.style.transform = `translate3d(${nextPan.x}px, ${nextPan.y}px, 0)`;
  };

  /** rAF 合并：pointermove 可能比帧率还密，一帧写一次就够（frontend 2.19）。 */
  const schedule = (nextZoomValue: number, nextPan: Point) => {
    liveRef.current = { zoom: nextZoomValue, pan: nextPan };
    if (frameRef.current !== 0) return;
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = 0;
      paint(liveRef.current.zoom, liveRef.current.pan);
    });
  };

  const commit = () => {
    if (frameRef.current !== 0) { window.cancelAnimationFrame(frameRef.current); frameRef.current = 0; }
    const live = liveRef.current;
    paint(live.zoom, live.pan);
    /*
     * `paint` 把 `transition` 写成了 `none`；这里要恢复成 React 会渲染的那一份。
     * 为什么不能留给 React：style diff 比的是"上一次渲染的对象"，`transition` 两个对象里一模一样，
     * 所以 React 不会重写 —— 内联里的 `none` 会留到下一次放大（动画静默消失）。
     * 也不清空 width/height/transform（`useColumnWidth` 的教训）：清空后图片跌回自然尺寸再被
     * React 写回，会闪一下；写成本次的最终值则与提交后的状态一致，React 之后可以正常接管。
     */
    const node = imgRef.current;
    if (node !== null) node.style.transition = IDLE_TRANSITION;
    if (live.zoom !== zoom || live.pan.x !== pan.x || live.pan.y !== pan.y) {
      setZoom(live.zoom);
      setPan(live.pan);
    }
  };

  const startPinch = () => {
    const [a, b] = [...pointersRef.current.values()];
    if (a === undefined || b === undefined) return;
    gestureRef.current = {
      kind: "pinch",
      distance: pinchDistance(a, b),
      mid: pinchMidpoint(a, b),
      // 基准取"屏幕上正在画的"那份（单指拖动中途落下第二指时，pan 还没提交）
      zoom: liveRef.current.zoom,
      panX: liveRef.current.pan.x,
      panY: liveRef.current.pan.y,
    };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.currentTarget.setPointerCapture?.(event.pointerId);
    if (pointersRef.current.size >= 2) { startPinch(); return; }
    // 没放大就别拖（避免误触把图拖走）；双指不受这个限制
    if (liveRef.current.zoom === 1) return;
    gestureRef.current = {
      kind: "pan", x: event.clientX, y: event.clientY,
      panX: liveRef.current.pan.x, panY: liveRef.current.pan.y,
    };
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = gestureRef.current;
    if (gesture === undefined || !pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (gesture.kind === "pinch") {
      const [a, b] = [...pointersRef.current.values()];
      if (a === undefined || b === undefined) return;
      const mid = pinchMidpoint(a, b);
      const nextZoomValue = pinchZoomOf(gesture.zoom, gesture.distance, pinchDistance(a, b));
      const display = displaySize(fit.w, fit.h, nextZoomValue);
      // 双指一起挪 = 平移：与单指拖动共用同一套钳制
      schedule(nextZoomValue, {
        x: clampPan(gesture.panX + (mid.x - gesture.mid.x), display.w, box.w),
        y: clampPan(gesture.panY + (mid.y - gesture.mid.y), display.h, box.h),
      });
      return;
    }

    const display = displaySize(fit.w, fit.h, liveRef.current.zoom);
    schedule(liveRef.current.zoom, {
      x: clampPan(gesture.panX + event.clientX - gesture.x, display.w, box.w),
      y: clampPan(gesture.panY + event.clientY - gesture.y, display.h, box.h),
    });
  };

  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointersRef.current.delete(event.pointerId);
    const gesture = gestureRef.current;
    if (gesture === undefined) return;
    // 双指里抬起一根：手势还没结束（另一根仍在屏幕上）
    if (gesture.kind === "pinch" && pointersRef.current.size >= 2) return;
    if (gesture.kind === "pan" && pointersRef.current.size >= 1) return;
    commit();
    gestureRef.current = undefined;
    /*
     * 双指剩下的一根不再接管：否则"松开一根"会立刻变成拖动，图会跟着手指跳一下。
     * 清空后那根手指的 pointerup 找不到记录、什么也不做，抬手即结束。
     */
    if (gesture.kind === "pinch") pointersRef.current.clear();
  };

  /** 保存：`<a download>` 点一下（PWA standalone 里没有浏览器自带的图片长按菜单）。 */
  const save = () => {
    const link = document.createElement("a");
    link.href = src;
    link.download = fileNameOf(src, alt);
    link.rel = "noopener";
    // download 属性在所有目标浏览器（含 iOS Safari 13+）都有；没有就退化成新窗口打开
    if (!("download" in link)) { window.open(src, "_blank", "noopener"); return; }
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={`查看图片${alt !== "" ? `：${alt}` : ""}`}
      data-testid="image-viewer"
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-900/90 p-6"
      // 点空白处关闭（pi-web 同款契约）
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      onKeyDown={(event) => {
        // useDialogFocus 负责 Esc/Tab；这里只补缩放键
        if (event.key === "+" || event.key === "=") { event.preventDefault(); setZoomClamped(nextZoom(zoom, 1)); }
        else if (event.key === "-" || event.key === "_") { event.preventDefault(); setZoomClamped(nextZoom(zoom, -1)); }
        else if (event.key === "0") { event.preventDefault(); reset(); }
      }}
    >
      <div
        ref={boxRef}
        className={`relative flex h-full w-full items-center justify-center overflow-hidden p-6 ${
          // 手机：没放大时允许页面纵向滚动（弹层本身滚不动），放大后手势全部归图片
          zoom === 1 ? "touch-pan-y" : "touch-none"
        }`}
        data-testid="image-viewer-stage"
        data-zoom={zoom}
        onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
        onWheel={(event) => { event.preventDefault(); setZoomClamped(zoom * (event.deltaY < 0 ? 1.1 : 1 / 1.1)); }}
        onDoubleClick={() => { if (zoom !== 1) reset(); else setZoomClamped(2); }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          data-testid="image-viewer-img"
          draggable={false}
          onLoad={(event) => { const image = event.currentTarget; setNatural({ w: image.naturalWidth, h: image.naturalHeight }); }}
          style={{
            width: shown.w || undefined,
            height: shown.h || undefined,
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
            transition: IDLE_TRANSITION,
            cursor: zoom === 1 ? "default" : "grab",
            maxWidth: "none",
          }}
        />
      </div>

      {/* 工具条：缩放 + 保存 + 关闭。位置浮在底部，不遮图片。 */}
      <div className="absolute inset-x-0 bottom-4 flex items-center justify-center" data-testid="image-viewer-tools">
        <div className="flex items-center gap-1 rounded-full bg-ink-900/75 px-1.5 py-1 ring-1 ring-surface/20">
        <button
          type="button" data-testid="zoom-out" aria-label="缩小" title="缩小"
          onClick={() => setZoomClamped(nextZoom(zoom, -1))}
          className="h-11 w-11 sm:h-9 sm:w-9 rounded text-surface hover:bg-surface/20"
        >
          <AppIcon name="minus" size={16} className="mx-auto" />
        </button>
        <button
          type="button" data-testid="zoom-reset" title="重置为适应窗口"
          onClick={reset}
          className="h-11 px-3 sm:h-9 rounded font-mono text-micro tabular-nums text-surface hover:bg-surface/20"
        >
          {zoomPercent(zoom)}
        </button>
        <button
          type="button" data-testid="zoom-in" aria-label="放大" title="放大"
          onClick={() => setZoomClamped(nextZoom(zoom, 1))}
          className="h-11 w-11 sm:h-9 sm:w-9 rounded text-surface hover:bg-surface/20"
        >
          <AppIcon name="plus" size={16} className="mx-auto" />
        </button>
        {/*
          保存：手机上 PWA 直开时**没有**浏览器自带的图片长按菜单，不给入口就等于存不下来。
          用文字而不是图标：① 图标库里没有 `download` 语义名（新增要重生成三套图标集），
          ② "保存"两个字本身就说明了结果，比一个向下箭头更少歧义。
        */}
        <button
          type="button" data-testid="image-save" aria-label="保存图片" title="保存图片"
          onClick={save}
          className="h-11 px-3 sm:h-9 rounded text-micro text-surface hover:bg-surface/20"
        >
          保存
        </button>
        <button
          type="button" data-testid="image-viewer-close" aria-label="关闭图片" title="关闭图片"
          onClick={onClose}
          className="ml-3 h-11 w-11 sm:h-9 sm:w-9 rounded text-surface hover:bg-surface/20"
        >
          <AppIcon name="x" size={16} className="mx-auto" />
        </button>
        </div>
      </div>
    </div>
  );
}
