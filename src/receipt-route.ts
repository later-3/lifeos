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
  | { ok: true; agentId: string; sessionId: string; /** 那条派活 origin 的 callId（R1-126：back 成功后清它对应的未清回执标识）。 */ callId: string }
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
 * - `initiatorSessionId` 缺失/空 **且流里再没有带地址的 agent origin** → `no_initiator_session`
 *   （真·老数据/登记不完整：宁可报错，不猜）。
 * - **无地址的 agent origin 不遮住派活地址**（Task 0031 · P1-3）：HTTP 直投的
 *   `{kind:"agent", via:"http"}` 本来就没有 `initiatorSessionId`（它不是派活，是身份标注）。
 *   旧实现找到它就立刻报 `no_initiator_session`、不再往前找 —— 实测现场
 *   `[派活origin, HTTP agent origin]` → 回执发不出去。所以这两类都只是「继续往前找」，
 *   而不是「结束查找」：派活（有地址）、回执到达（receipt）、身份标注（无地址）三者
 *   只有第一类能回答"回执发给谁"。
 * - 流里没有派活 origin → `no_agent_origin`（这个会话从未被派活过；
 *   老数据的回执轮没有 `receipt` 标记，会按旧语义被当成派活——不猜，不迁移）。
 *
 * `callId`（R1-126）：返回的那条派活 origin 的 callId——**这次 back 实际投递到的去处**的标识键。
 * 清未清回执标识用它，不用本轮 origin 的 callId：后续回合的 origin 可能是 user 或另一条派活
 * （reviewer 三条易错之一；T7b 锁）。老数据无 callId → 返回空串（调用方清不到，与旧行为兼容）。
 */
export function receiptRouteOf(origins: readonly TurnOrigin[]): ReceiptRoute {
  // `no_initiator_session` 只在“找到过 agent origin、但都没有地址”时给出：
  // 它与 `no_agent_origin`（压根没被派活过）是两种病，不可合并（文案也不同）。
  let sawAgentOriginWithoutAddress = false;
  for (let i = origins.length - 1; i >= 0; i -= 1) {
    const origin = origins[i];
    if (origin?.kind !== "agent") continue;
    if (origin.receipt === true) continue; // 回执到达 ≠ 派活指令：跳过，继续往前找（Task 0057）
    const sessionId = origin.initiatorSessionId;
    if (sessionId === undefined || sessionId === "") {
      // 身份标注（HTTP 直投）/ 老数据：没有地址就不可能是派活，继续往前找（Task 0031 · P1-3）
      sawAgentOriginWithoutAddress = true;
      continue;
    }
    return { ok: true, agentId: origin.agentId, sessionId, callId: origin.callId ?? "" };
  }
  return sawAgentOriginWithoutAddress
    ? { ok: false, reason: "no_initiator_session" }
    : { ok: false, reason: "no_agent_origin" };
}

/** back 报错的可行动文案（工具回执与测试共用一份，改文案两处同步）。 */
export function receiptRouteErrorText(reason: "no_agent_origin" | "no_initiator_session"): string {
  return reason === "no_agent_origin"
    ? "invalid_request: back：这个会话不是被派活的会话（找不到发起方地址）——回执只能发给派活给你的那条会话；要主动派活请用 session.kind='new' 或 'id'"
    : "invalid_request: back：这个会话的派活记录里没有发起方会话地址（老数据）——回执发不出去；请直接用 lifeos_send(agent, session:{kind:\"id\"}) 显式指定";
}

/**
 * 这一轮（`origin` = 会话分支里**最后一条** origin）是不是"别人派活给我"——
 * 即：这一轮 back 算不算**交付**。
 *
 * ## 为什么必须有它（reviewer 第三轮 P1）
 *
 * 上一轮的判据是 `child.childSessionId === ctx.sessionId`。两者**在真实链路里恒等**：
 * `childSessionId` 是派发时写进账本的"子 Agent 干活的那条会话"（`agent-tools.ts:1246`），
 * 而 `ctx.sessionId` 是子 Agent 调 back 时所在的会话 —— 同一个值。
 * 于是校验永不触发，arch 对汇合通知的一句确认语照样被核销成交付（reviewer 3 跳实测）。
 *
 * ## 判据：看**本轮 origin 的形状**（三种形态各有可辨字段）
 *
 * | 本轮 origin | 谁发起的 | back 算交付吗 |
 * |---|---|---|
 * | `{kind:"agent", agentId, initiatorSessionId, callId}`（**无 receipt**） | 别人**派活给我** | **算** |
 * | `{kind:"agent", agentId, via:"lifeos_delegate"}`（**无 callId**） | **汇合通知** | 不算 |
 * | `{..., callId, receipt:true}` | 收到**别人的回执** | 不算（我在答复） |
 * | `{kind:"user"}` | 用户 | 不算 |
 *
 * 关键：必须读**最后一条** origin（= 本轮），不能往后扫。
 * 上一轮 `delegateAnchorOf` 是往后扫的，于是在"汇合通知"那一轮会跳过本轮、
 * 找到更早的派活 origin，把确认语当成交付 —— 这是同一件事的两个视角，
 * 而"本轮是谁发起的"只有最后一条 origin 能回答（`lastOriginOf` 的语义）。
 *
 * `callId` 的存在说明"这条 origin 由 delegate 派发写入"；`receipt` 的存在说明
 * "这条 origin 由回执投递写入"（`agent-tools.ts:325`，Task 0057）。
 * 两者都是**已有标记**，不需要发明新字段（api 2.13 的正向用法）。
 */
export function isDeliveryTurnOf(origin: TurnOrigin | undefined): boolean {
  if (origin === undefined || origin.kind !== "agent") return false;
  if (origin.receipt === true) return false;                 // ③ 收到别人的回执：我在答复，不是交付
  if (origin.callId === undefined || origin.callId === "") return false;  // ② 汇合通知 / HTTP 身份：没有派活锚点
  return true;                                               // ① 派活给我
}

/**
 * delegate child 的**核销锚点**：从 origin 流里取`(parentAgentId, parentSessionId, callId)`。
 *
 * 与 `receiptRouteOf` 同一套判据（同类事实不用两套规则，reviewer P1-3 的 delegate 同根因）：
 * - 跳过 user / 回执到达（`receipt:true`）；
 * - **跳过没有 `callId` 的 agent origin**：HTTP 直投的身份标注（`{kind:"agent", via:"http"}`）
 *   没有 callId，它不是 delegate 派发；旧实现取到它就当作"非 delegate 形态"返回 undefined，
 *   于是真正的 delegate 回执核销不了 → call 永远 open。
 * - 取最近一条**同时有 callId 与 initiatorSessionId** 的 agent origin。
 *
 * 缺任何一项 → `undefined`（普通 send 的 back，调用方走原投递路径，零行为变化）。
 */
export function delegateAnchorOf(
  origins: readonly TurnOrigin[],
): { parentAgentId: string; parentSessionId: string; callId: string } | undefined {
  for (let i = origins.length - 1; i >= 0; i -= 1) {
    const origin = origins[i];
    if (origin?.kind !== "agent") continue;
    if (origin.receipt === true) continue;
    const callId = origin.callId;
    const sessionId = origin.initiatorSessionId;
    if (callId === undefined || callId === "") continue;   // 无 callId 的不是 delegate 派发
    if (sessionId === undefined || sessionId === "") continue;
    return { parentAgentId: origin.agentId, parentSessionId: sessionId, callId };
  }
  return undefined;
}
