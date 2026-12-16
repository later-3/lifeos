// 0039 · 房间消息 via（经 Bearer API 送来 + 客户端自报 X-LifeOS-Client）验收：一条验收一个 test。
// 铁律（01-background）：**via 只是标签，永不参与授权** —— 验收 4 用同一 token 有/无该头跑同一组操作钉死。
// 真服务器、真 guest.db（testing 2.1 隔离）；Bearer 通道链路同 guest-bearer.test.mjs（0035 · R1-124）。
// 脏头（超长/控制字符/非 ASCII）的清洗策略在 sanitizeClientLabel（routes.ts），单测直接钉函数，e2e 钉链路。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { resetRateLimits } from "../src/guest/rate-limit.ts";
import { applyColumnMigrations, closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { sanitizeClientLabel } from "../src/rooms/routes.ts";

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-room-via-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
}

const close = async () => {
  if (server === undefined) return;
  const current = server;
  server = undefined;
  await new Promise((resolve) => current.close(resolve));
};

beforeEach(async () => {
  resetRateLimits();
  await boot();
});
afterEach(close);
after(() => { closeGuestDb(); });

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try { body = text === "" ? undefined : JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};

/** 建房（房主=回环主人）+ 邀一名访客成员（房间分享码链路，0033），返回 {room, token, cookie}。 */
async function fixture(title) {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title, agentIds: [], projectId: "workspace" }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const room = created.body.room;
  const share = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  assert.equal(share.status, 200, JSON.stringify(share.body));
  const reg = await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: share.body.share.code, username: "via-visitor", email: "via@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  return {
    room,
    token: reg.body.token,
    cookie: (reg.headers.get("set-cookie") ?? "").split(";")[0],
  };
}

const postMessage = (roomId, token, headers = {}) =>
  api(`/api/rooms/${roomId}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "经 API 送来" }),
    headers: { authorization: `Bearer ${token}`, ...headers },
  });

test("验收 1：Bearer + X-LifeOS-Client → 落库 {kind:\"api\",client} 三处读侧同形状", async () => {
  const { room, token } = await fixture("验收一");
  const post = await postMessage(room.id, token, { "x-lifeos-client": "hermes/1.2" });
  assert.equal(post.status, 201, JSON.stringify(post.body));
  assert.deepEqual(post.body.message.via, { kind: "api", client: "hermes/1.2" });

  // 消息列表（Bearer 读）
  const list = await api(`/api/rooms/${room.id}/messages`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(list.status, 200);
  const hit = list.body.items.find((item) => item.seq === post.body.message.seq);
  assert.deepEqual(hit?.via, { kind: "api", client: "hermes/1.2" });

  // 房间列表末条摘要（#110a lastMessage；owner 读）
  const rooms = await api("/api/rooms");
  assert.equal(rooms.status, 200);
  const item = rooms.body.items.find((entry) => entry.id === room.id);
  assert.deepEqual(item?.lastMessage?.via, { kind: "api", client: "hermes/1.2" });
});

test("验收 2：Bearer 不带该头 → {kind:\"api\"}，无 client 键", async () => {
  const { room, token } = await fixture("验收二");
  const post = await postMessage(room.id, token);
  assert.equal(post.status, 201, JSON.stringify(post.body));
  assert.deepEqual(post.body.message.via, { kind: "api" });
  assert.ok(!("client" in post.body.message.via));
});

test("验收 3：cookie（网页通道）带该头发消息 → via 省略（NULL）", async () => {
  const { room, cookie } = await fixture("验收三");
  const post = await api(`/api/rooms/${room.id}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "网页上打的" }),
    headers: { cookie, "x-lifeos-client": "browser-should-not-record" },
  });
  assert.equal(post.status, 201, JSON.stringify(post.body));
  assert.ok(!("via" in post.body.message), `cookie 消息不得带 via：${JSON.stringify(post.body.message)}`);
});

