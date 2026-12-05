// 房间视图的时间线合并（Task 0001 · P1-d，用户拍板 D3/D4）。
//
// ## 合并的是什么
//
// root session 的消息流（用户与 root Agent 的对话）+ room_messages 时间线
// （不 @ 的用户发言、@ 路由行、成员完成/失败系统行）合并成一条按时间排列的视图。
//
// ## 同源去重（核心判据，穷举锁定）
//
// 用户在房间里 @ root 的 owner 时，同一句话**写两处**：
// `POST /rooms/:roomId/messages` 落一条房间消息（route ⑦），`runTurn` 把同一文本
// 发进 root session（route ⑥）——两条落盘链路没有共享 id，只能按
// **规范化文本相等 + 时间差 ≤ 10s** 判同源。命中 → 跳过房间行（session 里那条有
// 完整渲染）；未命中 → 渲染房间行（投递后消息被裁剪/老数据的兜底，**不丢信息**）。
//
// ## 刷新时机（frontend 2.31 的邻接约束）
//
// 本模块是纯函数，调用方（房间视图）在 `loadMessages` 成功后取一次房间消息合并；
// 流式期间不重取（房间事实不随 delta 变化），时间线只在整轮结束时重算一次。
import type { RoomMessage } from "../../../src/room-messages.ts";

/** 会话消息的最小形状（App 的 Message 天然兼容；纯函数不 import App）。 */
export type TimelineMessage = {
  role: "user" | "assistant";
  text: string;
  at?: number;
};

export type RoomLine = {
  kind: "done" | "error" | "chat" | "mention" | "agent";
  /** 房间消息 id（去重账本的键）。 */
  id: string;
  /** 毫秒时间（排序用）；非法时间 = undefined，排最前（不编时间）。 */
  at?: number;
  /** 发言/完成者 id（agentId 或用户 id），显示名由渲染层查。 */
  authorId: string;
  /** 行正文（系统行已带方括号原文；chat 行是原始正文）。 */
  body: string;
  /** @ 路由行才有的落点。 */
  mention?: { agentId: string; sessionId: string; via: "reuse" | "new" };
};

export type MergedItem =
  | { kind: "message"; message: TimelineMessage }
  | { kind: "room-line"; line: RoomLine };

/** 文本规范化：压空白（与 `summarizeRoomText` 同手法）；比较用。 */
function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 时间窗口：同源判定的最大毫秒差（两次独立落盘的时钟差，10s 足够宽）。 */
export const SAME_SOURCE_WINDOW_MS = 10_000;

/**
 * 一条房间 user 消息是否与 session 里某条 user 消息**同源**（同一句话的两处落盘）。
 * 判据：规范化文本相等 且 时间差 ≤ 10s（at 缺失不同源：没法比就是不比，不猜）。
 */
export function isSameSourceUserMessage(roomMsg: RoomMessage, messages: readonly TimelineMessage[]): boolean {
  const roomMs = Date.parse(roomMsg.at);
  if (Number.isNaN(roomMs)) return false;
  const body = normalizeText(roomMsg.body);
  if (body === "") return false;
  return messages.some((message) => {
    if (message.role !== "user") return false;
    if (normalizeText(message.text) !== body) return false;
    if (message.at === undefined) return false;
    return Math.abs(message.at - roomMs) <= SAME_SOURCE_WINDOW_MS;
  });
}

/**
 * 房间消息 → 时间线行（kinds 与 D4 规则一一对应；纯投影，穷举测试锁定）。
 * 时间非法 → at 缺席（渲染层显示“无时间”）；合并层把它沉底（不编时间）。
 */
export function roomLineOf(message: RoomMessage, rootSessionId: string): RoomLine {
  const ms = Date.parse(message.at);
  const at = Number.isNaN(ms) ? undefined : ms;
  if (message.authorKind === "system") {
    // 完成行/失败行按正文开头区分（写入侧 `timelineDoneLine`/`timelineErrorLine` 的固定形状）
    const kind = message.body.startsWith("[") && message.body.includes(" 失败了") ? "error" : "done";
    return { kind, id: message.id, ...(at !== undefined ? { at } : {}), authorId: message.authorId, body: message.body };
  }
  if (message.mention !== undefined && message.mention.sessionId !== rootSessionId) {
    return {
      kind: "mention", id: message.id, ...(at !== undefined ? { at } : {}),
      authorId: message.authorId, body: message.body,
      mention: { agentId: message.mention.agentId, sessionId: message.mention.sessionId, via: message.mention.via },
    };
  }
  if (message.authorKind === "agent") {
    // 类型兼容（当前无写入路径）：按成员发言行渲染，不特判崩溃
    return { kind: "agent", id: message.id, ...(at !== undefined ? { at } : {}), authorId: message.authorId, body: message.body };
  }
  return { kind: "chat", id: message.id, ...(at !== undefined ? { at } : {}), authorId: message.authorId, body: message.body };
}

/**
 * 合并时间线（D4 的唯一实现）。
 *
 * - session 消息原样产出（`kind:"message"`）；
 * - 房间 user 消息且 `mention.sessionId === rootSessionId` 且同源 → **跳过**；
 * - 其余房间消息 → `room-line`，按 `at` 插进 session 消息之间；
 * - 时间非法的行沉到末尾（不编时间：没有时间的事实不冒充发生在中间）；同刻时 session 消息在前、房间行在后（稳定）。
 */
export function mergedTimelineOf(messages: readonly TimelineMessage[], roomMessages: readonly RoomMessage[], rootSessionId: string): MergedItem[] {
  type Slot = { at: number; order: number; item: MergedItem };
  const slots: Slot[] = [];
  messages.forEach((message, index) => {
    const at = message.at ?? Number.MAX_SAFE_INTEGER; // 缺时间的历史消息保持相对顺序、排已知时间之后
    slots.push({ at, order: index, item: { kind: "message", message } });
  });
  roomMessages.forEach((roomMsg, index) => {
    if (
      roomMsg.authorKind === "user"
      && (roomMsg.mention === undefined || roomMsg.mention.sessionId === rootSessionId)
      && isSameSourceUserMessage(roomMsg, messages)
    ) {
      return; // 同源：session 里那条是同一句话，渲染它就够了
    }
    const line = roomLineOf(roomMsg, rootSessionId);
    const at = line.at ?? Number.MAX_SAFE_INTEGER;
    slots.push({ at, order: messages.length + index, item: { kind: "room-line", line } });
  });
  return slots
    .sort((a, b) => (a.at - b.at) || (a.order - b.order))
    .map(({ item }) => item);
}
