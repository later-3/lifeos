/**
 * 房间（R1 · F1）的**唯一调用面**：房间列表 + 每条房间的行摘要。
 *
 * ## 接口形状的出处（110b 起：单请求）
 *
 * 后端 #110a（`src/rooms/store.ts:249-257`，契约 architect 2026-12-13 冻结）：
 * - `GET /api/rooms` → `{ items: RoomListItem[] }`：RoomRecord 老字段 + `members[].displayName`
 *   （必有）+ `lastMessage?`（**5 字段子集**，空房不带）+ `unread` + `unreadKnown`（恒 true）；
 * - 逐房 `messages?limit=1` 与 `/state` 的 2N 补充读**已删**（110b）：聚合字段有人消费了，
 *   R2 房间数与人会涨，2N 会变成真的慢；SQL 条数不随房间数增长（见 `listRoomItems` 头注）。
 *
 * ## 游标从哪来
 *
 * 列表响应**不下发**用户游标，只下发 `unread`；F4 的就地推进（`applyReadCursor`）需要行上的
 * 游标做「只前进」判据，所以组装时用 `derivedReadSeq` 反推（不变式与边界见其注释）。
 * 未读/游标属**当前 principal**（R1 = 房主本人；R2 改 principal 由后端 `listRoomItems` 一处切换，
 * 前端不写死「游标一定是房主的」这种 owner 假设，只读响应字段）。
 *
 * ## 已读推进（R1 · F4，不变）
 *
 * `POST /api/rooms/:id/read {seq}`（B7）返回夹过之后的实际游标（`{ cursor }`）。成功后就地更新
 * 这一行，**不重拉整个列表**；失败静默（未读不是关键路径，不弹 toast）。
 *
 * ## 失败语义（frontend 2.32：取不到 ≠ 没有）
 *
 * 列表请求失败 → 整列 `failed`，调用方给重试横幅 —— 这是**唯一**的失败路径。
 * 旧 2N 路径的行级降级（`lastReadFailed` /「时间取不到」）随补充读一起删除：单请求后
 * 「读不到末条」与「真的没有消息」不再可分，响应不给 `lastMessage` 就是空房，行上说真话。
 */
import { fetchJsonWithTimeout, withTimeout, type LoadFailure, type LoadResult } from "./fetch-timeout.ts";

/** 房间成员（R1 只有 owner + agent）。 */
export type RoomMember = {
  principalType: "user" | "agent";
  principalId: string;
  role: "owner" | "member";
  /**
   * 加入时间（0017 成员面板）：后端 memberRowOf 下发（列表/详情同源）。
   * 存量响应没有这个字段（0017 之前的快照/测试 fixture）——消费侧用 `relativeTime`，undefined 自然落 "—"。
   */
  joinedAt?: string;
  /**
   * 成员显示名（R1·B5）：`GET /api/rooms/:id` 下发，来自后端 `memberDisplayNames` ——
   * 与 `parseMentions` 是**同一个函数**（owner = profile 名、Agent = agent.json name、
   * 外部用户 = username）。前端 @补全/成员条/正文作者只认它，不再拿 principalId/username 拼。
   * `GET /api/rooms` 列表响应没有这个字段（只用于行摘要）。
   */
  displayName?: string;
};

