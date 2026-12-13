// 房间分享链接（R2-2 · 0033）：复用/轮换/撤销/读取的业务动作在这一个文件，
// rooms/routes.ts 只做入参校验与状态码（backend 2.6：业务在共享模块，HTTP 是外壳）。
//
// 语义（02-design §接口 + architect 2026-12-14 派活补充）：
// - 一个房间同时只有一条有效链接：`rooms.join_code_id` 是单一指针（store 的 set/readRoomJoinCode）；
// - POST：指针指向的码**有效**且**显式给出的设置相同**（expiresAt/maxUses）→ 复用同一条；
//   给了字段且与现链接不同 → **轮换**（撤销旧码 + 建新码 + 指针更新）。
//   没给的字段不参与比较：房主重复点"生成链接"（缺省参数）恒复用，不会因缺省值滚动而误轮换；
// - 轮换 = 撤销旧的 + 建新的（知识卡口径，不是改旧码的 code——旧 code 必须立刻失效）；
// - GET：有效链接摘要；无指针 / 撤销 / 过期 / 用尽 → null（前端据此显示"未开放"）；
// - DELETE：撤销码（revoked_at）+ 清指针；重复 DELETE 幂等。
// - 撤销只停"新注册/凭码登录"；已入房成员的登录放行见 guest/users.ts `findActiveRoomMember`（P0-2）。
import { createInvite, inviteProblem, readInvite, revokeInvite, type Invite } from "../guest/invites.ts";
import { isGuestError } from "../guest/errors.ts";
import { readRoomJoinCode, setRoomJoinCode } from "./store.ts";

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
 * 指针当前指向的**有效**链接；无指针 / 撤销 / 过期 / 用尽 / 指针与码的 roomId 不一致（脏数据）→ undefined。
 * GET share 与 POST 的复用判定都走它：判定只留一处（backend 2.7）。
 */
export function readActiveRoomShare(roomId: string): RoomShare | undefined {
  const inviteId = readRoomJoinCode(roomId);
  if (inviteId === undefined) return undefined;
  const invite = readInvite(inviteId);
  if (invite === undefined) return undefined;
  if (invite.roomId !== roomId) return undefined;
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
  const inviteId = readRoomJoinCode(roomId);
  const current = inviteId === undefined ? undefined : readInvite(inviteId);
  if (current !== undefined && current.roomId === roomId) {
    if (inviteProblem(current) === undefined) {
      const sameExpires = input.expiresAt === undefined || input.expiresAt === current.expiresAt;
      const sameMaxUses = input.maxUses === undefined || input.maxUses === current.maxUses;
      if (sameExpires && sameMaxUses) return shareOf(current);
    }
    // 失效或设置不同 → 轮换：旧码立刻失效（revoked_at 落库），指针随后指向新码。
    revokeInvite(current.id);
  }
  const created = createInvite({
    roomId,
    allowed: [],
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    ...(input.maxUses !== undefined ? { maxUses: input.maxUses } : {}),
  });
  if (isGuestError(created)) {
    throw new Error(`房间链接创建被拒（不应发生，互斥已在调用链保证）：${JSON.stringify(created)}`);
  }
  setRoomJoinCode(roomId, created.id);
  return shareOf(created);
}

/** 撤销房间链接（DELETE share 的业务动作）：撤码 + 清指针；无指针/已撤销时幂等（只清指针）。 */
export function revokeRoomShare(roomId: string): void {
  const inviteId = readRoomJoinCode(roomId);
  if (inviteId !== undefined) {
    const invite = readInvite(inviteId);
    if (invite !== undefined && invite.roomId === roomId && invite.revokedAt === undefined) {
      revokeInvite(inviteId);
    }
  }
  setRoomJoinCode(roomId, null);
}
