/**
 * 房间（R1 · F1）的**唯一调用面**：房间列表 + 每条房间的行摘要。
 *
 * ## 接口形状的出处
 *
 * 后端 B1（`src/rooms/routes.ts` / `src/rooms/store.ts`，commit `fa5d441`）：
 * - `GET /api/rooms` → `{ items: RoomRecord[] }`（room + members，**没有**末条与未读数）；
 * - `GET /api/rooms/:id/messages?limit=1` → `{ items: RoomMessage[] }`（seq 升序，limit=1 即末条）；
 * - `GET /api/rooms/:id/state` → `{ state: { members, cursors, running, pending } }`。
 * 全部 owner-only（授权闸默认拒绝，`route-matrix` 覆盖 403）。
 *
 * ## 为什么行摘要要两条补充读
 *
 * 任务书 F1 的行要「最后一条时间 + 未读数」，而 B1 的列表响应里没有这两项。这里不做假数据：
 * - 最后一条 = `messages?limit=1`；
 * - 未读 = 末条 `seq` − 用户游标 `read_seq`（`consumer=user` 且 `consumerId === room.ownerUserId`）。
 *   游标由 F4 消费 `POST /api/rooms/:id/read` 推进；**游标缺失按 0 读**（首访 = 全未读，这是真话）。
 *   行上的假未读不再有：进过房间后服务端游标就是事实。B2/B3 若把两项聚合进列表，
 *   删掉这两个请求即可（调用点不变）。
 *
 * ## 建房（R1 · F5）
 *
 * `POST /api/rooms {title, agentIds}` → 201 `{room}`（后端 `src/rooms/routes.ts:45`）。
 * 失败按信封 `{error:{code,message}}` 取原因（400 空标题/未知 Agent、403 非房主），
 * 面板上要显示"为什么"，不能只说 HTTP 400。
 *
 * ## 已读推进（R1 · F4）
 *
 * `POST /api/rooms/:id/read {seq}`（B7；`routes.ts` 的 `/read`）返回夹过之后的实际游标
 * （`{ cursor }`，元素形状与 `GET /state` 的 `cursors` 一致）。成功后就地更新这一行，
 * **不重拉整个列表**；失败静默（未读不是关键路径，不弹 toast）。
 *
 * 房间数在 R1 是个位数（自己建的），所以 2N 条小请求可接受；**不要把这段复制到别处**。
 *
 * ## 失败语义（frontend 2.32：取不到 ≠ 没有）
 *
 * - 列表请求失败 → 整列 `failed`，调用方给重试；
 * - 单间补充读失败 → `lastReadFailed` / `unreadKnown=false`，行上不显示编出来的时间与未读。
 *   一行补充读失败不影响其它行。
 */
import { fetchJsonWithTimeout, withTimeout, type LoadFailure, type LoadResult } from "./fetch-timeout";
import { unreadOf } from "./room-unread";

/** 房间成员（R1 只有 owner + agent）。 */
export type RoomMember = {
  principalType: "user" | "agent";
  principalId: string;
  role: "owner" | "member";
  /**
   * 成员显示名（R1·B5）：`GET /api/rooms/:id` 下发，来自后端 `memberDisplayNames` ——
   * 与 `parseMentions` 是**同一个函数**（owner = profile 名、Agent = agent.json name、
   * 外部用户 = username）。前端 @补全/成员条/正文作者只认它，不再拿 principalId/username 拼。
   * `GET /api/rooms` 列表响应没有这个字段（只用于行摘要）。
   */
  displayName?: string;
};

/** `GET /api/rooms` 的列表项（`src/rooms/store.ts` 的 `RoomRecord`）。 */
export type RoomRecord = {
  id: string;
  title: string;
  ownerUserId: string;
  speakMode: string;
  createdAt: string;
  archivedAt?: string;
  members: RoomMember[];
};

