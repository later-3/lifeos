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
import { insertLink, OWNER_LOCAL_PRINCIPAL, readGuestSessionLink, touchGuestSession } from "../guest/sessions.ts";
import { readUser } from "../guest/users.ts";
import type { TurnOrigin } from "../turn-origin.ts";
import { nowIso, openGuestDb } from "../guest/db.ts";
import { createSession, getSession } from "../agent-host.ts";
import { effectiveToolsOf } from "../tool-policy.ts";
import { readAgent } from "../agents.ts";
import { cwdOfProject } from "../projects.ts";
import { sessionRowsOf, clearSessionScanCache } from "../session-rows.ts";
import { reduceTurnOrigin } from "../tool-guard.ts";
import { log } from "../logging.ts";
import { ROOM_SESSION_ENTRY } from "./session-entry.ts";
import {
  isMember, listRoomSessions, readRoom, registerRoomSession,
  type RoomRecord,
} from "./store.ts";

export type RoomDmError = { ok: false; code: string; message: string; status: 400 | 403 | 404 | 409 | 500 };
export type RoomDmResult = { ok: true; roomId: string; agentId: string; sessionId: string; reused: boolean };

/**
 * 这条私聊**给谁**（0069 · reviewer A-1/A-6）：`agent` = 给某个 agent 建（HTTP 的 `{agentId}`）；
 * `user` = 给某个人建（工具 `lifeos_room_dm` 的 `userId`）。归属另算（见 `dmTargetKeyOf`）——
 * 旧实现把 `agentId` 同时当属主与目标，所以工具永远建不出"给 user 的私聊"。
 */
export type RoomDmTarget =
  | { kind: "agent"; agentId: string }
  | { kind: "user"; userId: string };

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
  /** 跑这条 DM 的 agent（会话文件在它名下）。不是归属——归属看 `target`。 */
  agentId: string;
  /** 这条私聊给谁（0069）。HTTP：`{agent, body.agentId}`；工具：`{user, userId}`。 */
  target: RoomDmTarget;
  requester: RoomDmRequester;
}): Promise<RoomDmResult | RoomDmError> {
  const room = readRoom(input.roomId);
  if (room === undefined) return { ok: false, code: "not_found", message: "房间不存在", status: 404 };
  if (!isMember(room.id, "agent", input.agentId)) {
    return { ok: false, code: "forbidden", message: `agent ${input.agentId} 不是这个房间的成员`, status: 403 };
  }
  if (input.target.kind === "agent" && input.target.agentId !== input.agentId) {
    return { ok: false, code: "invalid_request", message: "target.agentId 必须等于 agentId（一条私聊只对一个 agent）", status: 400 };
  }
  const actorLabel = roomDmActorLabel(input.requester);
  const targetKey = dmTargetKeyOf(input.target, room, input.requester);
  // ④ 复用：同发起人 + **同归属**的最新 private 会话、且 0 消息 → 直接返回（0069：只按 created_by 会串人）。
  const reused = await latestEmptyDmOf(room, input.agentId, actorLabel, targetKey);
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
  /*
   * 工具（0065 · F2）：**建超集**，由 tool-loadout 钩子按**本轮身份**收窄（与 visitor 会话同一口径）。
   * 之前在这里写死 viewer 四件，等于把"这个会话只有只读"钉进 registry —— 房主在私聊里也用不了 shell；
   * 而权限的真实来源应是"这一轮是谁发的"，不是"这条会话当初为谁建的"。
   */
  const dmAgent = await readAgent(input.agentId).catch(() => undefined);
  const sessionId = await createSession(input.agentId, cwd.cwd, projectId, effectiveToolsOf(dmAgent ?? { id: input.agentId }));
  const state = await getSession(input.agentId, sessionId);
  if (state === undefined) {
    return { ok: false, code: "session_create_failed", message: "会话创建后读不到（已记录日志）", status: 500 };
  }
  state.session.sessionManager.appendCustomEntry(ROOM_SESSION_ENTRY, { roomId: room.id });
  registerRoomSession({ roomId: room.id, sessionId, kind: "private", createdBy: actorLabel, target: targetKey });
  /*
   * 归属行（reviewer A-1/A-2）：**只有"归某个人"的私聊才写** `guest_sessions`；归房主的不写
   *（P2-1：房主私聊 = private 且无 guest 行）。
   * 必须用 `insertLink`（唯一写入口）且**八列写全**——`toLink` 缺任一列就返回 undefined，
   * 目标用户照样看不见（这正是旧实现"丢了目标"的根因）。
   */
  if (targetKey !== OWNER_LOCAL_PRINCIPAL) {
    const ownerUserId = targetKey.slice("user:".length);
    const targetUser = readUser(ownerUserId);
    if (targetUser === undefined) {
      return { ok: false, code: "dm_target_unknown", message: `找不到目标用户 ${ownerUserId}（无法登记归属）`, status: 409 };
    }
    const at = nowIso();
    insertLink({
      sessionId, userId: ownerUserId, inviteId: targetUser.inviteId, agentId: input.agentId,
      projectId, createdAt: at, lastActiveAt: at, ownerPrincipal: targetKey,
    });
  }
  void log.info("rooms", "dm", "建私聊会话", {
    sessionId,
    details: { roomId: room.id, agentId: input.agentId, createdBy: actorLabel, projectId },
  });
  return { ok: true, roomId: room.id, agentId: input.agentId, sessionId, reused: false };
}

