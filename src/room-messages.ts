// 房间消息（Room messages）：房间里"人说的话"（Task 0034 · P7-c）。
//
// ## 与 session 的分工（这是本模块最重要的一条边界）
//
// ```
// 用户在房间 @X 发一条
//   ├─ 写一条房间消息（authorKind=user, mention={agentId, sessionId, via}）
//   └─ 投递到 X 的会话（由路由层做）
//
// X 回复
//   └─ 只在**它自己的会话**里（不进房间消息）
// ```
//
// **Agent 的回复正文不写进这里**（同一内容存两处 → 必然出现"会话里改了、房间还是旧的"）。
// 但 Task 0056 给这里加了一类**系统行**（authorKind="system"）：回合终态的完成/失败事实
// （"[coder 完成了 task NNNN：摘要]"）—— 它不是回复正文的副本，是**发生过什么**的事实记录
// （对齐 ds-bot 时间线的 done/notice 行，groups.js:117-133）；房间视图（P7-d）合并会话正文的
// 分工不变，系统行只是时间线上的事件点。
// 所以 `08-房间模型.md` §1 那句「room 不产生任何消息」需要打一个补丁并标注：
// 它说的是**对话**都在 session 里；而 R6「不 @ 只说话」这条场景本身需要一个地方存，
// 且它不属于任何会话 —— 那一条落在这里。回合终态行同样落在这里（0056）。
//
// ## 为什么 jsonl 而不是塞进 room.json
//
// `room.json` 是**每次成员变更都整份读写**的（`persistRoom`）。把持续增长的消息放进去，
// 成员操作会随消息数越来越慢。这里只追加，与 `log.md` 同一手法。
//
// ## 为什么这里**不需要**串行（上一版这段注释是错的，reviewer 0005 · P7-c 的 P1-3）
//
// 上一版写的是"同 P7-a 的 `serializeRoom`，共用一个 chain 才安全"，但：
// ① `grep serializeRoom src/room-messages.ts` = 0 命中 —— 那段承诺**从未兑现**；
// ② 更要紧的是，**它声称要防的风险在这里不存在**：
//    - `room.json` 走 `writeTextAtomic`（整份写临时文件再 rename 到 `room.json`）；
//    - `messages.jsonl` 走 `appendFile`（O_APPEND 单行追加）；
//    - 两者是**不同文件**，本来就不会互相覆盖。
//    `serializeRoom` 保护的是"`room.json` 的 read-modify-write"，而本文件不读改写 `room.json`。
//
// 所以这里保持"只有 appendFile"，把注释改成事实。**要加串行时先问"要防哪个竞态"**：
// 本项目实测过的竞态只有三类（读改写丢更新、固定 tmp 名互抢、同 key 覆盖），
// 本文件三类都不占。
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";
import { isSafeSegment } from "./room.ts";

/**
 * 房间消息的过程块（Task 0002 返工：Agent 发言要能"过程折叠只看最终回复"）。
 *
 * 这是前端 `Message.tsx` Block 的**安全子集**（text/thinking/toolCall 三种、全量给不 deferred）：
 * - 真实写入路径（当前只有 seed 直写文件）不填时整个字段缺席，老数据零影响；
 * - 形状校验从严：多一个未知 type 整行判坏（与 mention 同一手法）。
 */
export type RoomMessageBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "toolCall"; name: string; arguments?: unknown; result?: string; durationMs?: number };

/** 一条房间消息。 */
export type RoomMessage = {
  id: string;
  at: string;
  /** `user` = 人说的；`agent` = @ 路由的那条（与会话正文同源）；`system` = 回合终态事实行（Task 0056，非内容副本）。 */
  authorKind: "user" | "agent" | "system";
  authorId: string;
  body: string;
  /**
   * 发言的过程块（Task 0002 返工）：只有 `authorKind: "agent"` 的发言可能带。
   * 带了 → 前端投影成 MessageView 的 blocks（过程折叠、md 渲染全套复用）；
   * 不带 → 投影为单个 text 块（body）。
   */
  blocks?: RoomMessageBlock[];
  /**
   * 这条消息 @ 了谁、落到了哪条会话。**不 @ 时整个字段缺席**（不是 `null`）。
   *
   * 用"缺席"而不是 `null`：与 `ToolCallBlock.running` / `deferred` 同一手法 —— 字段存在即事实。
   */
  mention?: {
    agentId: string;
    sessionId: string;
    /** `reuse` = 复用了已有会话；`new` = 这次新建的。 */
    via: "reuse" | "new";
  };
};

