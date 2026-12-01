/**
 * 渲染窗口的**行级**版本（Task 0042 · P3-a）。
 *
 * ## 为什么换掉消息级的 `visibleStartOf`
 *
 * 旧版（`chat-lazy-load.ts`）的窗口单位是**消息条数**，再从 naive 下标往前取整到"轮起点"。
 * 实测现场（`01a21597`）：312 条消息里**只有 1 条 user**，其余 311 条都是同一轮的回复
 * → `turnStartOf` 塌缩成 `{0, 1}` → `startIndex` 恒 ≤ 1 → 窗口对它**整体失效**，
 * 而 `visibleCount` 却能涨到 1262（用户机器上 6737，`messages` 只有 1237）
 * → 每次渲染都要跑全量分组，主线程冻结 3.5 秒。
 *
 * 这不是参数没调好，是**量纲错了**：单轮 300+ 条回复的会话里，"多少条消息"不能表达"多少屏内容"。
 * 改成**行**（= 一轮）之后，同一个会话是 2 行，窗口才管得住。
 *
 * ## 数值来源（协议 §3.13：不自创数字）
 *
 * 三个常量照抄 pi-desktop `apps/desktop/src/lib/transcript-window.ts:24-30`：
 *
 * ```ts
 * export const TRANSCRIPT_INITIAL_MOUNT = 15;   // 首帧只挂 15 行
 * export const TRANSCRIPT_WINDOW_MIN = 60;      // 稳态上限 60 行
 * export const TRANSCRIPT_WINDOW_STEP = 40;     // 每次到顶 +40
 * ```
 *
 * 抄它的两个理由：① 它解决了同一个问题（它的头注原话："paging older history in kept every row
 * mounted forever, so a long session accumulated React trees, Markdown ASTs, and Shiki token arrays"）；
 * ② 它的 20 条单测（`apps/desktop/test/transcript-window.test.mjs`）可以直接对应过来。
 *
 * 我们没有按自己的消息体量调大：**先按参考值跑**，等有实测数据再说（见 `04-plan.md` 的 P3 出口指标）。
 *
 * ## 两阶段阶梯（这是修 `6737 > 1237` 的关键）
 *
 * pi-desktop `transcript-window.ts:32-36`：
 * > Reaching the top grows the window first and only fetches an older page once the window
 * > covers everything already loaded, which makes upward travel a two-stage escalation:
 * > mount what is loaded, then load more.
 *
 * 我们现在**两个都做**（到顶同时 `+50` 窗口又发取页请求），于是窗口涨得比内容快。
 * 改成互斥分支。
 */

/** 首帧挂载的行数（切会话后的第一次提交）。 */
export const WINDOW_INITIAL = 15;

/** 稳态窗口下限（也是默认预算）。 */
export const WINDOW_MIN = 60;

/** 每次到顶增加的行数。 */
export const WINDOW_STEP = 40;

export type WindowState = {
  /** 当前预算（行）。只在到顶时长。 */
  windowSize: number;
  /** 已加载了多少行（可挂载的上限）。 */
  loadedRows: number;
  /** 是否是切会话后的第一次提交。 */
  initialCommit: boolean;
};

export type WindowSlice = {
  /** 从第几行开始挂载。 */
  startRow: number;
  /** 挂载多少行。 */
  mounted: number;
  /** 上面还有多少**已加载**的行被藏起来了。 */
  hiddenAbove: number;
  /** `hiddenAbove > 0`。 */
  bounded: boolean;
};

/**
 * 算出这一帧要挂载哪一段。
 *
 * `mounted` 同时被三样东西约束（缺一不可）：
 * - 稳态下限 `WINDOW_MIN`（预算再怎么被外部改小也不能低于它）；
 * - 当前预算 `windowSize`；
 * - **已加载行数** `loadedRows`（`clamp`，见 `growWindow` 的注释）。
 */
