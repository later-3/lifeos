/**
 * 房间列表（R2·W0 · 110b）：删 2N 补读后的**请求形状**与**组装规则**。
 *
 * 为什么要这组（110b）：列表从「1 + 2N」改成单请求后，「每房还发不发 messages?limit=1 / state」
 * 肉眼在 UI 上看不出来（请求是并发的、行渲染照旧对）——把"网络形状"钉在 fetch 计数上，
 * 把"行数据怎么来"钉在纯函数上。与被测模块 `api/rooms.ts` 同名（C427）。
 *
 * stub 层：`globalThis.fetch` 直接替换（rooms.ts 的唯一出口是 fetch-timeout → fetch），
 * 不起服务器、不碰文件系统，无需数据目录隔离。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { activityAtOf, derivedReadSeq, loadRoomList, addRoomMember, removeRoomMember } from "../src/api/rooms.ts";
import { applyReadCursor } from "../src/api/room-unread.ts";

/** 一次调用记录一条 URL；未登记的请求直接抛错（列表多发了任何请求都会红）。 */
function stubFetch(routes) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    calls.push(url);
    const hit = routes.find(([prefix]) => url.startsWith(prefix));
    if (hit === undefined) throw new Error(`stubFetch：未登记的请求 ${url}`);
    const body = typeof hit[1] === "function" ? hit[1](url) : hit[1];
    return {
      ok: true, status: 200,
      json: async () => body,
      clone: () => ({ json: async () => body }),
    };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

/** `GET /api/rooms` 列表项（后端 #110a 契约，src/rooms/store.ts:249-257）。 */
function listItem(overrides = {}) {
  return {
    id: "r1",
    title: "房间一",
    ownerUserId: "u-1",
    speakMode: "broadcast",
    createdAt: "2026-12-13T00:00:00.000Z",
    members: [
      { principalType: "user", principalId: "u-1", role: "owner", displayName: "我" },
      { principalType: "agent", principalId: "a1", role: "member", displayName: "Agent 甲" },
    ],
    unread: 0,
    unreadKnown: true,
    ...overrides,
  };
}

test("derivedReadSeq 不变式：derived + unread === lastMessage.seq", () => {
  const derived = derivedReadSeq({ lastMessage: { seq: 10 }, unread: 3 });
  assert.equal(derived, 7);
  assert.equal(derived + 3, 10);
});

test("derivedReadSeq 边界：空房（无末条）= 0", () => {
  assert.equal(derivedReadSeq({ lastMessage: undefined, unread: 0 }), 0);
});

test("derivedReadSeq 边界：unread=0（已读完）= maxSeq", () => {
  const derived = derivedReadSeq({ lastMessage: { seq: 10 }, unread: 0 });
  assert.equal(derived, 10);
  assert.equal(derived + 0, 10);
});

test("derivedReadSeq 边界：unread=maxSeq（首访全未读）= 0", () => {
  const derived = derivedReadSeq({ lastMessage: { seq: 10 }, unread: 10 });
  assert.equal(derived, 0);
  assert.equal(derived + 10, 10);
});

test("loadRoomList 只发 1 次 /api/rooms，逐房补充读（messages/state）0 次", async () => {
  const stub = stubFetch([
    ["/api/rooms", { items: [
      listItem({
        id: "r1", unread: 3,
        lastMessage: { seq: 10, authorType: "agent", authorId: "a1", text: "你好", createdAt: "2026-12-13T01:00:00.000Z" },
      }),
      listItem({ id: "r2", title: "空房", createdAt: "2026-12-13T02:00:00.000Z" }),
    ] }],
    // 老的 2N 路径如果还在，这两个前缀会被命中并推进 calls —— 用「未登记即抛错」再兜一层。
    ["/api/rooms/r1/messages", { items: [] }],
    ["/api/rooms/r1/state", { state: {} }],
  ]);
  try {
    const result = await loadRoomList();
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(stub.calls, ["/api/rooms"], `应只有 1 次列表请求，实际：${stub.calls.join(", ")}`);
    const byId = new Map(result.value.map((item) => [item.room.id, item]));
    const r1 = byId.get("r1");
    assert.equal(r1.unread, 3);
    assert.equal(r1.readSeq, 7); // 反推：10 − 3
    assert.equal(r1.lastMessage?.seq, 10);
    assert.equal(r1.unreadKnown, true);
    const r2 = byId.get("r2");
    assert.equal(r2.lastMessage, undefined);
    assert.equal(r2.readSeq, 0);
    assert.equal(r2.unread, 0);
  } finally {
    stub.restore();
  }
});

test("unreadKnown 非 true（老后端响应缺字段）→ 行为未知：不显示数字（false 出口）", async () => {
  const stub = stubFetch([
    ["/api/rooms", { items: [listItem({ unreadKnown: undefined, unread: 5, lastMessage: { seq: 6, authorType: "user", authorId: "u-1", text: "x", createdAt: "2026-12-13T03:00:00.000Z" } })] }],
  ]);
  try {
    const result = await loadRoomList();
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value[0].unreadKnown, false, "缺字段 ≠ 已知：不许把「没给」读成「有数」");
  } finally {
    stub.restore();
  }
});

