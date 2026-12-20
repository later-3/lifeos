// D10（Task 0027）：访客会话从「普通会话」列表排除（「访客」组照列）。
//
// 现象（用户 43120 实测）：访客会话是真实 Pi 会话（`guest_sessions` 有 owner_principal），
// 全量扫描照收 → 普通列表与「访客」组各出现一次，同一条对话两行。
// 断言原则（testing 2.5）：断言调用方可验证的行为——groups 列表不含、主人访客列表仍含、
// 按 id 点名仍可达、日历不归日；不断言内部实现。
// HTTP 级夹具与 guest-sessions.test.mjs 同构；单元级与 rooms-session-hidden.test.mjs 同构。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { resetRateLimits } from "../src/guest/rate-limit.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { clearSessionScanCache, ordinarySessionsOf, sessionRowsWithChildren } from "../src/session-rows.ts";
import { dayIndex } from "../src/workbench.ts";
import { flushLogs } from "../src/logging.ts";
import { rmTree } from "./helpers/rm-tree.mjs";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-d10-"));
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

/** 草稿不进列表：给刚建的会话起个名（与 guest-sessions.test.mjs 同一规则）。 */
async function nameSession(sessionId, name) {
  const response = await api(`/api/agents/${AGENT}/sessions/${sessionId}`, {
    method: "PUT", body: JSON.stringify({ name }),
  });
  assert.equal(response.status, 200, `改名失败：${JSON.stringify(response.body)}`);
}

async function setupInvite() {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE], note: "D10" }) });
  assert.equal(invite.status, 201, JSON.stringify(invite.body));
  return invite.body;
}

// —— 端到端（验收 1）：普通列表不含访客会话；主人访客视图仍含；主人普通会话照常 ——

test("D10-T1 groups 不含访客会话；/api/guest/sessions 仍含；主人普通会话不受影响", async () => {
  const invite = await setupInvite();
  const a = await register(invite);

  // 访客建一条会话并起名（起名后脱离草稿态，才会进全量扫描——缺陷正是从这里复现）
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: a.cookie } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const guestSessionId = created.body.sessionId;
  await nameSession(guestSessionId, "访客对话");

  // 主人自己的普通会话（对照：不受排除影响）
  const ownCreated = await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST", body: "{}" });
  assert.equal(ownCreated.status, 200, JSON.stringify(ownCreated.body));
  const ownSessionId = ownCreated.body.sessionId;
  await nameSession(ownSessionId, "主人对话");

  const groups = await api(`/api/agents/${AGENT}/groups`);
  assert.equal(groups.status, 200, JSON.stringify(groups.body));
  const workspace = groups.body.items.find((item) => item.project.id === "workspace");
  assert.ok(workspace !== undefined, "workspace 项目要在 groups 里");
  const listed = workspace.sessions.map((row) => row.sessionId);
  assert.equal(listed.includes(guestSessionId), false, "普通列表不含访客会话（「访客」组才是它的位置）");
  assert.equal(listed.includes(ownSessionId), true, "主人普通会话照常在列表");

  // 主人视图的访客列表（「访客」组数据源）不受影响
  const guestList = await api("/api/guest/sessions");
  assert.equal(guestList.status, 200);
  assert.equal(guestList.body.items.some((row) => row.sessionId === guestSessionId), true, "主人访客列表仍含这条会话");
});

async function register(invite) {
  const response = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { user: response.body.user, cookie: cookieOf(response) };
}

// —— 单元级夹具（rooms-session-hidden 同构）：临时家 + Pi 形状 jsonl + guest_sessions 直插一行 ——

const OWNER_SESSION = "sess-d10-owner";
const GUEST_SESSION = "sess-d10-guest";
const userEntry = (at, text = "你好") => ({
  type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] },
});
const sessionLines = (input) => {
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: input.id, timestamp: "2026-12-13T08:00:00.000Z", cwd: "/tmp" }),
    JSON.stringify({ type: "session_info", id: "si-1", timestamp: "2026-12-13T08:00:00.000Z", name: input.name }),
    ...input.entries.map((entry) => JSON.stringify(entry)),
  ];
  return lines.join("\n") + "\n";
};