/** `RoomMessage` 只取行摘要与 F2 会用到的字段，形状与后端一致。 */
export type RoomMessage = {
  id: string;
  roomId: string;
  seq: number;
  authorType: "user" | "agent";
  authorId: string;
  text: string;
  createdAt: string;
  triggerSeq?: number;
  state: string;
  /** B1 的 `mention_json`（后端解析结果；显示芯片以它为准，前端不重扫正文）。 */
  mentions?: {
    agents: string[];
    users: string[];
    all: boolean;
    unknown: string[];
  };
};

export type RoomCursor = {
  consumerType: "user" | "agent";
  consumerId: string;
  readSeq: number;
  updatedAt?: string;
};

export type RoomState = {
  members: RoomMember[];
  cursors: RoomCursor[];
  /** B2 起真读 `room_turns`；B1 时代的响应没有这两项（读侧按空数组兼容）。 */
  running?: Array<{ agentId: string; triggerSeq: number; startedAt?: string }>;
  pending?: Array<{ agentId: string; triggerSeq: number }>;
};

/** 列表行需要的一切（room + 两个补充读的结果）。 */
export type RoomItem = {
  room: RoomRecord;
  /** 最后一条消息；`undefined` = 还没有消息（读取失败时看 `lastReadFailed`）。 */
  lastMessage?: RoomMessage;
  /** 补充读失败：行上不写「还没有消息」这种结论。 */
  lastReadFailed: boolean;
  /** 行上用的用户已读游标（`consumer=user`；游标缺失 = 0）。 */
  readSeq: number;
  /** 用户未读条数（末条 seq − 游标）。`unreadKnown=false` 时这个值不可用。 */
  unread: number;
  unreadKnown: boolean;
};

/** 房间列表的读时限：与 `/groups` 同类（列表读路径 10s 档，frontend 2.33）。 */
const ROOMS_LOAD_TIMEOUT_MS = 10_000;

async function getJson<T>(path: string, label: string): Promise<LoadResult<T>> {
  return fetchJsonWithTimeout<T>(path, ROOMS_LOAD_TIMEOUT_MS, label);
}

/**
 * 取房间列表 + 每条的末条/未读。
 *
 * 只有**列表请求**的失败会让整列失败；补充读失败按行降级（见文件头注）。
 * 排序：最后活动倒序（没有消息退回 `createdAt`）——与会话列的「最近的在上面」同一语言。
 */
export async function loadRoomList(): Promise<LoadResult<RoomItem[]>> {
  const listed = await getJson<{ items?: RoomRecord[] }>("/api/rooms", "rooms");
  if (!listed.ok) return listed;
  const rooms = Array.isArray(listed.value.items) ? listed.value.items : [];

  const items = await Promise.all(rooms.map(async (room): Promise<RoomItem> => {
    const roomPath = `/api/rooms/${encodeURIComponent(room.id)}`;
    const [last, state] = await Promise.all([
      getJson<{ items?: RoomMessage[] }>(`${roomPath}/messages?limit=1`, "room-last"),
      getJson<{ state?: RoomState }>(`${roomPath}/state`, "room-state"),
    ]);
    const lastMessage = last.ok ? (last.value.items ?? [])[0] : undefined;
    const cursors = state.ok ? (state.value.state?.cursors ?? []) : undefined;
    const userCursor = cursors?.find((cursor) => cursor.consumerType === "user" && cursor.consumerId === room.ownerUserId);
    /*
     * 未读只在**两条读都成功**时可算：末条给上限，游标给已读位置。
     * 读失败时保持 `unreadKnown=false` —— 0 会被读成「没有未读」，那是另一个结论。
     */
    const unreadKnown = last.ok && state.ok;
    const readSeq = Math.max(0, userCursor?.readSeq ?? 0);
    const unread = unreadKnown ? unreadOf(lastMessage?.seq ?? 0, readSeq) : 0;
    return {
      room,
      ...(lastMessage !== undefined ? { lastMessage } : {}),
      lastReadFailed: !last.ok,
      readSeq,
      unread,
      unreadKnown,
    };
  }));

  // 最近活动的在上面；同一时间保持接口顺序（等时稳定）。
  items.sort((a, b) => activityAtOf(b) - activityAtOf(a));
  return { ok: true, value: items };
}