/** 房间本体形状（`src/rooms/store.ts` 的 `RoomRecord`；列表项见 `RoomListItem`）。 */
export type RoomRecord = {
  id: string;
  title: string;
  ownerUserId: string;
  speakMode: string;
  createdAt: string;
  archivedAt?: string;
  /**
   * 这个房间是哪个小组的讨论室（0006c1 的 `rooms.group_id`；NULL = 普通房间 → 字段缺席）。
   *
   * 0006c2：前端只拿它判「要不要显示『小组的讨论室』」——`api/group-mark.ts` 的 `groupIdOf` 是唯一判据；
   * **不读成员**（组成员在 `group.json`，房间成员是显式名单，两者不同源）。
   */
  groupId?: string;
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

/**
 * `GET /api/rooms` 的列表项（后端 #110a，`src/rooms/store.ts:249-257`；契约冻结）。
 * 契约：`lastMessage` 5 字段、空房不带；`unread = maxSeq − 当前 principal 游标`（clamp ≥ 0）；
 * `unreadKnown` 恒 true。缺 `archivedAt`（老 `RoomRecord` 的可选字段，不赋值即兼容）。
 */
export type RoomListItem = {
  id: string;
  title: string;
  ownerUserId: string;
  speakMode: string;
  createdAt: string;
  members: Array<RoomMember & { displayName: string }>;
  lastMessage?: Pick<RoomMessage, "seq" | "authorType" | "authorId" | "text" | "createdAt">;
  unread: number;
  /** 我的私聊未读**会话数**（R3-P2 · 0049/0050；与 `unread` 单位不同，**不相加**）。老快照/夹具没有 → 视为 0。 */
  dmUnread?: number;
  /** 小组的讨论室（同 `RoomRecord.groupId`）：列表行也要显示小标，所以列表契约同列下发。缺 = 普通房间。 */
  groupId?: string;
  unreadKnown: true;
};

/** 列表行需要的一切（room + 后端聚合的末条/未读 + 反推出的游标）。 */
export type RoomItem = {
  room: RoomRecord;
  /** 末条摘要（110a 的 5 字段子集）；`undefined` = 还没有消息。事件通道来的整条消息是它的超集，直接赋值兼容。 */
  lastMessage?: RoomListItem["lastMessage"];
  /**
   * 行上用的当前 principal 已读游标。**反推值**（`derivedReadSeq`）：后端只下发 `unread`，
   * 不下发游标；F4 的就地推进需要它。将来后端直接下发 `readSeq` 时字段优先，反推作废。
   */
  readSeq: number;
  /** 当前 principal 未读条数。`unreadKnown=false` 时这个值不可用（不显示）。 */
  unread: number;
  /** 我的私聊未读**会话数**（R3-P3）；与 `unread` 单位不同，行上分开显示，不相加。 */
  dmUnread: number;
  /**
   * 未读数是否可信。#110a 起后端恒 true（真数）；保留字段与 `false` 分支是
   * **为将来后端可能回 false 留的出口**（如游标缺失、按成员可见性改动后）——
   * 当前行装路径上它不是活分支，别当成真。
   */
  unreadKnown: boolean;
};

/**
 * 从列表响应反推当前 principal 的已读游标：后端只下发 `unread = maxSeq − 游标`（clamp ≥ 0），
 * 不下发游标本身；而 F4 的就地推进（`applyReadCursor`）需要行上的游标做「只前进」判据。
 *
 * 推导：`derivedReadSeq = lastMessage ? max(0, lastMessage.seq − unread) : 0`。
 * 不变式：`derivedReadSeq + unread === lastMessage.seq`（游标 ≤ maxSeq，后端已 clamp，
 * 所以 max(0, ·) 不破坏等式；三种边界——空房 / unread=0 / unread=maxSeq——由
 * `test/rooms.test.mjs` 锁住）。
 * 空房（无末条）没有 maxSeq 可减，游标视为 0。
 * **若将来后端直接下发 `readSeq`，字段优先，本推导作废**（删此函数与行上的推导赋值）。
 */
export function derivedReadSeq(item: { lastMessage?: { seq: number }; unread: number }): number {
  return Math.max(0, (item.lastMessage?.seq ?? 0) - Math.max(0, item.unread));
}

/** 房间列表的读时限：与 `/groups` 同类（列表读路径 10s 档，frontend 2.33）。 */
const ROOMS_LOAD_TIMEOUT_MS = 10_000;

async function getJson<T>(path: string, label: string): Promise<LoadResult<T>> {
  return fetchJsonWithTimeout<T>(path, ROOMS_LOAD_TIMEOUT_MS, label);
}

/**
 * 取房间列表（单请求；#110a 起不再有逐房补充读）。
 *
 * 只有**列表请求**的失败会让整列失败（唯一失败路径，见文件头注）。
 * 排序：最后活动倒序（没有消息退回 `createdAt`）——与会话列的「最近的在上面」同一语言。
 */
export async function loadRoomList(): Promise<LoadResult<RoomItem[]>> {
  const listed = await getJson<{ items?: RoomListItem[] }>("/api/rooms", "rooms");
  if (!listed.ok) return listed;
  const rooms = Array.isArray(listed.value.items) ? listed.value.items : [];

  const items = rooms.map((room): RoomItem => {
    const unread = Math.max(0, room.unread ?? 0);
    const lastMessage = room.lastMessage;
    return {
      room,
      ...(lastMessage !== undefined ? { lastMessage } : {}),
      readSeq: derivedReadSeq({ lastMessage, unread }),
      unread,
      dmUnread: Math.max(0, room.dmUnread ?? 0),
      /* 契约恒 true；缺字段/非 true 走「不显示数字」的 false 出口 ——
       * 不把「没给」读成「有数」（frontend 2.32 同一纪律）。 */
      unreadKnown: room.unreadKnown === true,
    };
  });

  // 最近活动的在上面；同一时间保持接口顺序（等时稳定）。
  items.sort((a, b) => activityAtOf(b) - activityAtOf(a));
  return { ok: true, value: items };
}

/** 行的活动时间：末条消息优先，没有消息用建房时间（与 RoomRecord.createdAt 同源）。 */
export function activityAtOf(item: RoomItem): number {
  return new Date(item.lastMessage?.createdAt ?? item.room.createdAt).getTime() || 0;
}

/**
 * 房间分享链接（R2·W3 · 0018）的房主视角摘要。
 *
 * 契约冻结（0033 `src/rooms/share.ts` 的 `shareOf`，architect 2026-12-14 放行时重申）:
 * 就这五个字段，**别加字段、别猜名**。`url` 是落地页路径（`/g/<code>`），
 * 完整链接由前端拼 `location.origin`（后端不知道部署地址）。
 */
export type RoomShare = {
  code: string;
  url: string;
  expiresAt: string;
  maxUses?: number;
  uses: number;
};

/**
 * 建私聊（R3-P3 · 0050 契约）：`POST /api/rooms/:id/dm { agentId }`。
 * 后端负责建/复用（0 消息的那条）→ `201 { sessionId, reused }`；前端只转译状态码
 * （403 非成员/未登录 · 404 房间不存在 · 503 会话文件被占用等）。失败形态与 share 同款。
 */
export async function createRoomDm(
  roomId: string, agentId: string,
): Promise<LoadResult<{ sessionId: string; reused: boolean }>> {
  const path = `/api/rooms/${encodeURIComponent(roomId)}/dm`;
  const started = Date.now();
  const result = await withTimeout(
    (signal) => fetch(path, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId }), signal,
    }),
    ROOMS_LOAD_TIMEOUT_MS, "room-dm",
  );
  if (!result.ok) return result;
  const response = result.value;
  const ms = Date.now() - started;
  if (!response.ok) return { ok: false, failure: await httpFailureOf(response, "room-dm", ms) };
  try {
    const body = await response.json() as { sessionId?: unknown; reused?: unknown };
    if (typeof body.sessionId !== "string" || body.sessionId === "") {
      return { ok: false, failure: { kind: "http", status: response.status, label: "room-dm", ms, detail: "响应缺少 sessionId" } };
    }
    return { ok: true, value: { sessionId: body.sessionId, reused: body.reused === true } };
  } catch {
    return { ok: false, failure: { kind: "http", status: response.status, label: "room-dm", ms, detail: "非 JSON 响应" } };
  }
}

