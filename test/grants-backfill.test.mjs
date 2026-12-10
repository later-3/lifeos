// D2 迁移缺口：给"D2 之前注册"的访客幂等回填 grants。
//
// 夹具**照抄真形状**（C4/C6）：直接往库里插一条"老用户"（有 guest_users 行、没有 grants 行），
// 再跑回填 —— 不是构造一个"看起来像"的对象。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { backfillGuestGrants, grantsOf } from "../src/grants.ts";

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-backfill-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
}
const close = async () => {
  if (server === undefined) return;
  const current = server;
  server = undefined;
  await new Promise((resolve) => current.close(resolve));
};
beforeEach(async () => { await boot(); });
afterEach(close);   // 每个用例一个临时实例：不关会留下监听句柄（挂住整个 `pnpm test`）
after(async () => { await close(); closeGuestDb(); });

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};

/** 造一条"D2 之前注册"的用户：只有 guest_users 行，没有 grants。 */
function insertLegacyUser(inviteId, id, username) {
  openGuestDb().prepare(
    `INSERT INTO guest_users(id, invite_id, username, username_norm, email, email_norm, status, created_at, last_seen_at, disabled_at)
     VALUES(?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
  ).run(id, inviteId, username, username.toLowerCase(), `${username}@example.com`, `${username}@example.com`, new Date().toISOString(), new Date().toISOString());
}

test("回填：老用户拿到 agent + project 两条 grant，角色取码上的 role", async () => {
  await api("/api/agents/lifeosagent/external", { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], role: "editor" }),
  })).body;
  insertLegacyUser(invite.id, "gu-legacy-1", "u5");
  assert.equal(grantsOf("user", "gu-legacy-1").length, 0, "造出来的老用户本来没有 grant");

  const result = backfillGuestGrants();
  assert.equal(result.inserted, 2, `应补 2 条（agent + project），实际 ${JSON.stringify(result)}`);
  const grants = grantsOf("user", "gu-legacy-1");
  assert.deepEqual(grants.map((grant) => grant.resourceType).sort(), ["agent", "project"]);
  assert.ok(grants.every((grant) => grant.role === "editor"), "角色取码上的 role");
  const agentGrant = grants.find((grant) => grant.resourceType === "agent");
  assert.equal(agentGrant.resourceId, "lifeosagent");
  const projectGrant = grants.find((grant) => grant.resourceType === "project");
  assert.equal(projectGrant.resourceId, "lifeosagent/workspace");
});

test("回填幂等：重复跑不重复插入（第二次 inserted = 0）", async () => {
  await api("/api/agents/lifeosagent/external", { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] }),
  })).body;
  insertLegacyUser(invite.id, "gu-legacy-2", "demouser");

  const first = backfillGuestGrants();
  assert.equal(first.inserted, 2);
  const second = backfillGuestGrants();
  assert.equal(second.inserted, 0, `第二次不该再插：${JSON.stringify(second)}`);
  assert.equal(grantsOf("user", "gu-legacy-2").length, 2);
});

test("回填不覆盖已有角色：主人后来把某条改成 owner，回填跳过它", async () => {
  await api("/api/agents/lifeosagent/external", { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] }),
  })).body;
  insertLegacyUser(invite.id, "gu-legacy-3", "tooltest");
  backfillGuestGrants();
  // 手工升级这条（模拟主人改过）
  openGuestDb().prepare("UPDATE grants SET role = 'owner' WHERE principal_id = ? AND resource_type = 'agent'").run("gu-legacy-3");

  const again = backfillGuestGrants();
  assert.equal(again.inserted, 0);
  const agentGrant = grantsOf("user", "gu-legacy-3").find((grant) => grant.resourceType === "agent");
  assert.equal(agentGrant.role, "owner", "回填不动已有 grant 的角色");
});

test("回填后老用户真能拿到被授权的 Agent（真 HTTP + 真 cookie）", async () => {
  await api("/api/agents/lifeosagent/external", { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] }),
  })).body;
  insertLegacyUser(invite.id, "gu-legacy-4", "u5");

  // 回填前：老用户看不到任何 Agent
  const { issueToken } = await import("../src/guest/tokens.ts");
  const { readInvite } = await import("../src/guest/invites.ts");
  const { readUser } = await import("../src/guest/users.ts");
  const token = issueToken(readUser("gu-legacy-4"), readInvite(invite.id)).token;
  const before = await api("/api/agents", { headers: { cookie: `lifeos_guest=${token}` } });
  assert.deepEqual(before.body.items, [], "回填前：grants=0 → 看不到任何 Agent（正是缺口现象）");

  backfillGuestGrants();
  const after = await api("/api/agents", { headers: { cookie: `lifeos_guest=${token}` } });
  assert.deepEqual(after.body.items.map((item) => item.id), ["lifeosagent"], "回填后拿到被授权的 Agent");
});
