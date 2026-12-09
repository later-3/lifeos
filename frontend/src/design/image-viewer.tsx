import { Children, cloneElement, isValidElement, useEffect, useRef, useState } from "react";
import type { ImgHTMLAttributes, PointerEvent as ReactPointerEvent, ReactElement, ReactNode } from "react";
import { useDialogFocus } from "./overlay";
import {
  ZOOM_STEP, clampZoom, clampPan, displaySize, fitSize, nextZoom, pinchDistance, pinchMidpoint,
  pinchZoomOf, zoomPercent,
} from "./image-zoom";
import type { Point } from "./image-zoom";
import { fileNameOf, retrySrcOf } from "./image-url";
import { AppIcon } from "./icons";

/**
 * 图片查看器（悬浮放大缩小）——用户 2026-10-27 要求：
 * 点图片不要新开页面，就是在当前页面浮出来，并且能放大缩小。
 *
 * 参考（动机见括号）：
 * - pi-web 上游 `components/ImagePreview.tsx`（e533d9b）：点击 → 原生 `<dialog>` 全屏浮层、
 *   Esc/点背景/关闭按钮关闭、触发器是 button（`cursor: zoom-in`）。我们照抄这部分交互契约。
 * - pi-web **没有**缩放；用户明确要求放大看细节，所以补滚轮/按钮/键盘缩放 + 拖动平移。
 * - 双指缩放（Task 0007 · P2）与保存（P3）是手机上的缺口：PWA 直开没有浏览器的图片菜单。
 *
 * 缩放数学是纯函数（`clampZoom` / `pinchZoomOf` 等）：可穷举单测，组件只负责绑定事件（frontend 2.13）。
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

/** 加载态的三种语义（frontend 2.32：内容 / 确实为空 / 未拿到 必须分开表达）。 */
type LoadPhase = "loading" | "ready" | "failed";

/** 默认占位尺寸：约等于一张横版截图缩略（消息图的 `max-h-64 max-w-full` 之下的常见比例）。 */
const DEFAULT_PLACEHOLDER = "h-40 w-64";

/**
 * 图片触发器：谁要"点了能放大"，就把它包起来。
 * 触发器是 button 而不是 `<a>`（pi-web 同款）：不开新页面、有 aria-haspopup、有焦点环。
 */
