// 邀请码（契约 §1）：生成、列表、改、轮换、撤销、有效性判定。
//
// 事实：
// - `code` 12 位，字符表去掉易混字符（`I L O U 0 1`）；库里存**明文**（主人要复制给访客）；
// - 有效性判定是**纯函数** `inviteProblem()`（backend 2.7）：HTTP 层只把它翻成 401 `invite_invalid`；
// - `rotate` = 换 code（旧 code 立刻查不到）；`revoke` = 写 `revokedAt`（旧 token 保留，契约 §1）；
// - `uses` 只在注册成功时 +1，且与建用户同一个事务（见 `users.ts` 的 `registerGuestUser`）。
import { randomInt, randomUUID } from "node:crypto";
import { guestError, isGuestError, type GuestError } from "./errors.ts";
import { nowIso, num, openGuestDb, text } from "./db.ts";
import type { Role } from "../grants.ts";
import { parseScopes, type InviteScope } from "./scope.ts";

/** 字符表：26 个大写字母去掉 `I L O U`（22）+ 数字 `2..9`（8）= 30 个。 */
export const INVITE_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
export const INVITE_CODE_LENGTH = 12;
export const INVITE_TTL_DAYS = 30;

/** 生成一个邀请码（`randomInt` 带拒绝采样，不引入模偏差）。 */
export function newInviteCode(): string {
  let out = "";
  for (let i = 0; i < INVITE_CODE_LENGTH; i += 1) {
    // `noUncheckedIndexedAccess` 下下标是 `string | undefined`；字符表非空，`?? ""` 只是类型收窄。
    out += INVITE_CODE_ALPHABET[randomInt(INVITE_CODE_ALPHABET.length)] ?? "";
  }
  return out;
}

export type Invite = {
  id: string;
  code: string;
  note?: string;
  /** 组名（T4b/c · 0071）：可选、只用于显示；`note` 不动（两者互不覆盖）。 */
  name?: string;
  allowed: InviteScope[];
  /** 契约 §1：v1 写操作全关，固定 true。 */
  readOnly: true;
  /**
   * 这个码的**角色**（D2）：`viewer`（默认，只读）或 `editor`（可写）。
   * 注册时落成一条 `grant(agent, user, role)`；工具集由角色算（`toolNamesForRole`），不再有"临时全开"。
   */
  role: Role;
  /**
   * 邀请码携带的**房间**（R3 · Task 0055，设计 0010/07 §3）：与 `allowed` **不再互斥**，
   * 一个邀请码可同时携带 Agent 与房间（0..N）。注册时逐个入房（`room_members`，不走 grants）。
   * 读侧：`rooms_json` 优先，缺失时回落老的 `room_id` 列（只读兼容）。
   */
  rooms: Array<{ roomId: string }>;
  /**
   * **派生字段**（兼容旧代码）：`rooms[0]?.roomId`。新写不产生 `room_id` 列；
   * 只在读侧把老行折叠成这个形状（publicInvite 旧字段、rotate 的房间码拦截、既有测试用它）。
   * 0056 重写分享入口后，调用方应改用 `rooms` / `invitesOfRoom()`。
   */
  roomId?: string;
  autoReply: boolean;
  requireApproval: boolean;
  expiresAt: string;
  maxUses?: number;
  uses: number;
  rotatedAt?: string;
  revokedAt?: string;
  createdAt: string;
};

export type InviteProblem = "revoked" | "expired" | "exhausted";

const boolOf = (value: number | undefined): boolean => value === 1;

/** `rooms_json` → `[{roomId}]`；形状不合法 → `undefined`（调用方回落老列，不猜）。 */
export function parseRooms(raw: string | undefined): Array<{ roomId: string }> | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const rooms: Array<{ roomId: string }> = [];
    for (const item of parsed) {
      const roomId = typeof item === "object" && item !== null ? (item as { roomId?: unknown }).roomId : undefined;
      if (typeof roomId !== "string" || roomId.trim() === "") return undefined;
      if (!rooms.some((room) => room.roomId === roomId.trim())) rooms.push({ roomId: roomId.trim() });
    }
    return rooms;
  } catch {
    return undefined;
  }
}

