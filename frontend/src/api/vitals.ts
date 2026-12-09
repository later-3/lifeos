/**
 * 真机 Web Vitals 采集（Task 0004 · P1；02-design §1）——**只做 I/O**，判据在 `vitals-metrics.ts`。
 *
 * ## 为什么自己写，不用 web-vitals
 *
 * 首屏产物预算是 230,000 B gzip（`scripts/check-bundle-size.mjs`），T3 之后已到 215,471 B。
 * 一个第三方库要进首屏才能观测首屏——为拿四个数付几 KB 不划算；而我们只需要"记录与汇总"，
 * 不需要它的归因、分段与多上报端点。只用浏览器原生 `PerformanceObserver`，零依赖。
 *
 * ## 采到什么、不采什么
 *
 * - 采：LCP、CLS、INP 的近似（口径见 `vitalsDetails`）、FID、TTFB，加上下文
 *   （host / 网络档位 / 是否被 SW 控制 / 构建 hash）。
 * - 不采：URL、标题、用户正文、sessionId、任何能指回"谁看了什么"的字段。
 *   日志行只含数字与枚举（`specs/code/frontend/code.md` 2.11：不写用户正文与凭据）。
 *
 * ## 上报时机
 *
 * 页面隐藏（`visibilitychange → hidden`）或卸载（`pagehide`）时发**一次**。
 * 为什么是这两个时机：LCP/CLS 只在页面生命周期里收敛，提前发拿到的是半成品；
 * 而这两个事件是浏览器**保证**还能发 `keepalive` 请求的最后机会。
 * 开发环境也发：本地验证不需要额外开关（`02-design` §1）。
 */
import { logger } from "./logger";
import {
  vitalsDetails,
  type EventLike,
  type FirstInputLike,
  type LayoutShiftLike,
  type LcpLike,
  type NavigationLike,
  type VitalContext,
} from "./vitals-metrics";

/** 读上下文：`navigator.connection.effectiveType` 不在标准 lib.dom 里，按结构取，不引第三方类型。 */
function readContext(): VitalContext {
  const connection = (navigator as Navigator & { connection?: { effectiveType?: string } }).connection;
  const controller = "serviceWorker" in navigator ? navigator.serviceWorker.controller : null;
  const moduleScript = document.querySelector('script[type="module"]');
  const src = moduleScript instanceof HTMLScriptElement ? moduleScript.src : "";
  /*
   * 构建 hash：生产产物形如 `/assets/index-<hash>.js`；开发态是 `/src/main.tsx`。
   * 只取文件名（≤40 字符），不存完整 URL —— 完整 URL 会带部署域名与路径，而 host 已经单独记了。
   */
  const match = /\/assets\/([\w.-]+\.js)$/.exec(src);
  return {
    host: location.host,
    effectiveType: connection?.effectiveType ?? "unknown",
    sw: controller !== null && controller !== undefined,
    build: match?.[1] ?? "dev",
  };
}

let installed = false;

/**
 * 安装采集（幂等：StrictMode 双跑 effect / 重复 import 都只装一次）。
 *
 * 任何一步失败都只降级、不抛：观测坏掉不能影响应用（与 `freeze-watch` 同一条纪律）。
 */
export function installVitals(): void {
  if (installed) return;
  if (typeof PerformanceObserver === "undefined" || typeof performance === "undefined") return;
  installed = true;

  const lcp: LcpLike[] = [];
  const shifts: LayoutShiftLike[] = [];
  const events: EventLike[] = [];
  const firstInput: FirstInputLike[] = [];

  const observe = (type: string, onEntries: (entries: PerformanceEntryList) => void): void => {
    try {
      const observer = new PerformanceObserver((list) => { onEntries(list.getEntries()); });
      observer.observe({ type, buffered: true } as PerformanceObserverInit);
    } catch { /* 浏览器不认识这个类型：跳过该指标，其余照采 */ }
  };

  observe("largest-contentful-paint", (entries) => {
    for (const entry of entries) lcp.push(entry as unknown as LcpLike);
  });
  observe("layout-shift", (entries) => {
    for (const entry of entries) shifts.push(entry as unknown as LayoutShiftLike);
  });
  /*
   * `durationThreshold: 40` 是 `event` 观测的专用参数。
   * 40 的出处：event-timing 的下限就是 40ms（再小浏览器不报）；低于 40ms 的事件
   * 对"卡不卡"没有解释力，只会把数组撑大。
   */
  try {
    const eventObserver = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) events.push(entry as unknown as EventLike);
    });
    eventObserver.observe({ type: "event", buffered: true, durationThreshold: 40 } as PerformanceObserverInit & { durationThreshold: number });
  } catch { /* 不支持 event timing 的浏览器：inpApprox 缺失，其余照采 */ }
  observe("first-input", (entries) => {
    for (const entry of entries) firstInput.push(entry as unknown as FirstInputLike);
  });

  let reported = false;
  const report = (): void => {
    if (reported) return;
    reported = true;
    const navigation = performance.getEntriesByType("navigation")[0] as unknown as NavigationLike | undefined;
    const details = vitalsDetails({ lcp, shifts, events, firstInput, navigation, context: readContext() });
    /*
     * `logger.vital` 跳过 info 的 10% 采样：vitals 一行就是一条样本，丢了就没有了
     *（用 info 会让 p50/p95 从被抽过样的样本里算，分布是错的且没有提示）。
     */
    logger.vital("vitals", "page-visit", details);
  };

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") report();
  });
  window.addEventListener("pagehide", report);
}