export function ImageTrigger({ src, alt, className, children, testId, failureText, placeholder = DEFAULT_PLACEHOLDER }: {
  src: string; alt: string; className?: string; children: React.ReactNode; testId?: string;
  /**
   * 加载失败时的替代文案（Task 0016 · P3 修正）。
   *
   * 为什么必须有：引用化之后图片是**独立请求**，而引用行里的路径可能在磁盘上已经不在了
   * （实测：用户那个 1702 条消息的会话里 67 张工具图，**64 张的文件已被 /tmp 清理**）。
   * 不给文案的话界面就是一堆碎图图标 —— 用户分不清"网络慢"和"图没了"。
   * 传了就渲染成一行说明（`role="status"`，读屏也能听到）；不传保持原行为。
   */
  failureText?: string;
  /**
   * 加载中的占位尺寸（Task 0007 · P1）：**只写尺寸类**（如 `h-48 w-40`）。
   *
   * 为什么由调用方给：图片在加载完成前没有内在尺寸，`max-h-64` 这类约束下它的盒子是 0×0 ——
   * 骨架必须自己撑开高度，否则"不空白"会变成"塌陷"。而每个调用点的图最终多大是它自己的事
   * （工具图是固定 160×192 格子，消息图跟随内容），所以尺寸从调用点来，不在这里猜。
   * 传 `false` = 父级已经预留了空间（如工作台的定尺方格），不要再画骨架。
   */
  placeholder?: string | false;
}) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<LoadPhase>("loading");
  const [retry, setRetry] = useState(0);
  const hostRef = useRef<HTMLSpanElement>(null);

  /*
   * 缓存命中的图**不会**触发 `load`（元素挂上时已经 `complete`），
   * 那时如果只靠事件，界面会永远停在骨架。挂载/重试后自己判一次。
   */
  useEffect(() => {
    const image = hostRef.current?.querySelector("img");
    if (image === null || image === undefined || !image.complete) return;
    setPhase(image.naturalWidth > 0 ? "ready" : "failed");
  }, [retry]);

  const failed = phase === "failed";
  const retryNow = () => { setPhase("loading"); setRetry((count) => count + 1); };

  /*
   * 失败判定：监听子 `<img>` 的 `error`/`load`。用捕获阶段（`onLoadCapture`/`onErrorCapture`）
   * 而不是给每个调用点加回调 —— 图片元素由调用方提供（尺寸/圆角各不相同），
   * 让 Trigger 统一负责"加载中/加载失败怎么办"，调用点只写尺寸（规范 2.3：同类第二次出现 → 容器负责）。
   *
   * 重试要把**这一次请求**换成新 URL（`retry=1,2…`），正常 URL 不动 —— 否则失败响应的缓存
   * 会让"重新加载"永远拿到同一张碎图，而每次都加时间戳又会打掉 T8 的 304 缓存。
   */
  const rendered = Children.map(children, (child) => {
    if (!isValidElement(child) || child.type !== "img") return child;
    const props = child.props as ImgHTMLAttributes<HTMLImageElement>;
    const nextSrc = typeof props.src === "string" ? retrySrcOf(props.src, retry) : props.src;
    return cloneElement(child as ReactElement<ImgHTMLAttributes<HTMLImageElement>>, {
      src: nextSrc,
      // 换 key = 换元素：`data:` URI 没法靠 URL 变体重发请求，只能重新挂一次
      key: `retry-${retry}`,
      // 加载完成前不画这张图（缓存命中时它会先于骨架出现一帧，看起来像"闪了一下"）
      style: phase === "ready" ? props.style : { ...(props.style ?? {}), opacity: 0 },
    });
  });

  return (
    <>
      <span ref={hostRef} className="contents"
        onErrorCapture={() => setPhase("failed")}
        onLoadCapture={() => setPhase("ready")}>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={`放大查看：${alt}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-busy={phase === "loading" ? true : undefined}
          title="点击放大"
          disabled={failed && failureText !== undefined}
          data-testid={testId}
          data-image-state={phase}
          /*
           * 命中区豁免标记（ui-contract 的「命中区 ≥ 28×28」用例读它）。
           * 按钮的可见尺寸 = 用户那张图的尺寸（`p-0 border-0`）：缩略图可以很小，
           * 加最小尺寸会把用户的图撑变形。"放大看"的意图本来就由"图越小越想看大"驱动。
           */
          data-target-size-exempt="image-zoom"
          data-image-failed={failed ? "true" : undefined}
          className={`block cursor-zoom-in border-0 bg-transparent p-0 text-inherit disabled:cursor-default ${className ?? ""}`}
        >
          {phase === "loading" && placeholder !== false && (
            /* 骨架与真实图片**结构互斥**（2.32）：加载完成即卸载，不靠 CSS 遮挡 */
            <span aria-hidden="true" data-testid="image-skeleton" data-image-state="loading"
              className={`block ${placeholder} animate-pulse rounded border border-line bg-hover`} />
          )}
          {rendered}
        </button>
        {failed && failureText !== undefined && (
          <span data-testid="image-failure-row"
            className="mt-1 flex flex-wrap items-center gap-2 rounded border border-line bg-sunken px-2 py-1 text-micro text-ink-500">
            <span role="status" data-testid="image-failure">{failureText}</span>
            <button
              type="button" data-testid="image-retry" onClick={retryNow}
              // 命中区 44（手机主操作档）：视觉是一行小字，手指要按得到
              className="inline-flex h-11 items-center rounded-inner px-2 text-micro font-medium text-accent transition-colors hover:bg-hover sm:h-7"
            >
              重新加载
            </button>
          </span>
        )}
      </span>
      {open && !failed && <ImageViewer src={src} alt={alt} onClose={() => setOpen(false)} />}
    </>
  );
}
