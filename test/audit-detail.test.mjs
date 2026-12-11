// B1/B2：审计的 `detail` 列 + CLI 的过滤与可读输出。
//
// 三条（按任务书）：detail 写入、ensureColumn 幂等、CLI 参数 → SQL 与接口同一函数。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { applyColumnMigrations, closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { auditWhereOf, listAudit, recordAudit } from "../src/guest/audit.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-audit-detail-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};

test("B1：agent_external_changed 写 enabled=true/false，invite_updated 写 role 摘要", async () => {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: false }) });

  const audit = await api("/api/guest/audit?action=agent_external_changed&limit=5");
  assert.equal(audit.status, 200);
  const details = audit.body.items.map((item) => item.detail);
  assert.deepEqual(details, ["enabled=false", "enabled=true"], "倒序：先关后开");
  assert.ok(audit.body.items.every((item) => item.agentId === AGENT), "带上 agentId");

  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [SCOPE] }),
  })).body;
  const patched = await api(`/api/guest/invites/${invite.id}`, {
    method: "PATCH", body: JSON.stringify({ role: "runner", autoReply: true }),
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const updated = await api(`/api/guest/audit?action=invite_updated&limit=1`);
  assert.equal(updated.body.items[0].detail, "role=runner autoReply=true", "变更摘要按固定顺序");
});

test("B1：老库没有 detail 列 → ensureColumn 幂等补上（重复跑不报错）", () => {
  const db = openGuestDb();
  // 模拟 D2 之前的库：把 detail 列删掉（SQLite 3.35+ 支持 DROP COLUMN）
  db.exec("ALTER TABLE guest_audit DROP COLUMN detail");
  const before = db.prepare("PRAGMA table_info(guest_audit)").all().map((row) => row.name);
  assert.equal(before.includes("detail"), false);

  applyColumnMigrations(db);
  const afterFirst = db.prepare("PRAGMA table_info(guest_audit)").all().map((row) => row.name);
  assert.equal(afterFirst.includes("detail"), true, "应补上 detail");
  applyColumnMigrations(db);   // 幂等
  const afterSecond = db.prepare("PRAGMA table_info(guest_audit)").all().map((row) => row.name);
  assert.deepEqual(afterSecond, afterFirst);

  // 老行的 detail 是 NULL → `listAudit` 不返回该键（不编空串）
  recordAudit({ action: "user_logout" });
  const rows = listAudit({ limit: 1 });
  assert.equal("detail" in rows[0], false);
});

test("B2：CLI 的过滤与接口同一函数（auditWhereOf），并支持按 agent 过滤", () => {
  assert.deepEqual(auditWhereOf({}), { where: "", args: [] });
  assert.deepEqual(auditWhereOf({ action: "user_login", agentId: "a1", inviteId: "i1", userId: "u1" }),
    { where: " WHERE user_id = ? AND invite_id = ? AND action = ? AND agent_id = ?", args: ["u1", "i1", "user_login", "a1"] });
  // 接口侧也支持 ?agent=（同一条 SQL 片段）
  assert.equal(auditWhereOf({ agentId: "x" }).where, " WHERE agent_id = ?");
});

test("B2：CLI 真跑一次（临时家目录）—— 一行一条、ID 翻成名字、翻不到显示原 ID", async () => {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [SCOPE], note: "verify-runner", role: "runner" }),
  })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "laterzxhp", email: "laterzxhp@gmail.com" }),
  });
  const cookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];
  await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie } });

  const script = join(process.cwd(), "scripts", "guest-audit.mjs");
  const output = execFileSync(process.execPath, ["--experimental-strip-types", script, "--limit", "50"], {
    env: { ...process.env, LIFEOS_HOME: home }, encoding: "utf8",
  });
  const lines = output.trim().split("\n").filter((line) => !line.startsWith("#"));
  assert.ok(lines.length >= 3, `应至少 3 条，实际：\n${output}`);
  assert.ok(lines.some((line) => line.includes("调整对外") && line.includes("Life Agent") && line.includes("→ 已开放")),
    `应有「调整对外 Life Agent → 已开放」：\n${output}`);
  assert.ok(lines.some((line) => line.includes("laterzxhp") && line.includes("用 verify-runner 建会话")),
    `应有「laterzxhp … 用 verify-runner 建会话」：\n${output}`);
  assert.equal(output.includes(AGENT), false, "agent id 应翻成名字（Life Agent）");

  // --json 给原始行（便于 grep）
  const json = execFileSync(process.execPath, ["--experimental-strip-types", script, "--json", "--limit", "2"], {
    env: { ...process.env, LIFEOS_HOME: home }, encoding: "utf8",
  });
  const parsed = JSON.parse(json.split("\n").filter((line) => !line.startsWith("#")).join("\n"));
  assert.equal(parsed.length, 2);
  assert.equal(typeof parsed[0].action, "string");
});
