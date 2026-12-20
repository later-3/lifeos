// 房间 R1 · B1 六条验收（任务书 43）：每条验收一个 test，断言带命令/断言名。
// 起真服务器（server-harness），真 guest.db，不打桩模型 —— B1 的硬边界是"零模型调用"，
// 用"发消息前后 agent 会话目录集合不变"来证（B1 代码不 import runTurn，見 store.ts 头注）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;
let guestCookie;
let agentName;
let sessionsBefore;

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

/** agents/<agentId>/projects/<pid>/sessions 的父树：发消息前后集合不变 = 零会话产生。 */
async function sessionDirs() {
  const { resolveHome } = await import("../src/home.ts");
  const out = [];
  const walk = async (dir, depth) => {
    let entries;
    try { entries = await (await import("node:fs/promises")).readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (depth === 3) out.push(full);
      else await walk(full, depth + 1);
    }
  };
  await walk(join(resolveHome(), "agents"), 1);
  return out.sort();
}

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-rooms-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));

  // 拉一个 Agent 进房用：external 开启（route-matrix 同款准备），名字从 /api/agents 读（不硬编码）。
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const agents = (await api("/api/agents")).body.items;
  agentName = agents.find((agent) => agent.id === AGENT)?.name ?? AGENT;

  // 访客 cookie（验收 5：非房主 403）。
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  guestCookie = cookieOf(reg);

  sessionsBefore = await sessionDirs();
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

test("验收 1：建房 → 列表有这条，成员含房主(owner) + 传入 Agent(member)", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "R1 验收房", agentIds: [AGENT], projectId: "workspace" }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const roomId = created.body.room.id;

  const list = await api("/api/rooms");
  assert.equal(list.status, 200);
  assert.ok(list.body.items.some((room) => room.id === roomId), "GET /api/rooms 应包含新建房");

  const detail = await api(`/api/rooms/${roomId}`);
  assert.equal(detail.status, 200);
  const owner = detail.body.room.members.find((m) => m.role === "owner");
  assert.ok(owner !== undefined, "成员里应有房主");
  assert.equal(owner.principalType, "user");
  const agent = detail.body.room.members.find((m) => m.principalType === "agent" && m.principalId === AGENT);
  assert.ok(agent !== undefined, "成员里应有传入的 Agent");
  assert.equal(agent.role, "member");
});

test("0017 joinedAt：详情与列表的 members 都下发加入时间（memberRowOf 一处实现，口径一致）", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "加入时间房", agentIds: [AGENT], projectId: "workspace" }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const roomId = created.body.room.id;

  const detail = await api(`/api/rooms/${roomId}`);
  assert.equal(detail.status, 200);
  for (const member of detail.body.room.members) {
    assert.equal(typeof member.joinedAt, "string", `member ${member.principalId} 应下发 joinedAt`);
    assert.ok(!Number.isNaN(new Date(member.joinedAt).getTime()), `joinedAt 应可解析：${member.joinedAt}`);
  }

  const list = await api("/api/rooms");
  const row = list.body.items.find((room) => room.id === roomId);
  assert.ok(row !== undefined, "列表应包含新建房");
  for (const member of row.members) {
    assert.equal(typeof member.joinedAt, "string", `列表 member ${member.principalId} 应下发 joinedAt（与详情同源）`);
    assert.ok(!Number.isNaN(new Date(member.joinedAt).getTime()), `列表 joinedAt 应可解析：${member.joinedAt}`);
  }
});

test("验收 2：连发 3 条无 @ → 3 行、seq 1/2/3、零会话产生（runTurn=0 的证据）", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "无 @ 房", agentIds: [AGENT], projectId: "workspace" }) });
  const roomId = created.body.room.id;
  for (const text of ["一", "二", "三"]) {
    const sent = await api(`/api/rooms/${roomId}/messages`, { method: "POST", body: JSON.stringify({ text }) });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
  }
  const rows = openGuestDb()
    .prepare("SELECT seq, author_type, text FROM room_messages WHERE room_id = ? ORDER BY seq")
    .all(roomId);
  assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3], `room_messages 应 3 行 seq 1/2/3，实际 ${JSON.stringify(rows)}`);

  // runTurn 调用数 = 0 的证据：没有任何新 agent 会话目录产生 + state 的 running/pending 为空。
  assert.deepEqual(await sessionDirs(), sessionsBefore, "发消息不应产生任何新会话目录");
  const state = (await api(`/api/rooms/${roomId}/state`)).body.state;
  assert.deepEqual(state.running, []);
  assert.deepEqual(state.pending, []);
});

