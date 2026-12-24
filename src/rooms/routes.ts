// 房间路由（R1 · B1；R2-1 放成员）：HTTP 外壳（backend 2.6）—— 业务动作在 `store.ts`，这里只做
// 入参校验、viewer 身份、`canSeeRoom` 兜底与状态码转译。
//
// 权限（R2-1 · W1）：六条读写路由进 `src/authorize/routes.ts` 的 `PRINCIPAL_SCOPED`（闸放行到处理器），
// 处理器内再过 `canSeeRoom(room, principal)`（authorize/room.ts，唯一判据）收窄：
// owner 或成员可见；非成员 404（防探测语义，架构师 2026-12-14 拍板）；建房 `POST /api/rooms` 仍 owner-only
//（能力表 §9.5：建房只 owner）。成员发言署**当前 principal**（R2-7：不写死房主）。
import type { Context, Hono } from "hono";
import { isOwnerPrincipal, principalKey } from "../authorize/index.ts";
import { canSeeRoom, roomVisibleFilter } from "../authorize/room.ts";
import { readGuestToken } from "../guest/auth.ts";
import { ensureOwnerUser, resolvePrincipal, type Principal } from "../identity.ts";
import { problem } from "../problem.ts";
import {
  addRoomMember,
  appendRoomMessage,
  archiveRoom,
  createRoom,
  listRoomMessages,
  listRoomItems,
  memberRowsOf,
  readRoom,
  readRoomState,
  removeMember,
  restoreRoom,
  setRoomMemberRole,
  setUserCursor,
  type RoomMessageVia,
  type RoomRecord,
} from "./store.ts";
import { activeSharesOfRoom, revokeRoomShares, shareItemOf, upsertRoomShare } from "./share.ts";
import { createRoomDm } from "./dm.ts";
import { listRoomSessionItems } from "./session-list.ts";
import { addRoomToInvite, removeRoomFromInvite, readInvite } from "../guest/invites.ts";
import { isGuestError } from "../guest/errors.ts";
import { publish } from "../events.ts";

/**
 * 当前请求的查看者（R2-1）：登录用户/访客取 `principalKey` 的 userId，本机主人（anonymous-local）
 * 取 `ensureOwnerUser().id`；远程匿名 → undefined（处理器回 403）。principal 原样带出，
 * 可见性判定与游标/署名都要用它。
 */
function viewerOf(c: Context): { userId: string; principal: Principal } | undefined {
  const principal = resolvePrincipal(c);
  const key = principalKey(principal);
  if (key !== undefined) return { userId: key.principalId, principal };
  if (isOwnerPrincipal(principal)) return { userId: ensureOwnerUser().id, principal };
  return undefined;
}

/**
 * GuestStatus → problem() 能接受的 ProblemStatus（Task 0056）：guest 域有 401/429/503 等，
 * problem() 的联合类型较窄；这里做**显式**映射（不认识的原样保留会编译不过，不会被静默吞）。
 */
function guestStatusOf(status: number): 400 | 401 | 403 | 404 | 409 | 413 | 422 | 503 {
  switch (status) {
    case 400: case 401: case 403: case 404: case 409: case 413: case 422: case 503:
      return status;
    default:
      return 400;
  }
}

/** owner-only 端点（建房）的房主身份：非 owner → undefined（回 403）。 */
function ownerOf(c: Context): { userId: string } | undefined {
  const viewer = viewerOf(c);
  if (viewer === undefined || !isOwnerPrincipal(viewer.principal)) return undefined;
  return { userId: viewer.userId };
}

/** 房间可见性兜底：404（不存在）与 404（存在但不是你的）统一 —— 防探测，不泄漏存在性（backend 2.5）。
 *  0006c1：归档房仍可读详情/消息 → `includeArchived: true`（列表另由 SQL 排除）；
 *  默认 live-only 留给其它模块（publicInvite 的「归档房省略」等旧语义由默认值保住，backend 2.28）。 */
function roomFor(c: Context, roomId: string): RoomRecord | undefined {
  const viewer = viewerOf(c);
  if (viewer === undefined) return undefined; // 授权闸放行了 anonymous；兜底按 404 处理
  const room = readRoom(roomId, { includeArchived: true });
  if (room === undefined) return undefined;
  if (!canSeeRoom(room, viewer.principal)) return undefined;
  return room;
}

