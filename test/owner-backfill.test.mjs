// M2（reviewer 实测）：存量 `guest_sessions.owner_principal` 为 NULL → 列表可见、详情 404。
// 启动时幂等回填（按 `user_id` 推），已有值不动。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { backfillOwnerPrincipal, readGuestSessionLink } from "../src/guest/sessions.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-owner-backfill-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
}
const close = async () => {
  if (server === undefined) return;
  const current = server;
  server = undefined;
  await new Promise((resolve) => current.close(resolve));
};
beforeEach(boot);
afterEach(close);
after(() => { closeGuestDb(); });

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};

test("M2：NULL 的 owner_principal 回填成 user:<id>；重复跑 0 行；已有值不被覆盖", async () => {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  const cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie } });
  const sessionId = created.body.sessionId;

  // 模拟 D2 之前的存量行：把 owner_principal 抹成 NULL
  openGuestDb().prepare("UPDATE guest_sessions SET owner_principal = NULL WHERE session_id = ?").run(sessionId);
  assert.equal(readGuestSessionLink(sessionId).ownerPrincipal, undefined, "先制造出 NULL 现场");

  // 存量现场：详情本该 404（读侧以 owner_principal 为准）
  const before = await api(`/api/guest/sessions/${sessionId}`, { headers: { cookie } });
  assert.equal(before.status, 404, "NULL 归属 → 详情 404（正是 reviewer 报的现象）");

  const first = backfillOwnerPrincipal();
  assert.equal(first.rows, 1);
  assert.equal(readGuestSessionLink(sessionId).ownerPrincipal, `user:${reg.body.user.id}`);

  const second = backfillOwnerPrincipal();
  assert.equal(second.rows, 0, "幂等：第二次 0 行");

  // 回填后详情恢复
  const after = await api(`/api/guest/sessions/${sessionId}`, { headers: { cookie } });
  assert.equal(after.status, 200);
});

test("M2：已有 owner_principal 的行不被改动（含主人手工改过的）", () => {
  openGuestDb().prepare(
    "INSERT INTO guest_sessions(session_id, user_id, invite_id, agent_id, project_id, feature_id, task_id, created_at, last_active_at, owner_principal) VALUES(?,?,?,?,?,NULL,NULL,?,?,?)",
  ).run("legacy-s1", "gu-x", "gi-x", AGENT, "workspace", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "user:someone-else");
  const result = backfillOwnerPrincipal();
  assert.equal(result.rows, 0);
  assert.equal(readGuestSessionLink("legacy-s1").ownerPrincipal, "user:someone-else");
});
