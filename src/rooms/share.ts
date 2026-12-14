// 房间分享链接（R2-2 · 0033）：复用/轮换/撤销/读取的业务动作在这一个文件，
// rooms/routes.ts 只做入参校验与状态码（backend 2.6：业务在共享模块，HTTP 是外壳）。
//
// 语义（02-design §接口 + architect 2026-12-14 两轮拍板）：
// - 「当前有效链接」**没有指针列**：曾设计 rooms 表指针，但它是第二份状态——
//   与 `guest_invites.room_id + revoked_at` 描述同一件事，unrevoke 这类旁路会漏同步（双事实源缺陷）。
//   现在唯一事实源是 `latestRoomInvite()`（guest_invites 的 room_id + revoked_at 派生查询），
//   有效期/名额判定走 inviteProblem；
// - 一房同时只有一条**未撤销**房码（不变量）：POST 轮换时 revokeAllRoomInvites 全撤再建新——
//   即使 unrevoke 复活过旧码也不并存；
// - POST：当前有效链接**有效**且**显式给出的设置相同**（expiresAt/maxUses）→ 复用同一条；
//   给了字段且与现链接不同 → **轮换**（全撤 + 建新）。没给的字段不参与比较：
//   房主重复点"生成链接"（缺省参数）恒复用，不会因缺省值滚动而误轮换；
// - 轮换 = 撤销旧的 + 建新的（知识卡口径，不是改旧码的 code——旧 code 必须立刻失效）；
// - GET：有效链接摘要；无链接 / 撤销 / 过期 / 用尽 → null（前端据此显示"未开放"）；
// - DELETE：撤销全部未撤销房码；重复 DELETE 幂等。
// - 撤销只停"新注册/凭码登录"；已入房成员的登录放行见 guest/users.ts `findRoomMemberForRelogin`（P0-2）。
import { createInvite, inviteProblem, latestRoomInvite, revokeAllRoomInvites, type Invite } from "../guest/invites.ts";
import { isGuestError } from "../guest/errors.ts";

/** 房主视角的链接摘要。`code` 是口令本体，只对 owner 下发；`url` 是落地页路径（前端拼 origin）。 */
export type RoomShare = {
  code: string;
  url: string;
  expiresAt: string;
  maxUses?: number;
  uses: number;
};

/** Invite → 摘要（唯一映射，复用/新建/GET 三处共用，不另写第二份）。 */
export function shareOf(invite: Invite): RoomShare {
  return {
    code: invite.code,
    url: `/g/${invite.code}`,
    expiresAt: invite.expiresAt,
    ...(invite.maxUses !== undefined ? { maxUses: invite.maxUses } : {}),
    uses: invite.uses,
  };
}

/**
 * 房间当前**有效**链接；无链接 / 撤销 / 过期 / 用尽 → undefined。
 * GET share 与 POST 的复用判定都走它：判定只留一处（backend 2.7）。
 */
export function readActiveRoomShare(roomId: string): RoomShare | undefined {
  const invite = latestRoomInvite(roomId);
  if (invite === undefined) return undefined;
  if (inviteProblem(invite) !== undefined) return undefined;
  return shareOf(invite);
}

export type UpsertShareInput = { expiresAt?: string; maxUses?: number };

/**
 * 生成或轮换房间链接（POST share 的业务动作）。
 * 复用判据见文件头；房间存在性由路由先拦（readRoom 404）。
 * createInvite 在本路径不可能返回 GuestError（allowed=[] + 参数已由路由预校验），
 * 真出现说明不变量被破坏 —— 抛出让 500 可见，不静默（backend 2.9）。
 */
export function upsertRoomShare(roomId: string, input: UpsertShareInput): RoomShare {
  const current = latestRoomInvite(roomId);
  if (current !== undefined && inviteProblem(current) === undefined) {
    const sameExpires = input.expiresAt === undefined || input.expiresAt === current.expiresAt;
    const sameMaxUses = input.maxUses === undefined || input.maxUses === current.maxUses;
    if (sameExpires && sameMaxUses) return shareOf(current);
  }
  // 轮换（或当前链接已失效/不存在）：撤销**全部**未撤销房码再建新 —— 保持"一房一条未撤销房码"，
  // unrevoke 复活的旧码也不会与新码并存。已失效的旧码顺手落 revoked_at（事实一致，无行为差异）。
  revokeAllRoomInvites(roomId);
  const created = createInvite({
    roomId,
    allowed: [],
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.maxUses !== undefined ? { maxUses: input.maxUses } : {}),
  });
  if (isGuestError(created)) {
    throw new Error(`房间链接创建被拒（不应发生，互斥已在调用链保证）：${JSON.stringify(created)}`);
  }
  return shareOf(created);
}

/** 撤销房间链接（DELETE share 的业务动作）：撤全部未撤销房码；无未撤销码时幂等 no-op。 */
export function revokeRoomShare(roomId: string): void {
  revokeAllRoomInvites(roomId);
}
