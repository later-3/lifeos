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
import { listAgents, readAgent } from "../agents.ts";
import { resolveHome } from "../home.ts";
import { log } from "../logging.ts";
import { nowIso, num, openGuestDb, text, tx } from "../guest/db.ts";
import { parseMentions, type MentionMember, type MentionResult } from "./mentions.ts";
import { sessionViewsOf } from "../session-views.ts";

export type RoomMember = {
  principalType: "user" | "agent";
  principalId: string;
  role: "owner" | "member";
  /** 加入时间（0017 成员面板）：DB 列本就有（guest/db.ts），readMembers 的排序就在用它 —— 这里只是把既有事实暴露给前端。 */
  joinedAt: string;
};

export type RoomRecord = {
  id: string;
  title: string;
  ownerUserId: string;
  speakMode: string;
  /** 房间绑定的项目（R3-P2 · Task 0050）：DM 的 cwd 取自它；空串 = 未绑定（由迁移回填）。 */
  projectId: string;
  /** 房间的小组归属（0006c1）：非空 = 属于该小组（`grp-…`）；NULL = 普通房间（省略键，不给默认值）。 */
  groupId?: string;
  createdAt: string;
  archivedAt?: string;
  members: RoomMember[];
};

/**
 * 消息来源标签（0039）：纯展示用，**永不参与授权**（铁律，01-background）。
 * `kind:"api"` = 经 Bearer 认证送来；`client` = 客户端自报（X-LifeOS-Client，清洗后）。
 * NULL（字段省略）= 界面通道（cookie 会话 / 回环主人 / agent 投影）。
 */
export type RoomMessageVia = { kind: "api"; client?: string };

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
  /** 经 API 送来时才有；缺省（不落键）= 界面通道。 */
  via?: RoomMessageVia;
};

/** 房间状态读：members + cursors + running/pending（B2 起真读 room_turns）。 */
export type RoomState = {
  members: RoomMember[];
  cursors: Array<{ consumerType: "agent" | "user"; consumerId: string; readSeq: number; updatedAt?: string }>;
  running: Array<{ agentId: string; triggerSeq: number; startedAt?: string }>;
  pending: Array<{ agentId: string; triggerSeq: number }>;
};

/** 房间回合（room_turns 一行）：队列与串行语义的唯一载体（02-design 抽象定义）。 */
export type RoomTurn = {
  id: string;
  roomId: string;
  agentId: string;
  triggerSeq: number;
  state: "queued" | "running" | "done" | "error" | "skipped";
  /** 跑完要唤醒的触发者（D1：agent 触发才填）；缺省 = 不通知。 */
  notifyAgentId?: string;
  /** 该 Agent 在本房间的 agent_session（首跑回填，D3）。 */
  sessionId?: string;
  createdAt: string;
  updatedAt?: string;
  finishedAt?: string;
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
  joinedAt: String(row.joined_at ?? ""),
});

