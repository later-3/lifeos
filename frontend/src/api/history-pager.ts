/**
 * 取更早历史的**分页状态机**（Task 0042 · P3-c）。
 *
 * ## 两个现存缺陷，各对应一家参考
 *
 * ### ① 触发只靠 IntersectionObserver → 内容不足一屏时永远取不到更早
 *
 * lobe-chat `ChatList/hooks/useEarlierHistoryTrigger.ts:18-24` 的注释原话：
 * > A long topic's last round often collapses into a single workflow block, leaving a list
 * > shorter than its viewport: it can never scroll, so a scroll-only trigger would leave the
 * > older history unreachable. Wheel, touch pull, and upward navigation keys fire whether or
 * > not the list moves.
 *
 * 我们实测正是这个形态：`01a21597` 折叠态 `scrollHeight 1,421 / clientHeight 844`（只有 577px 可滚），
 * 而 `01a1a583` 那类"整轮折成一张过程条"的会话更极端。所以必须补三类**意图**源。
 *
 * ### ② 到顶没有终止态 → 后端说有更早但取不到时无限重试
 *
 * opencode `packages/app/src/session/timeline/history-machine.ts:40-46`：
 * > `stalled`: the store still has a cursor, but the last page added nothing, so paging stops
 * > instead of looping. It holds the oldest loaded message then; a resync or reload that
 * > replaces the transcript changes it and starts again.
 *
 * 以及它的两个时间常量（`:1-8`）：`HISTORY_LOAD_TIMEOUT_MS = 30_000`、`HISTORY_RETRY_COOLDOWN_MS = 2_000`。
 *
 * ## 状态机
 *
 * ```
 * idle ──intent/scroll──► loading ──success(+内容)──► idle
 *   ▲                       │
 *   │                       ├─success(无内容变化)──► exhausted.stalled（不再请求）
 *   │                       ├─fail/timeout───────► failed（冷却 2s 后才允许重试）
 *   │                       └─no-more───────────► exhausted
 *   └───────────────────────┘
 * ```
 */

/** 到视口顶部多远就算"想往上翻"（px）。与 lobe `EARLIER_HISTORY_TRIGGER_PX = 200` 同值。 */
export const EARLIER_TRIGGER_PX = 200;

/** 一页永远不结算就算失败（与 opencode `HISTORY_LOAD_TIMEOUT_MS` 同值）。 */
export const LOAD_TIMEOUT_MS = 30_000;

/** 失败后多久才允许用户再触发（与 opencode `HISTORY_RETRY_COOLDOWN_MS` 同值）。 */
export const RETRY_COOLDOWN_MS = 2_000;

export type PagerPhase =
  /** 空闲：可以触发。 */
  | { status: "idle" }
  /** 在飞：不重复请求。 */
  | { status: "loading" }
  /** 失败：冷却期内不自动重试，冷却结束后用户的手势可以再试。 */
  | { status: "failed"; at: number }
  /** 还有游标但上一页没让内容变多 → 停（不循环）。 */
  | { status: "exhausted"; stalled: true; oldest: string | undefined }
  /** 真的没有更早了。 */
  | { status: "exhausted"; stalled: false };

export const IDLE: PagerPhase = { status: "idle" };

/** 现在能不能发请求？ */
export function canRequest(phase: PagerPhase, now: number): boolean {
  if (phase.status === "idle") return true;
  if (phase.status === "failed") return now - phase.at >= RETRY_COOLDOWN_MS;
  return false;
}

/**
 * 用户"想往上翻"的意图是否成立。
 *
 * ## 语义（2026-12-02 修正）
 *
 * 想取更早的历史 = **已经在顶部附近**，且（有上滚手势 **或** 已经贴到顶）。
 *
 * ## 原来错在哪（实测证据）
 *
 * 旧实现是 `scrollTop <= 200 || gesture === true` —— **第二个条件是"或"**，
 * 意味着只要检测到上滚手势，**不管滚到哪里**都判定"要取更早"。
 * 而 `onWheel` 每次上滚都会调 `escalateEarlier(true)`，于是：
 *
 * > 往上滚 30 次 → 发出 **13 次**分页请求（实测），每页插入 200 条 ≈ 2–3 万 px。
 *
 * 用户看到的"抽搐"就是这三件事同时发生：
 *   ① 内容在上方不断插入（每次 2–3 万 px）
 *   ② `scrollTop` 跟着补偿（我在 Task 0046 前一步刚修的）
 *   ③ 用户的滚动位置被反复推动
 *
 * 更糟的是：用户明明在**往回翻历史**，最后却被带到 `scrollTop = 327297`
 * （内容高 329481）—— 几乎回到底部。
 *
 * ## 边界（内容不足一屏）
 *
 * `scrollTop` 省略时表示"没有滚动条信息"。此时如果**没有手势**，不算意图
 *（不能因为"不能滚"就去取历史）；有手势则算 —— 那种会话（整轮折成一张过程条）
 * 可能完全不能滚，手势是它唯一的入口。
 */
