// 房间成员管理（R2-3 · 0034）验收：每条验收一个 test，断言带断言名。
// 起真服务器（server-harness）、真 guest.db（LIFEOS_HOME=mkdtemp，testing 2.1 隔离）；
// 执行面四依赖打桩（setRoomTurnDependencies —— 同进程模块实例，服务器与测试共享 scheduler
// 模块），不依赖真模型。验收 3 用「A 挂起占 running 槽 + B 排队中移除」稳定抓 queued 态；
// 验收 6/7 用「running 挂起中移除」制造运行中被移出（终态 skipped 不被覆盖 + 投影被丢弃，R2-16）。
//
// 覆盖：加 Agent（displayName）· 加外部用户（username）· 移出（删行 + 清队列 + 清 session_id）
// · 非 owner 403 · 同名 400 · PUT 守门（owner 不可授予/不可自改）· 运行中移出（skipped 保持 + 无投影）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { createAgent } from "../src/agents.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { readAgent, writeAgent, ensureOwnerEntity } from "../src/agents.ts";
import { writeProfile } from "../src/profile.ts";
import { setRoomTurnDependencies } from "../src/rooms/scheduler.ts";
import { setRoomTurnSession } from "../src/rooms/store.ts";

const AGENT = "lifeosagent";

let home;
let server;
let base;
let agentPeer;   // 正常成员 agent（验收 1/3/6）
let agentPeerB;  // 第二个 agent（验收 3 抓 queued 态用）
let agentDup;    // 与房主同名的 agent（验收 5）
let ownerId;
let guest;       // 外部用户 { id, username, cookie }（验收 2 注册、验收 4 复用）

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

// ---- 挂起桩：置位后该 agent 的执行挂起，直到 releaseHold() ----
let holdAgentId = null;
let holdPromise = null;
let holdRelease = null;
let executorDone = 0; // executor 返回后 +1：release 后等它，保证收尾（微任务链）已跑完再断言
function holdNext(agentId) {
  holdAgentId = agentId;
  holdPromise = new Promise((resolve) => { holdRelease = resolve; });
}
function releaseHold() {
  holdAgentId = null;
  if (holdRelease !== null) { holdRelease(); holdRelease = null; }
}

