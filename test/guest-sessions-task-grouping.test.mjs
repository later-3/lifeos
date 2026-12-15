// R2.2-136：访客会话泄漏进 Task 分组（`sessionsByTask` 未传 guestOwned）。
//
// 现象（用户实机）：访客产生的会话既在「访客」组显示、又在项目下（默认 Task 分组）显示。
// 根因：`sessionsByTask()` 调 `loadProjectRows(agentId, projectId, {})` 漏传访客集合；
// 访客会话天然挂默认 Task（`createSession` 落 f-default + 默认 task 指针），于是泄进分组树。
// 修法（architect 拍板 · 变体 D）：集合抽到 `guest/session-ids.ts`（只依赖 db.ts，反向环不存在），
// `loadProjectRows` 全量分支**默认自动取**——默认行为安全，不依赖调用方记得传。
//
// 断言原则（testing 2.5/2.15）：断言调用方可验证的行为；阴性对照（清空 guest_sessions 后
// 访客会话必须重新出现）证明过滤确实来自归属索引、断言是活的，防恒绿。
// HTTP 夹具与 guest-sessions-ordinary-list.test.mjs 同构；单元级真实链路用 createSession
// （落真实指针——手拼 jsonl 没有 activeTaskId，夹具造不出问题形态，会假绿）。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { resetRateLimits } from "../src/guest/rate-limit.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { clearSessionScanCache, sessionsByTask } from "../src/session-rows.ts";
import { createSession, getSession } from "../src/agent-host.ts";
import { GUEST_SESSION_ENTRY } from "../src/guest/sessions.ts";
import { ROOM_SESSION_ENTRY } from "../src/rooms/session-entry.ts";

const AGENT = "lifeosagent";

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-136-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
}
const close = async () => {
  if (server === undefined) return;
  const current = server;
  server = undefined;
  await new Promise((resolve) => current.close(resolve));
};

beforeEach(async () => { resetRateLimits(); await boot(); });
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
const cookieOf = (response) => (response.headers.get("set-cookie") ?? "").split(";")[0];

/** 草稿不进全量扫描：给会话起名（与 guest-sessions-ordinary-list.test.mjs 同一规则）。 */
async function nameSession(sessionId, name) {
  const response = await api(`/api/agents/${AGENT}/sessions/${sessionId}`, {
    method: "PUT", body: JSON.stringify({ name }),
  });
  assert.equal(response.status, 200, `改名失败：${JSON.stringify(response.body)}`);
}

async function setupInvite() {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = await api("/api/guest/invites", {
    method: "POST",
    body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }], note: "R2.2-136" }),
  });
  assert.equal(invite.status, 201, JSON.stringify(invite.body));
  return invite.body;
}

async function register(invite) {
  const response = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { user: response.body.user, cookie: cookieOf(response) };
}

// —— T1（HTTP · 验收 1+2）：访客会话不进任何 Task 分组；主人会话仍在默认 Task 分组 ——