/**
 * 写入口的闸（0006c1 检视回修 · C552）：**归档 = 只读**——写入口在 `roomFor`（读闸，含归档）
 * 之上再排除归档房（同 404 防探测口径）。读写分两列：读入口用 `roomFor`（详情/消息读/状态/
 * 成员/会话仍可看归档房）；写入口用本函数（`/read`、`/messages`、`/dm`）。
 */
function roomForWritable(c: Context, roomId: string): RoomRecord | undefined {
  const room = roomFor(c, roomId);
  return room !== undefined && room.archivedAt === undefined ? room : undefined;
}

const invalid = (c: Context, message: string) => c.json(problem("invalid_request", message, 400).body, 400);

/** 房间详情形状（api 2.7 一处组装）：`GET /api/rooms/:id` 与 `POST /api/rooms/:id/archive` 共用。 */
async function roomDetailOf(room: RoomRecord) {
  return { ...room, members: await memberRowsOf(room.members) };
}

/**
 * 客户端自报名清洗（0039，任务书授权"你定"）。纯函数，只塑形不判定 —— **结果永不参与授权**（铁律）。
 *
 * - 上限 40 字符是任务书拍板的；超限**截断**不丢弃：截断仍保区分度，丢弃让两个长名客户端都变"无 client"。
 * - 剥控制字符（\u0000-\u001f、\u007f）+ trim：HTTP 头本不容 CR/LF（llhttp 层就 400），这里是纵深防御
 *   （防 Hono `app.request` 类旁路，以及保证存量形状）。剥光 → undefined（client 省略，kind:"api" 照记）。
 * - 残留非 ASCII（>0x7F）→ undefined（architect 2026-12-14 拍板）：via 是展示标签，UI 出乱码比丢 client 更糟；
 *   合法客户端名本来就是 ASCII（RFC 9110 §10.1.5 产品令牌惯例）。编码**不猜**，按 HTTP 事实收 latin1 原样。
 */
export function sanitizeClientLabel(raw: string): string | undefined {
  const stripped = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (stripped === "" || /[^\u0000-\u007f]/.test(stripped)) return undefined;
  return stripped.slice(0, 40);
}

/**
 * 消息来源标签（0039）：只在 Bearer 认证的请求里有值，cookie/回环一律 undefined（落 NULL）。
 * 这里二次调用 `readGuestToken` 只为拿 `via`（header = Bearer 通道），`resolvePrincipal` 签名不动是权衡；
 * **仍是同一个实现**（guest/auth.ts，R1-124 唯一入口），不要在这里另写一份头解析。
 * 代价：双凭据（头+cookie 同现）时 guest/auth 的"双凭据"日志会多一行 —— 本路径 viewerOf 已调两次、
 * 本就会双日志，属既有噪声类别，不新增问题类别。
 */
function roomMessageViaOf(c: Context): RoomMessageVia | undefined {
  const cred = readGuestToken(c);
  if (cred === undefined || cred.via !== "header") return undefined;
  const client = sanitizeClientLabel(c.req.header("x-lifeos-client") ?? "");
  return { kind: "api", ...(client !== undefined ? { client } : {}) };
}

