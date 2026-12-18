/**
 * 用户维度配置的数据面（0041 · B4 · D1 拍板形状）。
 *
 * 锁什么（对照 01-background 验收 + 后端 0073 语义）：
 * 1. `GET /api/guest/users` 每行**下发授权事实**（scopes/role/rooms 三字段——D1 一字不差）；
 * 2. `PATCH …/scopes`：全量替换；**空数组 = 收回全部**；`role` 全行同值（缺省保留当前）；非法 body 400；
 * 3. `PATCH …/rooms`：全量替换成员；**空数组 = 退出全部**；逐房校验存在性；与 `room.members` 同步
 *    （访客侧房间可见性按成员判，R2-125）；
 * 4. **改码不影响已注册用户**（B4 要兑现的核心行为）：PATCH 邀请码的默认值后，用户行的授权不变；
 * 5. 注册落快照：新注册用户的授权 = 注册时那个码的默认值（之后改码与他无关）。
 *
 * stub 层：内存 localStorage shim（mock 的 load/save 依赖；node 无 localStorage，不 shim 则
 * save 静默失败 → PATCH 后 GET 读不回，测试会假红）。window shim 同 guest-rooms.test.mjs。
 */
if (typeof globalThis.window === "undefined") {
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: "" },
  };
}
function installMemoryStorage() {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: (key) => { store.delete(key); },
  };
}
installMemoryStorage();

const { guestMockRequest, resetGuestMock } = await import("../src/api/guest-mock.ts");
import { test } from "node:test";
import assert from "node:assert/strict";

const DEMO_INVITE = "inv_demo1";
const DEMO_USER = "usr_demo1";

/** 每例重置 mock（内存 storage + seed）。 */
function fresh() {
  resetGuestMock();
}

const listOf = async () => {
  const reply = await guestMockRequest("/api/guest/users", "GET");
  assert.equal(reply.status, 200);
  return reply.body.items;
};

const userById = async (id) => {
  const items = await listOf();
  const user = items.find((entry) => entry.id === id);
  assert.notEqual(user, undefined, `users 列表里应有 ${id}`);
  return user;
};

test("GET /api/guest/users 每行下发 scopes/role/rooms（D1 形状）", async () => {
  fresh();
  const user = await userById(DEMO_USER);
  assert.deepEqual(user.scopes, [{ agentId: "lifeosagent", projectId: "workspace" }]);
  assert.equal(user.role, "viewer");
  assert.deepEqual(user.rooms, ["room_demo"]);   // room_demo 的 members 有 usr_demo1
});

test("PATCH scopes 全量替换 + role 全行同值", async () => {
  fresh();
  const reply = await guestMockRequest(`/api/guest/users/${DEMO_USER}/scopes`, "PATCH", {
    scopes: [{ agentId: "architect", projectId: "lifeos" }],
    role: "editor",
  });
  assert.equal(reply.status, 200);
  const user = await userById(DEMO_USER);
  assert.deepEqual(user.scopes, [{ agentId: "architect", projectId: "lifeos" }]);
  assert.equal(user.role, "editor");
});

test("PATCH scopes 空数组 = 收回全部；role 缺省保留当前", async () => {
  fresh();
  const reply = await guestMockRequest(`/api/guest/users/${DEMO_USER}/scopes`, "PATCH", {
    scopes: [{ agentId: "architect", projectId: "lifeos" }], role: "runner",
  });
  assert.equal(reply.status, 200);
  const clear = await guestMockRequest(`/api/guest/users/${DEMO_USER}/scopes`, "PATCH", { scopes: [] });
  assert.equal(clear.status, 200);
  const user = await userById(DEMO_USER);
  assert.deepEqual(user.scopes, []);
  assert.equal(user.role, "runner");   // 缺省不重置
});

test("PATCH scopes：缺 scopes 字段 400；不完整行 400", async () => {
  fresh();
  const missing = await guestMockRequest(`/api/guest/users/${DEMO_USER}/scopes`, "PATCH", {});
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, "invalid_request");
  const badRow = await guestMockRequest(`/api/guest/users/${DEMO_USER}/scopes`, "PATCH", {
    scopes: [{ agentId: "architect" }],
  });
  assert.equal(badRow.status, 400);
});

test("PATCH rooms 全量替换，与 room.members 同步（访客侧按成员可见）", async () => {
  fresh();
  const reply = await guestMockRequest("/api/guest/users/usr_demo3/rooms", "PATCH", { rooms: ["room_demo"] });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.rooms, ["room_demo"]);
  const user = await userById("usr_demo3");
  assert.deepEqual(user.rooms, ["room_demo"]);
  // 访客侧裸列表按成员判（R2-125）：usr_demo3 未登录时看不到，但成员关系已在房间上。
  const rooms = await guestMockRequest("/api/guest/users", "GET");
  assert.equal(rooms.status, 200);
});

test("PATCH rooms 空数组 = 退出全部", async () => {
  fresh();
  const reply = await guestMockRequest(`/api/guest/users/${DEMO_USER}/rooms`, "PATCH", { rooms: [] });
  assert.equal(reply.status, 200);
  const user = await userById(DEMO_USER);
  assert.deepEqual(user.rooms, []);
});

test("PATCH rooms 不存在的房间 400", async () => {
  fresh();
  const reply = await guestMockRequest(`/api/guest/users/${DEMO_USER}/rooms`, "PATCH", { rooms: ["room_none"] });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.error.code, "invalid_request");
});

test("改邀请码不影响已注册用户（B4 核心：权限在人不在码）", async () => {
  fresh();
  const before = await userById(DEMO_USER);
  const newAllowed = [{ agentId: "architect", projectId: "lifeos" }];
  const patch = await guestMockRequest(`/api/guest/invites/${DEMO_INVITE}`, "PATCH", { allowed: newAllowed });
  assert.equal(patch.status, 200);
  const after = await userById(DEMO_USER);
  assert.deepEqual(after.scopes, before.scopes, "改码后用户行的授权必须不变");
});

test("注册落快照：新用户的授权 = 注册时码的默认值", async () => {
  fresh();
  const register = await guestMockRequest("/api/guest/register", "POST", {
    code: "K7QM9XPW4TRZ", username: "新人", email: "new@example.com",
  });
  assert.equal(register.status, 200);
  const newId = register.body.user.id;
  const user = await userById(newId);
  assert.deepEqual(user.scopes, [{ agentId: "lifeosagent", projectId: "workspace" }]);
  assert.equal(user.role, "viewer");
  // 房卡（invite.roomId=room_demo）注册即入房 → rooms 快照带上。
  assert.deepEqual(user.rooms, ["room_demo"]);
});