/** 房间下会话列表的一行（R3-P2.1 · 0051 契约照抄，别猜名）。 */
export type RoomSessionItem = {
  sessionId: string;
  agentId: string;
  /** public = 公屏（每 agent 一条）；private = 私聊（ownerPrincipal 是会话属主）。 */
  kind: "public" | "private";
  /** 仅 private：会话属主（`owner:local` = 房主自己，其他 = guest id）。 */
  ownerPrincipal?: string;
  title: string;
  lastActivityAt?: string;
  /** 这条会话的未读消息数（列表自带，不用再查）。 */
  unread: number;
};

/** 房间下会话列表（R3-P3 · 0051 契约）：公屏 + 我能看到的私聊（房主全部 / 成员只有自己的）。 */
export async function loadRoomSessions(roomId: string): Promise<LoadResult<RoomSessionItem[]>> {
  const listed = await fetchJsonWithTimeout<{ items?: RoomSessionItem[] }>(
    `/api/rooms/${encodeURIComponent(roomId)}/sessions`, ROOMS_LOAD_TIMEOUT_MS, "room-sessions");
  if (!listed.ok) return listed;
  return { ok: true, value: Array.isArray(listed.value.items) ? listed.value.items : [] };
}

/**
 * 当前有效链接（R2·W3 · 0018）：`GET /api/rooms/:id/share`。
 * 无链接/已撤销/过期/用尽 → `{ share: null }`（0033 语义）；前端据此显示“未开放”，
 * 刷新后的回显也走这条（这就是 GET 存在的理由）。
 */