export function registerRoomRoutes(app: Hono): void {
  // 建房：{title, agentIds[]}。agentIds 缺省 = 纯人房（只有房主）。
  app.post("/api/rooms", async (c) => {
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能建房", 403).body, 403);
    const body = (await c.req.json().catch(() => undefined)) as {
      title?: unknown; agentIds?: unknown; projectId?: unknown; groupId?: unknown;
    } | undefined;
    if (body === undefined || typeof body.title !== "string") return invalid(c, "需要 title 字段（非空字符串）");
    if (body.agentIds !== undefined && (!Array.isArray(body.agentIds) || body.agentIds.some((id) => typeof id !== "string"))) {
      return invalid(c, "agentIds 需要字符串数组");
    }
    // R3-P2（Task 0050，设计 §12.3）：建房**必须**绑定项目（DM 的 cwd/project 取它）。
    if (typeof body.projectId !== "string" || body.projectId.trim() === "") {
      return invalid(c, "需要 projectId 字段（房间绑定的项目；DM 的目录与归属取它）");
    }
    // 0006c1：可选 groupId（缺省/null = 普通房间；给了必须非空字符串；不校验组是否存在）。
    let groupId: string | undefined;
    if (body.groupId !== undefined && body.groupId !== null) {
      if (typeof body.groupId !== "string" || body.groupId.trim() === "") {
        return invalid(c, "groupId 需要非空字符串（不给 = 普通房间）");
      }
      groupId = body.groupId.trim();
    }
    const created = await createRoom({
      title: body.title,
      agentIds: (body.agentIds as string[] | undefined) ?? [],
      ownerUserId: owner.userId,
      projectId: body.projectId,
      ...(groupId !== undefined ? { groupId } : {}),
    });
    if (!created.ok) return invalid(c, created.message);
    return c.json({ room: created.room }, 201);
  });

  app.get("/api/rooms", async (c) => {
    const viewer = viewerOf(c);
    if (viewer === undefined) return c.json(problem("forbidden", "只有主人能看房间", 403).body, 403);
    // 0006c1：?groupId= 过滤——不传 = 全部（现行为）；空串 = 无组（group_id IS NULL）；非空 = 该组。
    const groupIdRaw = c.req.query("groupId");
    const groupId = groupIdRaw === undefined ? undefined : groupIdRaw.trim();
    // R2-1：返回原始列表后按 roomVisibleFilter 过滤（与 canSeeRoom 同文件同判据；ownerId/memberKey
    // 一次解析、全列表内存命中，SQL 条数不随房数增长）—— 房主看到自己建的全部房间（行为零变化），
    // 成员看到自己加入的房间。#110a：列表就地聚合末条/未读/成员显示名 —— 前端不再发 2N 条补充读。
    const items = await listRoomItems(
      { userId: viewer.userId, isOwner: isOwnerPrincipal(viewer.principal) },
      groupId !== undefined ? { groupId } : {},
    );
    return c.json({ items: items.filter(roomVisibleFilter(viewer.principal)) });
  });

  /*
   * 建私聊（R3-P2 · Task 0050，设计 §6.3 / §11 P0-c）：房间成员或房主可调，一次完成
   * 「校验 agent ∈ 房间成员 → 建会话（viewer 工具集）→ 写 room_sessions(private) → 访客登记归属」。
   * 实现只在 `rooms/dm.ts`（`lifeos_room_dm` 工具同一条链路）；本处理器只做身份、入参与状态码转译。
   *
   * 入参 `{ agentId }`（没有 userId：**自己给自己建**——访客只能给自己，房主给“自己”即房主的私聊；
   * 替别人建是 agent 工具的事，且成员轮只能发自己，P1-10）。
   */
  app.post("/api/rooms/:id/dm", async (c) => {
    const viewer = viewerOf(c);
    if (viewer === undefined) return c.json(problem("forbidden", "登录后才能建私聊", 403).body, 403);
    /*
     * A-5（reviewer 0010）：外部登录用户（`kind==="user" && !isOwner`）**不能**当房主用。
     * 旧写法 `kind === "guest" ? guest : owner` 把一切非 guest 都当 owner —— 外部用户因此能替房主建私聊。
     * **必须先于房间解析**：`roomFor` 先按 canSeeRoom 判 404，对外部用户会把"不许建"说成"房间不存在"。
     */
    if (viewer.principal.kind === "user" && !isOwnerPrincipal(viewer.principal)) {
      return c.json(problem("forbidden", "外部用户不能代替房主建私聊", 403).body, 403);
    }
    const room = roomForWritable(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    const body = (await c.req.json().catch(() => undefined)) as { agentId?: unknown } | undefined;
    if (body === undefined || typeof body.agentId !== "string" || body.agentId.trim() === "") {
      return invalid(c, "需要 agentId 字段（要跟哪个 agent 私聊）");
    }
    const requester = viewer.principal.kind === "guest"
      ? { kind: "guest" as const, userId: viewer.principal.userId, inviteId: viewer.principal.inviteId }
      : { kind: "owner" as const, userId: viewer.userId };
    const agentId = body.agentId.trim();
    const created = await createRoomDm({ roomId: room.id, agentId, target: { kind: "agent", agentId }, requester });
    if (!created.ok) {
      const status = created.status === 500 ? 503 : created.status;
      return c.json(problem(created.code, created.message, status).body, status);
    }
    return c.json({ sessionId: created.sessionId, reused: created.reused }, 201);
  });

  /*
   * 房间下会话列表（R3-P2.1 · Task 0051，设计 §6.4）：公屏（每 agent 一条）+ **我能看到的私聊**。
   * 可见性与非成员防探测都在这里：`roomFor` = 存在 + `canSeeRoom`，非成员一律 404（与其它房间端点同口径）。
   * 形状是契约（P3 照此写）：{ items: [{ sessionId, agentId, kind, ownerPrincipal?, title, lastActivityAt?, unread }] }。
   */
  app.get("/api/rooms/:id/sessions", async (c) => {
    const viewer = viewerOf(c);
    if (viewer === undefined) return c.json(problem("forbidden", "登录后才能看房间会话", 403).body, 403);
    const room = roomFor(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    const items = await listRoomSessionItems({
      roomId: room.id,
      viewer: { userId: viewer.userId, isOwner: isOwnerPrincipal(viewer.principal) },
    });
    return c.json({ items: items ?? [] });
  });

  // 成员下发显示名（R1·B5）：与 @ 解析同一实现（memberDisplayNames）——
  // 前端 @补全/成员条/@人消息直接用它，不再拿 username 猜。
  // 0058：成员行形状抽到 store 的 memberRowsOf，与 GET /api/rooms/:id/members 同源（api 2.7）。
  app.get("/api/rooms/:id", async (c) => {
    const room = roomFor(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    return c.json({ room: await roomDetailOf(room) });
  });

  /*
   * 归档/恢复房间（0006c1）：写 `archived_at`（列早就在 `guest/db.ts`，此前全仓无写入点）。
   * 权限 = **主人或房主**（进 PRINCIPAL_SCOPED）：非授权者 403，且房间在不在都同一响应（不泄存在性）；
   * 只有主人/房主路径可达 404。恢复 = `?restore=true`（false/缺省 = 归档；其它值 400，不静默当成 false）；
   * 不提供 DELETE；响应 `{ room }` 与 GET /:id 同形（roomDetailOf 一处组装）。
   */
  app.post("/api/rooms/:id/archive", async (c) => {
    const viewer = viewerOf(c);
    if (viewer === undefined) return c.json(problem("forbidden", "只有主人或房主能归档房间", 403).body, 403);
    const room = readRoom(c.req.param("id"), { includeArchived: true });
    const allowed = isOwnerPrincipal(viewer.principal) || (room !== undefined && room.ownerUserId === viewer.userId);
    if (!allowed) return c.json(problem("forbidden", "只有主人或房主能归档房间", 403).body, 403);
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    const restoreRaw = c.req.query("restore");
    if (restoreRaw !== undefined && restoreRaw !== "true" && restoreRaw !== "false") {
      return invalid(c, "restore 只接受 true 或 false（缺省 = 归档）");
    }
    const result = restoreRaw === "true" ? restoreRoom(room.id) : archiveRoom(room.id);
    if (!result.ok) return c.json(problem(result.code, result.message, 404).body, 404);
    return c.json({ room: await roomDetailOf(result.room) });
  });

  // 成员名单（0058 · G1）：放行到"房间成员"——**判据复用 roomFor → canSeeRoom**（唯一判据，
  // 不新增第二处成员比较）；非成员仍 404（防探测，不泄漏房间存在性）。
  // 形状按 api 2.1 用 { items }；成员对象与 GET /api/rooms/:id 的 room.members 同一个
  // memberRowsOf —— 两处只有一份事实。
  app.get("/api/rooms/:id/members", async (c) => {
    const room = roomFor(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    return c.json({ items: await memberRowsOf(room.members) });
  });

  // ---- 成员管理（R2-3 · 0034）：owner-only。三接口**不进** PRINCIPAL_SCOPED（默认 owner 闸），
  // 处理器内 ownerOf + 房主比对再收一次；非成员房 404（防探测，与现有默认拒绝一致）。 ----
  // 加成员：{principalType, principalId, role?}。业务校验（principal 存在、同名拒绝、幂等）在
  // addRoomMember（唯一入口，与建房共用同名校验与 upsertMember 写入口）。
  app.post("/api/rooms/:id/members", async (c) => {
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能管理成员", 403).body, 403);
    const room = readRoom(c.req.param("id"));
    if (room === undefined || room.ownerUserId !== owner.userId) {
      return c.json(problem("not_found", "房间不存在", 404).body, 404);
    }
    const body = (await c.req.json().catch(() => undefined)) as
      | { principalType?: unknown; principalId?: unknown; role?: unknown }
      | undefined;
    if (body === undefined || typeof body.principalId !== "string" || body.principalId === "") {
      return invalid(c, "需要 principalId 字段（非空字符串）");
    }
    if (body.principalType !== "user" && body.principalType !== "agent") {
      return invalid(c, "principalType 需要是 user 或 agent");
    }
    if (body.role !== undefined && body.role !== "member") {
      return invalid(c, "role 只能是 member（owner 只有房主本人，建房时写入，不可授予）");
    }
    const added = await addRoomMember({
      roomId: room.id, principalType: body.principalType, principalId: body.principalId,
    });
    if (!added.ok) {
      const status = added.code === "not_found" ? 404 : 400;
      return c.json(problem(added.code, added.message, status).body, status);
    }
    return c.json({ ok: true }, 201);
  });

  // 移出：删行 + 清该 Agent 的 queued/running（翻 skipped，收尾守卫防覆盖）+ 清 session_id 关联。
  // 唯一删除入口 removeMember（含队列清理）；被结算的 turns 由路由层广播（store 不 import events）。
  // 路径参数名：房间段 :id、成员段 :pid —— 同名参数在 Hono 里会遮蔽（取值不按段），必须唯一。
  app.delete("/api/rooms/:id/members/:type/:pid", (c) => {
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能管理成员", 403).body, 403);
    const room = readRoom(c.req.param("id"));
    if (room === undefined || room.ownerUserId !== owner.userId) {
      return c.json(problem("not_found", "房间不存在", 404).body, 404);
    }
    const type = c.req.param("type");
    if (type !== "user" && type !== "agent") return invalid(c, "成员类型需要是 user 或 agent");
    if (type === "user" && c.req.param("pid") === room.ownerUserId) {
      return invalid(c, "不能移出房主本人");
    }
    const settled = removeMember({ roomId: room.id, principalType: type, principalId: c.req.param("pid") });
    for (const turn of settled) {
      publish("lifeosagent", {
        type: "room_turn", roomId: room.id,
        turn: { id: turn.id, agentId: turn.agentId, triggerSeq: turn.triggerSeq, state: "skipped" },
      });
    }
    return c.json({ ok: true });
  });

  // 改角色：守门形态 —— role:"owner" 拒绝（owner 只有房主本人）、房主本人不可改、member 档内转移。
  app.put("/api/rooms/:id/members/:type/:pid", async (c) => {
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能管理成员", 403).body, 403);
    const room = readRoom(c.req.param("id"));
    if (room === undefined || room.ownerUserId !== owner.userId) {
      return c.json(problem("not_found", "房间不存在", 404).body, 404);
    }
    const type = c.req.param("type");
    if (type !== "user" && type !== "agent") return invalid(c, "成员类型需要是 user 或 agent");
    const body = (await c.req.json().catch(() => undefined)) as { role?: unknown } | undefined;
    if (body === undefined || (body.role !== "member" && body.role !== "owner")) {
      return invalid(c, "需要 role 字段（member 或 owner）");
    }
    const set = setRoomMemberRole({
      roomId: room.id, principalType: type, principalId: c.req.param("pid"), role: body.role,
    });
    if (!set.ok) {
      const status = set.code === "not_found" ? 404 : 400;
      return c.json(problem(set.code, set.message, status).body, status);
    }
    return c.json({ ok: true });
  });

  // 发消息：解析 @ → append（seq 单调）→ 落库。不触发模型（B1 的硬边界）。
  // R2-1（R2-7 修复）：作者署**当前 principal**（成员/访客署自己的 userId，不写死房主）。
  // 0039：Bearer 请求带来源标签 via（纯展示，不参与授权 —— 铁律见 01-background）；cookie 恒 NULL。
  app.post("/api/rooms/:id/messages", async (c) => {
    const room = roomForWritable(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    const viewer = viewerOf(c);
    if (viewer === undefined) return c.json(problem("forbidden", "登录后才能发言", 403).body, 403);
    const body = (await c.req.json().catch(() => undefined)) as { text?: unknown } | undefined;
    if (body === undefined || typeof body.text !== "string") return invalid(c, "需要 text 字段（非空字符串）");
    const via = roomMessageViaOf(c);
    const appended = await appendRoomMessage({
      roomId: room.id, authorType: "user", authorId: viewer.userId, text: body.text,
      ...(via !== undefined ? { via } : {}),
    });
    if (!appended.ok) {
      const status = appended.code === "not_found" ? 404 : 400;
      return c.json(problem(appended.code, appended.message, status).body, status);
    }
    return c.json({ message: appended.message }, 201);
  });

  // 分页读：?before=<seq>&limit=<n>（默认 50）—— 取 seq < before 的最新 limit 条，按 seq 升序返回。
  // 增量读（0058）：?since=<seq> 与 before 并列 —— 取 seq > since 的最早 limit 条，按 seq 升序返回
  // （方向语义见 store.listRoomMessages 头注；两者同时给 = 400，不静默选一个）。
  app.get("/api/rooms/:id/messages", (c) => {
    const room = roomFor(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    const beforeRaw = c.req.query("before");
    const sinceRaw = c.req.query("since");
    const limitRaw = c.req.query("limit");
    let before: number | undefined;
    if (beforeRaw !== undefined) {
      before = Number(beforeRaw);
      if (!Number.isInteger(before) || before <= 0) return invalid(c, "before 需要正整数（seq）");
    }
    let since: number | undefined;
    if (sinceRaw !== undefined) {
      // 空串不能被 Number("") 静默当成 0（那会把参数写错变成「从头取」）。
      if (sinceRaw.trim() === "") return invalid(c, "since 需要非负整数（seq）");
      since = Number(sinceRaw);
      // 0 合法（= 从头取）；负数和 NaN/小数都是非法 seq。
      if (!Number.isInteger(since) || since < 0) return invalid(c, "since 需要非负整数（seq）");
    }
    if (before !== undefined && since !== undefined) return invalid(c, "before 与 since 只能二选一");
    let limit = 50;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit <= 0) return invalid(c, "limit 需要正整数");
    }
    return c.json({
      items: listRoomMessages(
        room.id,
        since !== undefined ? { since, limit } : before === undefined ? { limit } : { before, limit },
      ),
    });
  });

  // 状态读：members + cursors 真读；running/pending B2 前恒空数组（architect 2026-12-12 拍板）。
  app.get("/api/rooms/:id/state", (c) => {
    const room = roomFor(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    return c.json({ state: readRoomState(room.id) });
  });

  // 未读推进（B7 · Fix 2）：显式「我看到 seq=N 了」（architect 拍板）——不用 GET 带副作用。
  // 前端由 F4 消费；返回夹过之后的实际值（cursor 形状与 GET /state 的 cursors 元素一致，api 2.7）。
  // R2-1：游标按当前 principal 的 userId 推进（不写死房主）。
  app.post("/api/rooms/:id/read", async (c) => {
    const room = roomForWritable(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    const viewer = viewerOf(c);
    if (viewer === undefined) return c.json(problem("forbidden", "登录后才能推进已读", 403).body, 403);
    const body = (await c.req.json().catch(() => undefined)) as { seq?: unknown } | undefined;
    const seq = body?.seq;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
      return invalid(c, "seq 需要非负整数");
    }
    const readSeq = setUserCursor(room.id, viewer.userId, seq);
    return c.json({ cursor: { consumerType: "user" as const, consumerId: viewer.userId, readSeq } });
  });

  // —— 分享链接（0033 · owner-only）——
  // 三条都**不进** PRINCIPAL_SCOPED：默认拒绝即 owner-only，route-matrix 从源码枚举自动给访客 403 反例。
  // 业务动作（复用/轮换/撤销）在 share.ts，这里只做入参校验与存在性。

  // 生成：有同设置有效链接则复用；给了 expiresAt/maxUses 且不同 → 轮换（撤旧+建新）。
  // 未给的字段不参与比较（缺省点“生成”恒复用，不因缺省值滚动误轮换）。
  // 房主比对（0037 · Q2）：ownerOf 只认 owner principal，不认“是不是这间房的房主”——
  // 写接口不只靠前置判据（members 三接口同款第二刀；验收钉 403：认证了但非此房房主）。
  app.post("/api/rooms/:id/share", async (c) => {
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能管理房间链接", 403).body, 403);
    const room = readRoom(c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    if (room.ownerUserId !== owner.userId) {
      return c.json(problem("forbidden", "只有房主能管理这个房间的链接", 403).body, 403);
    }
    const body = (await c.req.json().catch(() => undefined)) as { inviteId?: unknown; expiresAt?: unknown; maxUses?: unknown } | undefined;
    /*
     * POST 带 inviteId（Task 0056）：把本房**加入**该邀请码（幂等）；不带 = 一键生成只含本房的码。
     * 归属口径：本端点 owner-only + 码存在（`guest_invites` 没有 owner 列，单 owner 实例下等价）。
     */
    let inviteId: string | undefined;
    if (body?.inviteId !== undefined && body.inviteId !== null) {
      if (typeof body.inviteId !== "string" || body.inviteId.trim() === "") return invalid(c, "inviteId 需要非空字符串");
      inviteId = body.inviteId.trim();
    }
    let expiresAt: string | undefined;
    if (body?.expiresAt !== undefined && body.expiresAt !== null) {
      if (typeof body.expiresAt !== "string" || Number.isNaN(Date.parse(body.expiresAt))) {
        return invalid(c, "expiresAt 需要 ISO 时间（如 2026-01-31T00:00:00.000Z）");
      }
      expiresAt = body.expiresAt;
    }
    let maxUses: number | undefined;
    if (body?.maxUses !== undefined && body.maxUses !== null) {
      if (typeof body.maxUses !== "number" || !Number.isInteger(body.maxUses) || body.maxUses < 1) {
        return invalid(c, "maxUses 需为 >=1 的整数（不给 = 不限）");
      }
      maxUses = body.maxUses;
    }
    if (inviteId !== undefined) {
      if (readInvite(inviteId) === undefined) return c.json(problem("invite_not_found", "找不到这个邀请码", 404).body, 404);
      const updated = addRoomToInvite(inviteId, room.id);
      if (isGuestError(updated)) return c.json(problem(updated.code, updated.message, guestStatusOf(updated.status)).body, guestStatusOf(updated.status));
      return c.json({ share: shareItemOf(updated) });
    }
    return c.json({ share: upsertRoomShare(room.id, { ...(expiresAt !== undefined ? { expiresAt } : {}), ...(maxUses !== undefined ? { maxUses } : {}) }) });
  });

  // 当前有效链接摘要；无/撤销/过期 → null（前端据此显示“未开放”；刷新回显走这条）。
  app.get("/api/rooms/:id/share", (c) => {
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能管理房间链接", 403).body, 403);
    const room = readRoom(c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    if (room.ownerUserId !== owner.userId) {
      return c.json(problem("forbidden", "只有房主能管理这个房间的链接", 403).body, 403);
    }
    // 契约（前端 0034）：items = 包含本房的有效邀请码（可多条）；share = items[0]，旧前端兼容一个版本。
    const items = activeSharesOfRoom(room.id);
    return c.json({ items, share: items[0] ?? null });
  });

  // 撤销：撤码 + 清指针；幂等（重复 DELETE 也 ok）。已入房成员不受影响（P0-2 只放登录，不延长码）。
  app.delete("/api/rooms/:id/share", (c) => {
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能管理房间链接", 403).body, 403);
    const room = readRoom(c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    if (room.ownerUserId !== owner.userId) {
      return c.json(problem("forbidden", "只有房主能管理这个房间的链接", 403).body, 403);
    }
    /*
     * DELETE（Task 0056，用户拍板）：
     * - 带 inviteId = 把本房从该码**移出**；移出后 allowed 与 rooms 都空 → 整条撤销，
     *   否则只移出（码还分享着 Agent 时**不能**整条撤——那会连带停掉 Agent 邀请）；
     * - 不带 = 撤销**所有**包含本房的码（旧语义）。
     */
    const inviteIdRaw = c.req.query("inviteId");
    if (inviteIdRaw !== undefined && inviteIdRaw.trim() !== "") {
      const inviteId = inviteIdRaw.trim();
      if (readInvite(inviteId) === undefined) return c.json(problem("invite_not_found", "找不到这个邀请码", 404).body, 404);
      const removed = removeRoomFromInvite(inviteId, room.id);
      if (isGuestError(removed)) return c.json(problem(removed.code, removed.message, guestStatusOf(removed.status)).body, guestStatusOf(removed.status));
      return c.json({ ok: true, revokedInvite: removed.revoked });
    }
    revokeRoomShares(room.id);
    return c.json({ ok: true, revokedInvite: false });
  });
}
