// C2 路由矩阵：**从源码里枚举 `/api/*` 路由**，逐条按 `apiAccessOf()` 分类；
// 凡分类为 owner-only 的，用**访客 cookie** 打一次 → 必须 403。
//
// 为什么从源码读：手写一份"要测哪些路由"的清单，加路由时必然漏（reviewer 那个洞就是这么来的）。
// 源码是唯一事实源，测试直接吃它。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { apiAccessOf, PRINCIPAL_SCOPED, PUBLIC_PATHS } from "../src/authorize/routes.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;
let guestCookie;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-route-matrix-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));

  const api = async (path, init = {}) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body, headers: response.headers };
  };
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  guestCookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

/** 从源码抓 `/api/*` 路由（method + 路径）。**源码是唯一事实源**：枚举跟着注册点走 ——
 * 路由段拆在各自模块（`registerGuestRoutes` / `registerRoomRoutes` 一行接入 server.ts），
 * 只读 server.ts 会漏掉整段路由（B7 · Fix 5 实测漏 36 条：访客 29 + 房间 7；当时的探针还带着
 * 已不存在的 `:roomId` 替换，B9 已删）。新增 `register*Routes` 模块时把文件加进这个清单；
 * 漏登记的表现是抓到的路由数下降、活性下限变红。 */
async function routesFromSource() {
  const files = ["server.ts", "guest/routes.ts", "rooms/routes.ts"];
  const found = new Map();
  for (const file of files) {
    const source = await readFile(join(process.cwd(), "src", file), "utf8");
    for (const match of source.matchAll(/app\.(get|post|put|patch|delete)\("(\/api\/[^"]*)"/g)) {
      found.set(`${match[1].toUpperCase()} ${match[2]}`, { method: match[1].toUpperCase(), path: match[2] });
    }
  }
  return [...found.values()];
}

/** 把 `:param` 换成具体值（路由存在性不是本用例要验的，403 在处理器之前就返回）。 rooms 路由用 `:id`。 */
const concrete = (path) => path
  .replace(":id", AGENT)
  .replace(":pid", "workspace")
  .replace(":sessionId", "probe-session-0000")
  .replace(":entryId", "probe-entry")
  .replace(":callId", "probe-call")
  .replace(":itemId", "probe-item")
  .replace(":taskId", "0001")
  .replace(":code", "PROBE")
  .replace(":taskDir", "probe");

test("C2 路由矩阵：每个 owner-only 端点，访客 cookie → 403 forbidden", async () => {
  const routes = await routesFromSource();
  // 活性下限（testing 2.4）：低于它说明枚举漏了注册模块（回归到 B7 · Fix 5 之前只读 server.ts 的状态）。
  // 实测口径：server 86 + 访客 29 + 房间 7 = 122；门槛 110 留余量，未来新增路由不计入门槛。
  assert.ok(routes.length >= 110, `应抓到 110+ 条 /api 路由，实际 ${routes.length}`);

  const ownerRoutes = routes.filter((route) => apiAccessOf(route.method, route.path) === "owner");
  assert.ok(ownerRoutes.length > 50, `owner-only 应占多数，实际 ${ownerRoutes.length}/${routes.length}`);

  const failures = [];
  for (const route of ownerRoutes) {
    const response = await fetch(`${base}${concrete(route.path)}`, {
      method: route.method,
      headers: { "content-type": "application/json", cookie: guestCookie },
      ...(route.method === "GET" || route.method === "DELETE" ? {} : { body: "{}" }),
    });
    if (response.status !== 403) failures.push(`${route.method} ${route.path} → ${response.status}`);
  }
  assert.deepEqual(failures, [], `这些 owner-only 端点没挡住访客：\n${failures.join("\n")}`);
});

