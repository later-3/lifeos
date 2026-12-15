// 房间私聊的**唯一创建实现**（R3-P2 · Task 0050，设计 §6.3 / §11 P0-c / P1-7 / §12.8 / §13.3）。
//
// 两个入口、一条链路：
//   · HTTP `POST /api/rooms/:id/dm`（人点头像）—— `rooms/routes.ts` 调本文件；
//   · 工具 `lifeos_room_dm`（agent 主动发起）—— `agent-tools.ts` 调本文件。
// 两处各写一遍 = 下次只改一处、另一处静默分叉（`createSession` 的参数、工具集、登记行、访客归属
// 任意一项漂移都会造出"形状不同的私聊"）。
//
// 不做什么：
// - 不判"这个行为什么能建"（端点用 `canSeeRoom`，工具用 origin 归约）—— 那是调用方的事；
// - 不改 `createGuestSession` 的 `isScopeAllowed` 前提（§11 P0-c：S2 走新通道，不给所有房间码开口子）；
// - 不发消息/不跑回合（`lifeos_room_dm` 建完自己入队；端点只建）。
import { readGuestSessionLink, touchGuestSession } from "../guest/sessions.ts";
import type { TurnOrigin } from "../turn-origin.ts";
import { openGuestDb } from "../guest/db.ts";
import { createSession, getSession } from "../agent-host.ts";
import { toolNamesForRole } from "../authorize/index.ts";
import { cwdOfProject } from "../projects.ts";
import { sessionRowsOf, clearSessionScanCache } from "../session-rows.ts";
import { log } from "../logging.ts";
import { ROOM_SESSION_ENTRY } from "./session-entry.ts";
import {
  isMember, listRoomSessions, readRoom, registerRoomSession,
  type RoomRecord,
} from "./store.ts";

export type RoomDmError = { ok: false; code: string; message: string; status: 400 | 403 | 404 | 409 | 500 };
export type RoomDmResult = { ok: true; roomId: string; agentId: string; sessionId: string; reused: boolean };

/** 发起者：谁在要这条私聊（决定归属与权限，不决定会话内容）。 */
export type RoomDmRequester =
  | { kind: "owner"; userId: string }
  | { kind: "guest"; userId: string; inviteId: string }
  | { kind: "agent"; agentId: string };

/** `created_by` 审计串（P2-1：**只做审计**，归属只认 `guest_sessions.owner_principal`）。 */
export function roomDmActorLabel(requester: RoomDmRequester): string {
  if (requester.kind === "owner") return `user:${requester.userId}`;
  if (requester.kind === "guest") return `guest:${requester.userId}`;
  return `agent:${requester.agentId}`;
}

/**
 * 建一条房间私聊（同一函数，两入口共用）。
 *
 * 归属：
 * - 访客发起 → `guest_sessions.owner_principal = user:<userId>`（他才读得到自己的私聊，V3）；
 * - 房主发起 → **不写** `guest_sessions`（P2-1：房主私聊由「kind=private 且无 guest 行」推出）。
 *
 * 复用（架构师 0050 确认 2）：同一 (room, agent, 发起人) 的**最新一条 private 会话若 0 消息 → 复用它**，
 * 避免连点头像堆一串空会话。判据用 `sessionRowsOf(..., { ids })`（读那一条的会话文件，不是全量扫描）。
 */
export async function createRoomDm(input: {
  roomId: string;
  agentId: string;
  requester: RoomDmRequester;
}): Promise<RoomDmResult | RoomDmError> {
  const room = readRoom(input.roomId);
  if (room === undefined) return { ok: false, code: "not_found", message: "房间不存在", status: 404 };
  if (!isMember(room.id, "agent", input.agentId)) {
    return { ok: false, code: "forbidden", message: `agent ${input.agentId} 不是这个房间的成员`, status: 403 };
  }
  const actorLabel = roomDmActorLabel(input.requester);
  // ④ 复用：最新的同发起人 private 会话、且 0 消息 → 直接返回（不新建、不重登记）。
  const reused = await latestEmptyDmOf(room, input.agentId, actorLabel);
  if (reused !== undefined) {
    touchGuestSessionIfGuest(reused);
    return { ok: true, roomId: room.id, agentId: input.agentId, sessionId: reused, reused: true };
  }
  /*
   * project / cwd：房间绑定的项目（§12.3）。解析失败 → **明确报错**，不静默用家目录——
   * 那会让 DM 落在错误的工作目录里，且事后无法从数据看出"本该是哪个项目"。
   */
  const projectId = room.projectId.trim();
  if (projectId === "") {
    return { ok: false, code: "room_project_missing", message: "这个房间还没绑定项目，请先在房间设置里选一个", status: 409 };
  }
  const cwd = await cwdOfProject(input.agentId, projectId).catch(() => undefined);
  if (cwd === undefined || !cwd.ok) {
    return {
      ok: false, code: "room_project_invalid",
      message: `房间绑定的项目 ${projectId} 解析不到可用目录（${cwd === undefined ? "项目不存在" : cwd.message}），请先在房间设置里改一个`,
      status: 409,
    };
  }
  // P1-7 / §12.8：DM 封顶 viewer（工具集随会话落盘；它是"这个会话能用什么工具"的事实）。
  const sessionId = await createSession(input.agentId, cwd.cwd, projectId, toolNamesForRole("viewer"));
  const state = await getSession(input.agentId, sessionId);
  if (state === undefined) {
    return { ok: false, code: "session_create_failed", message: "会话创建后读不到（已记录日志）", status: 500 };
  }
  state.session.sessionManager.appendCustomEntry(ROOM_SESSION_ENTRY, { roomId: room.id });
  registerRoomSession({ roomId: room.id, sessionId, kind: "private", createdBy: actorLabel });
  if (input.requester.kind === "guest") {
    const at = new Date().toISOString();
    openGuestDb().prepare(
      "INSERT INTO guest_sessions(session_id, user_id, invite_id, agent_id, project_id, created_at, last_active_at, owner_principal)"
      + " VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id) DO NOTHING",
    ).run(sessionId, input.requester.userId, input.requester.inviteId, input.agentId, projectId, at, at, `user:${input.requester.userId}`);
  }
  void log.info("rooms", "dm", "建私聊会话", {
    sessionId,
    details: { roomId: room.id, agentId: input.agentId, createdBy: actorLabel, projectId },
  });
  return { ok: true, roomId: room.id, agentId: input.agentId, sessionId, reused: false };
}

