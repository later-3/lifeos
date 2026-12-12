// 房间存储与业务动作（R1 · B1）：四张表的**唯一读写实现**（backend 2.6：业务动作只在共享模块，
// HTTP 是外壳）。路由层不写 SQL。
//
// ## seq 语义（38 §9 AG2）
//
// `seq` 是**房间内服务端单调整数**（从 1 起），不用时间戳 —— 粗时钟会重复/回拨。
// 分配：`BEGIN IMMEDIATE` 事务内 `MAX(seq)+1`（写锁独占，正常无并发冲突）；
// `UNIQUE(room_id, seq)` 是防御纵深 —— 撞索引说明分配被并发绕过，**重试一次**，
// 再撞就抛（连续两次说明有系统性问题，静默重试会把 bug 藏起来）。
//
// ## 变更钩子（B1 不发事件，B2 接到 /api/events）
//
// 与 `session-queue.ts` 的 `setQueueChangeListener` 同一手法：写侧唯一出口 `emit`，
// 监听方注入。理由：一处写入、一处广播 —— 让 append 的各调用点自己发事件必然漏（backend 2.1）。
import { randomUUID } from "node:crypto";
import { listAgents } from "../agents.ts";
import { log } from "../logging.ts";
import { nowIso, num, openGuestDb, text, tx } from "../guest/db.ts";
import { parseMentions, type MentionMember, type MentionResult } from "./mentions.ts";

export type RoomMember = {
  principalType: "user" | "agent";
  principalId: string;
  role: "owner" | "member";
};

export type RoomRecord = {
  id: string;
  title: string;
  ownerUserId: string;
  speakMode: string;
  createdAt: string;
  archivedAt?: string;
  members: RoomMember[];
};

export type RoomMessage = {
  id: string;
  roomId: string;
  seq: number;
  authorType: "user" | "agent";
  authorId: string;
  text: string;
  mentions: MentionResult;
  triggerSeq?: number;
  state: string;
  createdAt: string;
};

/** 房间状态读（B2 前的形状）：running/pending 恒为空数组，B2 填真值。 */
export type RoomState = {
  members: RoomMember[];
  cursors: Array<{ consumerType: "agent" | "user"; consumerId: string; readSeq: number; updatedAt?: string }>;
  running: [];
  pending: [];
};

/**
 * 变更监听（B2 注入）：append 成功后调一次，参数是**写完之后的这条消息**。
 * B1 不注册监听方（不发事件）；抛错不外泄 —— 通知不是事务的一部分。
 */
type MessageListener = (message: RoomMessage) => void;
let onMessage: MessageListener | undefined;

export function setRoomMessageListener(fn: MessageListener | undefined): void {
  onMessage = fn;
}

function emit(message: RoomMessage): void {
  try {
    onMessage?.(message);
  } catch (error) {
    void log.warn("rooms", "emit", "房间消息监听方抛错（不影响消息本身）", {
      details: { message: error instanceof Error ? error.message : String(error) },
    });
  }
}

// ---- 读 ----

const memberRowOf = (row: Record<string, unknown>): RoomMember => ({
  principalType: text(row, "principal_type") === "agent" ? "agent" : "user",
  principalId: String(row.principal_id ?? ""),
  role: text(row, "role") === "owner" ? "owner" : "member",
});

const messageRowOf = (row: Record<string, unknown>): RoomMessage => {
  let mentions: MentionResult = { agents: [], users: [], all: false, unknown: [] };
  const raw = text(row, "mention_json");
  if (raw !== undefined) {
    try {
      const parsed = JSON.parse(raw) as MentionResult;
      if (Array.isArray(parsed.agents) && Array.isArray(parsed.users) && Array.isArray(parsed.unknown)) {
        mentions = parsed;
      }
    } catch {
      // 存量脏数据按"无 mention"处理：读接口不因一行坏 JSON 全体 500（降级 + 不静默由日志层管）。
    }
  }
  const triggerSeq = num(row, "trigger_seq");
  return {
    id: String(row.id ?? ""),
    roomId: String(row.room_id ?? ""),
    seq: num(row, "seq") ?? 0,
    authorType: text(row, "author_type") === "agent" ? "agent" : "user",
    authorId: String(row.author_id ?? ""),
    text: String(row.text ?? ""),
    mentions,
    ...(triggerSeq !== undefined ? { triggerSeq } : {}),
    state: text(row, "state") ?? "logged",
    createdAt: String(row.created_at ?? ""),
  };
};