export type RoomMessageErrorCode = "room_not_found" | "invalid_request";
export type RoomMessageError = { ok: false; code: RoomMessageErrorCode; message: string };

/** 摘要行截断宽度：先压空白再截断（一字一字符，中英文同判）。 */
export const SUMMARY_MAX_CHARS = 60;

/**
 * 房间摘要正文压成单行：换行/连续空白 → 单空格；超宽截断加省略号。
 *
 * 唯一实现（Task 0056 从 assembly-rooms 抽出，api 2.7）：装配层的"最近一条房间消息"摘要行
 * 与回合终态时间线行的摘要共用同一函数 —— 同一个"摘要"不能有两套宽度/压空白规则。
 */
export function summarizeRoomText(body: string): string {
  const oneLine = body.replace(/\s+/g, " ").trim();
  return oneLine.length > SUMMARY_MAX_CHARS ? `${oneLine.slice(0, SUMMARY_MAX_CHARS)}…` : oneLine;
}

const MESSAGE_ID_CHARS = 10;
const ZBASE32 = "ybndrfg8ejkmcpqxot1uwisza345h769";

/** 消息 id：不透明随机串（与 `newRoomId()` 同一手法，不把内容编码进 id）。 */
export function newMessageId(): string {
  const bytes = randomBytes(MESSAGE_ID_CHARS);
  let out = "m-";
  for (const byte of bytes) out += ZBASE32[byte % ZBASE32.length];
  return out;
}

const roomDirOf = (projectId: string, roomId: string): string =>
  join(resolveHome(), "projects", projectId, "rooms", roomId);
const messagesFileOf = (projectId: string, roomId: string): string =>
  join(roomDirOf(projectId, roomId), "messages.jsonl");

/**
 * 追加一条房间消息。
 *
 * 调用方（路由层）负责：房间存在性、mention 是否成员、投递到会话。
 * 这里只做**存储**与**形状校验** —— 一个模块一件事（backend 2.6 的反面：不要把业务判定塞进存储层）。
 */
export async function appendRoomMessage(input: {
  projectId: string;
  roomId: string;
  authorKind: RoomMessage["authorKind"];
  authorId: string;
  body: string;
  blocks?: RoomMessageBlock[];
  mention?: RoomMessage["mention"];
}): Promise<{ ok: true; message: RoomMessage } | RoomMessageError> {
  const projectId = input.projectId.trim();
  const roomId = input.roomId.trim();
  // 与 `room.ts` 同一个白名单：这两个参数都来自模型/用户，直接拼路径就能读到别的 project
  if (!isSafeSegment(projectId)) return { ok: false, code: "invalid_request", message: `projectId "${projectId}" 不是合法的 id` };
  if (!isSafeSegment(roomId)) return { ok: false, code: "invalid_request", message: `roomId "${roomId}" 不是合法的 id` };
  const body = input.body.trim();
  if (body === "") return { ok: false, code: "invalid_request", message: "消息正文不能为空" };
  const authorId = input.authorId.trim();
  if (authorId === "") return { ok: false, code: "invalid_request", message: "消息作者不能为空" };

  const message: RoomMessage = {
    id: newMessageId(),
    at: new Date().toISOString(),
    authorKind: input.authorKind,
    authorId,
    body,
    ...(input.blocks !== undefined && input.blocks.length > 0 ? { blocks: input.blocks } : {}),
    ...(input.mention !== undefined ? { mention: input.mention } : {}),
  };

  const dir = roomDirOf(projectId, roomId);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await appendFile(messagesFileOf(projectId, roomId), `${JSON.stringify(message)}\n`, { mode: 0o600 });
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    void log.error("room", "appendRoomMessage", "房间消息写入失败", { details: { projectId, roomId, message: detail } });
    return { ok: false, code: "room_not_found", message: `房间 "${roomId}" 的消息写不进去：${detail}` };
  }
  return { ok: true, message };
}

/**
 * 读房间消息（按写入顺序 = 时间顺序）。
 *
 * 坏行**跳过而不报错**：一行写坏了不该让整个房间打不开。
 * 这与 `readRoom`（坏就整份 undefined）不同，因为这里的单位是"一条"，坏一条丢一条是正确粒度。
 */
export async function readRoomMessages(input: {
  projectId: string;
  roomId: string;
  limit?: number;
}): Promise<RoomMessage[]> {
  return (await readRoomMessagesChecked(input)).messages;
}