/** 合并两路房间输入（`rooms` 与兼容的 `roomId`），按 roomId 去重保序。 */
function mergeRooms(rooms: Array<{ roomId: string }> | undefined, legacyRoomId: string | undefined): Array<{ roomId: string }> {
  const out: Array<{ roomId: string }> = [];
  for (const room of [...(rooms ?? []), ...(legacyRoomId !== undefined ? [{ roomId: legacyRoomId }] : [])]) {
    const roomId = typeof room?.roomId === "string" ? room.roomId.trim() : "";
    if (roomId === "" || out.some((item) => item.roomId === roomId)) continue;
    out.push({ roomId });
  }
  return out;
}

/** 老 `room_id` 列 → `[{roomId}]`（只读兼容；新写不再产生这一列）。 */
function roomsFromLegacy(roomId: string | undefined): Array<{ roomId: string }> {
  return roomId !== undefined && roomId.trim() !== "" ? [{ roomId: roomId.trim() }] : [];
}

/** 存量行没有 `role`（迁移前建的码）→ 按 `viewer` 对待（默认只读，最保守）。 */
const roleOf = (value: string | undefined): Role =>
  value === "editor" || value === "runner" || value === "owner" ? value : "viewer";

/** SQLite 行 → Invite（**唯一映射**：事务内复查也用它，不另写一份）。 */
export function inviteFromRow(row: Record<string, unknown>): Invite | undefined {
  const id = text(row, "id");
  const code = text(row, "code");
  const expiresAt = text(row, "expires_at");
  const createdAt = text(row, "created_at");
  if (id === undefined || code === undefined || expiresAt === undefined || createdAt === undefined) return undefined;
  const allowedRaw = text(row, "allowed_json");
  let allowed: InviteScope[] = [];
  if (allowedRaw !== undefined) {
    try {
      allowed = parseScopes(JSON.parse(allowedRaw)) ?? [];
    } catch {
      allowed = [];
    }
  }
  const note = text(row, "note");
  const name = text(row, "name");
  const maxUses = num(row, "max_uses");
  /*
   * 房间容器（Task 0055）：`rooms_json` 优先；老行没有它 → 回落 `room_id`。
   * 解析失败/形状不对 → 回落到 room_id（不猜、不编，与 parseScopes 同口径）。
   */
  const rooms = parseRooms(text(row, "rooms_json")) ?? roomsFromLegacy(text(row, "room_id"));
  const rotatedAt = text(row, "rotated_at");
  const revokedAt = text(row, "revoked_at");
  return {
    id,
    code,
    ...(note !== undefined && note !== "" ? { note } : {}),
    ...(name !== undefined && name !== "" ? { name } : {}),
    allowed,
    readOnly: true,
    role: roleOf(text(row, "role")),
    rooms,
    ...(rooms.length > 0 ? { roomId: rooms[0]!.roomId } : {}),
    autoReply: boolOf(num(row, "auto_reply")),
    requireApproval: boolOf(num(row, "require_approval")),
    expiresAt,
    ...(maxUses !== undefined ? { maxUses } : {}),
    uses: num(row, "uses") ?? 0,
    ...(rotatedAt !== undefined ? { rotatedAt } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
    createdAt,
  };
}

/** 邀请码还能不能用（纯函数；`now` 可注入，测试不依赖墙上时间）。 */
export function inviteProblem(invite: Invite, now: Date = new Date()): InviteProblem | undefined {
  if (invite.revokedAt !== undefined) return "revoked";
  if (Date.parse(invite.expiresAt) <= now.getTime()) return "expired";
  if (invite.maxUses !== undefined && invite.uses >= invite.maxUses) return "exhausted";
  return undefined;
}

export type CreateInviteInput = {
  note?: string;
  /** 组名（可选，只显示，不参与授权）。 */
  name?: string;
  expiresAt?: string;
  maxUses?: number;
  allowed: InviteScope[];
  /**
   * 邀请码携带的房间（Task 0055）：可 0..N，与 `allowed` 并存。房间存在性由调用方负责
   * （share 接口先 readRoom；本模块不反向依赖 rooms/store，避免依赖环）。
   */
  rooms?: Array<{ roomId: string }>;
  /**
   * **兼容输入**（老 share 入口用它）：等价于 `rooms: [{ roomId }]`；与 `rooms` 同给时合并去重。
   * 0056 重写分享入口后会删掉这个输入。
   */
  roomId?: string;
  autoReply?: boolean;
  requireApproval?: boolean;
  /** 码的角色（D2）：`viewer`（默认）或 `editor`。 */
  role?: Role;
};

const MAX_NOTE = 200;

/** 创建邀请码。`allowed` 的存在性校验在 `scope.validateScopes()`（调用方先跑它）。 */
export function createInvite(input: CreateInviteInput): Invite | GuestError {
  const note = input.note?.trim() ?? "";
  if (note.length > MAX_NOTE) return guestError("invalid_request", `note 最多 ${MAX_NOTE} 字`, 400);
  // 组名（0071）：可选、与 note 同一长度上限（不新造数字）；空串 = 没名字。
  const name = input.name?.trim() ?? "";
  if (name.length > MAX_NOTE) return guestError("invalid_request", `name 最多 ${MAX_NOTE} 字`, 400);
  const expiresAt = input.expiresAt ?? new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString();
  if (Number.isNaN(Date.parse(expiresAt))) return guestError("invalid_request", "expiresAt 需要 ISO 时间（如 2026-01-31T00:00:00.000Z）", 400);
  if (input.maxUses !== undefined && (!Number.isInteger(input.maxUses) || input.maxUses < 1)) {
    return guestError("invalid_request", "maxUses 需为 >=1 的整数（不给 = 不限）", 400);
  }
  /*
   * 容器校验（Task 0055，设计 0010/07 §3）：`allowed` 与 `rooms` **不再互斥**，可同时非空；
   * 但一个邀请码至少要携带一样东西（Agent 或房间）——否则它只是"空券"，注册/登录都无处可去。
   */
  const rooms = mergeRooms(input.rooms, input.roomId);
  if (input.allowed.length === 0 && rooms.length === 0) {
    return guestError("invalid_request", "邀请码至少要包含一个 Agent（allowed）或一个房间（rooms）", 400);
  }

  const db = openGuestDb();
  // code 唯一：碰撞概率极低，但撞上时不能把 500 抛给用户 —— 重试几次再报错。
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const invite: Invite = {
      id: `gi-${randomUUID()}`,
      code: newInviteCode(),
      ...(note !== "" ? { note } : {}),
      ...(name !== "" ? { name } : {}),
      allowed: input.allowed,
      readOnly: true,
      role: input.role ?? "viewer",
      rooms,
      ...(rooms.length > 0 ? { roomId: rooms[0]!.roomId } : {}),
      autoReply: input.autoReply === true,
      requireApproval: input.requireApproval === true,
      expiresAt,
      ...(input.maxUses !== undefined ? { maxUses: input.maxUses } : {}),
      uses: 0,
      createdAt: nowIso(),
    };
    try {
      db.prepare(
        `INSERT INTO guest_invites(id, code, note, name, allowed_json, read_only, auto_reply, require_approval,
           expires_at, max_uses, uses, rotated_at, revoked_at, created_at, role, rooms_json)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
      ).run(
        invite.id, invite.code, invite.note ?? null, invite.name ?? null, JSON.stringify(invite.allowed), 1,
        invite.autoReply ? 1 : 0, invite.requireApproval ? 1 : 0, invite.expiresAt,
        invite.maxUses ?? null, invite.uses, invite.createdAt, invite.role, JSON.stringify(invite.rooms),
      );
      return invite;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  return guestError("invite_code_conflict", "邀请码生成冲突，请重试", 409);
}

/** 全部邀请码（新建在前）。 */
export function listInvites(): Invite[] {
  const rows = openGuestDb().prepare("SELECT * FROM guest_invites ORDER BY created_at DESC").all();
  return rows.flatMap((row) => {
    const invite = inviteFromRow(row);
    return invite === undefined ? [] : [invite];
  });
}

export function readInvite(id: string): Invite | undefined {
  const row = openGuestDb().prepare("SELECT * FROM guest_invites WHERE id = ?").get(id);
  return row === undefined ? undefined : inviteFromRow(row);
}

/**
 * 邀请码上的角色（R3-P1 · Task 0049）：工具守卫与身份段共用这一份。
 *
 * 读不到按 `viewer`——与工具下发的兜底同一口径（最保守）：
 * 一张已删的邀请码不得因为"查不到"而变成"没限制"。
 */
export function inviteRoleOf(inviteId: string): Role {
  return readInvite(inviteId)?.role ?? "viewer";
}

/** 按 code 查（注册/登录/公开探测都走它；轮换后旧 code 自然查不到）。 */
export function readInviteByCode(code: string): Invite | undefined {
  const row = openGuestDb().prepare("SELECT * FROM guest_invites WHERE code = ?").get(code.trim().toUpperCase());
  return row === undefined ? undefined : inviteFromRow(row);
}

export type UpdateInviteInput = {
  note?: string | null;
  /** 组名（0071）：`null`/空串 = 清除；长度上限与 note 相同。 */
  name?: string | null;
  expiresAt?: string;
  maxUses?: number | null;
  allowed?: InviteScope[];
  /**
   * 房间容器（Task 0055，Q5）：**整体替换**（可增可减）。减房间 = 停新注册，
   * 既有成员保留（不踢人；成员关系在 `room_members`，与本表无关）。
   */
  rooms?: Array<{ roomId: string }>;
  autoReply?: boolean;
  requireApproval?: boolean;
  role?: Role;
};

/** 改邀请码（只动给了的字段）。撤销/轮换有专用入口，不在这里。 */
export function updateInvite(id: string, patch: UpdateInviteInput): Invite | GuestError {
  const current = readInvite(id);
  if (current === undefined) return guestError("invite_not_found", "找不到这个邀请码", 404);
  const next: Invite = { ...current };
  if (patch.note !== undefined) {
    const note = patch.note === null ? "" : patch.note.trim();
    if (note.length > MAX_NOTE) return guestError("invalid_request", `note 最多 ${MAX_NOTE} 字`, 400);
    if (note === "") delete next.note; else next.note = note;
  }
  if (patch.name !== undefined) {
    const name = patch.name === null ? "" : patch.name.trim();
    if (name.length > MAX_NOTE) return guestError("invalid_request", `name 最多 ${MAX_NOTE} 字`, 400);
    if (name === "") delete next.name; else next.name = name;
  }
  if (patch.expiresAt !== undefined) {
    if (Number.isNaN(Date.parse(patch.expiresAt))) return guestError("invalid_request", "expiresAt 需要 ISO 时间", 400);
    next.expiresAt = patch.expiresAt;
  }
  if (patch.maxUses !== undefined) {
    if (patch.maxUses === null) delete next.maxUses;
    else if (!Number.isInteger(patch.maxUses) || patch.maxUses < 1) return guestError("invalid_request", "maxUses 需为 >=1 的整数", 400);
    else next.maxUses = patch.maxUses;
  }
  /*
   * 容器（Task 0055）：`allowed` 与 `rooms` 都可改，**不再有互斥**；
   * 但改完后仍要求「至少一个容器」（否则是空券）。`rooms` 是**整体替换**：可增可减。
   */
  if (patch.allowed !== undefined) next.allowed = patch.allowed;
  if (patch.rooms !== undefined) {
    const rooms: Array<{ roomId: string }> = [];
    for (const room of patch.rooms) {
      const roomId = typeof room?.roomId === "string" ? room.roomId.trim() : "";
      if (roomId === "") return guestError("invalid_request", "rooms 里每项都需要非空 roomId", 400);
      if (!rooms.some((item) => item.roomId === roomId)) rooms.push({ roomId });
    }
    next.rooms = rooms;
  }
  if (next.allowed.length === 0 && next.rooms.length === 0) {
    return guestError("invalid_request", "邀请码至少要包含一个 Agent（allowed）或一个房间（rooms）", 400);
  }
  if (next.rooms.length > 0) next.roomId = next.rooms[0]!.roomId; else delete next.roomId;
  if (patch.autoReply !== undefined) next.autoReply = patch.autoReply;
  if (patch.role !== undefined) next.role = patch.role;
  if (patch.requireApproval !== undefined) next.requireApproval = patch.requireApproval;
  openGuestDb().prepare(
    `UPDATE guest_invites SET note = ?, name = ?, allowed_json = ?, auto_reply = ?, require_approval = ?,
       expires_at = ?, max_uses = ?, role = ?, rooms_json = ? WHERE id = ?`,
  ).run(
    next.note ?? null, next.name ?? null, JSON.stringify(next.allowed), next.autoReply ? 1 : 0, next.requireApproval ? 1 : 0,
    next.expiresAt, next.maxUses ?? null, next.role, JSON.stringify(next.rooms), next.id,
  );
  return next;
}

/** 轮换：换新 code + 写 `rotatedAt`。旧 code 立刻失效（按 code 查不到）。 */
export function rotateInvite(id: string): Invite | GuestError {
  const current = readInvite(id);
  if (current === undefined) return guestError("invite_not_found", "找不到这个邀请码", 404);
  // 房间码设拦（#125）：房间轮换语义是撤旧建新（唯一实现在 rooms/share.ts），
  // 原地换 code 会留下未撤销的旧行，破坏「一房一条未撤销房码」不变量（latestRoomInvite 只取最新一条）。
  // 检查必须在任何 UPDATE 之前：失败路径不含写语句，才谈得上“无副作用”。
  // （活性验证已做：本检查临时移到 UPDATE 之后时，“房间码 rotate 被拒”单测变红，证明它测的是位置。）
  if (current.roomId !== undefined) {
    return guestError("invalid_request", "房间链接的轮换在房间的分享卡片里；这个接口只管普通邀请码", 400);
  }
  const db = openGuestDb();
  const rotatedAt = nowIso();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = newInviteCode();
    try {
      db.prepare("UPDATE guest_invites SET code = ?, rotated_at = ? WHERE id = ?").run(code, rotatedAt, id);
      return { ...current, code, rotatedAt };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }
  return guestError("invite_code_conflict", "邀请码生成冲突，请重试", 409);
}

/** 撤销：停止新注册；已有 token 保留（契约 §1）。重复撤销是幂等空操作。 */
export function revokeInvite(id: string): Invite | GuestError {
  const current = readInvite(id);
  if (current === undefined) return guestError("invite_not_found", "找不到这个邀请码", 404);
  if (current.revokedAt !== undefined) return current;
  const revokedAt = nowIso();
  openGuestDb().prepare("UPDATE guest_invites SET revoked_at = ? WHERE id = ?").run(revokedAt, id);
  return { ...current, revokedAt };
}

/** 撤销后恢复（契约 §7 的 PATCH 允许改开关；撤销是可逆的状态位，不是删除）。 */
export function unrevokeInvite(id: string): Invite | GuestError {
  const current = readInvite(id);
  if (current === undefined) return guestError("invite_not_found", "找不到这个邀请码", 404);
  if (current.revokedAt === undefined) return current;
  openGuestDb().prepare("UPDATE guest_invites SET revoked_at = NULL WHERE id = ?").run(id);
  return {
    id: current.id,
    code: current.code,
    ...(current.note !== undefined ? { note: current.note } : {}),
    ...(current.name !== undefined ? { name: current.name } : {}),
    allowed: current.allowed,
    readOnly: true,
    role: current.role,
    rooms: current.rooms,
    ...(current.roomId !== undefined ? { roomId: current.roomId } : {}),
    autoReply: current.autoReply,
    requireApproval: current.requireApproval,
    expiresAt: current.expiresAt,
    ...(current.maxUses !== undefined ? { maxUses: current.maxUses } : {}),
    uses: current.uses,
    ...(current.rotatedAt !== undefined ? { rotatedAt: current.rotatedAt } : {}),
    createdAt: current.createdAt,
  };
}

/** 注册时在**同一事务**里占一个名额（名额用尽要当场拒绝，见 `users.registerGuestUser`）。 */
export function consumeInviteUse(inviteId: string): void {
  openGuestDb().prepare("UPDATE guest_invites SET uses = uses + 1 WHERE id = ?").run(inviteId);
}

/** 某邀请码下的访客会话数（M2 才写 `guest_sessions`；M1 恒为 0，主人列表要能显示这个单位）。 */
export function countSessionsOfInvite(inviteId: string): number {
  const row = openGuestDb().prepare("SELECT COUNT(*) AS n FROM guest_sessions WHERE invite_id = ?").get(inviteId);
  return num(row ?? {}, "n") ?? 0;
}

/** 某邀请码下的用户数（列表页的 `users` 列；同一事务外只读）。 */
export function countUsersOfInvite(inviteId: string): number {
  const row = openGuestDb().prepare("SELECT COUNT(*) AS n FROM guest_users WHERE invite_id = ?").get(inviteId);
  return num(row ?? {}, "n") ?? 0;
}

/**
 * 某房间当前未撤销的最新一条房码 ——「当前有效链接」的**唯一事实源**（0033，architect 2026-12-14 拍板：
 * 不设 rooms 表指针列（architect 2026-12-14 拍板：指针列是第二份状态，
 * unrevoke 这类旁路会漏同步）。
 * 有效期/名额判定不在本函数（调用方走 inviteProblem）。
 */
/**
 * 把某个房间**加入**邀请码（Task 0056，唯一实现；routes 只调用它）。
 * 幂等：已经在 rooms 里就原样返回，不重复写、不改动其他房间/ allowed。
 */
export function addRoomToInvite(inviteId: string, roomId: string): Invite | GuestError {
  const current = readInvite(inviteId);
  if (current === undefined) return guestError("invite_not_found", "找不到这个邀请码", 404);
  const room = roomId.trim();
  if (room === "") return guestError("invalid_request", "roomId 不能为空", 400);
  if (current.rooms.some((item) => item.roomId === room)) return current;
  return updateInvite(inviteId, { rooms: [...current.rooms, { roomId: room }] });
}

/**
 * 把某个房间**从邀请码移出**（Task 0056，唯一实现）。
 *
 * 语义（用户 2026-12-16 拍板）：移出后若 `allowed` 也为空、且 rooms 也空 → **整条撤销**
 * （这条码本来就只为这间房存在）；否则**只移出**——码继续有效，它分享的 Agent 不受影响。
 * 不含本房 → 幂等 no-op（返回 revoked:false）。
 */
export function removeRoomFromInvite(
  inviteId: string,
  roomId: string,
): { invite: Invite; revoked: boolean } | GuestError {
  const current = readInvite(inviteId);
  if (current === undefined) return guestError("invite_not_found", "找不到这个邀请码", 404);
  const room = roomId.trim();
  const remaining = current.rooms.filter((item) => item.roomId !== room);
  if (remaining.length === current.rooms.length) return { invite: current, revoked: false };
  if (remaining.length === 0 && current.allowed.length === 0) {
    const revoked = revokeInvite(inviteId);
    if (isGuestError(revoked)) return revoked;
    return { invite: revoked, revoked: true };
  }
  const updated = updateInvite(inviteId, { rooms: remaining });
  if (isGuestError(updated)) return updated;
  return { invite: updated, revoked: false };
}

/**
 * 包含这个房间的**全部**邀请码（未撤销；Task 0055，Q1：一房可被多个码包含）。
 *
 * 判据走 `invite.rooms`（读侧已把老 `room_id` 列折叠进 rooms），**不再依赖 `room_id` 列**——
 * 新写只写 `rooms_json`，按列查会漏。量小（主人视角），一次性扫描可接受（设计 §3 方案 A）。
 */
export function invitesOfRoom(roomId: string): Invite[] {
  const rows = openGuestDb()
    .prepare("SELECT * FROM guest_invites WHERE revoked_at IS NULL ORDER BY created_at DESC, id DESC")
    .all();
  const out: Invite[] = [];
  for (const row of rows) {
    const invite = inviteFromRow(row);
    if (invite !== undefined && invite.rooms.some((room) => room.roomId === roomId)) out.push(invite);
  }
  return out;
}

/**
 * 该房**最新一条**未撤销邀请码。
 *
 * **0056 会把调用方切到 `invitesOfRoom()`（列表）**——那时"一房一条未撤销房码"的不变量作废；
 * 本函数只为 0055 之前的调用方（房间分享卡片）保留，语义=列表里的第一条。
 */
export function latestRoomInvite(roomId: string): Invite | undefined {
  return invitesOfRoom(roomId)[0];
}

/**
 * 撤销某房间的**全部**未撤销房码（share 轮换/撤销用）。不变量：一房同时只有一条未撤销房码——
 * 轮换时全撤再建新，即使 unrevoke 复活过旧码也不会并存。返回撤销的行数（幂等：无未撤销码 → 0）。
 */
export function revokeAllRoomInvites(roomId: string, at: string = nowIso()): number {
  const ids = invitesOfRoom(roomId).map((invite) => invite.id);
  if (ids.length === 0) return 0;
  const db = openGuestDb();
  const statement = db.prepare("UPDATE guest_invites SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL");
  let changed = 0;
  for (const id of ids) changed += Number(statement.run(at, id).changes);
  return changed;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}