test("C2 路由矩阵：reviewer 点名的几类都算 owner-only", () => {
  const mustBeOwner = [
    ["GET", "/api/tasks"], ["GET", "/api/projects"], ["GET", "/api/days"],
    ["POST", "/api/tasks/merge"],
    ["GET", "/api/agents/:id/sessions"], ["GET", "/api/agents/:id/sessions/:sessionId/entries"],
    ["POST", "/api/agents/:id/sessions/:sessionId/messages"], ["POST", "/api/agents/:id/projects/:pid/sessions"],
    ["GET", "/api/review/comments"], ["POST", "/api/review/diff"], ["GET", "/api/review/blob"],
    ["GET", "/api/runtime"], ["POST", "/api/runtime/freeze"], ["POST", "/api/runtime/drain"],
    // 房间（R2-1）：六条读写路由已放宽到 principal（见下一用例）；
    // share 三条（0033）与建房保持 owner-only（members 是 0034 的事）。
    ["POST", "/api/rooms"],
    ["POST", "/api/rooms/room-x/share"], ["GET", "/api/rooms/room-x/share"], ["DELETE", "/api/rooms/room-x/share"],
    // 成员管理三条（0034）：owner-only（不进 PRINCIPAL_SCOPED，默认 owner 闸；403 反例由下方循环覆盖）
    ["POST", "/api/rooms/room-x/members"],
    ["DELETE", "/api/rooms/room-x/members/agent/agent-x"],
    ["PUT", "/api/rooms/room-x/members/agent/agent-x"],
  ];
  for (const [method, path] of mustBeOwner) {
    assert.equal(apiAccessOf(method, path), "owner", `${method} ${path} 应为 owner-only`);
  }
});

test("C2 路由矩阵（R2-1）：房间六条读写路由放行到处理器（principal），收窄在 canSeeRoom", () => {
  // 具体断言（不删除断言）：这六条必须出现在 PRINCIPAL_SCOPED —— 处理器内有肉眼可查的过滤实现
  // （rooms/routes.ts 的 roomFor / 列表 filter；非成员 404，防探测）。
  const mustBePrincipal = [
    ["GET", "/api/rooms"],
    ["GET", "/api/rooms/room-x"],
    ["POST", "/api/rooms/room-x/messages"],
    ["GET", "/api/rooms/room-x/messages"],
    ["GET", "/api/rooms/room-x/state"],
    ["POST", "/api/rooms/room-x/read"],
    // R3-P2（Task 0050）：建私聊——放行到处理器，canSeeRoom + agent∈成员收窄。
    ["POST", "/api/rooms/room-x/dm"],
    // R3-P2.1（Task 0051）：房间下会话列表——放行到处理器，canSeeRoom + private 归属收窄。
    ["GET", "/api/rooms/room-x/sessions"],
    // 0058：成员名单——放行到处理器，roomFor → canSeeRoom；非成员 404（防探测）。
    ["GET", "/api/rooms/room-x/members"],
    // 0006c1：归档/恢复——放行到处理器，处理器内判「主人或房主」并集；非授权一律 403。
    ["POST", "/api/rooms/room-x/archive"],
  ];
  for (const [method, path] of mustBePrincipal) {
    assert.equal(apiAccessOf(method, path), "principal", `${method} ${path} 应为 principal（R2-1 放行到处理器收窄）`);
  }
  assert.equal(
    PRINCIPAL_SCOPED.filter((rule) => rule.pattern.source.replaceAll("\\", "").includes("/api/rooms")).length,
    10,
    "PRINCIPAL_SCOPED 里房间规则应恰好 10 条（R3-P2 加 dm、R3-P2.1 加 sessions、0058 加 members、0006c1 加 archive）",
  );
});

test("C2 路由矩阵：principal 端点仍是「按身份过滤」而不是 owner-only（访客不会 403）", async () => {
  // 这几条要放行到处理器（处理器再按 principal 收窄），否则访客界面直接坏。
  const allowedForGuest = [
    ["GET", "/api/agents"],
    ["GET", "/api/me"],
    ["GET", "/api/fs/roots"],
    ["GET", "/api/media/catalog"],
    ["PUT", "/api/events/focus"],
  ];
  for (const [method, path] of allowedForGuest) {
    assert.equal(apiAccessOf(method, path), "principal", `${method} ${path} 应为 principal`);
  }
  const agents = await fetch(`${base}/api/agents`, { headers: { cookie: guestCookie } });
  assert.equal(agents.status, 200);
  const lan = await fetch(`${base}/api/lan`);
  assert.equal(lan.status, 200, "白名单仍无需身份");
  assert.deepEqual(PUBLIC_PATHS.length, 4);
  assert.ok(PRINCIPAL_SCOPED.length >= 4);
});

