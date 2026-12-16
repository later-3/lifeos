/**
 * 房间分享（R2·W3 · 0018）的**纯函数与调用面**测试（不起服务器，stub fetch）。
 *
 * 为什么要这组：三态互斥（frontend 2.32）、「缺省字段不下发」（后端同设置复用判定依赖）、
 * 三接口的方法/请求体/错误信封解包——都是**肉眼在 UI 上看不出来的契约**，钉在纯函数与
 * 请求记录上。落点在根 `test/`（`pnpm test` 自动跑；先例 peer-blocks / action-bar），
 * 不放 `frontend/test/*.test.mjs`——那批纯函数档没有 script 挂点（0017 的 rooms.test.mjs
 * 就是先例，手动跑），新测试必须可自动运行。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { deleteRoomShare, fetchRoomShare, upsertRoomShare } from "../frontend/src/api/rooms.ts";
import { expiryParamOf, maxUsesParamOf, shareModeOf } from "../frontend/src/api/room-share-lib.ts";

const share = { code: "c1", url: "/g/c1", expiresAt: "2027-01-01T00:00:00.000Z", uses: 0 };

/* —— 纯函数（room-share-lib.ts）—— */

test("shareModeOf 三态穷举：loading 恒 loading；loaded 下 null=empty、非 null=ready", () => {
  assert.equal(shareModeOf("loading", null), "loading");
  assert.equal(shareModeOf("loading", share), "loading", "GET 没回来时不抢答（2.32：未就绪不写结论）");
  assert.equal(shareModeOf("loaded", null), "empty");
  assert.equal(shareModeOf("loaded", share), "ready");
});

test("expiryParamOf：缺省=不下发（后端默认 TTL 30 天）；档位=未来 ISO；非法值回落缺省", () => {
  const CHOICES = [7, 30, 90];
  assert.deepEqual(expiryParamOf("", CHOICES), {}, "空 = 不下发 expiresAt");
  const now = Date.parse("2026-12-14T00:00:00.000Z");
  const seven = expiryParamOf("7", CHOICES, now);
  assert.equal(seven.expiresAt, "2026-12-21T00:00:00.000Z", "7 天档 = now+7d 的 ISO");
  assert.deepEqual(expiryParamOf("30", CHOICES, now).expiresAt, "2027-01-13T00:00:00.000Z");
  assert.deepEqual(expiryParamOf("90", CHOICES, now).expiresAt, "2027-03-14T00:00:00.000Z");
  assert.deepEqual(expiryParamOf("45", CHOICES, now), {}, "不在快捷档里的值回落缺省（select 不会给，穷举守住）");
  assert.deepEqual(expiryParamOf("abc", CHOICES, now), {});
});

test("maxUsesParamOf：空=不限；正整数通过；非正整数给可行动文案（guest-admin 同款）", () => {
  assert.deepEqual(maxUsesParamOf(""), {});
  assert.deepEqual(maxUsesParamOf("  "), {});
  assert.deepEqual(maxUsesParamOf("10"), { maxUses: 10 });
  assert.deepEqual(maxUsesParamOf("1"), { maxUses: 1 }, "下界 1（后端 maxUses>=1，0033 routes 校验）");
  assert.equal("problem" in maxUsesParamOf("0"), true);
  assert.equal("problem" in maxUsesParamOf("abc"), true);
  assert.equal("problem" in maxUsesParamOf("1.5"), true);
  assert.match(("problem" in maxUsesParamOf("abc") ? maxUsesParamOf("abc").problem : ""), /空着表示不限/);
});

/* —— 调用面（api/rooms.ts 的 share 三函数；stub 记录方法/体/状态码）—— */

/** 记录 {method, url, body}；可按 path 配置状态码与响应体（错误信封走 4xx/5xx）。 */
function stubFetchHttp(routes) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : String(input?.url ?? input);
    const entry = { method: init?.method ?? input?.method ?? "GET", url, body: init?.body };
    calls.push(entry);
    const hit = routes.find(([match]) => (typeof match === "string" ? url.startsWith(match) : match(entry)));
    if (hit === undefined) throw new Error(`stubFetchHttp：未登记的请求 ${entry.method} ${url}`);
    const respond = typeof hit[1] === "function" ? hit[1](entry) : hit[1];
    const status = respond?.status ?? 200;
    const payload = respond?.json !== undefined ? respond.json : respond;
    return {
      ok: status >= 200 && status < 300, status,
      json: async () => payload,
      clone: () => ({ json: async () => payload }),
    };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

