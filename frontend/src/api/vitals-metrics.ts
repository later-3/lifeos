/**
 * Web Vitals 的**纯**投影（Task 0004 · P1；02-design §1）。
 *
 * 为什么把纯函数单独一个文件（与 `freeze-watch-const.ts` 同一做法）：
 * "LCP 取最后一条没有""CLS 有没有把用户滚动的偏移算进去""INP 取的是不是最大 duration"
 * 这类判定必须能穷举，而浏览器 API 在 Node 里不存在。拆开后：
 * - 这里的每个函数输入是普通数组、输出是数字/对象 → `test/vitals.test.mjs` 直接跑；
 * - `vitals.ts` 只负责装 observer 与上报（I/O），不承载判据。
 *
 * 单位约定：时间一律毫秒（与 PerformanceEntry 同口径），CLS 无量纲。
 */
export type LayoutShiftLike = { startTime: number; value: number; hadRecentInput: boolean };
export type LcpLike = { startTime: number; size?: number };
export type EventLike = { startTime: number; duration: number };
export type FirstInputLike = { startTime: number; processingStart: number };
export type NavigationLike = { startTime: number; responseStart: number };

/** 一次页面访问的上下文：只放枚举与短字符串（host 是 `location.host`，不含路径与查询串）。 */
export type VitalContext = {
  host: string;
  effectiveType: string;
  sw: boolean;
  build: string;
};

/** `vitalsDetails()` 的输入：全部可注入，因此可穷举。 */
export type VitalsInput = {
  lcp: readonly LcpLike[];
  shifts: readonly LayoutShiftLike[];
  events: readonly EventLike[];
  firstInput: readonly FirstInputLike[];
  navigation: NavigationLike | undefined;
  context: VitalContext;
};

const round = (value: number, digits: number): number => {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
};

/** LCP 取**最后一条**：浏览器的候选会被更大的内容覆盖，最后一条才是当前 LCP。 */
export function lcpOf(entries: readonly LcpLike[]): number | undefined {
  const last = entries[entries.length - 1];
  if (last === undefined) return undefined;
  return round(last.startTime, 1);
}

/**
 * CLS = 所有**非用户输入引起**的布局偏移之和。
 * `hadRecentInput` 的条目是用户自己滚动/点击造成的，按标准不计入
 *（否则"用户往下滑一下"就被记成布局问题）。
 */
export function clsOf(shifts: readonly LayoutShiftLike[]): number {
  let sum = 0;
  for (const shift of shifts) {
    if (shift.hadRecentInput) continue;
    sum += shift.value;
  }
  return round(sum, 4);
}

/** INP 近似：`event` 条目（durationThreshold 40）里最大的 duration。 */
export function inpApproxOf(events: readonly EventLike[]): number | undefined {
  let max: number | undefined;
  for (const event of events) {
    if (max === undefined || event.duration > max) max = event.duration;
  }
  return max === undefined ? undefined : round(max, 1);
}

/** FID：第一条输入从被接收到开始处理之间的延迟（`first-input` 条目最多一条）。 */
export function fidOf(entries: readonly FirstInputLike[]): number | undefined {
  const first = entries[0];
  if (first === undefined) return undefined;
  return round(Math.max(0, first.processingStart - first.startTime), 1);
}

/** TTFB = 导航条目的 `responseStart - startTime`；没有导航条目（被浏览器裁掉/非文档环境）返回 undefined。 */
export function ttfbOf(navigation: NavigationLike | undefined): number | undefined {
  if (navigation === undefined) return undefined;
  const value = navigation.responseStart - navigation.startTime;
  return Number.isFinite(value) ? round(Math.max(0, value), 1) : undefined;
}

/**
 * 把"观察到的条目 + 上下文"变成一条 `details`。
 *
 * 缺测的指标**不写字段**，不写 0：0 意味着"测到了 0"，缺失意味着"浏览器没给/不支持"。
 * 只有 CLS 例外——它天然从 0 起算，没有偏移就是 0。
 *
 * `inpKind` 与 `inpApprox` 成对出现：字段名 + 口径一起写进日志，读的人不用另外查文档
 * 就知道它不是标准 INP（`02-design` §1 的"不冒充标准 INP"）。
 */
export function vitalsDetails(input: VitalsInput): Record<string, unknown> {
  const lcp = lcpOf(input.lcp);
  const inpApprox = inpApproxOf(input.events);
  const fid = fidOf(input.firstInput);
  const ttfb = ttfbOf(input.navigation);
  return {
    ...(lcp !== undefined ? { lcp } : {}),
    cls: clsOf(input.shifts),
    ...(inpApprox !== undefined ? { inpApprox, inpKind: "event-duration-max" } : {}),
    ...(fid !== undefined ? { fid } : {}),
    ...(ttfb !== undefined ? { ttfb } : {}),
    effectiveType: input.context.effectiveType,
    host: input.context.host,
    sw: input.context.sw,
    build: input.context.build,
  };
}
