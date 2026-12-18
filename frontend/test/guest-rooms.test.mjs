/**
 * 访客房间坐标（R2-125）：**按成员判，不按码判**。
 *
 * 为什么有这组（01-background 缺陷 1）：旧实现探测 invite 码（GET /api/guest/invite/:code），
 * 用「码还有效吗」回答「我该不该进房」——撤码后已入房成员登录成功却拿不到房（阻断级）。
 * 改造后 workspace 走 `GET /api/rooms` 裸列表（0032 按成员过滤），这里把契约钉死：
 *
 * 1. `listGuestRooms` 打 `/api/rooms` 裸列表，只收 id/title/createdAt；
 * 2. `latestRoomOf` 多间取 createdAt 最新（后端 `ORDER BY created_at` 升序，items[0] 是最老，
 *    src/rooms/store.ts:282 —— 前端必须自己降序）；
 * 3. rooms 500 → `loadGuestWorkspace` 整体不挂（room=null，scopes/sessions 照常）——
 *    房间是加菜不是主食（M1 教训：Promise.all 一条未实现端点把访客首页整体打挂）；
 * 4. workspace 装配**不再探测 invite 码**（判据是成员不是码）；
 * 5. owner principal 不打 /api/rooms（owner 的 workspace.room 恒 null）；
 * 6. mock 裸列表：未登录 → []；房间邀请**注册即入房**（对齐真后端 users.ts:200）→ 列表有房；
 *    非成员房被过滤。
 *
 * stub 层：`globalThis.fetch` 直接替换（request/transport 的唯一出口都是 fetch），不起服务器。
 * window shim：`api/logger.ts` 顶层挂 `window.addEventListener("pagehide")`，node 没有 window。
 */
if (typeof globalThis.window === "undefined") {
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: "" },
  };
}
const { listGuestRooms, latestRoomOf } = await import("../src/api/guest-rooms.ts");
const { loadGuestWorkspace } = await import("../src/api/guest-workspace.ts");
const { guestMockRequest, resetGuestMock } = await import("../src/api/guest-mock.ts");

import { test } from "node:test";
import assert from "node:assert/strict";

/** 一次调用记录一条路径；未登记的请求直接抛错（多发了任何请求都会红）。 */
function stubFetch(routes) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    calls.push(url);
    const hit = routes.find(([prefix]) => url.startsWith(prefix));
    if (hit === undefined) throw new Error(`stubFetch：未登记的请求 ${url}`);
    const body = typeof hit[1] === "function" ? hit[1](url, init) : hit[1];
    if (typeof body === "number") {
      return { ok: false, status: body, json: async () => ({ error: { code: "server_error", message: "boom" } }) };
    }
    return { ok: true, status: 200, json: async () => body };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

/** 模式探测（guest.ts resolveMode）：200 + valid 布尔 = real 模式，模块级缓存本文件全程生效。 */
const PROBE = ["/api/guest/invite/__probe__", { valid: false, reason: "invalid" }];
const LOGS = ["/api/logs", {}];

const GUEST = {
  kind: "guest", inviteCode: "ABCD-1234",
  user: { id: "gu-1", inviteId: "gi-1", username: "小明", email: "ming@example.com", status: "active", createdAt: "2026-12-14T00:00:00.000Z" },
};
const SCOPES = { items: [{ agentId: "a1", agentName: "助手甲", projectId: "p1", projectName: "项目一" }] };
const SESSIONS = { items: [{ sessionId: "gs1", agentId: "a1", project: { id: "p1", name: "项目一" } }] };

test("listGuestRooms 打 GET /api/rooms 裸列表，只收 id/title/createdAt", async () => {
  const stub = stubFetch([
    PROBE, LOGS,
    ["/api/rooms", { items: [{
      id: "r1", title: "房间一", ownerUserId: "u-1", speakMode: "all",
      createdAt: "2026-12-13T00:00:00.000Z",
      members: [{ principalType: "user", principalId: "gu-1", role: "member", displayName: "小明" }],
      unread: 3, unreadKnown: true,
    }] }],
  ]);
  try {
    const rooms = await listGuestRooms();
    assert.deepEqual(rooms, [{ id: "r1", title: "房间一", createdAt: "2026-12-13T00:00:00.000Z" }]);
    assert.equal(stub.calls.filter((url) => url === "/api/rooms").length, 1);
  } finally { stub.restore(); }
});

test("latestRoomOf 多间取 createdAt 最新（后端升序，items[0] 是最老——不能直接取第一条）", () => {
  const old = { id: "r_old", title: "老房", createdAt: "2026-12-01T00:00:00.000Z" };
  const recent = { id: "r_new", title: "新房", createdAt: "2026-12-14T00:00:00.000Z" };
  assert.equal(latestRoomOf([old, recent])?.id, "r_new");
  assert.equal(latestRoomOf([recent, old])?.id, "r_new");
});

test("latestRoomOf 空列表（未入房）→ null", () => {
  assert.equal(latestRoomOf([]), null);
});

test("loadGuestWorkspace：rooms 500 → 整体不挂（room=null，scopes/sessions 照常映射）", async () => {
  const stub = stubFetch([
    PROBE, LOGS,
    ["/api/guest/scopes", SCOPES],
    ["/api/guest/sessions", SESSIONS],
    ["/api/rooms", 500],
  ]);
  try {
    const workspace = await loadGuestWorkspace(GUEST);
    assert.equal(workspace.room, null);
    assert.equal(workspace.agents.length, 1);
    assert.equal(workspace.groupsByAgent.a1[0].sessions[0].sessionId, "gs1");
  } finally { stub.restore(); }
});

