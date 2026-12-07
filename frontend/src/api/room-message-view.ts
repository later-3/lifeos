// 房间消息 → MessageView 输入的投影（Task 0002 返工，用户 2026-12-06）。
//
// 用户原话：「为什么不沿用现在的对话风格、复用组件？」——**呈现层完全复用 MessageView**
// （气泡对齐、md 渲染、头像·名字·时间头部、过程折叠全套），本模块只做数据层转换：
// RoomMessage → 发言（speech，进 MessageView）或系统事实行（system，居中小字条）。
//
// 判定（2026-12-06 返工：呈现复用 MessageView，旧 RoomTimelineLine/roomLineOf 已删，形状换掉）：
// - authorKind "user" → speech role=user（渲染 align end，右侧气泡）；
// - authorKind "agent" → speech role=assistant（渲染 align start，左侧卡片）；
// - authorKind "system" → system（完成/回执/delegate 派发/汇合——发生过什么的事实）。
// - blocks 带了就用（过程折叠的数据源）；没带 → body 转单个 text 块（老数据零影响）。
//
// 纯函数 + 穷举测试（test/room-message-view.test.mjs）。
import type { RoomMessage, RoomMessageBlock } from "../../../src/room-messages.ts";

export type RoomSpeechView = {
  kind: "speech";
  /** 房间消息 id（key 与去重的锚）。 */
  id: string;
  /** user → 右侧气泡；agent → 左侧 assistant 卡片。 */
  role: "user" | "assistant";
  /** MessageView 的 blocks（`Message.tsx` Block 的安全子集）。 */
  blocks: RoomMessageBlock[];
  /** 毫秒时间；非法时间 = undefined（头部不显时间，不编）。 */
  at?: number;
  /** 发言者（agentId 或用户 id）；头像/名字由渲染层按它解析。 */
  authorId: string;
  /** @ 路由行的落点成员（头部标注「你 @X」用）。 */
  mentionAgentId?: string;
};

export type RoomSystemView = { kind: "system"; id: string; body: string; at?: number };

export type RoomMessageView = RoomSpeechView | RoomSystemView;

export function roomMessageViewOf(msg: RoomMessage): RoomMessageView {
  const ms = Date.parse(msg.at);
  const at = Number.isNaN(ms) ? undefined : ms;
  if (msg.authorKind === "system") {
    return { kind: "system", id: msg.id, body: msg.body, ...(at !== undefined ? { at } : {}) };
  }
  return {
    kind: "speech",
    id: msg.id,
    role: msg.authorKind === "agent" ? "assistant" : "user",
    blocks: msg.blocks !== undefined && msg.blocks.length > 0 ? msg.blocks : [{ type: "text", text: msg.body }],
    ...(at !== undefined ? { at } : {}),
    authorId: msg.authorId,
    ...(msg.mention !== undefined ? { mentionAgentId: msg.mention.agentId } : {}),
  };
}

/**
 * 过程折叠输入（MessageView 的 `process` props）。与 App 主链路的 `statsOf` 同一语义：
 * 只有"有过程"（≥1 工具或 ≥1 思考）才返回——纯聊天不折（`hasProcess` 同判据）；
 * textIndexes = **最后一个** text 块（"只看最终回复"）。
 */
export function roomProcessOf(blocks: readonly RoomMessageBlock[]): {
  stats: { tools: number; thinking: number };
  textIndexes: number[];
} | undefined {
  let tools = 0;
  let thinking = 0;
  blocks.forEach((block, index) => {
    if (block.type === "toolCall") tools += 1;
    if (block.type === "thinking") thinking += 1;
    void index;
  });
  if (tools === 0 && thinking === 0) return undefined;
  let lastText = -1;
  blocks.forEach((block, index) => {
    if (block.type === "text" && block.text.trim() !== "") lastText = index;
  });
  return { stats: { tools, thinking }, textIndexes: lastText >= 0 ? [lastText] : [] };
}