/**
 * 这条私聊的**归属键**（写进 `room_sessions.target`，也是复用判据的一维）：
 * - `target=user`：归那个人（`user:<id>`）；**目标就是房主**时归房主（`owner:local`，A-2）；
 * - `target=agent`：归发起人——房主发起 → `owner:local`；访客发起 → `user:<访客>`。
 * 常量 `owner:local` 只在 `guest/sessions.ts` 定义一次（与 `owner_principal` 同一串）。
 */
function dmTargetKeyOf(target: RoomDmTarget, room: RoomRecord, requester: RoomDmRequester): string {
  if (target.kind === "user") {
    return target.userId === room.ownerUserId ? OWNER_LOCAL_PRINCIPAL : `user:${target.userId}`;
  }
  if (requester.kind === "guest") return `user:${requester.userId}`;
  return OWNER_LOCAL_PRINCIPAL;
}

/** 同发起人的最新 private 会话（0 消息才复用）。 */
async function latestEmptyDmOf(room: RoomRecord, agentId: string, actorLabel: string, targetKey: string): Promise<string | undefined> {
  const candidates = listRoomSessions(room.id, "private")
    // 0069：`(room, agent, created_by, target)` 四维全等才可能复用——旧实现只比 created_by，
    // agent 连发不同目标会复用前一个目标的空会话（reviewer A-6 的"串人"）。
    // `target` 覆盖"归谁"；**agent 维**靠下面逐个会话文件定位（登记表没有 agent 列，
    // 而同一房主对两个 agent 连点时 created_by/target 完全相同——只看这两列会把 A 的会话当成 B 的）。
    // 存量行 `target` 为 undefined → 永不与任何新目标相等 → 不参与复用（不猜）。
    .filter((row) => row.createdBy === actorLabel && row.target === targetKey)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  clearSessionScanCache();
  for (const candidate of candidates) {
    const rows = await sessionRowsOf(agentId, room.projectId, { ids: [candidate.sessionId] }).catch(() => []);
    const row = rows.find((item) => item.sessionId === candidate.sessionId);
    if (row === undefined) continue;                // 不属于这个 agent（或文件不在）→ 看下一条更老的
    return row.counts.total === 0 ? candidate.sessionId : undefined;   // 最新一条属于本 agent 的不为空 → 不复用
  }
  return undefined;
}

function touchGuestSessionIfGuest(sessionId: string): void {
  const link = readGuestSessionLink(sessionId);
  if (link !== undefined) touchGuestSession(sessionId);
}

/**
 * 一轮的 origin → 发起者（工具入口用）。
 * **收敛到 `reduceTurnOrigin`**（同一件事只能有一处实现；两处并行时曾各写一份，合并时收敛）：
 * - guest → 该访客（**成员轮只能发自己**，P1-10）；
 * - user / schedule → 房主（schedule 只由服务端 runner 构造、`/api/schedules` owner-only）；
 * - agent → 该 agent（必须 ∈ 成员，可发任意成员）；
 * - batch → 委托 `reduceTurnOrigin` 的“含 guest 取最弱/含 agent/owner”规则；
 * - 无 origin → undefined（最严，调用方拒）。
 */
export function requesterFromOrigin(origin: TurnOrigin | undefined): RoomDmRequester | undefined {
  const actor = reduceTurnOrigin(origin);
  if (actor.kind === "none") return undefined;
  if (actor.kind === "owner") return { kind: "owner", userId: "" };
  if (actor.kind === "guest") return { kind: "guest", userId: actor.userId, inviteId: actor.inviteId };
  return { kind: "agent", agentId: actor.agentId };
}

/** 发起者 → 跑 DM 那一轮的 origin（P2-5：必须显式传，不能落回 USER_ORIGIN）。 */
export function turnOriginOfRequester(requester: RoomDmRequester): TurnOrigin {
  if (requester.kind === "guest") return { kind: "guest", userId: requester.userId, inviteId: requester.inviteId };
  if (requester.kind === "agent") return { kind: "agent", agentId: requester.agentId };
  return { kind: "user" };
}
