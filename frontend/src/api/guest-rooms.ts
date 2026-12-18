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
 * 不做主人房间的列表聚合（未读/已读推进是 owner 语义，0018 文件面）；
 * 房间列表只取坐标（id/title/createdAt），不带未读（R2-125：workspace 房间坐标改走这里）。
 * 不做 @补全/成员管理（owner 专属，R3 边界）。
 */
import { request } from "./guest.ts";
import type { RoomCursor, RoomMessage, RoomRecord, RoomSessionItem } from "./rooms";

/** 历史窗口：与主人房间视图同一档（后端默认 50，`src/rooms/routes.ts`）。 */
const HISTORY_LIMIT = 50;

/** `GET /api/rooms/:id/messages?limit=50` → seq 升序。 */
export async function loadGuestRoomMessages(roomId: string): Promise<RoomMessage[]> {
  const body = await request<{ items?: RoomMessage[] }>(
    `/api/rooms/${encodeURIComponent(roomId)}/messages?limit=${HISTORY_LIMIT}`,
  );
  return body.items ?? [];
}


/** 房间下会话列表的一行（与主人侧 `RoomSessionItem` 同一份契约，import type 不进 chunk）。 */
export type { RoomSessionItem } from "./rooms";

/** 房间下会话列表（0033 · 0051 契约）：公屏 + 我自己的私聊（后端按访客身份裁）。访客可调。 */
export async function loadGuestRoomSessions(roomId: string): Promise<RoomSessionItem[]> {
  const body = await request<{ items?: RoomSessionItem[] }>(
    `/api/rooms/${encodeURIComponent(roomId)}/sessions`,
  );
  return body.items ?? [];
}

/**
 * 建私聊（0037 · reviewer 0010 A-7）：`POST /api/rooms/:id/dm { agentId }` → 201 `{ sessionId, reused }`。
 * 后端建/复用（0 消息的那条，复用判据 `(room, agent, created_by, target)`，rooms.md §16.1）；
 * 前端只校验回包形状。失败（403 未登录/非成员 · 404 房间没了 · 503 会话文件占用）由 request() 的
 * 同一套错误信封抛出，调用方行内展示 —— mock 模式不实现 /dm（与 /sessions 同先例），报错可读不静默。
 */
export async function createGuestRoomDm(roomId: string, agentId: string): Promise<{ sessionId: string; reused: boolean }> {
  const body = await request<{ sessionId?: unknown; reused?: unknown }>(
    `/api/rooms/${encodeURIComponent(roomId)}/dm`,
    { method: "POST", body: JSON.stringify({ agentId }) },
  );
  if (typeof body.sessionId !== "string" || body.sessionId === "") {
    throw new Error("建私聊失败：响应缺少 sessionId");
  }
  return { sessionId: body.sessionId, reused: body.reused === true };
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

/** `GET /api/rooms` 裸列表里 workspace 需要的三字段（其余 owner 列表语义不进访客类型）。 */
export type GuestRoomRef = { id: string; title: string; createdAt: string };

/**
 * 访客可见的房间列表（R2-125）：`GET /api/rooms` 裸列表 —— 0032 起按成员过滤
 * （roomVisibleFilter，src/rooms/routes.ts:88；判据唯一源 authorize/room.ts），访客凭 cookie
 * 直达真端点（与上面四条同一惯例：路径写全、走 `request()`，不经 transportOf——它会加 `/api/guest` 前缀）。
 *
 * 为什么 workspace 房间坐标改走这里（R2-125 缺陷 1）：旧实现探测 invite 码
 * （GET /api/guest/invite/:code）用「码还有效吗」回答「我该不该进房」——码有效 ≠ 我是成员，
 * 撤码后已入房成员登录成功却拿不到房。成员资格的唯一事实在 room_members 表，这个端点是它的列表形态。
 */
export async function listGuestRooms(): Promise<GuestRoomRef[]> {
  const body = await request<{ items?: GuestRoomRef[] }>("/api/rooms");
  return (body.items ?? []).map((item) => ({ id: item.id, title: item.title, createdAt: item.createdAt }));
}

/**
 * workspace.room 的取舍（R2-125）：列表里取 **createdAt 最新**的一间；空列表（未入房）→ null。
 *
 * 注意排序方向：后端 `listRoomItems` 的 SQL 是 `ORDER BY created_at, id` **升序**
 * （src/rooms/store.ts:282）—— items[0] 是最老的，不能直接取第一条，必须在这里降序比。
 * 今天一个访客至多一间房；将来可见多间时 workspace.room 单值不够，改房间列表（R3 可见性，反转条件见 01-background）。
 */
export function latestRoomOf(items: GuestRoomRef[]): { id: string; title: string } | null {
  if (items.length === 0) return null;
  const newest = items.reduce((a, b) => (a.createdAt >= b.createdAt ? a : b));
  return { id: newest.id, title: newest.title };
}
