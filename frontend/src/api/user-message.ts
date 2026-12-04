/**
 * 接收方对 `user_message` 事件的插入与去重（Task 0030 · 纯函数，供 App 与单测使用）。
 *
 * ## 为什么需要这一层
 *
 * 回执（`lifeos_send(kind:"back")`）与排队下发把一条 **user** 消息写进调度者会话。
 * 此前端对 user 消息只有两个来源：发送方的乐观插入（`sendText`）与轮末 `loadMessages` 重拉——
 * 接收方标签页两个都没有，回执整轮静默（01-background §缺陷链）。
 * 后端现在把 Pi 的 user `message_start` 映射成 `user_message` 事件（`src/stream-events.ts`），
 * 前端收到后**插入**一条 user 消息；发送方自己已经乐观插入过同一条，必须**去重**。
 *
 * ## 去重判据（为什么用"发送时记、事件时消费"）
 *
 * 发送方的乐观插入先于一切事件（POST 受理前就画了）。
 * `selfSent` 在乐观插入时记下（会话作用域，规范 2.12）；本会话的第一条 `user_message`
 * 到达时消费它——一轮恰好一条 user 消息，所以"第一条"就是自己那条。
 * 排队消息（PendingMessage 下发）**不置** `selfSent`（sendText 的队列分支在乐观插入之前 return），
 * 它的 `user_message` 事件正常插入——排队文本在开跑时从气泡变成消息流里的真消息。
 */

/**
 * App `Message` 里本模块真正读写的字段（结构性子集，避免 api → App 的反向依赖）。
 * `B` = 块类型（App 传 `Block`；测试传字面量形状）。
 */
export type UserMessageLite<B = { type: "text"; text: string }> = {
  role: "user" | "assistant";
  text: string;
  blocks: B[];
  streaming?: boolean;
  speaker?: { kind: "user" } | { kind: "agent"; agentId: string; name?: string; via?: string };
  at?: number;
};

/** `user_message` 事件里前端真正读的字段。 */
export type UserMessageEventLite = {
  sessionId?: string;
  text: string;
  speaker?: { kind: "user" } | { kind: "agent"; agentId: string; name?: string; via?: string };
};

/** 发送方记录："我在这个会话乐观插入过一条 user 消息"。 */
export type SelfSent = { sessionId: string };

export type ApplyUserMessageResult<B> = {
  /** 插入/跳过之后的完整列表（跳过时返回原引用，调用方可据此免一次 setState）。 */
  messages: readonly UserMessageLite<B>[];
  /** true = 本次消费掉了 selfSent（调用方必须把它清掉）。 */
  consumedSelfSent: boolean;
};

/**
 * 一条 `user_message` 事件到达当前焦点会话时的列表变更。
 *
 * - `selfSent` 属于本会话 → 跳过插入并消费（发送方已画过同一条）；
 * - 其余情况 → 在末尾插入 `{role:"user", text, speaker}`（无 id：轮末 loadMessages 补，与乐观插入同状态）。
 */
export function applyUserMessageEvent<B>(
  list: readonly UserMessageLite<B>[],
  event: UserMessageEventLite,
  selfSent: SelfSent | undefined,
  sessionId: string,
): ApplyUserMessageResult<B> {
  if (selfSent?.sessionId === sessionId) {
    return { messages: list, consumedSelfSent: true };
  }
  const text = event.text;
  return {
    messages: [...list, {
      role: "user",
      text,
      blocks: (text === "" ? [] : [{ type: "text", text }]) as B[],
      ...(event.speaker !== undefined ? { speaker: event.speaker } : {}),
    }],
    consumedSelfSent: false,
  };
}