export function reduceWindow(state: WindowState): WindowSlice {
  const loaded = Math.max(0, state.loadedRows);
  const budget = state.initialCommit ? WINDOW_INITIAL : Math.max(WINDOW_MIN, state.windowSize);
  const mounted = Math.min(loaded, budget);
  const hiddenAbove = loaded - mounted;
  return {
    startRow: hiddenAbove,
    mounted,
    hiddenAbove,
    bounded: hiddenAbove > 0,
  };
}

/**
 * 到顶时长窗口。
 *
 * **必须 clamp 到 `loadedRows`**（pi-desktop `growTranscriptWindow()` 的注释：
 * "Clamped to the loaded history so the budget cannot drift above what exists"）。
 *
 * 不 clamp 的后果是本项目的实测缺陷：预算漂到 6737，而已经有 1237 条 ——
 * 于是"窗口盖住全部已加载"这个条件永远不成立 → **永远不会去取更早的页**，
 * 同时每次渲染都在跑全量。
 */
export function growWindow(windowSize: number, loadedRows: number): number {
  const current = Math.max(WINDOW_MIN, windowSize);
  const loaded = Math.max(0, loadedRows);
  if (current >= loaded) return current;
  return Math.min(loaded, current + WINDOW_STEP);
}

/**
 * 到顶时该做什么：长窗口，还是取页？
 *
 * 这就是 pi-web `ChatWindow.tsx:676-698` 的两分支、pi-desktop 的两阶段阶梯。
 * **互斥**：一次到顶只做一件事。
 */
export function escalateAtTop(state: WindowState): "grow" | "load-older" | "none" {
  const slice = reduceWindow(state);
  if (slice.hiddenAbove > 0) return "grow";        // 还有已加载没挂载的 → 先长窗口
  if (slice.mounted >= state.loadedRows) return "load-older"; // 已全部挂载 → 才取页
  return "none";
}

/** 切会话时窗口归零（新会话不该继承上一个会话的预算）。 */
export function resetWindow(): WindowState {
  return { windowSize: WINDOW_MIN, loadedRows: 0, initialCommit: true };
}

/**
 * 首帧之后把 `initialCommit` 收掉（**必须**，否则 15 行会变成永久上限）。
 *
 * ## 为什么必须有这一步
 *
 * pi-desktop `apps/desktop/src/lib/transcript-window.ts:16-22` 的注释写的是：
 * > Rows mounted in the first commit after a session switch. Deliberately far below the
 * > steady-state cap: the point is a fast first paint, and **the expansion to the full window
 * > lands in the next frame.**
 *
 * `TRANSCRIPT_INITIAL_MOUNT = 15` 是个**只活一帧**的值，配套的是它那边
 * `useTranscriptScroll.ts:614-629` 的 effect（`firstCommitRef.current = false`）。
 * 我们第一版只抄了常量、没抄这一步，于是：
 *
 * - 打开一个 30 轮的会话 → 永远只挂 15 行；
 * - 用户滚到顶时 `escalateAtTop` 用 `initialCommit: false` 算，而**渲染**用 `true`，
 *   两边对不上 → 算出 `hiddenAbove = 0` → 返回 `load-older` 而不是 `grow`
 *   → 那条写 `initialCommit: false` 的分支**永远不执行**（自愈路径也不存在）；
 * - 结果：已加载的 30 行里有 15 行**没有任何办法**被看到（实测 60 轮夹具稳定在 15 行）。
 *
 * 我们把它做成纯函数，好让「首帧 15 → 下一帧 60」这个两阶段可穷举：
 * 输入是当前状态与"这一帧该不该展开"，输出下一个状态（`undefined` = 不动）。
 */
export function expandAfterFirstCommit(state: WindowState): WindowState | undefined {
  if (!state.initialCommit) return undefined;
  return { ...state, initialCommit: false };
}

/** 贴底判定的容差（px）：与 `App.tsx` 的 `followTail` 同一口径（原 chat-lazy-load 的 TAIL_TOLERANCE）。 */
export const TAIL_TOLERANCE = 60;

/** 是否贴底（决定要不要跟随新消息、以及是否把窗口钉在尾部）。 */
export function isScrollAtTail(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  tolerance: number = TAIL_TOLERANCE,
): boolean {
  return scrollTop + clientHeight >= scrollHeight - tolerance;
}