/** 行的活动时间：末条消息优先，没有消息用建房时间（与 RoomRecord.createdAt 同源）。 */
export function activityAtOf(item: RoomItem): number {
  return new Date(item.lastMessage?.createdAt ?? item.room.createdAt).getTime() || 0;
}

/**
 * 非 2xx → `LoadFailure`（信封解析**只此一处**：建房与已读推进共用，避免两份"读 error.message"）。
 */
async function httpFailureOf(response: Response, label: string, ms: number): Promise<LoadFailure> {
  let code: string | undefined;
  let message: string | undefined;
  try {
    const body = await response.clone().json() as { error?: { code?: unknown; message?: unknown } };
    if (typeof body.error?.code === "string") code = body.error.code;
    if (typeof body.error?.message === "string") message = body.error.message;
  } catch { /* 无信封：只报状态码 */ }
  return { kind: "http", status: response.status, label, ms, ...(code !== undefined ? { code } : {}), ...(message !== undefined ? { message } : {}) };
}

/**
 * 建房（R1 · F5）：`POST /api/rooms {title, agentIds}` → 201 `{room}`。
 *
 * 空标题在前端就拦住（按钮 disabled + submit 守卫，验收 3：不发请求）；
 * 这里仍保留服务端校验的失败通道——400 的原因（空标题/未知 Agent/成员重名）由面板原样展示。
 */
export async function createRoom(input: { title: string; agentIds: string[] }): Promise<LoadResult<RoomRecord>> {
  const started = Date.now();
  const result = await withTimeout(
    (signal) => fetch("/api/rooms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal,
    }),
    ROOMS_LOAD_TIMEOUT_MS, "room-create",
  );
  if (!result.ok) return result;
  const response = result.value;
  const ms = Date.now() - started;
  if (!response.ok) return { ok: false, failure: await httpFailureOf(response, "room-create", ms) };
  try {
    const body = await response.json() as { room?: RoomRecord };
    if (body.room === undefined || typeof body.room.id !== "string") {
      return { ok: false, failure: { kind: "http", status: response.status, label: "room-create", ms, detail: "响应缺少 room" } };
    }
    return { ok: true, value: body.room };
  } catch {
    return { ok: false, failure: { kind: "http", status: response.status, label: "room-create", ms, detail: "非 JSON 响应" } };
  }
}

/**
 * 推进已读游标（F4 · B7）：`POST /api/rooms/:id/read {seq}`。
 * 服务端把 seq 夹到当前最大消息 seq（不造未来值），返回夹过之后的实际游标。
 * 调用方只在「看到这里了」的时机调（进房/聚焦/在房里收到新消息），不做轮询。
 */
export async function markRoomRead(roomId: string, seq: number): Promise<LoadResult<RoomCursor>> {
  const path = `/api/rooms/${encodeURIComponent(roomId)}/read`;
  const started = Date.now();
  const result = await withTimeout(
    (signal) => fetch(path, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seq }), signal,
    }),
    ROOMS_LOAD_TIMEOUT_MS, "room-read",
  );
  if (!result.ok) return result;
  const response = result.value;
  const ms = Date.now() - started;
  if (!response.ok) return { ok: false, failure: await httpFailureOf(response, "room-read", ms) };
  try {
    const body = await response.json() as { cursor?: RoomCursor };
    const cursor = body.cursor;
    if (cursor === undefined || typeof cursor.readSeq !== "number") {
      return { ok: false, failure: { kind: "http", status: response.status, label: "room-read", ms, detail: "响应缺少 cursor" } };
    }
    return { ok: true, value: cursor };
  } catch {
    return { ok: false, failure: { kind: "http", status: response.status, label: "room-read", ms, detail: "非 JSON 响应" } };
  }
}