/** 带失败信息的读取结果：`failed` 非 undefined = 文件在但读不到（Task 0052 · P2-4）。 */
export type RoomMessagesRead = {
  messages: RoomMessage[];
  /** 读取失败原因（IO 错误）。ENOENT（还没有消息文件）**不算失败**，是正常空。 */
  failed?: string;
};

/**
 * 可检版读取：区分「没有消息」（ENOENT → 正常空）与「读了但失败」（其他 IO 错 → failed）。
 *
 * 为什么要有它（backend 2.9 · Task 0052 P2-4）：`readRoomMessages` 把两种结局都折叠成
 * `[]`，调用方无法区分“房间还没有消息”与“消息文件读不了”——后者静默表现为
 * “房间里什么都没说过”，事后无从排查。注入链（assembly-rooms）用它把失败升为
 * 可见的 degraded 标注；其余调用方继续用薄壳版不受影响（同一件事一处实现，api 2.7）。
 */
export async function readRoomMessagesChecked(input: {
  projectId: string;
  roomId: string;
  limit?: number;
}): Promise<RoomMessagesRead> {
  const projectId = input.projectId.trim();
  const roomId = input.roomId.trim();
  if (!isSafeSegment(projectId) || !isSafeSegment(roomId)) return { messages: [] };

  let text: string;
  try {
    text = await readFile(messagesFileOf(projectId, roomId), "utf8");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { messages: [] };
    return { messages: [], failed: error instanceof Error ? error.message : String(error) };
  }

  const out: RoomMessage[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const parsed = parseMessage(line);
    if (parsed !== undefined) out.push(parsed);
  }
  // `limit` 取**最后** N 条（最近的消息），与聊天的直觉一致
  if (input.limit !== undefined && input.limit > 0 && out.length > input.limit) return { messages: out.slice(-input.limit) };
  return { messages: out };
}

/** 解析一行；形状不对返回 undefined（跳过）。 */
function parseMessage(line: string): RoomMessage | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== "string" || item.id === "") return undefined;
  if (typeof item.at !== "string" || item.at === "") return undefined;
  if (item.authorKind !== "user" && item.authorKind !== "agent" && item.authorKind !== "system") return undefined;
  if (typeof item.authorId !== "string" || item.authorId === "") return undefined;
  if (typeof item.body !== "string") return undefined;

  let blocks: RoomMessageBlock[] | undefined;
  if (item.blocks !== undefined) {
    if (!Array.isArray(item.blocks)) return undefined;
    blocks = [];
    for (const rawBlock of item.blocks) {
      const parsedBlock = parseBlock(rawBlock);
      if (parsedBlock === undefined) return undefined;
      blocks.push(parsedBlock);
    }
    if (blocks.length === 0) blocks = undefined;
  }

  let mention: RoomMessage["mention"];
  if (item.mention !== undefined) {
    const rawMention = item.mention as Record<string, unknown> | null;
    if (typeof rawMention !== "object" || rawMention === null) return undefined;
    const { agentId, sessionId, via } = rawMention;
    if (typeof agentId !== "string" || agentId === "") return undefined;
    if (typeof sessionId !== "string" || sessionId === "") return undefined;
    if (via !== "reuse" && via !== "new") return undefined;
    mention = { agentId, sessionId, via };
  }

  return {
    id: item.id,
    at: item.at,
    authorKind: item.authorKind,
    authorId: item.authorId,
    body: item.body,
    ...(blocks !== undefined ? { blocks } : {}),
    ...(mention !== undefined ? { mention } : {}),
  };
}

/** 解析一个过程块；形状不对返回 undefined（整行判坏，从严）。 */
function parseBlock(raw: unknown): RoomMessageBlock | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const item = raw as Record<string, unknown>;
  if (item.type === "text") {
    if (typeof item.text !== "string" || item.text === "") return undefined;
    return { type: "text", text: item.text };
  }
  if (item.type === "thinking") {
    if (typeof item.text !== "string" || item.text === "") return undefined;
    return { type: "thinking", text: item.text };
  }
  if (item.type === "toolCall") {
    if (typeof item.name !== "string" || item.name === "") return undefined;
    return {
      type: "toolCall",
      name: item.name,
      ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
      ...(typeof item.result === "string" ? { result: item.result } : {}),
      ...(typeof item.durationMs === "number" && Number.isFinite(item.durationMs) ? { durationMs: item.durationMs } : {}),
    };
  }
  return undefined;
}