test("C2：访客打 /api/agents/:id/sessions 与 POST messages 都是 403（reviewer 实测的那两条）", async () => {
  const sessions = await fetch(`${base}/api/agents/${AGENT}/sessions`, { headers: { cookie: guestCookie } });
  assert.equal(sessions.status, 403);
  assert.equal((await sessions.json()).error.code, "forbidden");

  const messages = await fetch(`${base}/api/agents/${AGENT}/sessions/whatever/messages`, {
    method: "POST", headers: { "content-type": "application/json", cookie: guestCookie }, body: JSON.stringify({ text: "x" }),
  });
  assert.equal(messages.status, 403, "POST messages 必须挡住（能发消息等于能花主人的模型额度）");

  const tasks = await fetch(`${base}/api/tasks`, { headers: { cookie: guestCookie } });
  assert.equal(tasks.status, 403);
  const runtime = await fetch(`${base}/api/runtime`, { headers: { cookie: guestCookie } });
  assert.equal(runtime.status, 403);
});

// ---- R2-1 · W1 可见性收口（coder/0032）----
// 语义：房间六条读写路由放行到处理器，`canSeeRoom(room, principal)`（authorize/room.ts，唯一判据）收窄：
// owner 恒可见自己的房；room_members 命中可见；非成员 404（防探测，不泄存在性 —— architect 2026-12-14 拍板）。
// 建房仍 owner-only（能力表 §9.5）。成员发言署**当前 principal**（R2-7 修复：不写死房主）。
test("R2-1 可见性：成员 200 / 非成员 404 / 列表互不可见 / owner 行为零变化", async () => {
  const api = async (path, init = {}) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body, headers: response.headers };
  };
  // owner（无 cookie = 回环主人）建房
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "R2-1 可见性房", agentIds: [], projectId: "workspace" }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const roomId = created.body.room.id;

  // 手工插成员行（0033 之前没有入房接口；先例：rooms.test.mjs 显示名用例同款）。
  // guest 身在 guest_users（gu-*，不写 users 表）—— principal.userId 就是它（identity pickPrincipal）。
  const { openGuestDb: openDb } = await import("../src/guest/db.ts");
  const jia = openDb().prepare("SELECT id FROM guest_users WHERE username = '甲'").get();
  assert.ok(jia?.id, "前置：访客甲应在 users 表");
  openDb().prepare(
    "INSERT INTO room_members(room_id, principal_type, principal_id, role, joined_at) VALUES(?, 'user', ?, 'member', ?)",
  ).run(roomId, jia.id, new Date().toISOString());

  // 正例：成员（甲）详情/列表/发言/已读 全通
  const detail = await fetch(`${base}/api/rooms/${roomId}`, { headers: { cookie: guestCookie } });
  assert.equal(detail.status, 200, `成员 GET /:id 应 200，实际 ${detail.status}`);
  const jiaList = await (await fetch(`${base}/api/rooms`, { headers: { cookie: guestCookie } })).json();
  assert.ok(jiaList.items.some((room) => room.id === roomId), "成员列表应含自己加入的房");

  const sent = await fetch(`${base}/api/rooms/${roomId}/messages`, {
    method: "POST", headers: { "content-type": "application/json", cookie: guestCookie },
    body: JSON.stringify({ text: "成员甲在吗" }),
  });
  assert.equal(sent.status, 201, `成员发消息应 201，实际 ${sent.status}`);
  const row = openDb().prepare("SELECT author_type, author_id FROM room_messages WHERE room_id = ? ORDER BY seq DESC LIMIT 1").get(roomId);
  assert.equal(row?.author_type, "user");
  assert.equal(row?.author_id, jia.id, "R2-7：author_id 必须是发言的访客，不是房主");
  const displayName = (await (await fetch(`${base}/api/rooms/${roomId}`, { headers: { cookie: guestCookie } })).json())
    .room.members.find((m) => m.principalId === jia.id)?.displayName;
  assert.equal(displayName, "甲", "时间线作者显示名应解析为访客甲");

  const read = await fetch(`${base}/api/rooms/${roomId}/read`, {
    method: "POST", headers: { "content-type": "application/json", cookie: guestCookie },
    body: JSON.stringify({ seq: 1 }),
  });
  assert.equal(read.status, 200, `成员推已读应 200，实际 ${read.status}`);
  assert.equal((await read.json()).cursor?.consumerId, jia.id, "游标按当前 principal 推进（不写死房主）");

  // 反例：非成员（乙，未插行）→ 404（防探测：与"不存在"同响应），列表不含
  const invite2 = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg2 = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite2.code, username: "乙", email: "b@example.com" }),
  });
  assert.equal(reg2.status, 200, JSON.stringify(reg2.body));
  const guest2Cookie = (reg2.headers.get("set-cookie") ?? "").split(";")[0];
  const denied = await fetch(`${base}/api/rooms/${roomId}`, { headers: { cookie: guest2Cookie } });
  assert.equal(denied.status, 404, `非成员 GET /:id 应 404（防探测），实际 ${denied.status}`);
  const deniedPost = await fetch(`${base}/api/rooms/${roomId}/messages`, {
    method: "POST", headers: { "content-type": "application/json", cookie: guest2Cookie }, body: "{}",
  });
  assert.equal(deniedPost.status, 404, `非成员发消息应 404，实际 ${deniedPost.status}`);
  const yiList = await (await fetch(`${base}/api/rooms`, { headers: { cookie: guest2Cookie } })).json();
  assert.ok(!yiList.items.some((room) => room.id === roomId), "非成员列表不应含该房");

  // owner 行为零变化：无 cookie 仍可见自己的房（纯重构约束）
  assert.equal((await api(`/api/rooms/${roomId}`)).status, 200, "owner GET /:id 行为零变化");
  const ownerList = (await api("/api/rooms")).body;
  assert.ok(ownerList.items.some((room) => room.id === roomId), "owner 列表行为零变化");
});

