// 房间路由（R1 · B1）：HTTP 外壳（backend 2.6）—— 业务动作在 `store.ts`，这里只做
// 入参校验、owner 身份、`canSeeRoom` 兜底与状态码转译。
//
// 权限：六条路由都**不**进 `src/authorize/routes.ts` 的任何放行清单 → 默认 owner-only
// （授权闸把访客/外部挡成 403，route-matrix 测试从源码枚举自动覆盖）；处理器内再过
// `canSeeRoom`（R1 = 房主本人；R2 外部成员进来时只改这一个函数与成员表）。
import type { Context, Hono } from "hono";
import { isOwnerPrincipal } from "../authorize/index.ts";
import { ensureOwnerUser, resolvePrincipal } from "../identity.ts";
import { problem } from "../problem.ts";
import {
  appendRoomMessage,
  canSeeRoom,
  createRoom,
  listRoomMessages,
  listRoomItems,
  memberDisplayNames,
  readRoom,
  readRoomState,
  setUserCursor,
  type RoomRecord,
} from "./store.ts";

/** 当前请求的房主身份：R1 只有 owner 能到处理器（授权闸保证）；返回其 users 表 id。 */
function ownerOf(c: Context): { userId: string } | undefined {
  const principal = resolvePrincipal(c);
  if (!isOwnerPrincipal(principal)) return undefined;
  return { userId: ensureOwnerUser().id };
}

/** 房间可见性兜底：404（不存在）与 403（存在但不是你的）分开报，错误 body 带 code + message（backend 2.5）。 */
function roomFor(c: Context, roomId: string): RoomRecord | undefined {
  const owner = ownerOf(c);
  if (owner === undefined) return undefined; // 授权闸之下不该发生；兜底按 403 处理
  const room = readRoom(roomId);
  if (room === undefined) return undefined;
  if (!canSeeRoom(room, owner.userId)) return undefined;
  return room;
}

const invalid = (c: Context, message: string) => c.json(problem("invalid_request", message, 400).body, 400);

export function registerRoomRoutes(app: Hono): void {
  // 建房：{title, agentIds[]}。agentIds 缺省 = 纯人房（只有房主）。
  app.post("/api/rooms", async (c) => {
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能建房", 403).body, 403);
    const body = (await c.req.json().catch(() => undefined)) as { title?: unknown; agentIds?: unknown } | undefined;
    if (body === undefined || typeof body.title !== "string") return invalid(c, "需要 title 字段（非空字符串）");
    if (body.agentIds !== undefined && (!Array.isArray(body.agentIds) || body.agentIds.some((id) => typeof id !== "string"))) {
      return invalid(c, "agentIds 需要字符串数组");
    }
    const created = await createRoom({
      title: body.title,
      agentIds: (body.agentIds as string[] | undefined) ?? [],
      ownerUserId: owner.userId,
    });
    if (!created.ok) return invalid(c, created.message);
    return c.json({ room: created.room }, 201);
  });

  app.get("/api/rooms", async (c) => {
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能看房间", 403).body, 403);
    // R1：房主可见自己建的全部房间（可见性过滤在 listRoomItems 内走 canSeeRoom，R2 按 membership 过滤时只改那处）。
    // #110a：列表就地聚合末条/未读/成员显示名 —— 前端不再发 2N 条补充读。
    return c.json({ items: await listRoomItems(owner.userId) });
  });

  // 成员下发显示名（R1·B5）：与 @ 解析同一实现（memberDisplayNames）——
  // 前端 @补全/成员条/@人消息直接用它，不再拿 username 猜。
  app.get("/api/rooms/:id", async (c) => {
    const room = roomFor(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    const names = await memberDisplayNames(room.id);
    const members = room.members.map((member) => ({
      ...member,
      displayName: names.get(`${member.principalType}:${member.principalId}`) ?? member.principalId,
    }));
    return c.json({ room: { ...room, members } });
  });

  // 发消息：解析 @ → append（seq 单调）→ 落库。不触发模型（B1 的硬边界）。
  app.post("/api/rooms/:id/messages", async (c) => {
    const room = roomFor(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能发言", 403).body, 403);
    const body = (await c.req.json().catch(() => undefined)) as { text?: unknown } | undefined;
    if (body === undefined || typeof body.text !== "string") return invalid(c, "需要 text 字段（非空字符串）");
    const appended = await appendRoomMessage({
      roomId: room.id, authorType: "user", authorId: owner.userId, text: body.text,
    });
    if (!appended.ok) {
      const status = appended.code === "not_found" ? 404 : 400;
      return c.json(problem(appended.code, appended.message, status).body, status);
    }
    return c.json({ message: appended.message }, 201);
  });

  // 分页读：?before=<seq>&limit=<n>（默认 50）—— 取 seq < before 的最新 limit 条，按 seq 升序返回。
  app.get("/api/rooms/:id/messages", (c) => {
    const room = roomFor(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    const beforeRaw = c.req.query("before");
    const limitRaw = c.req.query("limit");
    let before: number | undefined;
    if (beforeRaw !== undefined) {
      before = Number(beforeRaw);
      if (!Number.isInteger(before) || before <= 0) return invalid(c, "before 需要正整数（seq）");
    }
    let limit = 50;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isInteger(limit) || limit <= 0) return invalid(c, "limit 需要正整数");
    }
    return c.json({ items: listRoomMessages(room.id, before === undefined ? { limit } : { before, limit }) });
  });

  // 状态读：members + cursors 真读；running/pending B2 前恒空数组（architect 2026-12-12 拍板）。
  app.get("/api/rooms/:id/state", (c) => {
    const room = roomFor(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    return c.json({ state: readRoomState(room.id) });
  });

  // 未读推进（B7 · Fix 2）：显式「我看到 seq=N 了」（architect 拍板）——不用 GET 带副作用。
  // 前端由 F4 消费；返回夹过之后的实际值（cursor 形状与 GET /state 的 cursors 元素一致，api 2.7）。
  app.post("/api/rooms/:id/read", async (c) => {
    const room = roomFor(c, c.req.param("id"));
    if (room === undefined) return c.json(problem("not_found", "房间不存在", 404).body, 404);
    const owner = ownerOf(c);
    if (owner === undefined) return c.json(problem("forbidden", "只有主人能推进已读", 403).body, 403);
    const body = (await c.req.json().catch(() => undefined)) as { seq?: unknown } | undefined;
    const seq = body?.seq;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
      return invalid(c, "seq 需要非负整数");
    }
    const readSeq = setUserCursor(room.id, owner.userId, seq);
    return c.json({ cursor: { consumerType: "user" as const, consumerId: owner.userId, readSeq } });
  });
}
