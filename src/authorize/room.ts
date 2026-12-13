/** 房间可见性（R2-1）：**唯一判据** —— 全仓不允许再出现第二处 `room.ownerUserId ===` 比较。
 *
 * 结构（架构师 2026-12-14 拍板）：
 * - owner 恒可见（自己的房）；成员按 `room_members` 命中判（member/role 差异在 0034 引入，本片不判 role）；
 * - 单向依赖：这里依赖 rooms/store（`isMember`，成员表唯一读写处）；**store 不 import authorize**；
 * - 事件可见性（event-socket）与路由兜底（rooms/routes）共用本函数 —— 一处判，改一处生效。
 *
 * 两个形态（同文件同判据，事实同源）：
 * - `canSeeRoom`：单资源判定（roomFor / eventVisibleTo / can() 分发）—— 成员判定查库（isMember）；
 * - `canSeeRoomListItem`：列表批量过滤（GET /api/rooms 唯一入口）—— 用列表已批查的 `item.members`
 *   内存判定，**SQL 条数不随房数增长**（rooms-list-aggregate 验收 2 的门禁）；两形态的成员事实都来自
 *   room_members 同一张表，改判据两处一起（同一文件，不见就改不到）。
 *
 * 防探测语义（架构师拍板，R2-1）：「存在但不可见」由调用方回 404（不泄漏房间存在性）；
 * 反转条件：房间将来可公开枚举/分享到广场（存在性本来公开）时再统一改 403。
 */
import type { Principal } from "../identity.ts";
import { ensureOwnerUser } from "../identity.ts";
import { isMember, type RoomRecord } from "../rooms/store.ts";
import { isOwnerPrincipal, principalKey } from "./types.ts";

/** 成员坐标（principalKey）→ 能否在成员集里命中（内存形态用）；key 认不出 = 非 user/guest = 不可见。 */
function memberKeyOf(principal: Principal): { principalType: string; principalId: string } | undefined {
  return principalKey(principal);
}

/** owner 判定（两形态共用）：本机主人 / 登录 owner，且这间房是他建的。 */
function isRoomOwner(room: { ownerUserId: string }, principal: Principal): boolean {
  return isOwnerPrincipal(principal) && room.ownerUserId === ensureOwnerUser().id;
}

/** 房主恒可见自己的房；成员（user/guest，含登录 owner）按 room_members 命中判。 */
export function canSeeRoom(room: RoomRecord, principal: Principal): boolean {
  if (principal.kind === "anonymous") return false;
  if (isRoomOwner(room, principal)) return true;
  const key = memberKeyOf(principal);
  if (key === undefined) return false;
  return isMember(room.id, key.principalType, key.principalId);
}

/** 列表形态：返回一个**谓词工厂**的产物 —— ownerId / memberKey 只解析一次，全列表内存命中
 * （不逐房查库，SQL 条数不随房数增长：rooms-list-aggregate 验收 2 的门禁）。
 * 成员事实 = 列表已批查的 `item.members`（同一张 room_members 表，与 canSeeRoom 同源）。 */
export function roomVisibleFilter(
  principal: Principal,
): (item: { id: string; ownerUserId: string; members: Array<{ principalType: string; principalId: string }> }) => boolean {
  if (principal.kind === "anonymous") return () => false;
  const key = principalKey(principal);
  const ownerId = isOwnerPrincipal(principal) ? ensureOwnerUser().id : undefined;
  return (item) => {
    if (ownerId !== undefined && item.ownerUserId === ownerId) return true;
    if (key === undefined) return false;
    return item.members.some((member) => member.principalType === key.principalType && member.principalId === key.principalId);
  };
}
