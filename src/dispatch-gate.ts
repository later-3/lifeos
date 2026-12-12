// 「要不要排队」判据的纯函数（#66 · 2026-12-07）。
//
// ## 为什么单独成模块
//
// 这是 `dispatchPeerTurn`（`src/agent-tools.ts`）的核心判定，但它依赖两个外部事实
// （会话是否在跑 / 队列是否非空），直接写在工具函数里无法穷举测试 ——
// 而 #66 的缺陷正是"判据少了一半"，属于**纯函数能一次钉死**的那类。
//
// `api.md` 2.7（同一个判定只有一处实现）：`dispatchPeerTurn` 与本模块的测试共用这一处，
// 不在调用点再写一遍 `state === "running"`。
//
// ## 判据（#66 修复后的两个条件）
//
// ```
// 需要排队 = 会话在跑 ∪ 队列非空
// ```
//
// **少写任一条的后果**（都实测过）：
// - 只判"在跑" → abort 后队列非空时新消息**插队**（#66，用户：「感觉你都没排队」）
// - 只判"队列非空" → 空闲且队列空时也入队，永远不起跑（消息躺着不动）
//
// ## 为什么「abort 后队列保留」这条设计不受影响
//
// 那是 `dispatchPendingAfterTurn(ending:"aborted")` 的行为（回合结束时**不自动**发下一条，
// 2026-11-30 用户拍板）。本判据管的是**新消息到来时**要不要排队 —— 两件事互不干扰。
// 唯一的新要求：idle + 队列非空 时入队后**必须下发队首**（否则队首和新的都躺着）。

/** 需要排队吗？ */
export type DispatchGate = "run-now" | "queue-then-start" | "queue";

/**
 * 决定一条新消息该怎么走（纯函数，穷举测试见 `test/dispatch-gate.test.mjs`）。
 *
 * @param state 会话此刻的状态（`peerSnapshot` 的 state）
 * @param queuedItems 队列里已有几条
 *
 * 三种出口：
 * - `run-now`：空闲且队列空 → 直接起跑（最常见，零行为变化）
 * - `queue`：会话在跑 → 入队，等它结束（`dispatchPendingAfterTurn` 会在正常完成时自动发）
 * - `queue-then-start`：**空闲但队列非空**（abort/error 后队列保留）→ 入队**并且**立刻下发队首
 *
 * 第三种是 #66 修复带来的新分支：上一版没有它，于是一条新消息会**越过**已经在队里的消息
 * 直接起跑，用户在界面上看到的顺序与他的发送顺序相反。
 */
export function dispatchGateOf(state: "running" | "idle" | "missing", queuedItems: number): DispatchGate {
  if (state === "missing") return "run-now";   // 由调用方报 session_not_found，这里不判
  if (state === "running") return "queue";
  return queuedItems > 0 ? "queue-then-start" : "run-now";
}