test("列表请求失败 → 整列失败，且不发任何补充请求", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input) => {
    calls.push(typeof input === "string" ? input : String(input?.url ?? input));
    return { ok: false, status: 500, json: async () => ({ error: { code: "boom" } }), clone: () => ({ json: async () => ({}) }) };
  };
  try {
    const result = await loadRoomList();
    assert.equal(result.ok, false);
    assert.deepEqual(calls, ["/api/rooms"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("排序：末条时间倒序；空房退回 createdAt", async () => {
  const stub = stubFetch([
    ["/api/rooms", { items: [
      listItem({ id: "old", createdAt: "2026-12-13T00:00:00.000Z" }),
      listItem({ id: "new", createdAt: "2026-12-13T00:00:01.000Z", lastMessage: { seq: 1, authorType: "user", authorId: "u-1", text: "hi", createdAt: "2026-12-13T09:00:00.000Z" } }),
    ] }],
  ]);
  try {
    const result = await loadRoomList();
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.value.map((item) => item.room.id), ["new", "old"]);
    assert.ok(activityAtOf(result.value[0]) > activityAtOf(result.value[1]));
  } finally {
    stub.restore();
  }
});

test("F4 链路：组装后的行可被 applyReadCursor 就地清零（进房返回 → 未读 0）", async () => {
  const stub = stubFetch([
    ["/api/rooms", { items: [
      listItem({ id: "r1", unread: 3, lastMessage: { seq: 10, authorType: "agent", authorId: "a1", text: "你好", createdAt: "2026-12-13T01:00:00.000Z" } }),
      listItem({ id: "r2", title: "别动我", unread: 2, lastMessage: { seq: 5, authorType: "agent", authorId: "a1", text: "…", createdAt: "2026-12-13T01:00:00.000Z" } }),
    ] }],
  ]);
  try {
    const listed = await loadRoomList();
    assert.equal(listed.ok, true);
    if (!listed.ok) return;
    const advanced = applyReadCursor(listed.value, "r1", 10);
    const r1 = advanced.find((item) => item.room.id === "r1");
    assert.equal(r1.readSeq, 10);
    assert.equal(r1.unread, 0, "进房读过 → 未读清零");
    const r2 = advanced.find((item) => item.room.id === "r2");
    assert.equal(r2.unread, 2, "只动目标行");
    assert.notEqual(advanced, listed.value, "行变了要换新数组（引用变）");
  } finally {
    stub.restore();
  }
});

// ---- 成员管理（R2·W4 · 0019）：POST/DELETE /api/rooms/:id/members 的请求形状与失败通道 ----
// 契约源：src/rooms/routes.ts:108（POST）/ :140（DELETE）；PUT（改角色）本片 UI 不消费，不测。

/** 成员管理用 stub：记录 method+url+body，按精确 url+method 匹配（含状态码，不限于 200）。 */
function stubMemberFetch(responder) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const response = responder(url, method);
    if (response === undefined) throw new Error(`stubMemberFetch：未登记的请求 ${method} ${url}`);
    const json = async () => response.body;
    return { ok: response.status >= 200 && response.status < 300, status: response.status, json, clone: () => ({ json }) };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test("addRoomMember 请求形状：POST /api/rooms/:id/members，body 只带 principalType+principalId（role 恒省略 = member）", async () => {
  const stub = stubMemberFetch(() => ({ status: 201, body: { ok: true } }));
  try {
    const result = await addRoomMember("r 1", { principalType: "agent", principalId: "a1" });
    assert.equal(result.ok, true);
    assert.deepEqual(stub.calls, [{
      method: "POST", url: "/api/rooms/r%201/members",
      body: { principalType: "agent", principalId: "a1" },
    }], "roomId 进 path 要编码；role 不外发（后端拒非 member 值，前端不赌）");
  } finally {
    stub.restore();
  }
});

test("addRoomMember 失败通道：400 problem 信封 → status + 服务端 message 原样透传（行内报错用）", async () => {
  const stub = stubMemberFetch(() => ({ status: 400, body: { error: { code: "duplicate", message: "成员已在房里" } } }));
  try {
    const result = await addRoomMember("r1", { principalType: "agent", principalId: "a1" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.failure.kind, "http");
    assert.equal(result.failure.status, 400);
    assert.equal(result.failure.message, "成员已在房里", "面板行内报错直接展示这条");
  } finally {
    stub.restore();
  }
});

test("removeRoomMember 请求形状：DELETE /api/rooms/:id/members/:type/:pid，段分别编码", async () => {
  const stub = stubMemberFetch(() => ({ status: 200, body: { ok: true } }));
  try {
    const result = await removeRoomMember("r1", "agent", "a#1");
    assert.equal(result.ok, true);
    assert.deepEqual(stub.calls, [{ method: "DELETE", url: "/api/rooms/r1/members/agent/a%231", body: undefined }]);
  } finally {
    stub.restore();
  }
});

test("removeRoomMember 失败通道：403（非 owner）→ message 透传给确认框展示", async () => {
  const stub = stubMemberFetch(() => ({ status: 403, body: { error: { code: "forbidden", message: "只有主人能管理成员" } } }));
  try {
    const result = await removeRoomMember("r1", "user", "u-2");
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.failure.status, 403);
    assert.equal(result.failure.message, "只有主人能管理成员");
  } finally {
    stub.restore();
  }
});