test("loadGuestWorkspace 按成员判：不再探测 invite 码（撤码也应得房）", async () => {
  const stub = stubFetch([
    PROBE, LOGS,
    ["/api/guest/scopes", SCOPES],
    ["/api/guest/sessions", SESSIONS],
    // 故意乱序（最新在前）：后端列表序不可依赖，前端自己降序取最新
    ["/api/rooms", { items: [
      { id: "r_new", title: "新房", createdAt: "2026-12-14T00:00:00.000Z" },
      { id: "r_old", title: "老房", createdAt: "2026-12-01T00:00:00.000Z" },
    ] }],
  ]);
  try {
    const workspace = await loadGuestWorkspace(GUEST);
    assert.deepEqual(workspace.room, { id: "r_new", title: "新房" });
    // 旧实现的调用点（guestAuth.invite(真实码)）不允许再出现；__probe__ 是模式判定，不在其列
    const inviteProbes = stub.calls.filter((url) => url.startsWith("/api/guest/invite/") && !url.includes("__probe__"));
    assert.deepEqual(inviteProbes, []);
  } finally { stub.restore(); }
});

test("owner principal 不打 /api/rooms（owner 的 workspace.room 恒 null）", async () => {
  const stub = stubFetch([
    PROBE, LOGS,
    ["/api/scopes", SCOPES],
    ["/api/sessions", SESSIONS],
  ]);
  try {
    const workspace = await loadGuestWorkspace({ kind: "owner" });
    assert.equal(workspace.room, null);
    assert.equal(stub.calls.includes("/api/rooms"), false);
  } finally { stub.restore(); }
});

/* ── mock 分流（guest-mock.ts）────────────────────────────────────── */

const MOCK_STORE_KEY = "lifeos.guest.mock.v1";
function polyfillLocalStorage() {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
}

test("mock 裸列表：未登录 → 空列表", async () => {
  polyfillLocalStorage();
  resetGuestMock();
  const reply = await guestMockRequest("/api/rooms", "GET");
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, { items: [] });
});

test("mock 裸列表：房间邀请注册即入房 → 列表有房（非成员路径回归防护）", async () => {
  polyfillLocalStorage();
  resetGuestMock();
  const registered = await guestMockRequest("/api/guest/register", "POST", {
    code: "K7QM9XPW4TRZ", username: "房客测", email: "guest-rooms-test@example.com",
  });
  assert.equal(registered.status, 200);
  const reply = await guestMockRequest("/api/rooms", "GET");
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.items.map((item) => item.id), ["room_demo"]);
});

test("mock 裸列表：非成员房被过滤", async () => {
  polyfillLocalStorage();
  resetGuestMock();
  await guestMockRequest("/api/guest/register", "POST", {
    code: "K7QM9XPW4TRZ", username: "房客测二", email: "guest-rooms-test-2@example.com",
  });
  // 直接改 mock 状态：塞一间我不在成员表的房（形状照 MockRoom 抄）
  const state = JSON.parse(globalThis.localStorage.getItem(MOCK_STORE_KEY));
  state.rooms.push({
    id: "room_other", title: "别的房", ownerUserId: "usr_owner_demo", speakMode: "all",
    createdAt: "2026-12-14T12:00:00.000Z",
    members: [{ principalType: "user", principalId: "usr_owner_demo", role: "owner", displayName: "别人" }],
    messages: [], readSeq: {},
  });
  globalThis.localStorage.setItem(MOCK_STORE_KEY, JSON.stringify(state));
  const reply = await guestMockRequest("/api/rooms", "GET");
  assert.deepEqual(reply.body.items.map((item) => item.id), ["room_demo"]);
});

/* ── 建私聊（0037 · reviewer 0010 A-7）：createGuestRoomDm ── */

test("createGuestRoomDm 打 POST /api/rooms/:id/dm {agentId}，回 sessionId/reused", async () => {
  let seen;
  const stub = stubFetch([
    PROBE, LOGS,
    ["/api/rooms/r1/dm", (_url, init) => {
      seen = { url: _url, method: init?.method, body: JSON.parse(String(init?.body)) };
      return { sessionId: "dm_1", reused: false };
    }],
  ]);
  try {
    const { createGuestRoomDm } = await import("../src/api/guest-rooms.ts");
    const result = await createGuestRoomDm("r1", "agent-b");
    assert.deepEqual(result, { sessionId: "dm_1", reused: false });
    assert.equal(seen.method, "POST");
    assert.deepEqual(seen.body, { agentId: "agent-b" });
    assert.equal(seen.url, "/api/rooms/r1/dm");
  } finally { stub.restore(); }
});

test("createGuestRoomDm：403/404 抛服务端 message（失败态可读，不静默）", async () => {
  // stubFetch 只会回 200（对象回包）；403 的形状测试直接替换 fetch，不走 stubFetch。
  const stub403 = (() => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: false, status: 403,
      json: async () => ({ error: { code: "forbidden", message: "只有房间成员能建私聊" } }),
    });
    return { restore: () => { globalThis.fetch = original; } };
  })();
  try {
    const { createGuestRoomDm } = await import("../src/api/guest-rooms.ts");
    await assert.rejects(() => createGuestRoomDm("r1", "agent-b"), /只有房间成员能建私聊/);
  } finally { stub403.restore(); }
});

test("createGuestRoomDm：回包缺 sessionId 抛可读错误（不静默吞形状）", async () => {
  const stub = stubFetch([
    PROBE, LOGS,
    ["/api/rooms/r1/dm", { reused: true }],
  ]);
  try {
    const { createGuestRoomDm } = await import("../src/api/guest-rooms.ts");
    await assert.rejects(() => createGuestRoomDm("r1", "agent-b"), /缺少 sessionId/);
  } finally { stub.restore(); }
});
