import { Children, cloneElement, isValidElement, Component, lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { ImgHTMLAttributes, ReactElement, ReactNode } from "react";
import { retrySrcOf } from "./image-url";
import { Spinner } from "./ui";

/**
 * 图片触发器（Task 0013 首屏下沉-1 拆分后的壳）。
 *
 * 为什么灯箱（`ImageViewer`）单独一个文件并 lazy：灯箱只在点击后挂载，首屏永远看不见它，
 * 但同模块静态写法会把它连着缩放手势一起拖进 entry（实测 7.3 KB raw ≈ 2.4 KB gzip，
 * 而首屏余量当时只剩两位数字节）。现在首屏只保留触发器本体；
 * 灯箱的按需加载契约锁在 `frontend/test/lazy-panels.mjs` 的 PANELS 清单。
 *
 * 失败兜底与 `views/lazy-panel.tsx` 同一根因：chunk 请求失败（断网 / 发布换文件名后旧页面再点）
 * 会抛到最近的 boundary，没有 boundary = 整棵树被卸载（点图片 → 白屏）。
 * 差异只有一处：这里重试是**就地重建 lazy 实例**（新的 `import()` 会真正重新请求），
 * 不用整页 reload——灯箱是转瞬即逝的浮层，不值得让用户丢掉整个会话状态。
 */

/** 加载态的三种语义（frontend 2.32：内容 / 确实为空 / 未拿到 必须分开表达）。 */
type LoadPhase = "loading" | "ready" | "failed";

/** 默认占位尺寸：约等于一张横版截图缩略（消息图的 `max-h-64 max-w-full` 之下的常见比例）。 */
const DEFAULT_PLACEHOLDER = "h-40 w-64";

/**
 * 灯箱 chunk 的加载中态：背景与 `ImageViewer` 的浮层同一配方（`z-50` + `bg-ink-900/90`），
 * 加载完灯箱原地接上，视觉上只是"浮层里的图稍晚半拍"，不是先白一下再弹出。
 * 读屏可感知（role="status"），与 PanelLoadingOverlay 同一纪律。
 */
function ViewerLoading() {
  return (
    <div role="status" aria-label="正在加载图片查看器" data-testid="image-viewer-loading"
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink-900/90">
      <Spinner size={16} className="text-surface" />
    </div>
  );
}

/**
 * 灯箱 chunk 的失败边界（LazyPanel/ChunkBoundary 同构，视觉换成行内小字）：
 * 加载失败给可重试的说明（不假死），失败可观测（console.error，前端规范 2.9），不静默吞。
 * `attempt` 变化 = 用户点了重试 = ImageTrigger 换了一个新的 lazy 实例，这里复位重挂。
 */
class ViewerChunkBoundary extends Component<{ attempt: number; onRetry: () => void; children: ReactNode }, { failed: boolean }> {
  state: { failed: boolean } = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error("[lifeos] 图片查看器 chunk 加载失败", error);
  }

  componentDidUpdate(previous: { attempt: number }) {
    if (previous.attempt !== this.props.attempt && this.state.failed) this.setState({ failed: false });
  }

  render() {
    if (this.state.failed) {
      return (
        <span data-testid="image-viewer-failure" role="status"
          className="mt-1 inline-flex flex-wrap items-center gap-2 rounded border border-line bg-sunken px-2 py-1 text-micro text-ink-500">
          图片查看器加载失败
          <button
            type="button" onClick={this.props.onRetry}
            className="inline-flex h-11 items-center rounded-inner px-2 text-micro font-medium text-accent transition-colors hover:bg-hover sm:h-7">
            重新加载
          </button>
        </span>
      );
    }
    return this.props.children;
  }
}

/**
 * 造一个灯箱的 lazy 实例。React.lazy 会缓存失败的 chunk promise，
 * 同一个实例重试只会再次抛错；每次重试换一个新实例（新的 `import()`）才是真重试。
 */
const viewerOf = () => lazy(() => import("./image-viewer-lightbox").then((module) => ({ default: module.ImageViewer })));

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
  const [viewerAttempt, setViewerAttempt] = useState(0);
  const hostRef = useRef<HTMLSpanElement>(null);
  const ImageViewer = useMemo(viewerOf, [viewerAttempt]);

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
      {open && !failed && (
        <ViewerChunkBoundary attempt={viewerAttempt} onRetry={() => setViewerAttempt((count) => count + 1)}>
          <Suspense fallback={<ViewerLoading />}>
            <ImageViewer src={src} alt={alt} onClose={() => setOpen(false)} />
          </Suspense>
        </ViewerChunkBoundary>
      )}
    </>
  );
}
