/**
 * 启动兜底（Demo1 P1）：**任何渲染异常都不许白屏**，任何启动挂起都要在 10 秒内给出出口。
 *
 * 1. `BootErrorBoundary`：挂在 `<App/>` 外面（`main.tsx`），捕获渲染期异常 → 一页错误 + 两个动作：
 *    重试（reload）/ 清站点数据（Service Worker 缓存 + 注册；**不动 cookie**——访客登录态在里面）。
 * 2. 启动超时（连接不上后端）：在 `App` 里，首个事件通道 `snapshot` 超过 10 秒没到 → 顶部一条
 *    「连接不上后端」提示 + 重试；到达后自动消失。**它不阻塞本地已缓存的界面**（不改变正常路径）。
 *
 * 错误码 = 错误信息的短 id（`E-` + 6 位哈希）：用户报错时能对上同一段文字，又不至于把整段堆栈贴到屏幕上。
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "./design/ui";

/** 短错误码：同样的错误信息得到同样的码（便于"你看到的是哪个错误"对齐）。 */
export function errorCodeOf(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) | 0;
  return `E-${(hash >>> 0).toString(36).slice(0, 6).padStart(6, "0")}`;
}

export function errorSummaryOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 120 ? `${text.slice(0, 120)}…` : text === "" ? "未知错误" : text;
}

/** 清站点数据：Service Worker（缓存 + 注册）。**保留 cookie/localStorage**——访客登录态在里面。 */
export async function clearSiteData(): Promise<void> {
  if (typeof caches !== "undefined") {
    const names = await caches.keys();
    await Promise.all(names.map((name) => caches.delete(name)));
  }
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    const registrations = await navigator.serviceWorker.getRegistrations();
    await Promise.all(registrations.map((registration) => registration.unregister()));
  }
}

export class BootErrorBoundary extends Component<{ children: ReactNode }, { error?: unknown }> {
  state: { error?: unknown } = {};

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // 保留到控制台：错误页只给短码，细节在这里（排障/报错时复制）。
    console.error("[lifeos] 界面渲染崩溃", error, info.componentStack);
  }

  render(): ReactNode {
    if (this.state.error === undefined) return this.props.children;
    return <BootFailure error={this.state.error} />;
  }
}

export function BootFailure({ error }: { error: unknown }) {
  return (
    <div className="flex min-h-dvh w-full items-center justify-center bg-sunken px-4 py-10" data-testid="boot-failure">
      <main className="w-full max-w-bubble rounded-panel bg-surface p-5 ring-1 ring-line" style={{ boxShadow: "var(--surface-card)" }}>
        <h1 className="text-title font-semibold text-ink-900">界面加载失败</h1>
        <p className="mt-1 text-meta text-ink-700">
          这一页在渲染时出错了。先点「重试」；如果每次都一样，再点「清站点数据」。
        </p>
        <p className="mt-3 rounded-control bg-sunken px-2.5 py-2 text-micro text-ink-700" data-testid="boot-error-code">
          错误码 <code className="font-mono text-ink-900">{errorCodeOf(error)}</code>
          <span className="ml-2 break-all text-ink-500 [overflow-wrap:anywhere]">{errorSummaryOf(error)}</span>
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button variant="primary" data-testid="boot-retry" onClick={() => { window.location.reload(); }}>
            重试
          </Button>
          <Button data-testid="boot-clear" onClick={() => {
            void clearSiteData().then(() => { window.location.reload(); }, () => { window.location.reload(); });
          }}>
            清站点数据
          </Button>
        </div>
        <p className="mt-3 text-micro text-ink-500">
          「清站点数据」只清离线缓存与 Service Worker 注册；<strong className="font-medium text-ink-700">不会退出登录</strong>（cookie 保留）。
        </p>
      </main>
    </div>
  );
}
