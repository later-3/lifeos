// back 回执地址的解析（Task 0051）。
//
// ## 为什么是这个文件
//
// 用户 2026-12-04 拍板：删自动唤醒，改工具回执——执行者完成后自己调
// `lifeos_send({ session:{kind:"back"} })` 投回派活方。派活那一刻，地址已经写在
// 执行者会话的 `lifeos_turn_origin` 里（`agentId` + `initiatorSessionId`，
// plain custom 立即落盘）；工具从会话事实里解析，模型全程不知道、也不需要知道 id。
//
// 解析必须抽成纯函数（backend 2.7 / architecture 2.5）：
// "回执发给谁"是一个可穷举的判定，不是散在工具 execute 里的条件分支。
import type { TurnOrigin } from "./turn-origin.ts";

/** 解析结果。失败带原因，让调用方能给出**可行动**的报错文案（api 2.3 的同一条纪律）。 */
export type ReceiptRoute =
  | { ok: true; agentId: string; sessionId: string }
  | { ok: false; reason: "no_agent_origin" | "no_initiator_session" };

/**
 * 从一个会话的 origin 流里解析回执地址：**最近一条"派活指令"**（`kind:"agent"` 且非回执）。
 *
 * - 找的是"派活指令"而不是"任意 agent origin"（Task 0057）：back 回执到达也会在
 *   会话里落一条 agent origin（地址对称），但它不是新的派活——回执是路过会话的消息。
 *   多跳编排（arch→coder、coder→reviewer、reviewer back 给 coder）里，
 *   coder 再 back 必须回 arch（总派活方），不能被 reviewer 的回执带偏。
 * - 取最近一条而不是第一条：多次派活/插话之后，回执回到**最近一次派活**的发起方
 *   （"地址随最近一轮走"，与 `lastOriginOf` 同一手法）。
 * - 中间的 user origin 与回执 origin（`receipt: true`）都不打断查找：
 *   调度者插话、子 Agent 回执到达，都不改变"最近一次派活是谁"。
 * - `initiatorSessionId` 缺失/空 → `no_initiator_session`（老数据或登记不完整：宁可报错，不猜）。
 * - 流里没有派活 origin → `no_agent_origin`（这个会话从未被派活过；
 *   老数据的回执轮没有 `receipt` 标记，会按旧语义被当成派活——不猜，不迁移）。
 */
export function receiptRouteOf(origins: readonly TurnOrigin[]): ReceiptRoute {
  for (let i = origins.length - 1; i >= 0; i -= 1) {
    const origin = origins[i];
    if (origin?.kind !== "agent") continue;
    if (origin.receipt === true) continue; // 回执到达 ≠ 派活指令：跳过，继续往前找（Task 0057）
    const sessionId = origin.initiatorSessionId;
    if (sessionId === undefined || sessionId === "") return { ok: false, reason: "no_initiator_session" };
    return { ok: true, agentId: origin.agentId, sessionId };
  }
  return { ok: false, reason: "no_agent_origin" };
}

/** back 报错的可行动文案（工具回执与测试共用一份，改文案两处同步）。 */
export function receiptRouteErrorText(reason: "no_agent_origin" | "no_initiator_session"): string {
  return reason === "no_agent_origin"
    ? "invalid_request: back：这个会话不是被派活的会话（找不到发起方地址）——回执只能发给派活给你的那条会话；要主动派活请用 session.kind='new' 或 'id'"
    : "invalid_request: back：这个会话的派活记录里没有发起方会话地址（老数据）——回执发不出去；请直接用 lifeos_send(agent, session:{kind:\"id\"}) 显式指定";
}