/** 同发起人的最新 private 会话（0 消息才复用）。 */
async function latestEmptyDmOf(room: RoomRecord, agentId: string, actorLabel: string): Promise<string | undefined> {
  const candidates = listRoomSessions(room.id, "private")
    .filter((row) => row.createdBy === actorLabel)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  const latest = candidates[0];
  if (latest === undefined) return undefined;
  // 归属校验：访客发起的要求 owner_principal 仍是本人（防止审计串被别的主体复用）。
  if (actorLabel.startsWith("guest:")) {
    const link = readGuestSessionLink(latest.sessionId);
    if (link === undefined || link.ownerPrincipal !== `user:${actorLabel.slice("guest:".length)}`) return undefined;
  }
  clearSessionScanCache();
  const rows = await sessionRowsOf(agentId, room.projectId, { ids: [latest.sessionId] }).catch(() => []);
  const row = rows.find((item) => item.sessionId === latest.sessionId);
  if (row === undefined) return undefined;          // 文件不在（孤儿登记）→ 不复用，新建
  return row.counts.total === 0 ? latest.sessionId : undefined;
}

function touchGuestSessionIfGuest(sessionId: string): void {
  const link = readGuestSessionLink(sessionId);
  if (link !== undefined) touchGuestSession(sessionId);
}

/**
 * 一轮的 origin → 发起者（工具入口用）。规则与设计 §11 P0-a 的 `reduceTurnOrigin` 同源：
 * - guest → 该访客（**成员轮只能发自己**，P1-10）；
 * - user → 房主（可发任意成员）；
 * - agent → 该 agent（必须 ∈ 成员，可发任意成员）；
 * - batch → 含 guest 就取**第一个 guest**（房间公屏的成员轮：最保守方向——只能发自己），
 *   否则含 agent → agent，否则 owner；
 * - 无 origin → undefined（最严，调用方拒）。
 *
 * 为什么不直接 import 0049 的 `reduceTurnOrigin`：它在 P1 分支、尚未合入 main（0049 与本任务并行）。
 * **合并后应收敛到它**（同一件事只能有一处实现）——已记入 todo。
 */
export function requesterFromOrigin(origin: TurnOrigin | undefined): RoomDmRequester | undefined {
  if (origin === undefined) return undefined;
  if (origin.kind === "guest") return { kind: "guest", userId: origin.userId, inviteId: origin.inviteId };
  if (origin.kind === "user") return { kind: "owner", userId: "" };
  if (origin.kind === "agent") return { kind: "agent", agentId: origin.agentId };
  const guest = origin.origins.find((inner) => inner.kind === "guest");
  if (guest !== undefined && guest.kind === "guest") return { kind: "guest", userId: guest.userId, inviteId: guest.inviteId };
  const agent = origin.origins.find((inner) => inner.kind === "agent");
  if (agent !== undefined && agent.kind === "agent") return { kind: "agent", agentId: agent.agentId };
  return { kind: "owner", userId: "" };
}

/** 发起者 → 跑 DM 那一轮的 origin（P2-5：必须显式传，不能落回 USER_ORIGIN）。 */
export function turnOriginOfRequester(requester: RoomDmRequester): TurnOrigin {
  if (requester.kind === "guest") return { kind: "guest", userId: requester.userId, inviteId: requester.inviteId };
  if (requester.kind === "agent") return { kind: "agent", agentId: requester.agentId };
  return { kind: "user" };
}