export function intendsEarlier(input: {
  scrollTop?: number | undefined;
  /** 向上滚轮 / 向上键 / 向下拖。 */
  gesture?: boolean | undefined;
}): boolean {
  if (input.scrollTop === undefined) {
    /* 没有滚动条信息：只有显式手势才算（否则每次渲染都可能触发） */
    return input.gesture === true;
  }
  /*
   * 有滚动条：**必须已经在顶部附近**。
   * 手势只是"允许"条件之一，不能单独成立 ——
   * 否则用户在会话中间随便往上滚一格就会拉一页历史，把视口顶上三万像素。
   */
  return input.scrollTop <= EARLIER_TRIGGER_PX;
}

/** 开始一次请求。 */
export function startRequest(phase: PagerPhase, now: number): PagerPhase {
  if (!canRequest(phase, now)) return phase;
  return { status: "loading" };
}

/**
 * 一页回来了。
 *
 * @param before 请求发出时最旧那条的 id
 * @param after  这一页落地后最旧那条的 id（正文首条的 id）
 * @param hasOlder 服务端说还有没有更早
 */
export function settleRequest(
  phase: PagerPhase,
  input: { before: string | undefined; after: string | undefined; hasOlder: boolean },
): PagerPhase {
  if (phase.status !== "loading") return phase;
  if (!input.hasOlder) return { status: "exhausted", stalled: false };
  /*
   * "最旧那条没变" = 这一页什么都没加（服务端有游标却给不出新内容）。
   * 这时**必须停**，否则滚一下发一次，永远转圈（opencode 的 `exhausted.stalled`）。
   */
  if (input.before !== undefined && input.after === input.before) {
    return { status: "exhausted", stalled: true, oldest: input.after };
  }
  return { status: "idle" };
}

/** 失败 / 超时。 */
export function failRequest(phase: PagerPhase, now: number): PagerPhase {
  if (phase.status !== "loading") return phase;
  return { status: "failed", at: now };
}

/**
 * **还该不该发下一张请求**——`escalateEarlier` 必须在置 loading **之前**问这一句。
 *
 * 为什么需要它（2026-12-01 自检抓到的缺陷）：旧实现先 `startRequest`（置 loading）、
 * 再调 `loadOlder`；而 `loadOlder` 在"没有游标"时**直接 return**（`olderCursorRef.current === undefined`），
 * 一句都不结算 → 哨兵永久停在「正在取更早的消息…」。
 *
 * 实测（`probe-stuck-sentinel.mjs`，40 轮 / hasOlder=false）：滚到顶之后哨兵一直是 loading，
 * 而 base `f3d9b7b` 那一版是"40 行全看到、没有哨兵"。这就是 `frontend/code.md` 2.33 说的
 * 「没有出口的等待」——它永远不报错，只表现为用户在等一个永远不会来的东西。
 *
 * @param hasOlder 服务端还有没有更早的一页（`hasOlderMessages` 的最新值）
 * @param cursor   当前游标（`olderCursorRef.current`）
 */
export function canLoadOlder(input: { hasOlder: boolean; cursor: string | undefined }): boolean {
  return input.hasOlder && input.cursor !== undefined && input.cursor !== "";
}

/** 真的没有更早的了（不再请求，哨兵写成"已经到最早一条了"）。 */
export function exhaustedNow(): PagerPhase {
  return { status: "exhausted", stalled: false };
}

/** 切会话 / 重新加载：状态机整个归零（新会话不继承旧结论）。 */
export function resetPager(): PagerPhase {
  return IDLE;
}

/** 给用户的一句话（每种结局都必须有出口，`specs/code/frontend/code.md` 2.33）。 */
export function pagerText(phase: PagerPhase): string | undefined {
  switch (phase.status) {
    case "loading":
      return "正在取更早的消息…";
    case "failed":
      return "取更早的消息失败了（可以往上再滑一次重试）";
    case "exhausted":
      return phase.stalled ? "这就是全部了" : "已经到最早一条了";
    default:
      return undefined;
  }
}
