// 会话详情每条 user 消息的**作者投影**（D12a · Task 0028）：
// 把该轮的 `lifeos_turn_origin`（buildMessages 放在 user 消息上的 `speaker`）投成对外形状
// `author?: { kind: "user" | "guest" | "agent"; id: string; name: string }`。
//
// ## 为什么是投影而不是直接透传 speaker
//
// `TurnOrigin` 上挂着内部字段（`inviteId/turnId/initiatorSessionId/callId/receipt/via`），
// batch 还带整个 `origins` 数组 —— 对外响应不该携带（api 2.5「响应不含凭据/内部物」）。
// author 是**裁剪后的对外形状**；speaker 保留给现有前端，迁移完成后另行清理。
//
// ## 为什么"没有 origin / batch"不带 author
//
// 投影层不猜（说错作者比不说更糟，`turn-origin.ts` 的原判据）：
// - 老会话没记 origin → 不带，前端回落"当前用户"，与今天的行为逐字一致；
// - batch 是"多条消息拼接的一轮、来源是集合"（D9），单 author 会把集合说成一个人。
//
// 名字口径（与房间 displayName 同源，backend 2.7 / 任务书第 3 条）：
// - schedule → `定时任务 ${itemId}`（T1；id = scheduleId，前端按 kind:"schedule" 渲染）；
// - user → human 实体（`ensureOwnerEntity`，Task 0001 载体唯一；`/api/profile` 同一实现）；
// - guest → origin 快照 `username` → `userDisplayNameOf(userId)`（rooms/store 唯一实现）→ `userId`
//   （`originLabel` 同口径 `username ?? userId`，不空手）；
// - agent → origin 快照 `name` → `agentId`（`originLabel` 同口径）。
//
// 参考：
// - Zulip `zerver/models/messages.py:106`（sender_id 是消息的一列）；
// - Open WebUI `backend/open_webui/models/chats.py:438`（有就记、没有就回落、不猜）。

import type { TurnOrigin } from "./turn-origin.ts";

/**
 * 会话详情 user 消息的作者（对外形状；不含 TurnOrigin 的任何内部字段）。
 *
 * `schedule` 是 T1（f-97foptuixy5f）新加的：定时任务的唤醒轮也要有作者，
 * 否则前端 `author` 优先的渲染路径会回落成「我」（设计 v10 的「五个看起来对但一定错」#5）。
 */
export type MessageAuthor = { kind: "user" | "guest" | "agent" | "schedule"; id: string; name: string };

/** 名字来源的注入点：真实现读 profile 与 users 表，测试给受控假件（backend 2.7 纯函数）。 */
export type MessageAuthorDeps = {
  profile: () => Promise<{ id: string; name: string }>;
  guestName: (userId: string) => Promise<string | undefined>;
};

/** withMessageAuthors 的输入最小形状（displayMessagesOf 输出的消息都满足）。 */
type SpeakeredMessage = { role: string; speaker?: TurnOrigin };

/** 非空串才采纳：空串与缺失同罪（与 parseOrigin 的 trim 判空同一口径）。 */
const nonEmpty = (value: string | undefined): string | undefined =>
  value !== undefined && value.trim() !== "" ? value : undefined;

/** 一条 speaker → 一个 author；undefined / batch → undefined（不带，读侧回落，不猜）。 */
export async function authorOf(
  speaker: TurnOrigin | undefined,
  deps: MessageAuthorDeps,
): Promise<MessageAuthor | undefined> {
  if (speaker === undefined) return undefined;
  if (speaker.kind === "user") {
    const profile = await deps.profile();
    return { kind: "user", id: profile.id, name: profile.name };
  }
  if (speaker.kind === "guest") {
    const name = nonEmpty(speaker.username) ?? nonEmpty(await deps.guestName(speaker.userId)) ?? speaker.userId;
    return { kind: "guest", id: speaker.userId, name };
  }
  if (speaker.kind === "agent") {
    return { kind: "agent", id: speaker.agentId, name: nonEmpty(speaker.name) ?? speaker.agentId };
  }
  if (speaker.kind === "schedule") {
    // 定时任务（T1）：id 用 scheduleId（唯一），name 用事项编号（人可读，T3 直接渲染它）。
    return { kind: "schedule", id: speaker.scheduleId, name: `定时任务 ${speaker.itemId}` };
  }
  return undefined; // batch：集合来源，单 author 会说错话 —— 不带
}

/**
 * 给一页消息挂 author（**只挂 user 消息**；assistant/压缩卡/toolResult 不动）。
 *
 * - 返回**新数组**、新对象：不改输入（响应组装前投影，输入可能被别处复用）；
 * - deps.profile 与 deps.guestName **按本次调用 memo**：一页 ≤200 条消息，profile 读一次、
 *   每个 userId 查一次表；没有 kind:"user" 的 speaker 就不读 profile（访客会话首屏零成本）。
 */
export async function withMessageAuthors<T extends SpeakeredMessage>(
  messages: readonly T[],
  deps: MessageAuthorDeps,
): Promise<Array<T & { author?: MessageAuthor }>> {
  const needsProfile = messages.some((m) => m.role === "user" && m.speaker?.kind === "user");
  const profilePromise = needsProfile ? deps.profile() : undefined;
  const guestNames = new Map<string, Promise<string | undefined>>();
  const guestNameOf = (userId: string) => {
    const cached = guestNames.get(userId);
    if (cached !== undefined) return cached;
    const fresh = deps.guestName(userId);
    guestNames.set(userId, fresh);
    return fresh;
  };
  const out: Array<T & { author?: MessageAuthor }> = [];
  for (const message of messages) {
    if (message.role !== "user" || message.speaker === undefined) {
      out.push({ ...message });
      continue;
    }
    const author = await authorOf(message.speaker, {
      profile: () => profilePromise ?? Promise.reject(new Error("profile 不该被请求")),
      guestName: guestNameOf,
    });
    out.push(author !== undefined ? { ...message, author } : { ...message });
  }
  return out;
}