test("验收 4（铁律钉子）：同一 token 有/无该头，同组操作结果完全一致", async () => {
  const member = await fixture("验收四-成员房");
  const other = await fixture("验收四-非成员房"); // member.token 不在这间房的成员表里
  const headers = { "x-lifeos-client": "hermes/1.2" };
  const ops = [
    { name: "列房间", run: (h) => api("/api/rooms", { headers: h }) },
    { name: "读非成员房", run: (h) => api(`/api/rooms/${other.room.id}`, { headers: h }) },
    { name: "非成员房发言", run: (h) =>
      api(`/api/rooms/${other.room.id}/messages`, {
        method: "POST", body: JSON.stringify({ text: "不该成功" }), headers: { ...h, authorization: `Bearer ${member.token}` },
      }) },
    { name: "成员房读消息", run: (h) => api(`/api/rooms/${member.room.id}/messages`, { headers: { ...h, authorization: `Bearer ${member.token}` } }) },
    { name: "成员房发言", run: (h) => postMessage(member.room.id, member.token, h) },
  ];
  for (const op of ops) {
    const withHeader = await op.run(headers);
    const withoutHeader = await op.run({});
    assert.equal(withHeader.status, withoutHeader.status, `${op.name}：有/无该头状态必须一致`);
    if (withHeader.body?.error !== undefined || withoutHeader.body?.error !== undefined) {
      assert.equal(withHeader.body?.error?.code, withoutHeader.body?.error?.code, `${op.name}：错误码必须一致`);
    }
  }
  // 负例通道的具名断言（不只比相等，钉住语义）：成员 201、非成员 404 防探测。
  const allowed = await postMessage(member.room.id, member.token, headers);
  assert.equal(allowed.status, 201);
  assert.deepEqual(allowed.body.message.via, { kind: "api", client: "hermes/1.2" });
  const denied = await api(`/api/rooms/${other.room.id}/messages`, {
    method: "POST", body: JSON.stringify({ text: "x" }), headers: { ...headers, authorization: `Bearer ${member.token}` },
  });
  assert.equal(denied.status, 404);
});

test("验收 5：超长截断到 40；控制字符剥除；不炸", async () => {
  const { room, token } = await fixture("验收五");
  const long = "x".repeat(200);
  const post = await postMessage(room.id, token, { "x-lifeos-client": long });
  assert.equal(post.status, 201, JSON.stringify(post.body));
  assert.equal(post.body.message.via.client.length, 40);
  assert.equal(post.body.message.via.client, "x".repeat(40));

  const tabbed = await postMessage(room.id, token, { "x-lifeos-client": "hermes\t1.0" });
  assert.equal(tabbed.status, 201, JSON.stringify(tabbed.body));
  assert.equal(tabbed.body.message.via.client, "hermes1.0");
});

test("验收 6：老库（无 via_json 列/旧行 NULL）迁移幂等，读侧省略字段", async () => {
  const { room, token } = await fixture("验收六");
  // 模拟 0039 之前的库：删列（SQLite DROP COLUMN 连数据一起删 —— 列删除的物理语义），
  // 再手插一条"迁移前的旧行"（老写入器没有 via_json 列）。
  const db = openGuestDb();
  db.exec("ALTER TABLE room_messages DROP COLUMN via_json");
  db.prepare(
    "INSERT INTO room_messages(id, room_id, seq, author_type, author_id, text, mention_json, trigger_seq, state, created_at)"
    + " VALUES(?, ?, ?, ?, ?, ?, ?, NULL, 'logged', ?)",
  ).run(`rm-legacy-${Date.now()}`, room.id, 99, "user", "legacy-user", "老消息", "[]", "2026-01-01T00:00:00.000Z");
  closeGuestDb();
  // 重开自动跑 applyColumnMigrations；再手动跑两遍证幂等（audit-detail.test.mjs 同款）。
  const reopened = openGuestDb();
  applyColumnMigrations(reopened);
  applyColumnMigrations(reopened);
  const columns = reopened.prepare("PRAGMA table_info(room_messages)").all().map((row) => String(row.name));
  assert.ok(columns.includes("via_json"), "迁移后必须补回 via_json 列");

  const list = await api(`/api/rooms/${room.id}/messages`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(list.status, 200);
  const legacy = list.body.items.find((item) => item.text === "老消息");
  assert.ok(legacy !== undefined, "旧行必须可读");
  assert.ok(!("via" in legacy), `旧行（via_json NULL）读侧必须省略 via：${JSON.stringify(legacy)}`);
  // 迁移后写入照常：新消息带 via 落库读回（DROP COLUMN 连数据一起删是列删除的物理语义，
  // 所以"迁移前的行"在新库里必然 NULL —— 验收要求的是旧行读侧正常 + 迁移后新写入不受影响）。
  const postAfter = await postMessage(room.id, token, { "x-lifeos-client": "hermes/1.2" });
  assert.equal(postAfter.status, 201, JSON.stringify(postAfter.body));
  assert.deepEqual(postAfter.body.message.via, { kind: "api", client: "hermes/1.2" });
});

test("清洗单测：sanitizeClientLabel（截断/剥控制字符/非 ASCII 省略/空省略）", () => {
  assert.equal(sanitizeClientLabel("hermes/1.2"), "hermes/1.2");
  assert.equal(sanitizeClientLabel("  hermes  "), "hermes");
  assert.equal(sanitizeClientLabel("a\tb\rc\nd\u0000e\u007f"), "abcde");
  assert.equal(sanitizeClientLabel("x".repeat(200)), "x".repeat(40));
  assert.equal(sanitizeClientLabel("hermès/1.0"), undefined); // latin1 非 ASCII → 省略（architect 拍板）
  assert.equal(sanitizeClientLabel("赫尔墨斯/1.0"), undefined);
  assert.equal(sanitizeClientLabel(""), undefined);
  assert.equal(sanitizeClientLabel("\t\r\n"), undefined);
});