test("R2-1 事件可见性：room_message/room_turn 只投给 owner 与成员连接（eventVisibleTo 同判据）", async () => {
  const api = async (path, init = {}) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body, headers: response.headers };
  };
  const { eventVisibleTo } = await import("../src/event-socket.ts");
  const { openGuestDb: openDb } = await import("../src/guest/db.ts");
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "R2-1 事件房", agentIds: [], projectId: "workspace" }) });
  const roomId = created.body.room.id;
  const jia = openDb().prepare("SELECT id FROM guest_users WHERE username = '甲'").get();
  const yi = openDb().prepare("SELECT id FROM guest_users WHERE username = '乙'").get();

  // 甲已在上一用例被插进另一间房的成员表 —— 这间新房要单独插，才能证明判据按房间走
  openDb().prepare(
    "INSERT INTO room_members(room_id, principal_type, principal_id, role, joined_at) VALUES(?, 'user', ?, 'member', ?)",
  ).run(roomId, jia.id, new Date().toISOString());
  const roomEvent = { type: "room_message", roomId };

  assert.equal(eventVisibleTo({ kind: "anonymous-local" }, roomEvent), true, "owner（本机主人）可见");
  assert.equal(eventVisibleTo({ kind: "guest", userId: jia.id, inviteId: "inv-x", username: "甲" }, roomEvent), true, "成员连接可见");
  assert.equal(eventVisibleTo({ kind: "guest", userId: yi.id, inviteId: "inv-y", username: "乙" }, roomEvent), false, "非成员连接不可见");
  assert.equal(eventVisibleTo({ kind: "anonymous" }, roomEvent), false, "远程匿名不可见");
  assert.equal(eventVisibleTo({ kind: "guest", userId: jia.id, inviteId: "inv-x" }, { type: "room_turn", roomId }), true, "room_turn 同判据");
});