const messageRowOf = (row: Record<string, unknown>): RoomMessage => {
  let mentions: MentionResult = { agents: [], users: [], all: false, unknown: [] };
  const rawMention = text(row, "mention_json");
  if (rawMention !== undefined) {
    try {
      const parsed = JSON.parse(rawMention) as MentionResult;
      if (Array.isArray(parsed.agents) && Array.isArray(parsed.users) && Array.isArray(parsed.unknown)) {
        mentions = parsed;
      }
    } catch {
      // 存量脏数据按"无 mention"处理：读接口不因一行坏 JSON 全体 500（降级 + 不静默由日志层管）。
    }
  }
  // via_json（0039）：坏 JSON / 非 api kind / client 非 string → 整体或部分降级省略（同 mention_json 手法：
  // 读接口不因一行脏数据全体 500）。铁律：这里是纯数据管道，解析结果不进任何判定。
  let via: RoomMessageVia | undefined;
  const rawVia = text(row, "via_json");
  if (rawVia !== undefined) {
    try {
      const parsed = JSON.parse(rawVia) as { kind?: unknown; client?: unknown };
      if (parsed !== null && typeof parsed === "object" && parsed.kind === "api") {
        const client = typeof parsed.client === "string" && parsed.client !== "" ? parsed.client : undefined;
        via = { kind: "api", ...(client !== undefined ? { client } : {}) };
      }
    } catch {
      // 同 mention_json：脏行降级为无 via。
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
    ...(via !== undefined ? { via } : {}),
  };
};

export function readMembers(roomId: string): RoomMember[] {
  return openGuestDb()
    .prepare("SELECT * FROM room_members WHERE room_id = ? ORDER BY joined_at, principal_id")
    .all(roomId)
    .map((row) => memberRowOf(row as Record<string, unknown>));
}

/**
 * user 行 → 显示名的**判定核心**（username 空 / 行缺失 → undefined；owner → profile 名优先，
 * 名空回落 username）。userDisplayNameOf（单查）与 memberDisplayNamesOf（批查）共用 ——
 * api 2.7：同一件事只有一处实现。
 */
function userDisplayNameOfRow(
  row: { kind?: unknown; username?: unknown } | undefined,
  ownerProfileName: string | undefined,
): string | undefined {
  const username = typeof row?.username === "string" && row.username !== "" ? row.username : undefined;
  if (row === undefined || username === undefined) return undefined;
  if (row.kind === "owner") return ownerProfileName ?? username;
  return username;
}

/**
 * user 成员的显示名（R1·B5）：owner → profile 的 name（界面显示的就是它，@ 也必须认它 ——
 * F2 实测 `@Xu Later` 落 unknown，因为这里原来只认 username，而 owner 的 username 固定 "owner"）；
 * 其余（外部/访客）→ username。profile 读不到或名字为空 → 回落 username（不空手）；
 * 读不到 user 行 → undefined（调用方回落 principalId）。
 * 唯一实现：@ 解析（appendRoomMessage）、注入署名（composeBatch）、GET /api/rooms/:id 下发、
 * createRoom 同名拒绝全部经这里 —— backend 2.7 / api 2.7：同一件事只有一处实现。
 * D12a（Task 0028）：另供 `src/message-author.ts` 作 guest 作者名的表兜底（origin 快照缺 username 时）。
 */
export async function userDisplayNameOf(userId: string): Promise<string | undefined> {
  const row = openGuestDb().prepare("SELECT kind, username FROM users WHERE id = ?").get(userId) as
    | { kind?: unknown; username?: unknown }
    | undefined;
  let ownerProfileName: string | undefined;
  if (row?.kind === "owner") {
    // 0001（P0-D）：owner 显示名读 **human 实体**（载体唯一）——不再读 user.json 档案。
    // readAgent 已在本文件导入（只读，无 ensure 副作用）；读不到 → 回落 username（不空手）。
    const entity = await readAgent(userId).catch(() => undefined);
    const name = entity?.name?.trim();
    ownerProfileName = name !== undefined && name !== "" ? name : undefined;
  }
  return userDisplayNameOfRow(row, ownerProfileName);
}

/**
 * 成员显示名的**批查核心**（#110a）：判定与 userDisplayNameOfRow 同一处，但 agent 清单一次、
 * user 行一条 IN 查询、profile 至多读一次 —— 供跨房列表聚合用（SQL 条数不随房数/成员数增长）。
 * GET /api/rooms 列表聚合与 memberDisplayNames 共用这一个实现。
 */
async function memberDisplayNamesOf(members: RoomMember[]): Promise<Map<string, string>> {
  const agents = await listAgents();
  const map = new Map<string, string>();
  const userIds = [...new Set(members.filter((member) => member.principalType === "user").map((member) => member.principalId))];
  const userRows = new Map<string, { kind?: unknown; username?: unknown }>();
  if (userIds.length > 0) {
    for (const row of openGuestDb()
      .prepare(`SELECT id, kind, username FROM users WHERE id IN (${userIds.map(() => "?").join(", ")})`)
      .all(...userIds) as Array<Record<string, unknown>>) {
      userRows.set(String(row.id), { kind: row.kind, username: row.username });
    }
    // R2-1：guest 成员在 guest_users（gu-*），不在 users —— 查不到的再批查一次（SQL 条数仍不随成员数增长）。
    // 判定仍走 userDisplayNameOfRow（非 owner → username），一处实现。
    const missing = userIds.filter((id) => !userRows.has(id));
    if (missing.length > 0) {
      for (const row of openGuestDb()
        .prepare(`SELECT id, username FROM guest_users WHERE id IN (${missing.map(() => "?").join(", ")})`)
        .all(...missing) as Array<Record<string, unknown>>) {
        userRows.set(String(row.id), { kind: "guest", username: row.username });
      }
    }
  }
  let ownerProfileName: string | undefined;
  let profileRead = false;
  for (const member of members) {
    let resolved: string | undefined;
    if (member.principalType === "agent") {
      resolved = agents.find((agent) => agent.id === member.principalId)?.name ?? member.principalId;
    } else {
      const row = userRows.get(member.principalId);
      if (row?.kind === "owner" && !profileRead) {
        profileRead = true;
        // 0001（P0-D）：与单查同源——owner 显示名读 **human 实体**（载体唯一），不再读 user.json 档案。
        const entity = await readAgent(member.principalId).catch(() => undefined);
        const name = entity?.name?.trim();
        ownerProfileName = name !== undefined && name !== "" ? name : undefined;
      }
      resolved = userDisplayNameOfRow(row, ownerProfileName);
    }
    map.set(`${member.principalType}:${member.principalId}`, resolved ?? member.principalId);
  }
  return map;
}

/**
 * 房间成员显示名（B2 建立为唯一实现；B5 起 user 分支认 profile 名；#110a 起判定核心为 userDisplayNameOfRow、
 * 批量路径为 memberDisplayNamesOf）：agent 名来自 `agent.json.name`，user 名来自 user 行判定。
 * @ 解析（appendRoomMessage）、增量注入署名（scheduler）、GET /api/rooms/:id 下发共用这一个实现。
 */
export async function memberDisplayNames(roomId: string): Promise<Map<string, string>> {
  return memberDisplayNamesOf(readMembers(roomId));
}

/**
 * 成员行（0058 · G1）：`RoomMember` + `displayName`。**唯一下发形状** —— `GET /api/rooms/:id`
 * 的 `room.members` 与 `GET /api/rooms/:id/members` 的 `items` 都调它（api 2.7：同一对象一处实现）。
 * 显示名判定仍走 `memberDisplayNamesOf`（#110a 的批查核心），不另写第二份。
 */
export async function memberRowsOf(
  members: readonly RoomMember[],
): Promise<Array<RoomMember & { displayName: string }>> {
  const names = await memberDisplayNamesOf([...members]);
  return members.map((member) => memberWithDisplayName(member, names));
}

/** 单个成员行（`RoomMember` + `displayName`）：`memberRowsOf` 与列表聚合 `listRoomItems` 共用这一处形状。 */
function memberWithDisplayName(member: RoomMember, names: ReadonlyMap<string, string>): RoomMember & { displayName: string } {
  return {
    ...member,
    displayName: names.get(`${member.principalType}:${member.principalId}`) ?? member.principalId,
  };
}

/** 一个 user/agent 主体加入的全部房间 id（0073 的用户级 PATCH rooms 用；room_members 是唯一事实）。 */
export function roomIdsOfPrincipal(principalType: "user" | "agent", principalId: string): string[] {
  return openGuestDb()
    .prepare("SELECT room_id FROM room_members WHERE principal_type = ? AND principal_id = ? ORDER BY joined_at")
    .all(principalType, principalId)
    .map((row) => String((row as Record<string, unknown>).room_id));
}

/**
 * 读房间（默认 = **活的房间**，排除归档）。
 *
 * 归档语义（0006c1）：归档房仍可读详情/消息 → 传 `{ includeArchived: true }`（roomFor 用这一档）；
 * **默认排除归档**在取数入口内收敛（backend 2.28）：`publicInvite` 的「归档房省略」等既有调用者
 * 不依赖调用方记得传参就能保住旧语义。
 */
export function readRoom(
  roomId: string,
  options: { includeArchived?: boolean } = {},
): RoomRecord | undefined {
  const row = openGuestDb()
    .prepare(options.includeArchived === true ? "SELECT * FROM rooms WHERE id = ?" : "SELECT * FROM rooms WHERE id = ? AND archived_at IS NULL")
    .get(roomId) as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;
  const archivedAt = text(row, "archived_at");
  const groupId = text(row, "group_id");
  return {
    id: String(row.id),
    title: String(row.title),
    ownerUserId: String(row.owner_user_id),
    speakMode: text(row, "speak_mode") ?? "open",
    projectId: text(row, "project_id") ?? "",
    ...(groupId !== undefined ? { groupId } : {}),
    createdAt: String(row.created_at),
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    members: readMembers(roomId),
  };
}

/**
 * GET /api/rooms 列表项（#110a）：RoomRecord 的老字段 + 成员显示名 + 聚合末条/未读。
 * 契约冻结（architect 2026-12-13，前端任务按此消费）：lastMessage 5 字段、空房不带；
 * unread = maxSeq − user 游标（clamp ≥ 0）；unreadKnown 恒 true（真数，不再是 2N 补充读）。
 */
export type RoomListItem = {
  id: string;
  title: string;
  ownerUserId: string;
  speakMode: string;
  createdAt: string;
  /** 房间的小组归属（0006c1）：非空 = 属于该小组；普通房间不带键（NULL 不落键，老房形状不变）。 */
  groupId?: string;
  members: Array<RoomMember & { displayName: string }>;
  /** #110a 契约 5 字段 + 0039 起可选 via（加法：旧字段不动，无 via 不落键）。 */
  lastMessage?: Pick<RoomMessage, "seq" | "authorType" | "authorId" | "text" | "createdAt" | "via">;
  /**
   * 公屏未读 = **消息条数**（maxSeq − 游标，clamp ≥ 0）。契约冻结，语义不变。
   *
   * 与 `dmUnread` 单位不同（条数 vs 会话数）——**不得相加**，也不能互相比大小。
   */
  unread: number;
  /**
   * 私聊未读 = **会话数**（R3-P2 · Task 0050，设计 §6.5）。
   *
   * 口径：本房里**归我**的 private 会话（归属只认 `guest_sessions.owner_principal`；房主 = private
   * 且无 guest 行），其中在未读索引（`session-views`）里还没看过的那几条的**条数**。
   * 与 `unread` 单位不同（会话数 vs 消息条数）——**不相加**。
   */
  dmUnread: number;
  unreadKnown: true;
};

/**
 * 房间列表聚合（#110a）：一次请求给出每房的末条 + 未读 + 成员显示名，消灭前端 2N 补充读。
 * SQL 条数**不随房间数增长**：rooms 1 + members 1 + 末条（join 子查询取每房 MAX(seq) 行）1 +
 * 房主游标 1 + users（IN 批查）1 = 5 条固定语句（0 房时直接返回）。
 * 可见性**不在这里判**（R2-1 起 authorize/room.ts 的 canSeeRoom 是唯一判据；本函数返回原始列表，
 * 过滤由唯一 HTTP 入口 rooms/routes.ts 做 —— store 不 import authorize，依赖保持单向）。
 * **本函数不做可见性过滤，调用方必须 filter**（目前唯一调用方 `GET /api/rooms` 用
 * `.filter(roomVisibleFilter(principal))`）；新增调用方不得忘了这一步（0006c1 检视 C552）。
 * 末条/游标与 GET /:id/messages、/state 同表同源（同一事实一套规则）。
 *
 * 入参是**查看者身份**（R3-P2 · Task 0050）：私聊归属与「我的私聊未读」都要它。
 * `isOwner` 决定房主口径：房主的私聊 = private 且 `guest_sessions` 无行（P2-1：归属只认
 * `guest_sessions.owner_principal`）；成员/访客 = `owner_principal` 命中自己。
 *
 * 按组过滤（0006c1）：`options.groupId` 缺省 = 全部（现行为）；空串 = 无组（`group_id IS NULL`）；
 * 非空 = 该组。过滤落在 rooms 的**同一条**查询上（SQL 条数仍不随房数增长，backend 2.26）。
 * **可见性不在此函数内（SQL 层也不做）**：**调用方必须**在用完后套 `roomVisibleFilter(principal)`。
 */
export async function listRoomItems(
  viewer: { userId: string; isOwner: boolean },
  options: { groupId?: string } = {},
): Promise<RoomListItem[]> {
  const viewerUserId = viewer.userId;
  const db = openGuestDb();
  const groupId = options.groupId;
  const roomRows = groupId === undefined
    ? db.prepare("SELECT * FROM rooms WHERE archived_at IS NULL ORDER BY created_at, id").all()
    : groupId === ""
      ? db.prepare("SELECT * FROM rooms WHERE archived_at IS NULL AND group_id IS NULL ORDER BY created_at, id").all()
      : db.prepare("SELECT * FROM rooms WHERE archived_at IS NULL AND group_id = ? ORDER BY created_at, id").all(groupId);
  const rooms = (roomRows as Array<Record<string, unknown>>).map((row) => {
    const archivedAt = text(row, "archived_at");
    const rowGroupId = text(row, "group_id");
    return {
      id: String(row.id),
      title: String(row.title),
      ownerUserId: String(row.owner_user_id),
      speakMode: text(row, "speak_mode") ?? "open",
      projectId: text(row, "project_id") ?? "",
      ...(rowGroupId !== undefined ? { groupId: rowGroupId } : {}),
      createdAt: String(row.created_at),
      ...(archivedAt !== undefined ? { archivedAt } : {}),
    };
  });
  if (rooms.length === 0) return [];
  const ids = rooms.map((room) => room.id);
  const placeholders = ids.map(() => "?").join(", ");

  // 成员批查：每房内序与 readMembers 一致（ORDER BY joined_at, principal_id；分组保序）。
  const membersByRoom = new Map<string, RoomMember[]>();
  for (const row of db
    .prepare(`SELECT * FROM room_members WHERE room_id IN (${placeholders}) ORDER BY joined_at, principal_id`)
    .all(...ids) as Array<Record<string, unknown>>) {
    const roomId = String(row.room_id);
    const list = membersByRoom.get(roomId) ?? [];
    list.push(memberRowOf(row));
    membersByRoom.set(roomId, list);
  }

  // 末条批查：每房 MAX(seq) 那行（UNIQUE(room_id, seq) 保证不重）；解析复用 messageRowOf（一处实现）。
  const lastByRoom = new Map<string, RoomMessage>();
  for (const row of db
    .prepare(
      `SELECT m.* FROM room_messages m
       JOIN (SELECT room_id, MAX(seq) AS max_seq FROM room_messages WHERE room_id IN (${placeholders}) GROUP BY room_id) t
         ON m.room_id = t.room_id AND m.seq = t.max_seq`,
    )
    .all(...ids) as Array<Record<string, unknown>>) {
    const message = messageRowOf(row);
    lastByRoom.set(message.roomId, message);
  }

  // 查看者游标批查：unread = maxSeq − read_seq（缺失按 0），clamp ≥ 0（与前端 unreadOf 同口径）。
  // R2-1：按当前 principal 的 userId 查（不是写死房主），成员看自己的未读。
  const readSeqByRoom = new Map<string, number>();
  for (const row of db
    .prepare(
      `SELECT room_id, read_seq FROM room_cursors WHERE consumer_type = 'user' AND consumer_id = ? AND room_id IN (${placeholders})`,
    )
    .all(viewerUserId, ...ids) as Array<Record<string, unknown>>) {
    readSeqByRoom.set(String(row.room_id), num(row, "read_seq") ?? 0);
  }

  /*
   * 私聊未读（R3-P2 · Task 0050，设计 §6.5）：**会话数**，不是消息条数。
   * 取数三份，全是库/索引，不扫会话文件：
   *   ① room_sessions(kind='private') —— 本房有哪些私聊会话；
   *   ② guest_sessions —— 这些会话归谁（房主 = 无行；访客 = owner_principal 命中）；
   *   ③ sessionViewsOf().unread() —— 其中哪几条还没被**它的 owner** 看过。
   * 未登记但带 lifeos_room 的会话不在这里（登记表是唯一判据，§11 P1-2：不把它当公屏）。
   */
  const privateByRoom = new Map<string, string[]>();
  const privateRows = db.prepare(
    `SELECT room_id, session_id FROM room_sessions WHERE kind = 'private' AND room_id IN (${placeholders})`,
  ).all(...ids) as Array<Record<string, unknown>>;
  for (const row of privateRows) {
    const roomId = String(row.room_id);
    const list = privateByRoom.get(roomId) ?? [];
    list.push(String(row.session_id));
    privateByRoom.set(roomId, list);
  }
  const mineLabel = viewer.isOwner ? "owner:local" : `user:${viewer.userId}`;
  const guestOwned = new Map<string, { userId: string; ownerPrincipal?: string }>();
  const dmSessionIds = [...privateByRoom.values()].flat();
  if (dmSessionIds.length > 0) {
    const guestRows = db.prepare(
      `SELECT session_id, user_id, owner_principal FROM guest_sessions WHERE session_id IN (${dmSessionIds.map(() => "?").join(", ")})`,
    ).all(...dmSessionIds) as Array<Record<string, unknown>>;
    for (const row of guestRows) {
      const ownerPrincipal = text(row, "owner_principal");
      guestOwned.set(String(row.session_id), {
        userId: String(row.user_id),
        ...(ownerPrincipal !== undefined ? { ownerPrincipal } : {}),
      });
    }
  }
  const unreadSessionIds = new Set(sessionViewsOf().unread().map((item) => item.sessionId));
  const dmUnreadByRoom = new Map<string, number>();
  for (const [roomId, sessionIds] of privateByRoom) {
    let count = 0;
    for (const sessionId of sessionIds) {
      const guest = guestOwned.get(sessionId);
      const mine = viewer.isOwner
        ? guest === undefined
        : guest !== undefined && (guest.ownerPrincipal !== undefined ? guest.ownerPrincipal === mineLabel : guest.userId === viewer.userId);
      if (mine && unreadSessionIds.has(sessionId)) count += 1;
    }
    dmUnreadByRoom.set(roomId, count);
  }

  // 显示名批查：memberDisplayNames 同一判定（userDisplayNameOfRow），跨房一批。
  const names = await memberDisplayNamesOf(rooms.flatMap((room) => membersByRoom.get(room.id) ?? []));

  return rooms
    .map((room) => {
      const members = (membersByRoom.get(room.id) ?? []).map((member) => memberWithDisplayName(member, names));
      const last = lastByRoom.get(room.id);
      return {
        id: room.id,
        title: room.title,
        ownerUserId: room.ownerUserId,
        speakMode: room.speakMode,
        createdAt: room.createdAt,
        projectId: room.projectId,
        ...(room.groupId !== undefined ? { groupId: room.groupId } : {}),
        ...(room.archivedAt !== undefined ? { archivedAt: room.archivedAt } : {}),
        members,
        ...(last !== undefined
          ? {
              lastMessage: {
                seq: last.seq,
                authorType: last.authorType,
                authorId: last.authorId,
                text: last.text,
                createdAt: last.createdAt,
                ...(last.via !== undefined ? { via: last.via } : {}),
              },
            }
          : {}),
        unread: Math.max(0, (last?.seq ?? 0) - (readSeqByRoom.get(room.id) ?? 0)),
        dmUnread: dmUnreadByRoom.get(room.id) ?? 0,
        unreadKnown: true as const,
      };
    });
}

/**
 * 成员写入的**唯一入口**（0033 硬约束，0034 复用）：已存在时幂等跳过（`ON CONFLICT DO NOTHING`，
 * 不报错、不重复行）。createRoom（owner+agents）与注册入房（member）都走它——
 * 同一件事不允许第二处 INSERT（规范：同一样东西只有一个源头；第二处是下一个缺陷的来源）。
 *
 * 调用方持有事务时（如 registerGuestUser）安全：openGuestDb 按路径缓存，返回同一连接，
 * 写入落在调用方的 `BEGIN IMMEDIATE` 里。
 */
export function upsertMember(input: {
  roomId: string;
  principalType: "user" | "agent";
  principalId: string;
  role: "owner" | "member";
  joinedAt?: string;
}): void {
  openGuestDb()
    .prepare(
      `INSERT INTO room_members(room_id, principal_type, principal_id, role, joined_at)
       VALUES(?, ?, ?, ?, ?)
       ON CONFLICT(room_id, principal_type, principal_id) DO NOTHING`,
    )
    .run(input.roomId, input.principalType, input.principalId, input.role, input.joinedAt ?? nowIso());
}

/**
 * 成员存在性（R2-1）：`room_members` 表唯一读写处在 store，authorize/room.ts 的 canSeeRoom 消费它。
 * 单向依赖：store 不 import authorize（架构师 2026-12-14 拍板）。
 */
export function isMember(roomId: string, principalType: string, principalId: string): boolean {
  const row = openGuestDb()
    .prepare("SELECT 1 FROM room_members WHERE room_id = ? AND principal_type = ? AND principal_id = ? LIMIT 1")
    .get(roomId, principalType, principalId);
  return row !== undefined;
}

/**
 * 成员显示名两两重复检测（B5 基准 = 显示名；任务书 §2「歧义不进解析层」）。
 * 唯一比较实现：createRoom（房主 + 初批 agent）与 addRoomMember（现有成员 + 新成员）都经这里 ——
 * 同一件事不允许第二处比较（backend 2.7 / api 2.7）。名字来源两侧都必须走同一事实源：
 * user 走 userDisplayNameOf 系，agent 走 agent.name。
 */
export function assertNoDuplicateName(
  names: ReadonlyArray<{ name: string; why: string }>,
): { ok: true } | { ok: false; message: string } {
  for (let i = 0; i < names.length; i += 1) {
    for (let j = i + 1; j < names.length; j += 1) {
      const a = names[i];
      const b = names[j];
      if (a === undefined || b === undefined) continue;
      if (a.name === b.name && a.name !== "") {
        return {
          ok: false,
          message: `成员显示名重复（"${a.name}"：${a.why} 与 ${b.why}）—— @ 解析会歧义，拒绝入房`,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * 可入房闸（0037）：候选显示名 vs 现有成员显示名的唯一判定入口。「同名禁入」是房间不变量，
 * 三个写入口必须同一判据：createRoom（房未建，候选两两比，同走 assertNoDuplicateName 比较核心）、
 * addRoomMember、房码注册（users.registerGuestUser）——过去只有前两个过闸，注册漏了
 * （reviewer 真 HTTP 探针：用房主名注册 200，@房主名 静默命中）。mentions.ts:9 的前提
 * （"入房时同名成员已被 store 拒绝"）由这道闸保证。
 *
 * 异步（名字事实源要读 agent.json / profile），因此调用方必须在**写之前**过闸：
 * registerGuestUser 在开事务前调用（tx 只收同步回调，guest/db.ts:196；tx 对返回错误值是 COMMIT
 * ——检查放 INSERT 之后返回错误 = 半个用户落库）。
 *
 * 残余竞态（如实留档）：最后一次事实读（guest_users/room_members 的 sync 查询）与调用方落库之间，
 * 若房内有 owner 成员还有一次实体的 fs 读可被并发同名写入插队——毫秒级窗口、需要
 * 两个不同邀请码同房同名同 tick 竞争；同邀请码并发已由 guest_users UNIQUE(invite_id, username_norm)
 * 兜底。低于当前威胁模型，不加锁（协议 §3.13：无参考实现、无实测必要性，不自创约束）。
 */
export async function assertRoomNameAvailable(
  roomId: string,
  candidate: { name: string; why: string },
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const existing = await memberDisplayNames(roomId);
  const names = readMembers(roomId).map((member) => ({
    name: existing.get(`${member.principalType}:${member.principalId}`) ?? member.principalId,
    why: `${member.principalType} ${member.principalId}`,
  }));
  names.push(candidate);
  const duplicate = assertNoDuplicateName(names);
  return duplicate.ok ? { ok: true } : { ok: false, code: "invalid_request", message: duplicate.message };
}

/**
 * 加成员（R2-3 · 0034 的唯一入口）：principal 存在性 → 同名拒绝（assertRoomNameAvailable，
 * 0037 起与建房/注册同一道闸）→ upsertMember（唯一写入口，0033）。role 恒 member —— owner 只有房主本人，
 * 建房时写入，不可授予（02-design §接口）。幂等：已在房 → ok（upsertMember DO NOTHING）。
 */
export async function addRoomMember(input: {
  roomId: string;
  principalType: "user" | "agent";
  principalId: string;
}): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const room = readRoom(input.roomId);
  if (room === undefined) return { ok: false, code: "not_found", message: "房间不存在" };
  if (isMember(input.roomId, input.principalType, input.principalId)) return { ok: true };

  // principal 存在性（01-background：人 → users/guest_users；agent → readAgent）+ 候选显示名
  //（与 @ 解析同一来源：user 走 userDisplayNameOf 系；guest 不在 users，读 guest_users.username）
  let candidateName: string;
  if (input.principalType === "agent") {
    const agent = await readAgent(input.principalId);
    if (agent === undefined) return { ok: false, code: "invalid_request", message: `agent 不存在：${input.principalId}` };
    candidateName = agent.name;
  } else {
    const userRow = openGuestDb().prepare("SELECT id FROM users WHERE id = ?").get(input.principalId);
    const guestRow = userRow === undefined
      ? openGuestDb().prepare("SELECT username FROM guest_users WHERE id = ?").get(input.principalId) as
        | { username?: unknown }
        | undefined
      : undefined;
    if (userRow === undefined && guestRow === undefined) {
      return { ok: false, code: "invalid_request", message: `用户不存在：${input.principalId}` };
    }
    const username = guestRow !== undefined && typeof guestRow.username === "string" && guestRow.username !== ""
      ? guestRow.username
      : undefined;
    candidateName = (await userDisplayNameOf(input.principalId)) ?? username ?? input.principalId;
  }

  // 同名拒绝：走唯一可入房闸（0037，注册路径同判据；候选名已按事实源解析）
  const duplicate = await assertRoomNameAvailable(input.roomId, {
    name: candidateName,
    why: `${input.principalType} ${input.principalId}`,
  });
  if (!duplicate.ok) return duplicate;

  upsertMember({ roomId: input.roomId, principalType: input.principalType, principalId: input.principalId, role: "member" });
  return { ok: true };
}

/**
 * 改角色（R2-3 · 0034，守门形态）：owner 档只有房主本人 —— role:"owner" 一律拒绝；
 * 目标 = 房主本人一律拒绝（不能自我降级）；只放 member 档内的转移。
 */
export function setRoomMemberRole(input: {
  roomId: string;
  principalType: "user" | "agent";
  principalId: string;
  role: "owner" | "member";
}): { ok: true } | { ok: false; code: string; message: string } {
  const room = readRoom(input.roomId);
  if (room === undefined) return { ok: false, code: "not_found", message: "房间不存在" };
  if (input.role === "owner") {
    return { ok: false, code: "invalid_request", message: "owner 只有房主本人，不可授予" };
  }
  if (input.principalType === "user" && input.principalId === room.ownerUserId) {
    return { ok: false, code: "invalid_request", message: "不能修改房主本人的角色" };
  }
  if (!isMember(input.roomId, input.principalType, input.principalId)) {
    return { ok: false, code: "not_found", message: "成员不存在" };
  }
  openGuestDb()
    .prepare("UPDATE room_members SET role = 'member' WHERE room_id = ? AND principal_type = ? AND principal_id = ?")
    .run(input.roomId, input.principalType, input.principalId);
  return { ok: true };
}

/** removeMember 结算的回合（供路由层广播 room_turn —— store 不 import events，单向依赖）。 */
export type RemovedTurn = { id: string; agentId: string; triggerSeq: number };

/**
 * 成员移除（R2-3 · 0034 的唯一删除入口）：删行 + 清该 Agent 的排队/在跑
 * （queued/running → skipped）+ 清 room_turns.session_id 关联（会话文件与房间历史保留，02-design §边界）。
 * 同一件事不允许第二处 DELETE（backend 2.7）。running 也翻 skipped（architect 2026-12-14 拍板）：
 * 不翻则「正在跑的一轮说完才停」违反 R2-16；执行器收尾有 state='running' 守卫，不会把 skipped 覆盖回 done。
 */
export function removeMember(input: {
  roomId: string;
  principalType: "user" | "agent";
  principalId: string;
}): RemovedTurn[] {
  const db = openGuestDb();
  if (input.principalType !== "agent") {
    db.prepare("DELETE FROM room_members WHERE room_id = ? AND principal_type = ? AND principal_id = ?")
      .run(input.roomId, input.principalType, input.principalId);
    return [];
  }
  return tx(db, (): RemovedTurn[] => {
    db.prepare("DELETE FROM room_members WHERE room_id = ? AND principal_type = ? AND principal_id = ?")
      .run(input.roomId, input.principalType, input.principalId);
    const toSettle = db
      .prepare("SELECT id, agent_id, trigger_seq FROM room_turns WHERE room_id = ? AND agent_id = ? AND state IN ('queued','running')")
      .all(input.roomId, input.principalId) as Array<Record<string, unknown>>;
    if (toSettle.length > 0) {
      const at = nowIso();
      db.prepare(
        "UPDATE room_turns SET state = 'skipped', finished_at = ?, updated_at = ?"
        + " WHERE room_id = ? AND agent_id = ? AND state IN ('queued','running')",
      ).run(at, at, input.roomId, input.principalId);
    }
    // 清会话关联（含历史行）：再入时 sessionCreator 重建首跑会话（D3）；session 文件不动
    db.prepare("UPDATE room_turns SET session_id = NULL, updated_at = ? WHERE room_id = ? AND agent_id = ? AND session_id IS NOT NULL")
      .run(nowIso(), input.roomId, input.principalId);
    return toSettle.map((row) => ({
      id: String(row.id ?? ""),
      agentId: String(row.agent_id ?? ""),
      triggerSeq: num(row, "trigger_seq") ?? 0,
    }));
  });
}

/**
 * 读消息（升序返回）。两种翻页方向（0058）：
 *
 * - `before`：往前翻 —— 取 `seq < before` 的**最新** limit 条（DESC+LIMIT 再反序）；
 * - `since`：增量读 —— 取 `seq > since` 的**最早** limit 条（ASC+LIMIT）。
 *
 * 为什么 `since` 不能复用 `before` 的 DESC+LIMIT 再反序：剩余条数大于 limit 时，
 * DESC 取到的是“最新的 limit 条”，客户端从 since 继续时会**跳过中间消息**（增量漏读）。
 * 两方向互斥由路由层校验（同时给 = 400），本函数只按传入的那一个执行。
 */
export function listRoomMessages(
  roomId: string,
  options: { before?: number; since?: number; limit?: number } = {},
): RoomMessage[] {
  const limit = options.limit ?? 50;
  const before = options.before;
  const since = options.since;
  if (since !== undefined) {
    const rows = openGuestDb()
      .prepare("SELECT * FROM room_messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
      .all(roomId, since, limit) as Array<Record<string, unknown>>;
    return rows.map(messageRowOf);
  }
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

/**
 * 房间项目默认值（设计 §12.3）：该房**第一个 agent 成员**的 `defaultProjectId`，取不到 → `workspace`。
 *
 * “第一个”在存量迁移里 = `room_members` 按 `joined_at, principal_id` 排第一的 agent（与 `readMembers`
 * 同一排序口径）；建房时 = 传入的 agentIds 顺序里第一个有 defaultProjectId 的。两处都落到本函数。
 */
async function defaultProjectIdOf(agentIds: readonly string[]): Promise<string> {
  for (const agentId of agentIds) {
    const agent = await readAgent(agentId).catch(() => undefined);
    const projectId = agent?.defaultProjectId?.trim();
    if (projectId !== undefined && projectId !== "") return projectId;
  }
  return "workspace";
}

/**
 * 存量房回填 `rooms.project_id`（幂等；调用点：`main.ts` 启动迁移，与 `backfillOwnerPrincipal` 并列）。
 * 只处理 NULL/空串；第二次跑自然 0 行。为什么不在 `guest/db.ts` 里做：defaultProjectId 在
 * `agent.json`（文件），那个模块不能 import `agents.ts`（会成环）。
 */
export async function backfillRoomProjects(): Promise<{ updated: number }> {
  const db = openGuestDb();
  const rows = db.prepare("SELECT id FROM rooms WHERE project_id IS NULL OR project_id = ''").all() as Array<Record<string, unknown>>;
  let updated = 0;
  for (const row of rows) {
    const roomId = String(row.id);
    const firstAgent = db.prepare(
      "SELECT principal_id FROM room_members WHERE room_id = ? AND principal_type = 'agent' ORDER BY joined_at, principal_id LIMIT 1",
    ).get(roomId) as Record<string, unknown> | undefined;
    const projectId = firstAgent === undefined
      ? "workspace"
      : await defaultProjectIdOf([String(firstAgent.principal_id)]);
    db.prepare("UPDATE rooms SET project_id = ? WHERE id = ?").run(projectId, roomId);
    updated += 1;
  }
  return { updated };
}

/* ───────────────────── 房间会话登记表（R3-P2 · Task 0050，设计 §6.1） ─────────────────────
 * append-only；**公屏/私聊判定一律查它**（不靠 `room_turns.session_id` —— 那个会被 removeMember 清）。
 * 写入口只此一个（`registerRoomSession`）：建公屏 session、建私聊 session 两处调用。
 */

export type RoomSessionKind = "public" | "private";
export type RoomSessionRecord = {
  roomId: string;
  sessionId: string;
  kind: RoomSessionKind;
  createdBy: string;
  /** 归属键（0069）：`owner:local` / `user:<id>`；公屏与 0069 之前的存量 private 行为 undefined。 */
  target?: string;
  createdAt: string;
};

function roomSessionRowOf(row: Record<string, unknown>): RoomSessionRecord {
  const target = text(row, "target");
  return {
    roomId: String(row.room_id),
    sessionId: String(row.session_id),
    kind: text(row, "kind") === "public" ? "public" : "private",
    createdBy: String(row.created_by),
    ...(target !== undefined ? { target } : {}),
    createdAt: String(row.created_at),
  };
}

/**
 * 登记一条房间会话（唯一入口）。同一 session 重复登记幂等（ON CONFLICT DO NOTHING，append-only）。
 *
 * `target`（0069）：这条会话归谁（`owner:local` / `user:<id>`），**私聊必填**——复用判据
 * `(room, agent, created_by, target)` 里它是"给谁建的"那一维；公屏不传（无归属）。
 */
export function registerRoomSession(input: {
  roomId: string; sessionId: string; kind: RoomSessionKind; createdBy: string; target?: string;
}): void {
  openGuestDb().prepare(
    "INSERT INTO room_sessions(room_id, session_id, kind, created_by, target, created_at) VALUES(?, ?, ?, ?, ?, ?)"
    + " ON CONFLICT(session_id) DO NOTHING",
  ).run(input.roomId, input.sessionId, input.kind, input.createdBy, input.target ?? null, nowIso());
}

/** 一条会话的登记行（分类的**唯一**读点；未登记 → undefined，调用方按 private 处理，§11 P1-2）。 */
export function roomSessionOf(sessionId: string): RoomSessionRecord | undefined {
  const row = openGuestDb().prepare("SELECT * FROM room_sessions WHERE session_id = ?").get(sessionId) as
    | Record<string, unknown>
    | undefined;
  return row === undefined ? undefined : roomSessionRowOf(row);
}

/**
 * 一批 session id 里**已在登记表里**的那些（R3-fix · Task 0052）。
 *
 * 用途：房主的访客列表要滤掉「房间私聊」（设计 0010 §6.4 / Q3：私聊只在房间入口，不进「访客」组）。
 * 判据是登记表本身（**不扫会话文件名**——那会把"文件名里带 sessionId"当成分类事实）。
 * 一次 SQL，调用方按集合过滤。
 */
export function roomRegisteredSessionIds(sessionIds: readonly string[]): Set<string> {
  if (sessionIds.length === 0) return new Set();
  const rows = openGuestDb().prepare(
    `SELECT session_id FROM room_sessions WHERE session_id IN (${sessionIds.map(() => "?").join(", ")})`,
  ).all(...sessionIds) as Array<Record<string, unknown>>;
  return new Set(rows.map((row) => String(row.session_id)));
}

/** 某房间的登记行（按 kind 过滤可省略）。 */
export function listRoomSessions(roomId: string, kind?: RoomSessionKind): RoomSessionRecord[] {
  const db = openGuestDb();
  const rows = kind === undefined
    ? db.prepare("SELECT * FROM room_sessions WHERE room_id = ? ORDER BY created_at, session_id").all(roomId)
    : db.prepare("SELECT * FROM room_sessions WHERE room_id = ? AND kind = ? ORDER BY created_at, session_id").all(roomId, kind);
  return (rows as Array<Record<string, unknown>>).map(roomSessionRowOf);
}

/**
 * 存量公屏会话回填（幂等）：从 `room_turns.session_id`（**还在的行**）补 `kind=public`。
 *
 * 为什么源是它：P2 之前没有登记表，唯一记过「哪个 session 是这个房的公屏」的地方就是它
 * （被 removeMember 清过的那些回填不到 —— 设计 §6.1 接受：再首跑会重登记）。
 */
export function backfillPublicRoomSessions(): { inserted: number } {
  const db = openGuestDb();
  const rows = db.prepare(
    `SELECT t.room_id, t.session_id, r.owner_user_id FROM room_turns t JOIN rooms r ON r.id = t.room_id
     WHERE t.session_id IS NOT NULL AND t.session_id != ''`,
  ).all() as Array<Record<string, unknown>>;
  let inserted = 0;
  for (const row of rows) {
    const before = db.prepare("SELECT 1 FROM room_sessions WHERE session_id = ?").get(String(row.session_id));
    if (before !== undefined) continue;
    db.prepare("INSERT INTO room_sessions(room_id, session_id, kind, created_by, created_at) VALUES(?, ?, 'public', ?, ?)").run(
      String(row.room_id), String(row.session_id), `user:${String(row.owner_user_id)}`, nowIso(),
    );
    inserted += 1;
  }
  return { inserted };
}

export function readRoomState(roomId: string): RoomState {
  const db = openGuestDb();
  const cursorRows = db
    .prepare("SELECT * FROM room_cursors WHERE room_id = ? ORDER BY consumer_type, consumer_id")
    .all(roomId) as Array<Record<string, unknown>>;
  const turnRows = db
    .prepare("SELECT * FROM room_turns WHERE room_id = ? AND state IN ('running','queued') ORDER BY trigger_seq")
    .all(roomId) as Array<Record<string, unknown>>;
  const running: RoomState["running"] = [];
  const pending: RoomState["pending"] = [];
  for (const row of turnRows) {
    const entry = { agentId: String(row.agent_id ?? ""), triggerSeq: num(row, "trigger_seq") ?? 0 };
    if (text(row, "state") === "running") {
      const startedAt = text(row, "updated_at");
      running.push(startedAt !== undefined ? { ...entry, startedAt } : entry);
    } else pending.push(entry);
  }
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
    running,
    pending,
  };
}

// ---- 写 ----

/**
 * 建房（每次调用都是新房间 —— 房间没有自然键，"同名建房"是合法动作）。
 *
 * 同名拒绝（任务书 §2"歧义不进解析层"，B5 起基准=显示名）：`agentIds` 里任意两个 Agent 显示名相同，
 * 或与房主**显示名**（profile 名，与 @ 解析同一来源）相同 → 报错，**建房前**就挡，
 * 不让 @ 解析层面对"一个名字两个人"。
 */
export async function createRoom(input: {
  title: string;
  agentIds: string[];
  ownerUserId: string;
  /**
   * 房间绑定的项目（R3-P2 · Task 0050，设计 §12.3）：DM 的 cwd 取它。
   *
   * **HTTP 层必填**（`POST /api/rooms` 缺就 400）；本层可选是为了两条路共用**同一取默认值实现**：
   * 迁移存量（`backfillRoomProjects`）与既有直调测试都走这里。缺省 = 该房第一个 agent 成员的
   * `defaultProjectId`，再取不到 → `workspace`（建 DM 时若 cwdOfProject 解析失败会明确报错）。
   */
  projectId?: string;
  /**
   * 房间的小组归属（0006c1）：写入 `rooms.group_id`；缺省 = 普通房间（落 NULL）。
   * **不校验组是否存在**（组是 task 的属性，room 侧不做跨模块校验 —— 01-background §5）。
   */
  groupId?: string;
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
  // 房主的 @ 名 = 显示名（与 memberDisplayNames 同一实现；读不到 user 行时回落 principalId）
  const ownerDisplayName = (await userDisplayNameOf(input.ownerUserId)) ?? input.ownerUserId;
  // 同名拒绝走唯一比较实现（0034 从这里的内联双循环抽出；addRoomMember 复用同一段）
  const duplicate = assertNoDuplicateName([
    { name: ownerDisplayName, why: "房主" },
    ...input.agentIds.map((id) => ({ name: agentNameOf(id), why: `agent ${id}` })),
  ]);
  if (!duplicate.ok) return { ok: false, code: "invalid_request", message: duplicate.message };

  const id = `room-${randomUUID()}`;
  const at = nowIso();
  const projectId = input.projectId?.trim() !== undefined && input.projectId.trim() !== ""
    ? input.projectId.trim()
    : await defaultProjectIdOf(input.agentIds);
  // 小组归属（0006c1）：缺省/空串 = 普通房间（NULL）；给了就落库，不校验组存在。
  const groupId = input.groupId?.trim();
  const db = openGuestDb();
  tx(db, () => {
    db.prepare("INSERT INTO rooms(id, title, owner_user_id, speak_mode, project_id, group_id, created_at) VALUES(?, ?, ?, 'open', ?, ?, ?)").run(
      id, title, input.ownerUserId, projectId, groupId !== undefined && groupId !== "" ? groupId : null, at,
    );
    // 成员写入走唯一入口（0033）：upsertMember 用 DO NOTHING，新建房不可能撞主键，语义不变。
    upsertMember({ roomId: id, principalType: "user", principalId: input.ownerUserId, role: "owner", joinedAt: at });
    for (const agentId of input.agentIds) {
      upsertMember({ roomId: id, principalType: "agent", principalId: agentId, role: "member", joinedAt: at });
    }
  });
  const room = readRoom(id);
  if (room === undefined) throw new Error(`房间刚建就读不到：${id}`);
  return { ok: true, room };
}

/**
 * 归档房间（0006c1 → 01-background §2）：写 `archived_at`——**全仓唯一写入点**
 * （列早已在 `guest/db.ts`，此前没有写入点）。幂等：只在 `archived_at IS NULL` 时写，
 * 重复归档不刷首次时间。不存在 → not_found；权限（主人或房主）由 HTTP 外壳判（本层不 import authorize）。
 */
export function archiveRoom(
  roomId: string,
): { ok: true; room: RoomRecord } | { ok: false; code: string; message: string } {
  const result = openGuestDb()
    .prepare("UPDATE rooms SET archived_at = ? WHERE id = ? AND archived_at IS NULL")
    .run(nowIso(), roomId);
  const room = readRoom(roomId, { includeArchived: true });
  if (room === undefined) return { ok: false, code: "not_found", message: "房间不存在" };
  if (Number(result.changes) > 0) {
    void log.info("rooms", "archiveRoom", "房间已归档（列表隐藏，详情/消息仍可读）", { details: { roomId } });
  }
  return { ok: true, room };
}

/** 恢复归档房间（0006c1）：清 `archived_at`（幂等）；恢复后回到 GET /api/rooms 列表。 */
export function restoreRoom(
  roomId: string,
): { ok: true; room: RoomRecord } | { ok: false; code: string; message: string } {
  const result = openGuestDb().prepare("UPDATE rooms SET archived_at = NULL WHERE id = ?").run(roomId);
  const room = readRoom(roomId, { includeArchived: true });
  if (room === undefined) return { ok: false, code: "not_found", message: "房间不存在" };
  if (Number(result.changes) > 0) {
    void log.info("rooms", "restoreRoom", "房间已从归档恢复", { details: { roomId } });
  }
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
  /** 0039：经 Bearer API 送来的来源标签（路由层组装好传入）；缺省 = 界面通道，落 NULL。只进这一列，不参与任何判定。 */
  via?: RoomMessageVia;
  /**
   * 投影特例（D4）：agent 这轮没说话 → 落 `state="no_text"` 的空文本行（时间线可见，不冒充回复）。
   * 只有 no_text 允许空文本；其余状态空文本照旧拒绝。
   */
  state?: string;
}): Promise<{ ok: true; message: RoomMessage } | { ok: false; code: string; message: string }> {
  const state = input.state ?? "logged";
  const body = input.text.trim();
  if (body === "" && state !== "no_text") return { ok: false, code: "invalid_request", message: "text 不能为空" };
  const db = openGuestDb();
  const room = db.prepare("SELECT id FROM rooms WHERE id = ? AND archived_at IS NULL").get(input.roomId);
  if (room === undefined) return { ok: false, code: "not_found", message: "房间不存在" };

  // @ 解析的成员表：agent 显示名（agent.json.name）+ user 显示名（owner=profile 名，其余=username）
  // ——与注入署名、GET 下发共用一处解析（B5 起 owner 认 profile 名）。
  const names = await memberDisplayNames(input.roomId);
  const members: MentionMember[] = readMembers(input.roomId).map((member) => ({
    principalType: member.principalType,
    principalId: member.principalId,
    name: names.get(`${member.principalType}:${member.principalId}`) ?? member.principalId,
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
      // via_json：有 via 才序列化；缺省 NULL（界面通道）。列是纯数据，这里零分支、零判定（铁律）。
      const viaJson = input.via === undefined ? null : JSON.stringify(input.via);
      db.prepare(
        "INSERT INTO room_messages(id, room_id, seq, author_type, author_id, text, mention_json, trigger_seq, state, via_json, created_at)"
        + " VALUES(?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
      ).run(id, input.roomId, nextSeq, input.authorType, input.authorId, body, JSON.stringify(mentions), state, viaJson, at);
      return {
        id, roomId: input.roomId, seq: nextSeq, authorType: input.authorType, authorId: input.authorId,
        text: body, mentions, state, createdAt: at,
        ...(input.via !== undefined ? { via: input.via } : {}),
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

// ---- 回合队列（R1 · B2）：room_turns 的唯一读写实现 ----

const turnRowOf = (row: Record<string, unknown>): RoomTurn => {
  const notifyAgentId = text(row, "notify_agent_id");
  const sessionId = text(row, "session_id");
  const updatedAt = text(row, "updated_at");
  const finishedAt = text(row, "finished_at");
  const state = text(row, "state");
  return {
    id: String(row.id ?? ""),
    roomId: String(row.room_id ?? ""),
    agentId: String(row.agent_id ?? ""),
    triggerSeq: num(row, "trigger_seq") ?? 0,
    // skipped（0034）是合法终态：移出成员时 removeMember 结算；未知 state 仍归一 queued（防御，
    // 漏标会把 skipped 静默归回 queued 再跑一次 —— 02-design §风险 2）。
    state: state === "running" || state === "done" || state === "error" || state === "skipped" ? state : "queued",
    ...(notifyAgentId !== undefined && notifyAgentId !== "" ? { notifyAgentId } : {}),
    ...(sessionId !== undefined && sessionId !== "" ? { sessionId } : {}),
    createdAt: String(row.created_at ?? ""),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  };
};

/**
 * 排队（合并规则的任务书 §1 / 37 §3.2，一处实现）：同 Agent 已有 queued turn →
 * `trigger_seq` 取较大（一次回复覆盖多条 @），`notify_agent_id` 保留第一个 agent 触发者
 * （合并时新触发者若为 agent 且尚无 → 补填；不覆盖已有的，D1 从简 + log 观察）。
 * 不新建行的意义：验收 6“只跑一次”由此保证。
 */
export function upsertQueuedTurn(input: {
  roomId: string;
  agentId: string;
  triggerSeq: number;
  notifyAgentId?: string;
}): RoomTurn {
  const db = openGuestDb();
  return tx(db, () => {
    const existing = db
      .prepare("SELECT * FROM room_turns WHERE room_id = ? AND agent_id = ? AND state = 'queued' ORDER BY created_at LIMIT 1")
      .get(input.roomId, input.agentId) as Record<string, unknown> | undefined;
    const at = nowIso();
    if (existing !== undefined) {
      const turn = turnRowOf(existing);
      const mergedSeq = Math.max(turn.triggerSeq, input.triggerSeq);
      const notify = turn.notifyAgentId ?? input.notifyAgentId;
      db.prepare("UPDATE room_turns SET trigger_seq = ?, notify_agent_id = ?, updated_at = ? WHERE id = ?").run(
        mergedSeq, notify ?? null, at, turn.id,
      );
      return {
        ...turn,
        triggerSeq: mergedSeq,
        ...(notify !== undefined && notify !== "" ? { notifyAgentId: notify } : {}),
        updatedAt: at,
      };
    }
    const id = `rt-${randomUUID()}`;
    db.prepare(
      "INSERT INTO room_turns(id, room_id, agent_id, trigger_seq, state, notify_agent_id, created_at) VALUES(?, ?, ?, ?, 'queued', ?, ?)",
    ).run(id, input.roomId, input.agentId, input.triggerSeq, input.notifyAgentId ?? null, at);
    return {
      id, roomId: input.roomId, agentId: input.agentId, triggerSeq: input.triggerSeq, state: "queued" as const,
      ...(input.notifyAgentId !== undefined && input.notifyAgentId !== "" ? { notifyAgentId: input.notifyAgentId } : {}),
      createdAt: at,
    };
  });
}

/**
 * 抢占队首（任务书 §1“DB 事务抢占”）：`BEGIN IMMEDIATE` 内取 trigger_seq 最小的 queued，
 * 翻成 running。partial UNIQUE(room_id) WHERE state='running' 是防御纵深 —— 正常路径
 * 靠“事务内先查 running”返回 undefined（调用方记 debug log，D1 追加项）；
 * 撞索引说明分配被并发绕过（不该发生）→ 抛出去当系统性问题（与 seq 撞索引同一处理思路）。
 */
export function tryClaimNextTurn(roomId: string): RoomTurn | undefined {
  const db = openGuestDb();
  return tx(db, () => {
    const runningRow = db
      .prepare("SELECT id FROM room_turns WHERE room_id = ? AND state = 'running' LIMIT 1")
      .get(roomId);
    if (runningRow !== undefined) return undefined; // 有人在跑：由收尾的 tryRunNext 链式拉起
    const next = db
      .prepare("SELECT * FROM room_turns WHERE room_id = ? AND state = 'queued' ORDER BY trigger_seq, created_at LIMIT 1")
      .get(roomId) as Record<string, unknown> | undefined;
    if (next === undefined) return undefined;
    const turn = turnRowOf(next);
    const at = nowIso();
    // B7 · Fix 4：检查 UPDATE 结果 —— 0 行说明那条已不是 queued（防御纵深；
    // BEGIN IMMEDIATE 下 SELECT 与 UPDATE 同事务，当前不可达，但“假定一定命中”是下一个
    // 静默错的温床：返回假 running 会让执行器去跑一条不属于它的回合。
    const update = db
      .prepare("UPDATE room_turns SET state = 'running', updated_at = ? WHERE id = ? AND state = 'queued'")
      .run(at, turn.id);
    if (Number(update.changes) === 0) {
      void log.debug("rooms", "tryClaim", "抢占 UPDATE 未命中（行状态已变），返回 undefined", {
        details: { roomId, turnId: turn.id },
      });
      return undefined;
    }
    return { ...turn, state: "running" as const, updatedAt: at };
  });
}

/**
 * 回合收尾：翻终态（done/error）。finally 语义的一部分 —— 单条失败不卡队列。
 * 守卫（0034 architect 拍板）：只翻 running —— 返回 false = 该回合已被外部结算
 * （removeMember 移出翻 skipped / 启动复位翻 error），调用方不得再做后续收尾动作
 * （不广播、不通知），否则会把 skipped 覆盖回 done。
 */
export function finishRoomTurn(turnId: string, state: "done" | "error"): boolean {
  const db = openGuestDb();
  const at = nowIso();
  const result = db
    .prepare("UPDATE room_turns SET state = ?, finished_at = ?, updated_at = ? WHERE id = ? AND state = 'running'")
    .run(state, at, at, turnId);
  return Number(result.changes) > 0;
}

/**
 * 启动期一次性复位（B7 · Fix 1，architect 2026-12-13 拍板）：进程刚起，内存里不可能有真跑的回合 ——
 * room_turns 里残留的 running 必是上次进程中途退出（kill/崩溃/断电）留下的，语义等价“这轮已失败”。
 * 不复位它们，tryClaimNextTurn 会让路到天荒地老：该房间所有 @ 只入队不执行、零报错（静默死）。
 *
 * 只在 server.ts 启动序列里调一次；幂等（重复执行 0 行）。**不在 claim 里做**：claim 是热路径，
 * 且运行中的内存态与残留只在“进程刚起”才能区分 —— 那一刻之后本函数再跑就是误杀。
 */
export function resetStaleRunningTurns(): { changed: number; roomIds: string[] } {
  const db = openGuestDb();
  const roomIds = (db.prepare("SELECT DISTINCT room_id FROM room_turns WHERE state = 'running'").all() as Array<
    Record<string, unknown>
  >).map((row) => String(row.room_id ?? ""));
  if (roomIds.length === 0) return { changed: 0, roomIds: [] };
  const at = nowIso();
  const result = db.prepare(
    "UPDATE room_turns SET state = 'error', updated_at = ?, finished_at = ? WHERE state = 'running'",
  ).run(at, at);
  return { changed: Number(result.changes), roomIds };
}

/** 首跑建会话后回填（D3：agent_session 的登记处，“child 数” = 该房该 Agent 非空 session_id 的去重数）。 */
export function setRoomTurnSession(turnId: string, sessionId: string): void {
  const db = openGuestDb();
  db.prepare("UPDATE room_turns SET session_id = ?, updated_at = ? WHERE id = ? AND session_id IS NULL").run(
    sessionId, nowIso(), turnId,
  );
}

/** 该 Agent 在本房间的既有 agent_session（复用判据：任意一条历史 turn 的非空 session_id）。 */
export function readAgentRoomSession(roomId: string, agentId: string): string | undefined {
  const row = openGuestDb()
    .prepare("SELECT session_id FROM room_turns WHERE room_id = ? AND agent_id = ? AND session_id IS NOT NULL ORDER BY created_at DESC LIMIT 1")
    .get(roomId, agentId) as { session_id?: unknown } | undefined;
  const id = row?.session_id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** 该 Agent 在本房间的已读游标（无行 = 0：首次被 @ 从头注入）。 */
export function readAgentCursor(roomId: string, agentId: string): number {
  const row = openGuestDb()
    .prepare("SELECT read_seq FROM room_cursors WHERE room_id = ? AND consumer_type = 'agent' AND consumer_id = ?")
    .get(roomId, agentId) as { read_seq?: unknown } | undefined;
  const seq = row?.read_seq;
  return typeof seq === "number" ? seq : 0;
}

/** 注入完成后推进游标（验收 3 的 read_seq 前进）。UPSERT：首次写也成立。 */
export function setAgentCursor(roomId: string, agentId: string, readSeq: number): void {
  const db = openGuestDb();
  db.prepare(
    "INSERT INTO room_cursors(room_id, consumer_type, consumer_id, read_seq, updated_at) VALUES(?, 'agent', ?, ?, ?)"
    + " ON CONFLICT(room_id, consumer_type, consumer_id) DO UPDATE SET read_seq = excluded.read_seq, updated_at = excluded.updated_at",
  ).run(roomId, agentId, readSeq, nowIso());
}

/**
 * user 已读游标推进（B7 · Fix 2，architect 2026-12-13 拍板）：语义 = 房主显式「我看到 seq=N 了」，
 * 唯一写入口 POST /api/rooms/:id/read —— 不用 GET 带副作用。agent 游标由调度器注入后自动写，
 * user 游标是显式动作：两个函数分开，谁在什么时候写不混。返回**夹过之后**的实际值。
 *
 * seq 夹到当前最大消息 seq（空房间夹到 0）：不造未来值 —— 游标不能指向不存在的消息。
 * 不设单调下限（协议 §3.13：无参考/实测依据不自创约束；R1 无「标未读」需求，回退是显式行为）。
 */
export function setUserCursor(roomId: string, userId: string, seq: number): number {
  const db = openGuestDb();
  const maxRow = db.prepare("SELECT MAX(seq) AS max_seq FROM room_messages WHERE room_id = ?").get(roomId) as
    | Record<string, unknown>
    | undefined;
  const capped = Math.min(seq, (maxRow === undefined ? undefined : num(maxRow, "max_seq")) ?? 0);
  db.prepare(
    "INSERT INTO room_cursors(room_id, consumer_type, consumer_id, read_seq, updated_at) VALUES(?, 'user', ?, ?, ?)"
    + " ON CONFLICT(room_id, consumer_type, consumer_id) DO UPDATE SET read_seq = excluded.read_seq, updated_at = excluded.updated_at",
  ).run(roomId, userId, capped, nowIso());
  return capped;
}

/**
 * 最近一条**还没被答过**的 mention（D1 第三行 / architect 2026-12-12 复核修订）：
 * 用户发言时用它判定“叫他人”——作者是 Agent 就唤醒它（用户答复裁判的闭环）。
 *
 * 窗口 = 「(用户上一条发言, 当前这条消息) 之间」的 mention —— 那才是“还没答的”：
 * 用户答完之后再发言，之前的 mention 已被“越过”，不再重复唤醒
 * （否则 seq5 @ 他一次，seq50/51/52 每条都白唤醒一次，且唤醒理由是假的）。
 * 子查询带 `seq < 当前`：本查询发生在当前消息 append **之后**，不排除它窗口就恒空、闭环失效。
 * 用户首次发言 → 子查询 0 → 窗口是全部历史（正确）。
 * 多个 Agent 都在窗口内 @ 过他：只唤醒最近一个（R1 接受，todo 登记遗留）。
 */
export function latestUnansweredMentionOf(roomId: string, userId: string, currentSeq: number): RoomMessage | undefined {
  const row = openGuestDb()
    .prepare(
      "SELECT * FROM room_messages WHERE room_id = ? AND json_valid(mention_json)"
      + " AND ? IN (SELECT CAST(j.value AS TEXT) FROM json_each(room_messages.mention_json, '$.users') j)"
      + " AND seq > COALESCE((SELECT MAX(seq) FROM room_messages"
      + "   WHERE room_id = ? AND author_type = 'user' AND author_id = ? AND seq < ?), 0)"
      + " ORDER BY seq DESC LIMIT 1",
    )
    .get(roomId, userId, roomId, userId, currentSeq) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : messageRowOf(row);
}

/** 排除一个作者（B8）：注入增量不回读本 Agent 自己的投影。 */
export interface RoomMessageExclusion {
  authorType: RoomMessage["authorType"];
  authorId: string;
}

/**
 * 读一段增量（seq 升序）：`from < seq <= to`，注入边界（任务书 §3）。
 * `exclude`（B8，可选）：排除某作者的消息。机理：投影写在游标推进之前，seq ≥ trigger_seq+1 > cursor，
 * 不排则下一轮必含自己上一轮的投影（Agent 把自己的旧回复当新消息）。只排查询侧、存储不动（投影别人照读）。
 */
export function readRoomMessagesBetween(
  roomId: string,
  from: number,
  to: number,
  exclude?: RoomMessageExclusion,
): RoomMessage[] {
  const rows = openGuestDb()
    .prepare(
      "SELECT * FROM room_messages WHERE room_id = ? AND seq > ? AND seq <= ?"
      + (exclude !== undefined ? " AND NOT (author_type = ? AND author_id = ?)" : "")
      + " ORDER BY seq",
    )
    .all(
      roomId, from, to,
      ...(exclude !== undefined ? [exclude.authorType, exclude.authorId] : []),
    ) as Array<Record<string, unknown>>;
  return rows.map(messageRowOf);
}