async function waitFor(predicate, what, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待超时：${what}`);
}

/** 投影链含真 I/O（listAgents 读文件、事务写库），跨多个宏任务 —— 负向断言前先过采样窗。 */
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-room-members-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  // owner 显示名显式设（0001 载体唯一：唯一写入口 = human 实体，与 PUT /api/profile 同一落点；
  // 不设则回落机器相关值，断言不可复现）
  await ensureOwnerEntity();
  {
    const record = await readAgent(ensureOwnerUser().id);
    await writeAgent({ ...record, name: "Test Owner" });
  }

  const peer = await createAgent({ name: "members-peer" });
  assert.ok("id" in peer, `createAgent 失败：${JSON.stringify(peer)}`);
  agentPeer = peer.id;
  const peerB = await createAgent({ name: "members-peer-b" });
  assert.ok("id" in peerB, `createAgent 失败：${JSON.stringify(peerB)}`);
  agentPeerB = peerB.id;
  const dup = await createAgent({ name: "Test Owner" });
  assert.ok("id" in dup, `createAgent 失败：${JSON.stringify(dup)}`);
  agentDup = dup.id;

  // 执行面四依赖一起换（scheduler 注入口的约定，避免半真半假）：
  // executor 支持 hold；sessionCreator 与生产默认一致把关系登记在 room_turns（D3）。
  setRoomTurnDependencies({
    executor: async (input) => {
      if (holdAgentId === input.agentId && holdPromise !== null) await holdPromise;
      executorDone += 1;
      return { ok: true };
    },
    replyReader: async () => "被打桩的回复",
    notifier: async () => ({ ok: true }),
    sessionCreator: async (_room, turn) => {
      const sessionId = `fake-session-${turn.id}`;
      setRoomTurnSession(turn.id, sessionId);
      return sessionId;
    },
  });

  ownerId = ensureOwnerUser().id;
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

/** 建一间纯人房（owner 段无鉴权，与 rooms.test.mjs 同口径）。 */
async function makeRoom(title) {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title, agentIds: [], projectId: "workspace" }) });
  assert.equal(created.status, 201, `建房应 201：${JSON.stringify(created.body)}`);
  return created.body.room;
}

/** 注册一个外部用户：借一间临时房的 share 码（注册即入临时房，那间房与本文件的断言无关）。 */
async function registerGuest(username) {
  const lobby = await makeRoom(`注册落点-${username}`);
  const post = await api(`/api/rooms/${lobby.id}/share`, { method: "POST", body: "{}" });
  assert.equal(post.status, 200, `POST share 应 200：${JSON.stringify(post.body)}`);
  const reg = await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: post.body.share.code, username, email: `${username}@example.com` }),
  });
  assert.equal(reg.status, 200, `注册应 200：${JSON.stringify(reg.body)}`);
  const row = openGuestDb().prepare("SELECT id, username FROM guest_users WHERE id = ?").get(reg.body.user.id);
  assert.ok(row !== undefined, "guest_users 应有该用户");
  return { id: row.id, username: row.username, cookie: cookieOf(reg) };
}

const addMember = (roomId, payload) =>
  api(`/api/rooms/${roomId}/members`, { method: "POST", body: JSON.stringify(payload) });

test("验收 1：owner 加 Agent → 成员出现且 displayName 正确", async () => {
  const room = await makeRoom("验收1房");
  const post = await addMember(room.id, { principalType: "agent", principalId: agentPeer, role: "member" });
  assert.equal(post.status, 201, `加成员应 201：${JSON.stringify(post.body)}`);

  const detail = await api(`/api/rooms/${room.id}`);
  assert.equal(detail.status, 200);
  const member = detail.body.room.members.find((m) => m.principalType === "agent" && m.principalId === agentPeer);
  assert.ok(member !== undefined, "members 应出现该 Agent");
  assert.equal(member.role, "member");
  assert.equal(member.displayName, "members-peer", "displayName 应解析为 agent 名（不回落 principalId）");
});

test("验收 2：owner 加外部用户（gu-*）→ 显示 username，不是 gu-…", async () => {
  guest = guest ?? await registerGuest("验收二");
  assert.match(guest.id, /^gu-/, "前置：外部用户 id 应是 gu-*");

  const room = await makeRoom("验收2房");
  const post = await addMember(room.id, { principalType: "user", principalId: guest.id, role: "member" });
  assert.equal(post.status, 201, `加外部用户应 201：${JSON.stringify(post.body)}`);

  const detail = await api(`/api/rooms/${room.id}`);
  const member = detail.body.room.members.find((m) => m.principalType === "user" && m.principalId === guest.id);
  assert.ok(member !== undefined, "members 应出现该外部用户");
  assert.equal(member.displayName, "验收二", `应显示 username（不是 ${guest.id}）`);
});

test("验收 3：移出排队中的 Agent → 成员行消失 + queued 被清（无 queued/running 残留）", async () => {
  const room = await makeRoom("验收3房");
  assert.equal((await addMember(room.id, { principalType: "agent", principalId: agentPeer, role: "member" })).status, 201);
  const addB = await addMember(room.id, { principalType: "agent", principalId: agentPeerB, role: "member" });
  assert.equal(addB.status, 201);

  // A 挂起占住 running 槽（partial UNIQUE(room_id) WHERE state='running'），B 保持 queued —— 稳定抓排队态
  holdNext(agentPeer);
  const msgA = await api(`/api/rooms/${room.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@members-peer 占槽" }) });
  assert.equal(msgA.status, 201);
  await waitFor(
    () => openGuestDb().prepare("SELECT COUNT(*) AS n FROM room_turns WHERE room_id = ? AND state = 'running'").get(room.id).n === 1,
    "A 的 turn 进入 running",
  );
  const msgB = await api(`/api/rooms/${room.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@members-peer-b 排队" }) });
  assert.equal(msgB.status, 201);
  await waitFor(
    () => openGuestDb().prepare("SELECT COUNT(*) AS n FROM room_turns WHERE room_id = ? AND agent_id = ? AND state = 'queued'").get(room.id, agentPeerB).n === 1,
    "B 的 turn 保持 queued",
  );

  const del = await api(`/api/rooms/${room.id}/members/agent/${agentPeerB}`, { method: "DELETE" });
  assert.equal(del.status, 200, `移出应 200：${JSON.stringify(del.body)}`);

  const detail = await api(`/api/rooms/${room.id}`);
  assert.ok(!detail.body.room.members.some((m) => m.principalId === agentPeerB), "成员行应消失");
  const bTurns = openGuestDb()
    .prepare("SELECT state FROM room_turns WHERE room_id = ? AND agent_id = ? AND state IN ('queued','running')")
    .all(room.id, agentPeerB);
  assert.equal(bTurns.length, 0, "B 不得残留 queued/running（queued 应已翻 skipped）");

  releaseHold(); // 收尾：放 A 跑完，不留挂起跨用例
});

test("验收 4：非 owner 调三个接口 → 403", async () => {
  guest = guest ?? await registerGuest("验收四");
  const room = await makeRoom("验收4房");
  const headers = { cookie: guest.cookie };

  const post = await api(`/api/rooms/${room.id}/members`, {
    method: "POST", headers, body: JSON.stringify({ principalType: "agent", principalId: agentPeer, role: "member" }),
  });
  assert.equal(post.status, 403, `非 owner POST members 应 403：${JSON.stringify(post.body)}`);
  const del = await api(`/api/rooms/${room.id}/members/agent/${agentPeer}`, { method: "DELETE", headers });
  assert.equal(del.status, 403, `非 owner DELETE members 应 403`);
  const put = await api(`/api/rooms/${room.id}/members/agent/${agentPeer}`, {
    method: "PUT", headers, body: JSON.stringify({ role: "member" }),
  });
  assert.equal(put.status, 403, `非 owner PUT members 应 403`);
});

test("验收 5：同名成员 → 400（复用建房同名校验，一处实现）", async () => {
  const room = await makeRoom("验收5房");
  const post = await addMember(room.id, { principalType: "agent", principalId: agentDup, role: "member" });
  assert.equal(post.status, 400, `与房主同名应 400：${JSON.stringify(post.body)}`);
  assert.match(post.body.error.message, /重复/, "错误应点名显示名重复");

  const count = openGuestDb()
    .prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND principal_type = 'agent' AND principal_id = ?")
    .get(room.id, agentDup);
  assert.equal(count.n, 0, "被拒的成员不得落库");
});

test("验收 6：运行中被移出 → 终态 skipped 不被收尾覆盖（含 session_id 清关联）", async () => {
  const room = await makeRoom("验收6房");
  assert.equal((await addMember(room.id, { principalType: "agent", principalId: agentPeer, role: "member" })).status, 201);

  holdNext(agentPeer);
  const msg = await api(`/api/rooms/${room.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@members-peer 运行中移除" }) });
  assert.equal(msg.status, 201);
  await waitFor(
    () => openGuestDb().prepare("SELECT COUNT(*) AS n FROM room_turns WHERE room_id = ? AND state = 'running'").get(room.id).n === 1,
    "turn 进入 running",
  );

  const del = await api(`/api/rooms/${room.id}/members/agent/${agentPeer}`, { method: "DELETE" });
  assert.equal(del.status, 200);
  const doneBefore = executorDone;
  releaseHold();
  // 等执行器真返回 + 采样窗：否则断言会跑在投影/收尾之前（恒绿）
  await waitFor(() => executorDone > doneBefore, "执行器已返回");
  await settle();

  const turn = openGuestDb()
    .prepare("SELECT state, session_id, finished_at FROM room_turns WHERE room_id = ? AND agent_id = ?")
    .get(room.id, agentPeer);
  assert.equal(turn.state, "skipped", "终态必须保持 skipped —— 收尾守卫不得把它覆盖回 done");
  assert.ok(turn.finished_at !== null, "skipped 应带 finished_at");
  assert.equal(turn.session_id, null, "移出应清 room_turns.session_id 关联（会话文件保留）");
});

test("验收 7：投影被丢弃 —— 被移出 Agent 不得在时间线留话（R2-16）", async () => {
  const room = await makeRoom("验收7房");
  assert.equal((await addMember(room.id, { principalType: "agent", principalId: agentPeer, role: "member" })).status, 201);

  holdNext(agentPeer);
  const msg = await api(`/api/rooms/${room.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@members-peer 说完这句就出去" }) });
  assert.equal(msg.status, 201);
  await waitFor(
    () => openGuestDb().prepare("SELECT COUNT(*) AS n FROM room_turns WHERE room_id = ? AND state = 'running'").get(room.id).n === 1,
    "turn 进入 running",
  );
  const del = await api(`/api/rooms/${room.id}/members/agent/${agentPeer}`, { method: "DELETE" });
  assert.equal(del.status, 200);
  const doneBefore7 = executorDone;
  releaseHold();
  await waitFor(() => executorDone > doneBefore7, "执行器已返回");
  await settle(); // 投影链（若实现错误未丢弃）在此窗口内必然已落库，负向断言才成立

  const list = await api(`/api/rooms/${room.id}/messages`);
  assert.equal(list.status, 200);
  const byAgent = (list.body.items ?? []).filter((m) => m.authorType === "agent" && m.authorId === agentPeer);
  assert.equal(byAgent.length, 0, `被移出 Agent 的投影（含 no_text 空行）必须整条丢弃，实际 ${JSON.stringify(byAgent)}`);
});

test("验收 8（PUT 守门）：role=owner 拒绝 / 改房主本人拒绝 / 合法改 member 通过", async () => {
  const room = await makeRoom("验收8房");
  assert.equal((await addMember(room.id, { principalType: "agent", principalId: agentPeer, role: "member" })).status, 201);

  const putOwner = await api(`/api/rooms/${room.id}/members/agent/${agentPeer}`, {
    method: "PUT", body: JSON.stringify({ role: "owner" }),
  });
  assert.equal(putOwner.status, 400, `把他人升 owner 应 400（owner 只有房主本人）：${JSON.stringify(putOwner.body)}`);

  const putSelf = await api(`/api/rooms/${room.id}/members/user/${ownerId}`, {
    method: "PUT", body: JSON.stringify({ role: "member" }),
  });
  assert.equal(putSelf.status, 400, `改房主本人角色应 400（不能降级 owner）`);

  const putOk = await api(`/api/rooms/${room.id}/members/agent/${agentPeer}`, {
    method: "PUT", body: JSON.stringify({ role: "member" }),
  });
  assert.equal(putOk.status, 200, `合法改 member 应 200：${JSON.stringify(putOk.body)}`);
  const row = openGuestDb()
    .prepare("SELECT role FROM room_members WHERE room_id = ? AND principal_type = 'agent' AND principal_id = ?")
    .get(room.id, agentPeer);
  assert.equal(row.role, "member", "PUT 后 role 应为 member");
});

test("验收 9（DELETE 守门）：不能移出房主本人", async () => {
  const room = await makeRoom("验收9房");
  const del = await api(`/api/rooms/${room.id}/members/user/${ownerId}`, { method: "DELETE" });
  assert.equal(del.status, 400, `移出房主本人应 400：${JSON.stringify(del.body)}`);
  const row = openGuestDb()
    .prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND principal_type = 'user' AND principal_id = ?")
    .get(room.id, ownerId);
  assert.equal(row.n, 1, "房主成员行必须仍在");
});