function readMembers(roomId: string): RoomMember[] {
  return openGuestDb()
    .prepare("SELECT * FROM room_members WHERE room_id = ? ORDER BY joined_at, principal_id")
    .all(roomId)
    .map((row) => memberRowOf(row as Record<string, unknown>));
}

export function readRoom(roomId: string): RoomRecord | undefined {
  const row = openGuestDb().prepare("SELECT * FROM rooms WHERE id = ? AND archived_at IS NULL").get(roomId) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) return undefined;
  const archivedAt = text(row, "archived_at");
  return {
    id: String(row.id),
    title: String(row.title),
    ownerUserId: String(row.owner_user_id),
    speakMode: text(row, "speak_mode") ?? "open",
    createdAt: String(row.created_at),
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    members: readMembers(roomId),
  };
}

export function listRooms(): RoomRecord[] {
  const rows = openGuestDb()
    .prepare("SELECT id FROM rooms WHERE archived_at IS NULL ORDER BY created_at, id")
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => readRoom(String(row.id))).filter((room) => room !== undefined);
}

/**
 * R1 的可见性：只有房主能进（外部成员 R2 再接）。`ownerUserId` 传当前 owner 用户的 id；
 * 授权闸已把非 owner 挡成 403，这里是数据面的兜底（房主 ≠ 当前人）。
 */
export const canSeeRoom = (room: RoomRecord, ownerUserId: string): boolean => room.ownerUserId === ownerUserId;

export function listRoomMessages(roomId: string, options: { before?: number; limit?: number } = {}): RoomMessage[] {
  const limit = options.limit ?? 50;
  const before = options.before;
  const rows = (
    before === undefined
      ? openGuestDb()
          .prepare("SELECT * FROM room_messages WHERE room_id = ? ORDER BY seq DESC LIMIT ?")
          .all(roomId, limit)
      : openGuestDb()
          .prepare("SELECT * FROM room_messages WHERE room_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?")
          .all(roomId, before, limit)
  ) as Array<Record<string, unknown>>;
  return rows.map(messageRowOf).reverse(); // 时间线顺序：seq 升序（旧 → 新）
}

export function readRoomState(roomId: string): RoomState {
  const cursorRows = openGuestDb()
    .prepare("SELECT * FROM room_cursors WHERE room_id = ? ORDER BY consumer_type, consumer_id")
    .all(roomId) as Array<Record<string, unknown>>;
  return {
    members: readMembers(roomId),
    cursors: cursorRows.map((row) => {
      const updatedAt = text(row, "updated_at");
      return {
        consumerType: text(row, "consumer_type") === "agent" ? "agent" : "user",
        consumerId: String(row.consumer_id ?? ""),
        readSeq: num(row, "read_seq") ?? 0,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      };
    }),
    running: [],
    pending: [],
  };
}

// ---- 写 ----

/**
 * 建房（每次调用都是新房间 —— 房间没有自然键，"同名建房"是合法动作）。
 *
 * 同名拒绝（任务书 §2"歧义不进解析层"）：`agentIds` 里任意两个 Agent 显示名相同，
 * 或与房内已有成员显示名（含房主 username）相同 → 报错，**建房前**就挡，
 * 不让 @ 解析层面对"一个名字两个人"。
 */
