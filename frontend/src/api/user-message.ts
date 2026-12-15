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
  speaker?: MessageSpeaker;
  at?: number;
};

/** `user_message` 事件里前端真正读的字段。 */
export type UserMessageEventLite = {
  sessionId?: string;
  text: string;
  speaker?: MessageSpeaker;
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

/**
 * 消息作者（Task 0012 · D12b）：每条 user 消息自己的身份。
 *
 * 与 `user_message` 事件同属「一条 user 消息是谁说的」；与 `MessageSpeaker` 放在同一模块，
 * 不新增首屏模块（首屏预算按字节判定）。
 *
 * 与后端 D12a 契约同形。
 */
export type MessageAuthor = { kind: "user" | "guest" | "agent" | "schedule"; id: string; name: string };

/** 定时任务发起（Task T3 · f-97foptuixy5f）：一条 user 消息，但**不是人**说的。 */
export type ScheduleSpeaker = {
  kind: "schedule";
  scheduleId: string;
  /** `schedules.md` 里的事项编号（S1…）：显示名用它，不用易变的标题。 */
  itemId: string;
  title?: string;
};

/**
 * 旧的"这一轮谁发起"字段（Task 0014 · D8′）。
 *
 * 前端消费的五支：`user`（主人本人）、`guest`（访客）、`agent`（另一个 Agent 发起）、
 * `schedule`（定时任务到点唤醒，Task T3）、`batch`（队列合并轮：一批来自多个发起方）。
 * 与后端 `TurnOrigin` 同形（`src/turn-origin.ts`）：speaker 是**完整 origin**，
 * 所以在真实数据里 `batch` 也会跑到这里（`agent-host.ts:2744` 照传）。
 */
export type MessageSpeaker =
  | { kind: "user" }
  | { kind: "guest"; userId: string; username?: string }
  | { kind: "agent"; agentId: string; name?: string; via?: string }
  | ScheduleSpeaker
  | { kind: "batch"; origins: MessageSpeaker[]; roomId?: string; triggerSeq?: number };

/** 当前查看者（主人或当前助手）：只取回落需要的两个字段。 */
export type ViewerIdentity = { id: string; name: string };

/**
 * 这条消息的显示身份。没有可用身份时返回 `undefined`（调用方不画头像/名字，与老行为一致）。
 *
 * 空 `id` / 空 `name` 的 `author` 视为不可用，继续往下回落——宁可用老字段，
 * 也不要在消息头上画一个没有名字的空头像。
 */
export function authorOfMessage(
  author: MessageAuthor | undefined,
  speaker: MessageSpeaker | undefined,
  viewer: ViewerIdentity | undefined,
  /** 只有 user 消息消费 speaker；assistant 的说话人就是当前助手。 */
  isUser: boolean,
): MessageAuthor | undefined {
  if (author?.id && author.name) return author;
  if (speaker?.kind === "agent") return { kind: "agent", id: speaker.agentId, name: speaker.name ?? speaker.agentId };
  if (speaker?.kind === "guest") return { kind: "guest", id: speaker.userId, name: speaker.username ?? speaker.userId };
  if (speaker?.kind === "schedule") return { kind: "schedule", id: speaker.scheduleId, name: `定时任务 ${speaker.itemId}` };
  /*
   * 批量合并轮（`TurnOrigin` 第四型）：一批消息来自多个发起方，**不能**用一个 author 代表——
   * 那是把集合说成一个人。与后端 `message-author.ts:45` 同一口径：batch → undefined，读侧不猜。
   * 旧前端会把它回落成「我」；这是一次**刻意的行为变更**（不是把它当“未知 kind”碰巧挡住的）。
   */
  if (speaker?.kind === "batch") return undefined;
  /*
   * 未识别的 kind：宁可不画名字/头像，也不假装是当前查看者。
   * 旧写法是链式三元的隐含 default——它会把下一种发起者静默画成「我」，即在冒充用户本人；
   * 本仓纪律同源：HTTP origin 标错必须报错，不得静默变成 user（`src/server.ts:940-942`）。
   */
  if (speaker !== undefined && speaker.kind !== "user") return undefined;
  return viewer === undefined ? undefined : { kind: isUser ? "user" : "agent", id: viewer.id, name: viewer.name };
}
