/**
 * 懒加载面板的边界（Task 0003 · P4）。
 *
 * 为什么需要它，而不是直接 `Suspense`：
 * - `React.lazy` 的 chunk 请求失败（断网 / 发布换文件名后旧页面再点）会**抛到最近的 boundary**；
 *   没有 boundary 时 React 会卸载整棵树——表现为"点开面板，整个应用白屏"。
 * - 所以这里同时承载两件事：加载中给可见的加载态（不白屏），加载失败给可重试的说明（不假死）。
 *
 * 视觉不新造：加载态用 `Spinner`，失败态用 `EmptyState`，都是 design/ui 的既有 primitive；
 * 失败必须可观测（`console.error`），不静默吞（前端规范 2.9）。
 */
import { Component, Suspense, type ReactNode } from "react";
import { AppIcon } from "../design/icons";
import { LAYER_CLASS } from "../design/surface";
import { Button, EmptyState, Spinner } from "../design/ui";

/** 面板加载中：占满容器（抽屉/全页都适用），读屏可感知。 */
export function PanelLoading({ label = "正在加载面板" }: { label?: string }) {
  return (
    <div role="status" aria-label={label} className="flex h-full min-h-24 flex-1 items-center justify-center text-ink-500">
      <Spinner size={16} />
    </div>
  );
}

/** 模态类面板加载中：遮挡层与 Modal 同一配方，避免"模态稍后才出现"时背景突然被压暗。 */
export function PanelLoadingOverlay({ label = "正在加载面板" }: { label?: string }) {
  return (
    <div role="status" aria-label={label} className={`fixed inset-0 ${LAYER_CLASS.modal} flex items-center justify-center`}>
      <Spinner size={16} />
    </div>
  );
}

/** 面板 chunk 加载失败：说明 + 重试（重载后 SW/HTTP 缓存会重新尝试同一份壳）。 */
export function PanelFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <EmptyState
      icon={<AppIcon name="alert" size={22} />}
      title="面板加载失败"
      hint="网络恢复后重试；已打开过并缓存的内容不受影响。"
      action={<Button size="sm" onClick={onRetry}>重新加载</Button>}
    />
  );
}

class ChunkBoundary extends Component<{ loading: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error("[lifeos] 面板代码块加载失败", error);
  }

  render() {
    if (this.state.failed) return <PanelFailed onRetry={() => window.location.reload()} />;
    return <Suspense fallback={this.props.loading}>{this.props.children}</Suspense>;
  }
}

/** 包住一个 `React.lazy` 面板：加载中显示 `loading`，失败可重试。 */
export function LazyPanel({ loading = <PanelLoading />, children }: { loading?: ReactNode; children: ReactNode }) {
  return <ChunkBoundary loading={loading}>{children}</ChunkBoundary>;
}