export async function createRoom(input: {
  title: string;
  agentIds: string[];
  ownerUserId: string;
  ownerUsername: string;
}): Promise<{ ok: true; room: RoomRecord } | { ok: false; code: string; message: string }> {
  const title = input.title.trim();
  if (title === "") return { ok: false, code: "invalid_request", message: "title 不能为空" };

  // Agent 存在性 + 显示名：一次读全量 Agent（R1 房间数小，可接受）。
  const agents = await listAgents();
  const unknownAgent = input.agentIds.find((id) => !agents.some((agent) => agent.id === id));
  if (unknownAgent !== undefined) {
    return { ok: false, code: "invalid_request", message: `agent 不存在：${unknownAgent}` };
  }
  const agentNameOf = (id: string): string => agents.find((agent) => agent.id === id)?.name ?? id;
  const names = [
    { name: input.ownerUsername, why: "房主" },
    ...input.agentIds.map((id) => ({ name: agentNameOf(id), why: `agent ${id}` })),
  ];
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      const a = names[i];
      const b = names[j];
      if (a === undefined || b === undefined) continue;
      if (a.name === b.name && a.name !== "") {
        return {
          ok: false,
          code: "invalid_request",
          message: `成员显示名重复（"${a.name}"：${a.why} 与 ${b.why}）—— @ 解析会歧义，拒绝入房`,
        };
      }
    }
  }

  const id = `room-${randomUUID()}`;
  const at = nowIso();
  const db = openGuestDb();
  tx(db, () => {
    db.prepare("INSERT INTO rooms(id, title, owner_user_id, speak_mode, created_at) VALUES(?, ?, ?, 'open', ?)").run(
      id, title, input.ownerUserId, at,
    );
    const insert = db.prepare(
      "INSERT INTO room_members(room_id, principal_type, principal_id, role, joined_at) VALUES(?, ?, ?, ?, ?)",
    );
    insert.run(id, "user", input.ownerUserId, "owner", at);
    for (const agentId of input.agentIds) insert.run(id, "agent", agentId, "member", at);
  });
  const room = readRoom(id);
  if (room === undefined) throw new Error(`房间刚建就读不到：${id}`);
  return { ok: true, room };
}

/**
 * 追加一条消息（房间入口的**唯一写入点**）：
 * 权限在路由层已过闸 → 这里解析 @ → 事务内分配 seq → 落库 → emit 钩子。
 * **不触发任何模型**：本文件不 import runTurn/dispatch（B2 才接触发）。
 */
export async function appendRoomMessage(input: {
  roomId: string;
  authorType: "user" | "agent";
  authorId: string;
  text: string;
}): Promise<{ ok: true; message: RoomMessage } | { ok: false; code: string; message: string }> {
  const body = input.text.trim();
  if (body === "") return { ok: false, code: "invalid_request", message: "text 不能为空" };
  const db = openGuestDb();
  const room = db.prepare("SELECT id FROM rooms WHERE id = ? AND archived_at IS NULL").get(input.roomId);
  if (room === undefined) return { ok: false, code: "not_found", message: "房间不存在" };

  // @ 解析的成员表：agent 显示名（agent.json.name）+ user 显示名（username）。
  const agents = await listAgents();
  const members: MentionMember[] = readMembers(input.roomId).map((member) => ({
    principalType: member.principalType,
    principalId: member.principalId,
    name:
      member.principalType === "agent"
        ? agents.find((agent) => agent.id === member.principalId)?.name ?? member.principalId
        : String(
            (db.prepare("SELECT username FROM users WHERE id = ?").get(member.principalId) as
              | { username?: unknown }
              | undefined)?.username ?? member.principalId,
          ),
  }));

  const mentions = parseMentions(body, members);
  const attempt = (): RoomMessage =>
    tx(db, () => {
      const maxRow = db.prepare("SELECT MAX(seq) AS max_seq FROM room_messages WHERE room_id = ?").get(input.roomId) as
        | Record<string, unknown>
        | undefined;
      const nextSeq = ((maxRow === undefined ? undefined : num(maxRow, "max_seq")) ?? 0) + 1;
      const id = `rm-${randomUUID()}`;
      const at = nowIso();
      db.prepare(
        "INSERT INTO room_messages(id, room_id, seq, author_type, author_id, text, mention_json, trigger_seq, state, created_at)"
        + " VALUES(?, ?, ?, ?, ?, ?, ?, NULL, 'logged', ?)",
      ).run(id, input.roomId, nextSeq, input.authorType, input.authorId, body, JSON.stringify(mentions), at);
      return {
        id, roomId: input.roomId, seq: nextSeq, authorType: input.authorType, authorId: input.authorId,
        text: body, mentions, state: "logged", createdAt: at,
      };
    });
  let message: RoomMessage;
  try {
    message = attempt();
  } catch (error) {
    // UNIQUE(room_id, seq) 被撞：并发绕过了写锁（不该发生）—— 重试一次（architect 2026-12-12 拍板）。
    if (!(error instanceof Error && /UNIQUE constraint failed/i.test(error.message))) throw error;
    void log.warn("rooms", "appendRoomMessage", "seq 唯一索引冲突，重试一次", {
      details: { roomId: input.roomId },
    });
    message = attempt(); // 再撞就抛出去 —— 连续两次是系统性问题，不是竞态
  }
  emit(message);
  return { ok: true, message };
}