/** 临时家目录：普通主人会话 + 访客会话（jsonl 都真实落盘；归属登记在 guest_sessions）。 */
async function unitFixture() {
  clearSessionScanCache();
  closeGuestDb(); // 前一个用例可能留着指向旧 home 的连接（openGuestDb 是单例）
  const home = await mkdtemp(join(tmpdir(), "lifeos-d10-unit-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  const dir = join(home, "agents", AGENT, "projects", "workspace", "sessions");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `2026-12-13T08-00-00-000Z_${OWNER_SESSION}.jsonl`), sessionLines({
    id: OWNER_SESSION, name: "主人对话", entries: [userEntry("2026-12-13T09:00:00.000Z")],
  }), "utf8");
  await writeFile(join(dir, `2026-12-13T08-05-00-000Z_${GUEST_SESSION}.jsonl`), sessionLines({
    id: GUEST_SESSION, name: "访客对话", entries: [userEntry("2026-12-13T09:05:00.000Z")],
  }), "utf8");
  const at = "2026-12-13T08:05:00.000Z";
  openGuestDb().prepare(
    "INSERT INTO guest_sessions(session_id, user_id, invite_id, agent_id, project_id, created_at, last_active_at, owner_principal) VALUES(?,?,?,?,?,?,?,?)",
  ).run(GUEST_SESSION, "guest-u1", "inv-1", AGENT, "workspace", at, at, "user:guest-u1");
  return home;
}

async function unitCleanup(home) {
  clearSessionScanCache();
  closeGuestDb();
  await flushLogs().catch(() => undefined);
  await rmTree(home);
}

// —— T2 ids 点名可达：排除只作用于全量列表，按 id 精确取（访客详情/跨 Agent 子行）不滤 ——

test("D10-T2 按 id 精确取仍能拿到访客会话（点名语义，与 B4 房间会话同一纪律）", async () => {
  const home = await unitFixture();
  try {
    const byId = await sessionRowsWithChildren(AGENT, "workspace", { ids: [GUEST_SESSION, OWNER_SESSION] });
    assert.deepEqual(byId.map((row) => row.sessionId).sort(), [GUEST_SESSION, OWNER_SESSION].sort(), "点名要就给");
  } finally { await unitCleanup(home); }
});

// —— T3 日历：访客对话不进主人工作台的「那天有对话」 ——

test("D10-T3 dayIndex 不把访客会话的用户消息归日；主人会话照常归日", async () => {
  const home = await unitFixture();
  try {
    const days = await dayIndex("2026-12-13", "2026-12-13");
    const refs = days.flatMap((day) => day.activity);
    assert.equal(refs.some((ref) => ref.sessionId === GUEST_SESSION), false, "访客会话不进日历");
    assert.equal(refs.some((ref) => ref.sessionId === OWNER_SESSION), true, "主人会话照常进日历");
  } finally { await unitCleanup(home); }
});

// —— T4 纯函数兼容：不传第二参行为不变（旧调用方/旧测试零改动）；传了滤对应 id ——

test("D10-T4 ordinarySessionsOf：不传 guestOwned 行为不变；传了滤对应 id；两个条件叠加", () => {
  const scanned = [
    { sessionId: "plain", counts: {}, fileModifiedAt: "", userDays: [] },
    { sessionId: "guest", counts: {}, fileModifiedAt: "", userDays: [] },
    { sessionId: "room", roomId: "room-abc", counts: {}, fileModifiedAt: "", userDays: [] },
    { sessionId: "guest-room", roomId: "room-abc", counts: {}, fileModifiedAt: "", userDays: [] },
  ];
  const guestOwned = new Set(["guest", "guest-room"]);
  assert.deepEqual(ordinarySessionsOf(scanned).map((item) => item.sessionId), ["plain", "guest"], "不传第二参：旧行为（只滤房间）");
  assert.deepEqual(ordinarySessionsOf(scanned, guestOwned).map((item) => item.sessionId), ["plain"], "传了：房间 + 访客一起滤");
});