test("R2.2-136-T1 访客会话不进任何 Task 分组；主人会话照常归组；访客列表照旧（验收1+2）", async () => {
  const invite = await setupInvite();
  const a = await register(invite);

  const created = await api("/api/guest/sessions", {
    method: "POST", body: JSON.stringify({ agentId: AGENT, projectId: "workspace" }), headers: { cookie: a.cookie },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const guestSessionId = created.body.sessionId;
  await nameSession(guestSessionId, "访客对话");

  const ownCreated = await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST", body: "{}" });
  assert.equal(ownCreated.status, 200, JSON.stringify(ownCreated.body));
  const ownSessionId = ownCreated.body.sessionId;
  await nameSession(ownSessionId, "主人对话");

  const tasks = await api(`/api/agents/${AGENT}/projects/workspace/tasks`);
  assert.equal(tasks.status, 200, JSON.stringify(tasks.body));
  const items = tasks.body.items;
  assert.ok(items.length >= 1, "默认 Task 分组要存在（没有分组时'不含访客'恒真——先证明问题形态可达）");
  const allSessionIds = items.flatMap((task) => task.sessions.map((s) => s.sessionId));
  assert.equal(allSessionIds.includes(guestSessionId), false, "访客会话不进任何 Task 分组（验收1）");
  const defaultGroup = items.find((task) => task.isDefault === true) ?? items[0];
  assert.equal(
    defaultGroup.sessions.some((s) => s.sessionId === ownSessionId), true,
    "主人会话仍在默认 Task 分组（验收2：不误伤）",
  );

  const guestList = await api("/api/guest/sessions");
  assert.equal(guestList.status, 200);
  assert.equal(guestList.body.items.some((row) => row.sessionId === guestSessionId), true, "访客列表照旧含这条会话");
});

// —— 单元级夹具：真实链路（createSession 落默认 task 指针 = 泄漏的复现前提）——

/** 临时家 + 两条真实会话（访客/主人）+ guest_sessions 归属登记一行。 */
async function guestTaskFixture() {
  clearSessionScanCache();
  closeGuestDb(); // 前一个用例可能留着指向旧 home 的连接（openGuestDb 是单例）
  const dir = await mkdtemp(join(tmpdir(), "lifeos-136-unit-"));
  await installHome(process.cwd(), dir);
  process.env.LIFEOS_HOME = dir;
  // 访客会话：createSession 自动落「f-default + 默认 task」指针（guest/sessions.ts 契约 §3 注释），
  // 起名脱离草稿态——两步都是泄漏可见的前提，缺一会假绿。
  const guestSessionId = await createSession(AGENT, dir, "workspace");
  const guestState = await getSession(AGENT, guestSessionId, dir);
  assert.ok(guestState !== undefined, "访客会话创建后读不到");
  guestState.session.sessionManager.appendCustomEntry(GUEST_SESSION_ENTRY, { inviteId: "inv-136", userId: "guest-u1" });
  guestState.session.sessionManager.appendSessionInfo("访客对话");
  const ownSessionId = await createSession(AGENT, dir, "workspace");
  const ownState = await getSession(AGENT, ownSessionId, dir);
  assert.ok(ownState !== undefined);
  ownState.session.sessionManager.appendSessionInfo("主人对话");
  // 归属登记（过滤的真实数据源；INSERT 形状与 guest/sessions.ts 的 insertLink 同源）
  const at = "2026-12-14T08:05:00.000Z";
  openGuestDb().prepare(
    "INSERT INTO guest_sessions(session_id, user_id, invite_id, agent_id, project_id, created_at, last_active_at, owner_principal) VALUES(?,?,?,?,?,?,?,?)",
  ).run(guestSessionId, "guest-u1", "inv-136", AGENT, "workspace", at, at, "user:guest-u1");
  clearSessionScanCache();
  return { home: dir, guestSessionId, ownSessionId };
}

async function unitCleanup(fixture) {
  clearSessionScanCache();
  closeGuestDb();
  await rm(fixture.home, { recursive: true, force: true });
}

/** sessionsByTask 返回值拍平成 sessionId 集合。 */
const groupedIds = (grouped) => [...grouped.values()].flat().map((item) => item.sessionId);

// —— T3（验收 3）：房间会话仍不进 Task 分组（B4 行为在分组侧不变）——

test("R2.2-136-T3 房间会话不进任何 Task 分组（验收3：B4 在分组侧不变）", async () => {
  const fixture = await (async () => {
    clearSessionScanCache();
    closeGuestDb();
    const dir = await mkdtemp(join(tmpdir(), "lifeos-136-room-"));
    await installHome(process.cwd(), dir);
    process.env.LIFEOS_HOME = dir;
    const sessionId = await createSession(AGENT, dir, "workspace");
    const state = await getSession(AGENT, sessionId, dir);
    state.session.sessionManager.appendCustomEntry(ROOM_SESSION_ENTRY, { roomId: "room-abc" });
    state.session.sessionManager.appendSessionInfo("房间会话（起名，非草稿）");
    clearSessionScanCache();
    return { home: dir, guestSessionId: sessionId, ownSessionId: undefined };
  })();
  try {
    const grouped = await sessionsByTask(AGENT, "workspace");
    assert.equal(groupedIds(grouped).includes(fixture.guestSessionId), false, "房间会话不进 Task 分组");
  } finally { await unitCleanup(fixture); }
});

// —— T4（验收 4 正向）：sessionsByTask 默认安全——调用点不带任何参数也不返回访客会话 ——

test("R2.2-136-T4 sessionsByTask 默认安全：不传集合也不返回访客会话（验收4）", async () => {
  const fixture = await guestTaskFixture();
  try {
    const grouped = await sessionsByTask(AGENT, "workspace");
    const ids = groupedIds(grouped);
    assert.equal(ids.includes(fixture.guestSessionId), false,
      "默认就要安全：loadProjectRows({}) 这类漏传调用点不再泄漏访客会话");
    assert.equal(ids.includes(fixture.ownSessionId), true, "主人会话照常归组");
  } finally { await unitCleanup(fixture); }
});

// —— T5（验收 4 阴性对照）：过滤确实来自 guest_sessions 索引——摘掉数据源，泄漏必须复现 ——

test("R2.2-136-T5 阴性对照：清空 guest_sessions 后访客会话必须重新出现（防恒绿）", async () => {
  const fixture = await guestTaskFixture();
  try {
    openGuestDb().prepare("DELETE FROM guest_sessions").run();
    const grouped = await sessionsByTask(AGENT, "workspace");
    assert.equal(groupedIds(grouped).includes(fixture.guestSessionId), true,
      "数据源被摘掉后泄漏复现——证明 T4 的绿来自归属索引过滤，不是断言恒真（testing 2.15）");
  } finally { await unitCleanup(fixture); }
});
