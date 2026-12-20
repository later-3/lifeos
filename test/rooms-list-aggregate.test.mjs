// #110a（coder/0029）：GET /api/rooms 就地聚合末条 + 未读 + 成员显示名。
// 任务书验收：① 3 间房（含 1 空房）一次请求拿到全部行摘要；② SQL 次数不随房间数增长
// （prepare 计数器实测：3 房与 6 房取等）；③ 老字段与 owner-only/403 不回退。
// 起真服务器 + 真 guest.db + mkdtemp 家目录（testing：测试隔离数据目录，不碰使用者的 ~/.lifeos）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";

const AGENT = "lifeosagent";

let home;
let server;
let base;
let guestCookie;
let agentName;

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};
const cookieOf = (response) => (response.headers.get("set-cookie") ?? "").split(";")[0];

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-rooms-list-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));

  // owner 显示名显式写死（不依赖机器默认名，与 rooms.test.mjs B5 同款）。
  const { readAgent, writeAgent, ensureOwnerEntity } = await import("../src/agents.ts");
  const { ensureOwnerUser } = await import("../src/identity.ts");
  await ensureOwnerEntity();
  {
    const ownerRecord = await readAgent(ensureOwnerUser().id);
    await writeAgent({ ...ownerRecord, name: "Xu Later" });
  }

  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const agents = (await api("/api/agents")).body.items;
  agentName = agents.find((agent) => agent.id === AGENT)?.name ?? AGENT;

  // 访客 cookie（验收 3：非房主 403）。
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  guestCookie = cookieOf(reg);
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

/** 三间房：A 带 Agent（2 条消息 + 游标推到 1）、B 空房、C 1 条消息。返回各房 id 与末条事实。 */
async function seedThreeRooms() {
  const roomA = (await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "聚合房 A", agentIds: [AGENT], projectId: "workspace" }) })).body.room.id;
  const roomB = (await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "空房 B", agentIds: [], projectId: "workspace" }) })).body.room.id;
  const roomC = (await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "聚合房 C", agentIds: [], projectId: "workspace" }) })).body.room.id;
  const first = (await api(`/api/rooms/${roomA}/messages`, { method: "POST", body: JSON.stringify({ text: "一" }) })).body.message;
  const second = (await api(`/api/rooms/${roomA}/messages`, { method: "POST", body: JSON.stringify({ text: "二" }) })).body.message;
  const only = (await api(`/api/rooms/${roomC}/messages`, { method: "POST", body: JSON.stringify({ text: "only" }) })).body.message;
  await api(`/api/rooms/${roomA}/read`, { method: "POST", body: JSON.stringify({ seq: 1 }) });
  return { roomA, roomB, roomC, second, only };
}

test("验收 1：一次请求拿到 3 房行摘要——空房无 lastMessage、末条/未读/显示名聚合齐全、老字段不回退", async () => {
  const { roomA, roomB, roomC, second, only } = await seedThreeRooms();
  const list = await api("/api/rooms");
  assert.equal(list.status, 200);
  const items = list.body.items;
  assert.equal(items.length, 3, `应有 3 间房，实际 ${items.length}`);

  const a = items.find((item) => item.id === roomA);
  const b = items.find((item) => item.id === roomB);
  const c = items.find((item) => item.id === roomC);
  assert.ok(a && b && c, "三间房都在列表里");

  // 聚合房 A：末条 = 第 2 条；未读 = 2 − 游标 1 = 1；unreadKnown 恒 true。
  assert.deepEqual(
    a.lastMessage,
    { seq: 2, authorType: "user", authorId: second.authorId, text: "二", createdAt: second.createdAt },
    "lastMessage 契约 5 字段（冻结形状，不多不少）",
  );
  assert.equal(a.unread, 1, "未读 = 末条 seq 2 − 游标 1");
  assert.equal(a.unreadKnown, true);

  // 成员带显示名：owner=profile 名、agent=agent.json 名；形状冻结为 5 字段（0017 加 joinedAt，列表/详情同源）。
  const ownerMember = a.members.find((m) => m.role === "owner");
  const agentMember = a.members.find((m) => m.principalType === "agent");
  assert.equal(ownerMember?.displayName, "Xu Later", "owner 显示名 = profile 名（memberDisplayNames 同一实现）");
  assert.equal(agentMember?.displayName, agentName, "agent 显示名 = agent.json.name");
  assert.deepEqual(
    Object.keys(ownerMember).sort(),
    ["displayName", "joinedAt", "principalId", "principalType", "role"],
    "members 元素形状 = {principalType, principalId, role, joinedAt, displayName}（0017）",
  );

  // 空房 B：不带 lastMessage，未读 0，unreadKnown 仍 true。
  assert.equal(b.lastMessage, undefined, "空房不带 lastMessage");
  assert.equal(b.unread, 0, "空房未读 0");
  assert.equal(b.unreadKnown, true);

  // 聚合房 C：游标缺失按 0 读（首访全未读），未读 = 1。
  assert.deepEqual(
    c.lastMessage,
    { seq: 1, authorType: "user", authorId: only.authorId, text: "only", createdAt: only.createdAt },
  );
  assert.equal(c.unread, 1);

  // 老字段不回退：每项都有 RoomRecord 五字段 + members。
  for (const item of items) {
    for (const field of ["id", "title", "ownerUserId", "speakMode", "createdAt", "members"]) {
      assert.ok(item[field] !== undefined, `老字段 ${field} 不回退（item ${item.id}）`);
    }
  }
});