// 0056/0034 新契约：GET 返回 `{ items, share }`（items 多条；share = items[0] 旧前端兼容层）。
// 前端 fetchRoomShare 读 items、吸收 share 兼容层——这里照新契约断言（不删旧用例，改形状）。
const SHARE_ITEM = { inviteId: "gi-1", code: "abc123", url: "/g/abc123", expiresAt: "2027-01-13T00:00:00.000Z", uses: 2, agents: [{ agentId: "lifeosagent", projectId: "workspace" }] };
const SHARE_ITEM_2 = { inviteId: "gi-2", code: "def456", url: "/g/def456", expiresAt: "2027-02-13T00:00:00.000Z", uses: 0, agents: [] };

test("share·GET：路径与解包，items 多条透传（0056 契约）", async () => {
  const stub = stubFetchHttp([["/api/rooms/r1/share", { items: [SHARE_ITEM, SHARE_ITEM_2], share: SHARE_ITEM }]]);
  try {
    const got = await fetchRoomShare("r1");
    assert.equal(got.ok, true);
    assert.equal(stub.calls[0].method, "GET");
    assert.deepEqual(got.value, [SHARE_ITEM, SHARE_ITEM_2]);
  } finally { stub.restore(); }
});

test("share·GET：空 items → 空数组（无链接 ≠ 失败，渲染层据此显示未开放）", async () => {
  const empty = stubFetchHttp([["/api/rooms/r1/share", { items: [], share: null }]]);
  try {
    const got = await fetchRoomShare("r1");
    assert.ok(got.ok && Array.isArray(got.value) && got.value.length === 0,
      "items:[] → ok + 空数组（渲染层据此显示未开放）");
  } finally { empty.restore(); }
});

test("share·GET：旧形状（只有 share）→ 兼容成单元素数组（老后端一个版本）", async () => {
  const legacy = stubFetchHttp([["/api/rooms/r1/share", { share: SHARE_ITEM }]]);
  try {
    const got = await fetchRoomShare("r1");
    assert.deepEqual(got.value, [SHARE_ITEM]);
  } finally { legacy.restore(); }
});

test("share·POST：方法/JSON 体/缺省字段不下发；响应缺 share 按失败", async () => {
  const stub = stubFetchHttp([["/api/rooms/r1/share", { share: SHARE_ITEM }]]);
  try {
    const posted = await upsertRoomShare("r1", { expiresAt: "2027-01-01T00:00:00.000Z", maxUses: 5 });
    assert.ok(posted.ok);
    assert.equal(stub.calls[0].method, "POST");
    assert.deepEqual(JSON.parse(stub.calls[0].body), { expiresAt: "2027-01-01T00:00:00.000Z", maxUses: 5 });
    const minimal = await upsertRoomShare("r1", {});
    assert.ok(minimal.ok);
    assert.deepEqual(JSON.parse(stub.calls[1].body), {}, "缺省字段不下发（后端同设置复用判定依赖这一点）");
  } finally { stub.restore(); }
  const broken = stubFetchHttp([["/api/rooms/r1/share", { ok: true }]]);
  try {
    const posted = await upsertRoomShare("r1", {});
    assert.equal(posted.ok, false, "响应没有 share → 失败，不编造");
  } finally { broken.restore(); }
});

test("share·DELETE：方法正确、回 {ok:true}；错误信封的 message 冒泡给卡片", async () => {
  const stub = stubFetchHttp([["/api/rooms/r1/share", { ok: true }]]);
  try {
    const deleted = await deleteRoomShare("r1");
    assert.ok(deleted.ok && deleted.value.ok === true);
    assert.equal(stub.calls[0].method, "DELETE");
  } finally { stub.restore(); }
  const denied = stubFetchHttp([["/api/rooms/r1/share", { status: 403, json: { error: { code: "forbidden", message: "只有主人能管理房间链接" } } }]]);
  try {
    const deleted = await deleteRoomShare("r1");
    assert.equal(deleted.ok, false);
    assert.equal(deleted.failure.message, "只有主人能管理房间链接");
    assert.equal(deleted.failure.status, 403);
  } finally { denied.restore(); }
});