/** 0056 契约条目（0034 照抄 `src/rooms/share.ts` 的 `RoomShareItem`，别猜名）。 */
export type RoomShareItem = {
  inviteId: string;
  code: string;
  url: string;
  expiresAt: string;
  maxUses?: number;
  uses: number;
  /** 该邀请码顺带分享的 Agent（房主知道"这条码还能进哪些 Agent"）。 */
  agents: Array<{ agentId: string; projectId: string }>;
};

/**
 * 当前有效链接（0056 起多条）：`GET /api/rooms/:id/share` → `{ items, share }`。
 * 本函数返回 **items**（可能为空 = 无有效链接）；旧 `{ share }` 兼容层在这里吸收
 * （老后端没有 items 时用 share 包一层数组），调用方不再见到旧形状。
 */
export async function fetchRoomShare(roomId: string): Promise<LoadResult<RoomShareItem[]>> {
  const path = `/api/rooms/${encodeURIComponent(roomId)}/share`;
  const listed = await fetchJsonWithTimeout<{ items?: RoomShareItem[]; share?: RoomShareItem | null }>(
    path, ROOMS_LOAD_TIMEOUT_MS, "room-share");
  if (!listed.ok) return listed;
  const raw = listed.value;
  const items = Array.isArray(raw.items) ? raw.items
    : raw.share !== null && raw.share !== undefined ? [raw.share] : [];
  for (const item of items) {
    if (typeof item.inviteId !== "string" || typeof item.code !== "string"
      || typeof item.url !== "string" || typeof item.expiresAt !== "string") {
      return { ok: false, failure: { kind: "http", status: 200, label: "room-share", ms: 0, detail: "响应缺少 items 字段" } };
    }
  }
  return { ok: true, value: items.map((item) => ({ ...item, uses: typeof item.uses === "number" ? item.uses : 0 })) };
}

/**
 * 生成或轮换（R2·W3 · 0018）：`POST /api/rooms/:id/share { expiresAt?, maxUses? }`。
 * 后端语义：同设置复用现链接、异设置轮换（撤旧+建新）；两边都回 `{ share }`。
 * 「轮换只换 code 不改设置」走 `deleteRoomShare` → 本函数（原设置原样 POST）。
 */
export async function upsertRoomShare(
  roomId: string, input: { expiresAt?: string; maxUses?: number },
): Promise<LoadResult<RoomShare>> {
  const path = `/api/rooms/${encodeURIComponent(roomId)}/share`;
  const started = Date.now();
  const result = await withTimeout(
    (signal) => fetch(path, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.maxUses !== undefined ? { maxUses: input.maxUses } : {}),
      }), signal,
    }),
    ROOMS_LOAD_TIMEOUT_MS, "room-share-post",
  );
  if (!result.ok) return result;
  const response = result.value;
  const ms = Date.now() - started;
  if (!response.ok) {
    let message: string | undefined;
    try {
      const body = await response.clone().json() as { error?: { message?: unknown } };
      if (typeof body.error?.message === "string") message = body.error.message;
    } catch { /* 无信封：只报状态码 */ }
    return { ok: false, failure: {
      kind: "http", status: response.status, label: "room-share-post", ms,
      ...(message !== undefined ? { message } : {}),
    } };
  }
  try {
    const body = await response.json() as { share?: RoomShare };
    const share = body.share;
    if (share === undefined || typeof share.code !== "string" || typeof share.url !== "string") {
      return { ok: false, failure: { kind: "http", status: response.status, label: "room-share-post", ms, detail: "响应缺少 share" } };
    }
    return { ok: true, value: share };
  } catch {
    return { ok: false, failure: { kind: "http", status: response.status, label: "room-share-post", ms, detail: "非 JSON 响应" } };
  }
}

/**
 * 撤销（R2·W3 · 0018）：`DELETE /api/rooms/:id/share`，幂等（重复 DELETE 也 ok）。
 * 已入房成员不受影响（0033 P0-2 只拦新注册/凭码登录）。
 */
