/**
 * 客侧房间调用面（R2·W3.5 · Task 0020）：访客在房间里的**唯一**请求出口。
 *
 * ## 为什么不放在 `api/rooms.ts`
 *
 * `api/rooms.ts` 是主人房间的调用面（列表聚合/未读/已读推进——owner 专属语义，0018 文件面）。
 * 访客只做三件事：读历史、发言、推已读。两类调用面按身份分文件，谁也不引用谁的运行时代码；
 * 类型（`RoomMessage/RoomCursor/RoomRecord`）从那里 **import type**（编译后消失，不进 chunk）。
 *
 * ## 为什么路径写全 `/api/rooms/...`、不经 `transportOf`
 *
 * `transportOf` 给访客请求加 `/api/guest` 前缀（B2 契约），而 rooms 端点不在访客段下——
 * 后端把 `/api/rooms/**` 六条放进了 `PRINCIPAL_SCOPED`（0032/0033，成员凭 cookie 可通）。
 * 所以这里走 `guest.ts` 的 `request()`（同一套错误信封/GuestFailure/mock 分流），路径写全：
 * 真 cookie 直达真端点，mock 模式由 `guest-mock.ts` 拦截（路径匹配 `/api/rooms/` 段）。
 *
 * ## 刻意不做
 *
 * 不做主人房间的列表聚合（访客一次只在一间房里，房间坐标来自 invite 探测）；
 * 不做 @补全/成员管理（owner 专属，R3 边界）。
 */
import { request } from "./guest";
import type { RoomCursor, RoomMessage, RoomRecord } from "./rooms";

/** 历史窗口：与主人房间视图同一档（后端默认 50，`src/rooms/routes.ts`）。 */
const HISTORY_LIMIT = 50;

/** `GET /api/rooms/:id/messages?limit=50` → seq 升序。 */
export async function loadGuestRoomMessages(roomId: string): Promise<RoomMessage[]> {
  const body = await request<{ items?: RoomMessage[] }>(
    `/api/rooms/${encodeURIComponent(roomId)}/messages?limit=${HISTORY_LIMIT}`,
  );
  return body.items ?? [];
}

/** 发言：POST → 201 `{message}`（seq 权威，组件用它替换乐观条目）。 */
export async function sendGuestRoomMessage(roomId: string, text: string): Promise<RoomMessage> {
  const body = await request<{ message: RoomMessage }>(
    `/api/rooms/${encodeURIComponent(roomId)}/messages`,
    { method: "POST", body: JSON.stringify({ text }) },
  );
  return body.message;
}

/** 推进自己的已读游标：POST `{seq}` → `{cursor}`。失败由调用方静默（未读不是关键路径）。 */
export async function markGuestRoomRead(roomId: string, seq: number): Promise<RoomCursor | undefined> {
  const body = await request<{ cursor?: RoomCursor }>(
    `/api/rooms/${encodeURIComponent(roomId)}/read`,
    { method: "POST", body: JSON.stringify({ seq }) },
  );
  return body.cursor;
}

/** 房间详情（成员显示名）：`GET /api/rooms/:id` → members 带 `displayName`。 */
export async function loadGuestRoomDetail(roomId: string): Promise<RoomRecord> {
  const body = await request<{ room: RoomRecord }>(`/api/rooms/${encodeURIComponent(roomId)}`);
  return body.room;
}

/** authorId → 显示名（正文作者/@芯片共用；没有的成员退回 id，不编名字）。 */
export function memberNameMapOf(room: RoomRecord): Map<string, string> {
  return new Map(room.members.map((member) => [member.principalId, member.displayName ?? member.principalId]));
}
