// 房间分享链接（R3 · Task 0056）：房间分享从"为一间房造一条专用房码"改成
// 「**把房间放进某个邀请码**」——一个邀请码可同时携带 Agent 与房间（0055 的容器模型，Q1）。
//
// 语义（用户 2026-12-16 拍板）：
// - **GET**：列出包含本房、未撤销、仍有效的邀请码（可多条）；每条带 inviteId + 它顺带分享的 Agent；
//   旧前端读 `{share:{...}}` → 路由层保留 `share` 兼容层（= items[0]），一个版本。
// - **POST 带 inviteId**：把本房加入该码（`addRoomToInvite`，幂等）；码必须存在（路由 404）。
// - **POST 不带**：在「**只含本房**」的码里找（allowed 空 且 rooms 只含本房）：
//   有效且参数相同 → 复用最新那条；否则**新建一条**，`rooms=[本房], allowed=[]`。
//   **绝不撤销任何码** —— 一个房可以同时挂在多个邀请码里（Q1），撤掉会误伤还分享着 Agent 的码。
// - **DELETE 带 inviteId**：把本房从该码移出；移出后 allowed 与 rooms 都空 → 整条撤销
//   （该码本来就只为这间房）；否则只移出，码与其 Agent 分享不受影响（`removeRoomFromInvite`）。
// - **DELETE 不带**：撤销**所有**包含本房的码（旧语义）；已入房成员不受影响（撤销只停新注册，
//   见 guest/users.ts `findMemberForRelogin`）。
import {
  createInvite, inviteProblem, invitesOfRoom, revokeAllRoomInvites, type Invite,
} from "../guest/invites.ts";
import { isGuestError } from "../guest/errors.ts";

/** 房主视角的一条链接（契约形状，前端 0034 照此消费）。`code` 只对 owner 下发。 */
export type RoomShareItem = {
  inviteId: string;
  code: string;
  url: string;
  expiresAt: string;
  maxUses?: number;
  uses: number;
  /** 该邀请码顺带分享的 Agent（让房主知道"这条码还能进哪些 Agent"）。 */
  agents: Array<{ agentId: string; projectId: string }>;
};

/** Invite → 契约条目（唯一映射；GET / POST / DELETE 三处共用）。 */
export function shareItemOf(invite: Invite): RoomShareItem {
  return {
    inviteId: invite.id,
    code: invite.code,
    url: `/g/${invite.code}`,
    expiresAt: invite.expiresAt,
    ...(invite.maxUses !== undefined ? { maxUses: invite.maxUses } : {}),
    uses: invite.uses,
    agents: invite.allowed.map((scope) => ({ agentId: scope.agentId, projectId: scope.projectId })),
  };
}

/**
 * 包含本房、且**仍有效**的邀请码（未撤销 + 未过期 + 未用尽），按 created_at 倒序
 * （`invitesOfRoom` 已按倒序返回，这里只过滤有效性）。
 */
export function activeSharesOfRoom(roomId: string): RoomShareItem[] {
  return invitesOfRoom(roomId)
    .filter((invite) => inviteProblem(invite) === undefined)
    .map(shareItemOf);
}

export type UpsertShareInput = { expiresAt?: string; maxUses?: number };

/**
 * POST **不带 inviteId**：只含本房的码复用/新建（Q4「一键生成链接」保留）。
 *
 * 只接受「allowed 空 且 rooms 恰好只有本房」的码参与复用：含 Agent 的码不属于"一键生成"语义，
 * 也**绝不撤销**任何码（Q1：一房可被多码包含，撤掉会误伤别的邀请）。
 */
export function upsertRoomShare(roomId: string, input: UpsertShareInput): RoomShareItem {
  const roomOnly = invitesOfRoom(roomId).filter((invite) =>
    inviteProblem(invite) === undefined
    && invite.allowed.length === 0
    && invite.rooms.length === 1
    && invite.rooms[0]?.roomId === roomId);
  const current = roomOnly[0];
  if (current !== undefined) {
    const sameExpires = input.expiresAt === undefined || input.expiresAt === current.expiresAt;
    const sameMaxUses = input.maxUses === undefined || input.maxUses === current.maxUses;
    if (sameExpires && sameMaxUses) return shareItemOf(current);
  }
  const created = createInvite({
    allowed: [],
    rooms: [{ roomId }],
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.maxUses !== undefined ? { maxUses: input.maxUses } : {}),
  });
  if (isGuestError(created)) throw new Error(`房间链接创建被拒（不应发生，路由已校验参数）：${JSON.stringify(created)}`);
  return shareItemOf(created);
}

/** DELETE **不带 inviteId**：撤销**所有**包含本房的码（旧语义）；返回撤销条数。 */
export function revokeRoomShares(roomId: string): number {
  return revokeAllRoomInvites(roomId);
}