export async function deleteRoomShare(
  roomId: string, /** 0056：带 inviteId = 只把本房移出该码；不带 = 撤销所有包含本房的码（旧语义）。 */
  inviteId?: string,
): Promise<LoadResult<{ ok: true }>> {
  const path = `/api/rooms/${encodeURIComponent(roomId)}/share${inviteId !== undefined ? `?inviteId=${encodeURIComponent(inviteId)}` : ""}`;
  const started = Date.now();
  const result = await withTimeout(
    (signal) => fetch(path, { method: "DELETE", signal }),
    ROOMS_LOAD_TIMEOUT_MS, "room-share-delete",
  );
  if (!result.ok) return result;
  const response = result.value;
  const ms = Date.now() - started;
  if (!response.ok) {
    let message: string | undefined;
    try {
      const body = await response.clone().json() as { error?: { message?: unknown } };
      if (typeof body.error?.message === "string") message = body.error.message;
    } catch { /* 无信封：只报状态码 */ }
    return { ok: false, failure: {
      kind: "http", status: response.status, label: "room-share-delete", ms,
      ...(message !== undefined ? { message } : {}),
    } };
  }
  return { ok: true, value: { ok: true } };
}

/**
 * 加成员（R2·W4 · 0019）：`POST /api/rooms/:id/members`（owner-only，0034 契约）。
 *
 * 形状（src/rooms/routes.ts:108）：body `{principalType:"user"|"agent", principalId, role?}`，
 * role 恒省略（= member；owner 只有房主本人，接口会拒非 member 值）。成功 201 `{ok:true}`。
 * R2 UI 只加 Agent（外部用户路没有「username → id」的查询接口，0019 反串讲 architect 拍板选 A
 * ——本函数按契约保留 user 类型，等用户目录接口落地后复用，不另写第二个添加函数）。
 * 错误：403 非 owner / 404 房或 principal 不存在 / 400 校验（problem 信封，经 httpFailureOf 取 error.message）。
 */
export async function addRoomMember(
  roomId: string, input: { principalType: "user" | "agent"; principalId: string },
): Promise<LoadResult<{ ok: true }>> {
  const started = Date.now();
  const result = await withTimeout(
    (signal) => fetch(`/api/rooms/${encodeURIComponent(roomId)}/members`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(input), signal,
    }),
    ROOMS_LOAD_TIMEOUT_MS, "room-member-add",
  );
  if (!result.ok) return result;
  const response = result.value;
  const ms = Date.now() - started;
  if (!response.ok) return { ok: false, failure: await httpFailureOf(response, "room-member-add", ms) };
  return { ok: true, value: { ok: true } };
}

/**
 * 移出成员（R2·W4 · 0019）：`DELETE /api/rooms/:id/members/:type/:pid`（owner-only，0034 契约）。
 *
 * 移出 = 删行：被移出者仍可用有效链接再进来（54 §9.2 用户拍板），UI 文案不得写"永久移除"。
 * 不能移出房主本人（后端 400；UI 侧 owner 行根本不渲染按钮，这里是失败通道）。
 * 该 Agent 的 queued/running 清理（翻 skipped）后端已带，前端无需处理。
 */
export async function removeRoomMember(
  roomId: string, principalType: "user" | "agent", principalId: string,
): Promise<LoadResult<{ ok: true }>> {
  const started = Date.now();
  const path = `/api/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(principalType)}/${encodeURIComponent(principalId)}`;
  const result = await withTimeout(
    (signal) => fetch(path, { method: "DELETE", signal }),
    ROOMS_LOAD_TIMEOUT_MS, "room-member-remove",
  );
  if (!result.ok) return result;
  const response = result.value;
  const ms = Date.now() - started;
  if (!response.ok) return { ok: false, failure: await httpFailureOf(response, "room-member-remove", ms) };
  return { ok: true, value: { ok: true } };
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
export async function createRoom(input: { title: string; agentIds: string[]; /** 0033/0050 起必填：房间挂在哪个项目下（缺了后端 400）。 */ projectId: string }): Promise<LoadResult<RoomRecord>> {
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
  if (!response.ok) {
    let code: string | undefined;
    let message: string | undefined;
    try {
      const body = await response.clone().json() as { error?: { code?: unknown; message?: unknown } };
      if (typeof body.error?.code === "string") code = body.error.code;
      if (typeof body.error?.message === "string") message = body.error.message;
    } catch { /* 无信封：只报状态码 */ }
    return { ok: false, failure: {
      kind: "http", status: response.status, label: "room-read", ms,
      ...(code !== undefined ? { code } : {}), ...(message !== undefined ? { message } : {}),
    } };
  }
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