test("验收 1b：推进 /read 后未读变小（未读按游标算，不是编出来的数）", async () => {
  const list0 = await api("/api/rooms");
  const c0 = list0.body.items.find((item) => item.title === "聚合房 C");
  assert.equal(c0.unread, 1, "推进前 C 未读 1");
  const marked = await api(`/api/rooms/${c0.id}/read`, { method: "POST", body: JSON.stringify({ seq: 1 }) });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  const list1 = await api("/api/rooms");
  const c1 = list1.body.items.find((item) => item.id === c0.id);
  assert.equal(c1.unread, 0, "推进游标到 seq=1 后未读 0");
  const a1 = list1.body.items.find((item) => item.title === "聚合房 A");
  assert.equal(a1.unread, 1, "别的房间不受影响");
});

test("验收 2：SQL 次数不随房间数增长——prepare 计数器 3 房与 6 房取等（不许把 N+1 搬进服务端）", async () => {
  const db = openGuestDb();
  const originalPrepare = db.prepare.bind(db);
  let count = 0;
  db.prepare = (...args) => { count += 1; return originalPrepare(...args); };
  try {
    const countDuring = async () => {
      count = 0;
      await api("/api/rooms");
      return count;
    };
    await api("/api/rooms"); // 预热（一次性惰性初始化不计入）
    const with3 = await countDuring(); // A/B/C 三房
    assert.ok(with3 >= 5, `聚合语句应真实执行（rooms/members/last/cursors/users），实际 ${with3}`);
    assert.ok(with3 <= 8, `固定小上界（不逐房循环查），实际 ${with3}`);

    // 再建 3 房（其中 2 间带消息）→ 6 房。
    for (const [title, messages] of [["增长房 D", 2], ["增长房 E", 1], ["空房 F", 0]]) {
      const roomId = (await api("/api/rooms", { method: "POST", body: JSON.stringify({ title, agentIds: [], projectId: "workspace" }) })).body.room.id;
      for (let i = 0; i < messages; i += 1) {
        await api(`/api/rooms/${roomId}/messages`, { method: "POST", body: JSON.stringify({ text: `#${i + 1}` }) });
      }
    }
    const with6 = await countDuring();
    assert.equal(with6, with3, `SQL 次数不随房间数增长：3 房 ${with3} 条 vs 6 房 ${with6} 条`);

    // 6 房的数据仍正确：末条/未读与逐房真值一致（增长房 D：2 条消息、游标 0 → 未读 2）。
    const items = (await api("/api/rooms")).body.items;
    const d = items.find((item) => item.title === "增长房 D");
    assert.equal(d.lastMessage.seq, 2);
    assert.equal(d.unread, 2);
    const f = items.find((item) => item.title === "空房 F");
    assert.equal(f.lastMessage, undefined);
  } finally {
    delete db.prepare; // 摘掉计数器，还原原型方法
  }
});

test("验收 3（R2-1 语义升级）：访客列表不被挡在闸外，但内容按成员过滤 —— 不回退的含义从「403」变成「不泄主人房」", async () => {
  const guest = await fetch(`${base}/api/rooms`, { headers: { cookie: guestCookie } });
  assert.equal(guest.status, 200, `访客列表应 200，实际 ${guest.status}`);
  const body = await guest.json();
  // 该访客未加入任何房：列表为空（也不含主人的房）。owner 侧列表不受影响（下方对账）。
  assert.deepEqual(body.items, [], "未加入任何房的访客列表应为空");
  const ownerList = (await api("/api/rooms")).body;
  assert.ok(ownerList.items.length > 0, "owner 列表行为零变化（R2-1 纯重构约束）");
});
