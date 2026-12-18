// 房间下会话列表（R3-P2.1 · Task 0051，设计 §6.4 / §11 P1-2）。
//
// `GET /api/rooms/:id/sessions` 的取数实现：房间承载的 session = 公屏（每 agent 一条）+ 我能看到的私聊。
//
// ## 可见性（与设计一字不差）
//
// - `kind=public` → **只房主**（3c · 0069；reviewer 0010 B-2 显式取代 R3-P2.1 的"成员也能看公屏"）；
// - `kind=private` → **owner 本人 + 房主**；其他人**不出现**（不置灰、不占位）；
// - 非成员 → 调用方已用 `canSeeRoom` 拒（404 反探测），本函数不做可见性判定之外的过滤。
//
// ## 未登记默认（§11 P1-2）
//
// 带 `lifeos_room` 但 `room_sessions` 无行的会话：**按 private**，因此**不进 public 段**。
// 本接口不枚举它们：登记表是唯一判据，且枚举未登记会话只能扫全部会话文件——那正是本设计要避免的。
//
// ## 扫什么、不扫什么（§6.5 末条 + 本任务约束）
//
// - **标题要扫**：按 id 读那一条会话（`sessionRowsOf(..., { ids })`），与 `guest/sessions.ts` 的
//   `rowsOfLinks` 同一手法；
// - **未读不扫**：只查 `sessionViewsOf().unread()` 索引。
import { sessionRowsOf, type SessionRow } from "../session-rows.ts";
import { sessionViewsOf } from "../session-views.ts";
import { listRoomSessions, readRoom, type RoomRecord } from "./store.ts";
import { OWNER_LOCAL_PRINCIPAL, readGuestSessionLink } from "../guest/sessions.ts";

/** 契约（P3 照此消费，别改形状）。 */
export type RoomSessionItem = {
  sessionId: string;
  agentId: string;
  kind: "public" | "private";
  ownerPrincipal?: string;
  title: string;
  lastActivityAt?: string;
  unread: number;
};

/**
 * 房间下会话列表。`viewer` 只需身份事实（`userId` + `isOwner`）：
 * 归属只认 `guest_sessions.owner_principal`；房主看全部私聊（P2-1：房主 = private 且无 guest 行）。
 *
 * 返回 `undefined` = 房间不存在（路由转 404）；可见性的"非成员"由调用方 `canSeeRoom` 先判。
 */
export async function listRoomSessionItems(input: {
  roomId: string;
  viewer: { userId: string; isOwner: boolean };
}): Promise<RoomSessionItem[] | undefined> {
  const room = readRoom(input.roomId);
  if (room === undefined) return undefined;
  const rows = listRoomSessions(room.id);
  // 房主口径（reviewer B-4）：不只是 `isOwner`，还要是**这个房**的 owner——否则任何 owner 主体都会看到别人房间的公屏。
  const isRoomOwner = input.viewer.isOwner && room.ownerUserId === input.viewer.userId;
  const mineLabel = isRoomOwner ? OWNER_LOCAL_PRINCIPAL : `user:${input.viewer.userId}`;

  // 归属：private 的 owner 只认 guest_sessions.owner_principal（P2-1）；public 省略该字段。
  const ownerOf = (sessionId: string): string | undefined => readGuestSessionLink(sessionId)?.ownerPrincipal;

  const visible = rows.filter((row) => {
    if (row.kind === "public") return isRoomOwner;         // 3c：公屏只房主可见
    if (isRoomOwner) return true;                          // 房主：全部私聊
    const owner = ownerOf(row.sessionId);
    return owner === mineLabel;                            // 成员：只有自己的
  });

  // 标题按 id 读会话（一条一次；候选 agent = 房间里的 agent 成员，会话文件必在其名下）。
  const agentMembers = room.members.filter((member) => member.principalType === "agent").map((member) => member.principalId);
  const located = new Map<string, { agentId: string; row: SessionRow }>();
  for (const row of visible) {
    const found = await locateSession(room, agentMembers, row.sessionId);
    if (found !== undefined) located.set(row.sessionId, found);
  }
  const unreadIds = new Set(sessionViewsOf().unread().map((item) => item.sessionId));

  const items: RoomSessionItem[] = [];
  for (const row of visible) {
    const found = located.get(row.sessionId);
    // 会话文件不在（登记行是孤儿）→ 不出现：列表只列"真的存在"的会话（P2-2 同一条纪律）。
    if (found === undefined) continue;
    const counts = found.row.counts.total;
    const item: RoomSessionItem = {
      sessionId: row.sessionId,
      agentId: found.agentId,
      kind: row.kind,
      ...(row.kind === "private" ? { ownerPrincipal: ownerOf(row.sessionId) ?? OWNER_LOCAL_PRINCIPAL } : {}),
      // 契约固定文案（验收 4）：无消息的会话给「还没有消息」，不编造标题。
      title: counts === 0 ? "还没有消息" : found.row.title.display,
      // 无消息 → 省略（验收 4）；有消息用最后一条 user/assistant 的时间（与行排序同一键）。
      ...(counts > 0 && found.row.time.lastMessageAt !== undefined ? { lastActivityAt: found.row.time.lastMessageAt } : {}),
      // 未读来自索引（不扫文件）：该会话在我的未读集合里 = 1，否则 0。
      unread: unreadIds.has(row.sessionId) ? 1 : 0,
    };
    items.push(item);
  }

  // 排序（契约）：public 在前（按 agentId 字典序）、private 在后（按 lastActivityAt 倒序，缺省排最后）。
  const publicItems = items.filter((item) => item.kind === "public")
    .sort((a, b) => a.agentId.localeCompare(b.agentId));
  const privateItems = items.filter((item) => item.kind === "private")
    .sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? ""));
  return [...publicItems, ...privateItems];
}

/**
 * 按 session id 定位它的 agent 与会话行。
 *
 * 为什么要试多个 agent：`room_sessions` 里**没有** agentId 列（任务约束：不新增列）。候选 = 房间的 agent
 * 成员（会话必在其名下）；每个候选只读**那一条**会话（`ids` 精确取，不扫全量）。
 * 私聊的会话多半也能从 `guest_sessions.agent_id` 直接拿到——先试它，少读几次。
 */
async function locateSession(room: RoomRecord, agentMembers: readonly string[], sessionId: string): Promise<{ agentId: string; row: SessionRow } | undefined> {
  const projectId = room.projectId !== "" ? room.projectId : "workspace";
  const link = readGuestSessionLink(sessionId);
  const candidates = [...new Set([...(link !== undefined ? [link.agentId] : []), ...agentMembers])];
  for (const agentId of candidates) {
    const rows = await sessionRowsOf(agentId, projectId, { ids: [sessionId] }).catch(() => []);
    const row = rows.find((item) => item.sessionId === sessionId);
    if (row !== undefined) return { agentId, row };
  }
  return undefined;
}
