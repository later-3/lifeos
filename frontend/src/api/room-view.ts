/**
 * 房间视图的数据面（R1 · F2）——**唯一 IO 调用面**：详情 + 时间线 + 状态 + 发送。
 * 纯函数（合并 / 芯片 / 状态转移 / 发送失败文案）在 `room-view-lib.ts`（可穷举测试，无 IO）。
 *
 * ## 接口形状的出处
 *
 * 后端 B1/B2（`src/rooms/routes.ts` / `store.ts` / `scheduler.ts`，commit `fa5d441` / `af0a327`）：
 * - `GET /api/rooms/:id` → `{ room }`（members 里**没有显示名**，名字由宿主从 agents/profile 补）；
 * - `GET /api/rooms/:id/messages?before=&limit=` → `{ items }`（seq 升序；`limit` 默认 50）；
 * - `GET /api/rooms/:id/state` → `{ state: { members, cursors, running, pending } }`；
 * - `POST /api/rooms/:id/messages {text}` → `{ message }`（201）。**@ 只走正文**：B1 的
 *   `parseMentions` 按成员显示名解析，没有结构化 mention 字段（与旧房间 D6 不同）。
 */
import { fetchJsonWithTimeout, withTimeout, type LoadResult } from "./fetch-timeout";
import type { RoomMessage, RoomRecord, RoomState } from "./rooms";

export type { MentionChip, MentionSummary, RoomPresence } from "./room-view-lib";
export { applyRoomTurn, memberDisplayNameOf, mentionChipsOf, mentionDisplayOf, mergeRoomMessages, presenceOf, sendFailureTextOf, memberOpFailureTextOf } from "./room-view-lib";

/** 一次打开房间要的全部事实（三读并发；任一失败按加载失败处理）。 */
export type RoomThread = {
  room: RoomRecord;
  messages: RoomMessage[];
  state: RoomState;
  /** 服务端可能还有更早的消息（首页返回满一页 → 顶部给「加载更早」）。 */
  hasMore: boolean;
};

/** 读请求的时限：与房间列表同档（列表读路径 10s）。 */
const READ_TIMEOUT_MS = 10_000;
/** 发送的可等时限：比读短——发送卡住时用户要尽快拿回草稿（不会被静默吃掉）。 */
const SEND_TIMEOUT_MS = 8_000;
const PAGE_SIZE = 50;

const roomPath = (roomId: string): string => `/api/rooms/${encodeURIComponent(roomId)}`;

export async function loadRoomThread(roomId: string): Promise<LoadResult<RoomThread>> {
  const path = roomPath(roomId);
  const [room, messages, state] = await Promise.all([
    fetchJsonWithTimeout<{ room?: RoomRecord }>(path, READ_TIMEOUT_MS, "room"),
    fetchJsonWithTimeout<{ items?: RoomMessage[] }>(`${path}/messages?limit=${PAGE_SIZE}`, READ_TIMEOUT_MS, "room-messages"),
    fetchJsonWithTimeout<{ state?: RoomState }>(`${path}/state`, READ_TIMEOUT_MS, "room-state"),
  ]);
  // 三个失败里挑第一个报：并发的三条是同一件事的三面，界面上只说一次"加载失败"。
  if (!room.ok) return room;
  if (!messages.ok) return messages;
  if (!state.ok) return state;
  const items = messages.value.items ?? [];
  return {
    ok: true,
    value: {
      room: room.value.room as RoomRecord,
      messages: items,
      state: state.value.state ?? { members: [], cursors: [] },
      hasMore: items.length >= PAGE_SIZE,
    },
  };
}

/** 更早一页：`before` = 当前最小 seq（服务端取 seq < before 的最新一页，升序返回）。 */
export async function loadEarlierMessages(roomId: string, before: number): Promise<LoadResult<{ items: RoomMessage[]; hasMore: boolean }>> {
  const result = await fetchJsonWithTimeout<{ items?: RoomMessage[] }>(
    `${roomPath(roomId)}/messages?before=${before}&limit=${PAGE_SIZE}`, READ_TIMEOUT_MS, "room-messages-earlier",
  );
  if (!result.ok) return result;
  const items = result.value.items ?? [];
  return { ok: true, value: { items, hasMore: items.length >= PAGE_SIZE } };
}

/** 只刷新状态（排队/在跑）：POST 之后与 `room_turn` 终态时各调一次，**不轮询**。 */
export async function loadRoomState(roomId: string): Promise<LoadResult<RoomState>> {
  const result = await fetchJsonWithTimeout<{ state?: RoomState }>(`${roomPath(roomId)}/state`, READ_TIMEOUT_MS, "room-state");
  if (!result.ok) return result;
  return { ok: true, value: result.value.state ?? { members: [], cursors: [] } };
}

/**
 * 发一条消息。成功返回服务端落库的那条（带 seq/id），调用方按它合并——
 * 不以本地乐观行代替服务端事实（房间的 seq 是服务端分配的，前端编不出来）。
 */
export async function sendRoomMessage(roomId: string, text: string): Promise<LoadResult<RoomMessage>> {
  const path = roomPath(roomId);
  const started = Date.now();
  const result = await withTimeout(
    (signal) => fetch(`${path}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal,
    }),
    SEND_TIMEOUT_MS, "room-send",
  );
  if (!result.ok) return result;
  const response = result.value;
  const ms = Date.now() - started;
  if (!response.ok) {
    let code: string | undefined;
    let message: string | undefined;
    try {
      const body = await response.clone().json() as { error?: { code?: unknown; message?: unknown } };
      if (typeof body.error?.code === "string") code = body.error.code;
      if (typeof body.error?.message === "string") message = body.error.message;
    } catch { /* 无信封：只报状态码 */ }
    return { ok: false, failure: {
      kind: "http", status: response.status, label: "room-send", ms,
      ...(code !== undefined ? { code } : {}), ...(message !== undefined ? { message } : {}),
    } };
  }
  try {
    const body = await response.json() as { message?: RoomMessage };
    if (body.message === undefined) {
      return { ok: false, failure: { kind: "http", status: response.status, label: "room-send", ms, detail: "响应缺少 message" } };
    }
    return { ok: true, value: body.message };
  } catch {
    return { ok: false, failure: { kind: "http", status: response.status, label: "room-send", ms, detail: "非 JSON 响应" } };
  }
}
