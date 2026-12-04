/**
 * 失败横幅的「当前态 vs 历史态」判据（Task 0026 · 2026-12-04）。
 *
 * ## 为什么改
 *
 * 旧判据（`App.tsx:5803`）是 `index !== messages.length - 1`：只有"不是最后一条消息"才算历史。
 * 用户实测（2026-12-04）：一轮失败后重发，新一轮已经跑起来（状态条 3/4、有工具调用/思考），
 * 旧失败横幅**依然醒目红色**，直到切走会话再切回才降级。
 *
 * 代码事实：跨标签页重发时，本标签只收到 `turn(running)` 事件置 busy（`App.tsx:3245-3255`），
 * **没有**发送方标签那次乐观追加（`App.tsx:3933`）——"busy=true 但失败块还是末条"的窗口是真实存在的。
 * 用户拍板（2026-12-04）：提示的语义是"那一轮失败了"；只要 Agent 顺着有**新的动作**
 * ——新的工具调用、新的思考、新的流式输出——失败横幅就自然退居历史，
 * 不需要等新一轮结束，更不需要用户手动刷新。
 *
 * ## 判据（三个状态事实的 AND，规范 frontend/code.md 2.40）
 *
 * 失败块是"当前态"，当且仅当：
 * 1. 它**本身就是末条消息**，且是带 `failure` 的 assistant（屏上最新的失败）；
 * 2. `!busy`（回合级：没有一轮在跑。受理即 true——覆盖"新消息还没落进列表"的窗口）；
 * 3. 末条没有 `streaming === true`（消息级：流式输出本身就是"新动作"）。
 *
 * 2 与 3 的同源性（2.40 核查）：两者都是**状态**（回合级 busy / 消息级 streaming），
 * 不存在"意图与状态并列"；语义同向（都回答"是否已有新动作"），来源不同故互为冗余防线——
 * busy 覆盖"受理但消息未落列表"，streaming 覆盖"busy 事件晚到/丢失但消息已在流"。
 * 任一为真即历史化，AND 复合不会恒真。
 *
 * 收紧说明：不采用"最后一条**带 failure**的消息"这种写法——那样"中间失败"
 * （后面有更晚的成功回复、空闲）会被误判成当前态，违背上面的拍板。
 * 收紧为"它本身就是末条消息"后五态全部自洽（见 `test/failure-historical.test.mjs`）。
 *
 * ## 边界
 *
 * - 返回有定义时恒等于 `messages.length - 1`：对空闲且无流式的会话，行为与旧判据一致，
 *   行为变化只发生在 busy / 流式两个窗口（爆炸半径最小）。
 * - `retriedTimes`（新回合清空）/ `failureFixHint`（自带 `!busy`）与历史化天然一致，消费侧不改。
 */

/** 判据输入的消息形状：结构子集，不引视图层类型（`Message` 天然满足）。 */
export type FailureBannerMessage = {
  role: "user" | "assistant";
  failure?: string;
  streaming?: boolean;
};

/**
 * 屏上仍代表"现在"的失败块下标；`undefined` = 所有失败横幅都是历史。
 * 渲染循环**算一次**、逐条消费：`historical = failure !== undefined && index !== activeFailureIndex`。
 */
export function activeFailureIndexOf(
  messages: readonly FailureBannerMessage[],
  busy: boolean,
): number | undefined {
  if (messages.length === 0) return undefined;
  const last = messages[messages.length - 1];
  if (busy) return undefined;                       // 新动作已在跑（受理即算）：历史
  if (last.role !== "assistant") return undefined;  // 末条不是回复（如发送失败残留的 user）：旧失败已是过去式
  if (last.streaming === true) return undefined;    // 末条还在流式：新动作进行中
  if (last.failure === undefined) return undefined; // 末条不是失败块（已有更晚的回复）：旧失败是历史
  return messages.length - 1;
}