test("验收 2b：并发连发 5 条 → seq 连续不重不漏（UNIQUE(room_id, seq) 防御纵深）", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "并发房", agentIds: [], projectId: "workspace" }) });
  const roomId = created.body.room.id;
  const responses = await Promise.all(
    ["a", "b", "c", "d", "e"].map((text) =>
      api(`/api/rooms/${roomId}/messages`, { method: "POST", body: JSON.stringify({ text }) }),
    ),
  );
  assert.deepEqual(responses.map((r) => r.status), [201, 201, 201, 201, 201], "并发 5 条全部成功");
  const seqs = openGuestDb()
    .prepare("SELECT seq FROM room_messages WHERE room_id = ? ORDER BY seq")
    .all(roomId)
    .map((row) => row.seq);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5], `seq 应连续不重，实际 ${JSON.stringify(seqs)}`);
});

test("验收 3：@Life Agent → agents=[lifeosagent]；@张三 非成员 → unknown 不报错", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "@ 房", agentIds: [AGENT], projectId: "workspace" }) });
  const roomId = created.body.room.id;

  const hit = await api(`/api/rooms/${roomId}/messages`, {
    method: "POST", body: JSON.stringify({ text: `@${agentName} 你好` }),
  });
  assert.equal(hit.status, 201);
  assert.deepEqual(hit.body.message.mentions.agents, [AGENT], `mention_json.agents 应为 ["${AGENT}"]`);
  const row = openGuestDb().prepare("SELECT mention_json FROM room_messages WHERE id = ?").get(hit.body.message.id);
  assert.deepEqual(JSON.parse(row.mention_json).agents, [AGENT], "mention_json 应落库");

  const miss = await api(`/api/rooms/${roomId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "@张三 你在吗" }),
  });
  assert.equal(miss.status, 201, "@ 非成员不报错，消息照发");
  assert.deepEqual(miss.body.message.mentions.unknown, ["张三"]);
});

test("B5 displayName：detail 下发（owner=profile 名 / agent=agent 名 / 外部 user=username）；@按显示名命中；@owner 进 unknown", async () => {
  // owner 的 @ 名 = profile 名（与 memberDisplayNames 同一实现）：显式写，不依赖机器相关的默认名
  const { readAgent, writeAgent, ensureOwnerEntity } = await import("../src/agents.ts");
  const { ensureOwnerUser } = await import("../src/identity.ts");
  await ensureOwnerEntity();
  {
    const ownerRecord = await readAgent(ensureOwnerUser().id);
    await writeAgent({ ...ownerRecord, name: "Xu Later" });
  }

  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "显示名房", agentIds: [AGENT], projectId: "workspace" }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const roomId = created.body.room.id;

  const detail = await api(`/api/rooms/${roomId}`);
  assert.equal(detail.status, 200);
  const owner = detail.body.room.members.find((m) => m.role === "owner");
  const agent = detail.body.room.members.find((m) => m.principalType === "agent");
  assert.equal(owner?.displayName, "Xu Later", "owner 成员下发 displayName=profile 名");
  assert.equal(agent?.displayName, agentName, "agent 成员下发 displayName=agent.json.name");

  // 外部 user 成员（kind=external）：displayName=username（访客/外部不再认 profile）
  const db = openGuestDb();
  const at = new Date().toISOString();
  db.prepare(
    "INSERT OR IGNORE INTO users(id, kind, username, email, status, created_at, last_seen_at) VALUES('u-ext-b5', 'external', '乙', NULL, 'active', ?, NULL)",
  ).run(at);
  db.prepare(
    "INSERT INTO room_members(room_id, principal_type, principal_id, role, joined_at) VALUES(?, 'user', 'u-ext-b5', 'member', ?)",
  ).run(roomId, at);
  const detail2 = await api(`/api/rooms/${roomId}`);
  const ext = detail2.body.room.members.find((m) => m.principalId === "u-ext-b5");
  assert.equal(ext?.displayName, "乙", "外部 user 成员的 displayName=username");

  // @ 按显示名命中；旧 username（owner）不再命中，进 unknown 且不报错
  const hit = await api(`/api/rooms/${roomId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "@Xu Later 在吗" }),
  });
  assert.equal(hit.status, 201);
  assert.deepEqual(hit.body.message.mentions.users, [owner?.principalId], "@<profile 名> 命中 owner");
  const old = await api(`/api/rooms/${roomId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "@owner 你在吗" }),
  });
  assert.equal(old.status, 201, "@owner 不报错，消息照发");
  assert.deepEqual(old.body.message.mentions.users, [], "旧 username 不再命中");
  assert.deepEqual(old.body.message.mentions.unknown, ["owner"], "旧 username 进 unknown");
});

test("验收 4：分页 limit=2&before=<seq> → 更早的 2 条，seq 升序", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "分页房", agentIds: [], projectId: "workspace" }) });
  const roomId = created.body.room.id;
  for (let i = 1; i <= 5; i += 1) {
    await api(`/api/rooms/${roomId}/messages`, { method: "POST", body: JSON.stringify({ text: `第${i}条` }) });
  }
  const page = await api(`/api/rooms/${roomId}/messages?limit=2&before=4`);
  assert.equal(page.status, 200);
  assert.deepEqual(
    page.body.items.map((m) => m.seq),
    [2, 3],
    "seq<4 的最新 2 条应是 2、3，且按 seq 升序（时间线顺序）",
  );
  const firstPage = await api(`/api/rooms/${roomId}/messages?limit=2`);
  assert.deepEqual(firstPage.body.items.map((m) => m.seq), [4, 5], "无 before 时取最新的 limit 条，升序");
  const defaults = await api(`/api/rooms/${roomId}/messages`);
  assert.equal(defaults.body.items.length, 5, "默认 limit=50 不截断 5 条");
  const bad = await api(`/api/rooms/${roomId}/messages?limit=0`);
  assert.equal(bad.status, 400, "limit 非法 → 400（backend 2.5 失败路径）");
});

test("验收 5（R2-1 语义升级）：非成员访客 → :id 资源 404（防探测，不泄存在性）、列表 200 但不含、建房仍 403", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "权限房", agentIds: [], projectId: "workspace" }) });
  const roomId = created.body.room.id;
  // 建房：能力表 §9.5 只 owner，仍默认拒绝。
  const createHit = await fetch(`${base}/api/rooms`, {
    method: "POST", headers: { "content-type": "application/json", cookie: guestCookie }, body: "{}",
  });
  assert.equal(createHit.status, 403, `建房访客应 403，实际 ${createHit.status}`);
  // 列表：principal 域 —— 访客拿到 200，但不含主人的房（按成员过滤，不泄存在性）。
  const listHit = await fetch(`${base}/api/rooms`, { headers: { cookie: guestCookie } });
  assert.equal(listHit.status, 200, `列表访客应 200，实际 ${listHit.status}`);
  const listed = await listHit.json();
  assert.ok(!listed.items.some((room) => room.id === roomId), "访客列表不应含主人的房");
  // :id 资源：非成员 404（与“房不存在”同一响应，防探测 —— architect 2026-12-14 拍板）。
  const endpoints = [
    ["GET", `/api/rooms/${roomId}`],
    ["POST", `/api/rooms/${roomId}/messages`],
    ["GET", `/api/rooms/${roomId}/messages`],
    ["GET", `/api/rooms/${roomId}/state`],
    ["POST", `/api/rooms/${roomId}/read`],
  ];
  for (const [method, path] of endpoints) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", cookie: guestCookie },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    assert.equal(response.status, 404, `${method} ${path} 非成员应 404，实际 ${response.status}`);
  }
});

test("失败路径：房不存在 404、title/text 空 400、agent 不存在与同名 400（backend 2.5）", async () => {
  assert.equal((await api("/api/rooms/room-nope")).status, 404);
  assert.equal((await api("/api/rooms/room-nope/messages", { method: "POST", body: JSON.stringify({ text: "x" }) })).status, 404);
  const noTitle = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "  ", agentIds: [], projectId: "workspace" }) });
  assert.equal(noTitle.status, 400);
  const noAgent = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "x", agentIds: ["ghost"], projectId: "workspace" }) });
  assert.equal(noAgent.status, 400);
  assert.ok(/不存在/.test(noAgent.body.error.message));
  const noText = await api(`/api/rooms/${(await api("/api/rooms")).body.items[0].id}/messages`, {
    method: "POST", body: JSON.stringify({ text: " " }),
  });
  assert.equal(noText.status, 400);
});

test("state 读：members/cursors 是真数据形状，running/pending 空数组（B2 前）", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "状态房", agentIds: [AGENT], projectId: "workspace" }) });
  const state = (await api(`/api/rooms/${created.body.room.id}/state`)).body.state;
  assert.ok(Array.isArray(state.members) && state.members.length === 2);
  assert.deepEqual(state.cursors, [], "B1 无游标写入，返回空数组");
  assert.deepEqual(state.running, []);
  assert.deepEqual(state.pending, []);
});

// ---- B7 · Fix 2（房间未读推进 · Major）----
// 事实：user 游标没有任何写入口（store 只有 setAgentCursor）→ 前端按 read_seq=0 算 → 徽标永远假未读。
// 语义 = 显式「我看到这里了」（architect 拍板）：POST /api/rooms/:id/read {seq}，不用 GET 带副作用。
test("B7 read：推进 user 游标 → state.cursors 里 user readSeq 变大；访客仍 403", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "未读房", agentIds: [AGENT], projectId: "workspace" }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const roomId = created.body.room.id;
  for (const text of ["一", "二", "三"]) {
    await api(`/api/rooms/${roomId}/messages`, { method: "POST", body: JSON.stringify({ text }) });
  }
  const before = await api(`/api/rooms/${roomId}/state`);
  assert.equal(
    before.body.state.cursors.some((cursor) => cursor.consumerType === "user" && cursor.readSeq > 0), false,
    "前置：user 游标未推进",
  );

  // 修好前：路由不存在 → 404 → 这里红
  const marked = await api(`/api/rooms/${roomId}/read`, { method: "POST", body: JSON.stringify({ seq: 2 }) });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  assert.equal(marked.body.cursor?.consumerType, "user");
  assert.equal(marked.body.cursor?.readSeq, 2, "返回夹过之后的实际值");

  const after = await api(`/api/rooms/${roomId}/state`);
  const userCursor = after.body.state.cursors.find((cursor) => cursor.consumerType === "user");
  assert.ok(userCursor !== undefined, "state.cursors 应有 user 行");
  assert.equal(userCursor?.readSeq, 2, "user readSeq 推进到 2");

  const guestHit = await fetch(`${base}/api/rooms/${roomId}/read`, {
    method: "POST", headers: { "content-type": "application/json", cookie: guestCookie },
    body: JSON.stringify({ seq: 1 }),
  });
  assert.equal(guestHit.status, 404, "非成员访客打 read 应 404（R2-1 防探测语义，非成员与不存在同响应）");
});

test("B7 read：seq 超过最大消息 seq → 夹到最大，不造未来值", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "夹值房", agentIds: [AGENT], projectId: "workspace" }) });
  const roomId = created.body.room.id;
  await api(`/api/rooms/${roomId}/messages`, { method: "POST", body: JSON.stringify({ text: "唯一一条" }) });
  const marked = await api(`/api/rooms/${roomId}/read`, { method: "POST", body: JSON.stringify({ seq: 99 }) });
  assert.equal(marked.status, 200, JSON.stringify(marked.body));
  assert.equal(marked.body.cursor?.readSeq, 1, "99 夹到最大 seq=1");
  const state = await api(`/api/rooms/${roomId}/state`);
  assert.equal(state.body.state.cursors.find((cursor) => cursor.consumerType === "user")?.readSeq, 1);
});

test("B7 read 失败路径：房间不存在 404、seq 非法/缺失 400（backend 2.5 / testing 2.2）", async () => {
  const noRoom = await api("/api/rooms/room-nope/read", { method: "POST", body: JSON.stringify({ seq: 1 }) });
  assert.equal(noRoom.status, 404);
  assert.equal(noRoom.body.error?.code, "not_found");
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "非法 seq 房", agentIds: [], projectId: "workspace" }) });
  assert.equal(created.status, 201);
  const roomId = created.body.room.id;
  for (const seq of [-1, 1.5, "x", null]) {
    const res = await api(`/api/rooms/${roomId}/read`, { method: "POST", body: JSON.stringify({ seq }) });
    assert.equal(res.status, 400, `seq=${JSON.stringify(seq)} 应 400`);
    assert.equal(res.body.error?.code, "invalid_request", `seq=${JSON.stringify(seq)} 错误应带 code`);
  }
  const missing = await api(`/api/rooms/${roomId}/read`, { method: "POST", body: "{}" });
  assert.equal(missing.status, 400, "缺 seq 也 400");
});
