// 访客域 HTTP 集成测试（M1 验收 1–8 + 对外开关）：临时家目录起真实服务（testing 2.1）。
//
// 每条失败路径都断言到 `error.code`（testing 2.2），不只看状态码。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { resetRateLimits } from "../src/guest/rate-limit.ts";
import { closeGuestDb } from "../src/guest/db.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

/** 每次起一个全新家目录（出厂安装），互不串库。 */
async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-guest-api-"));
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

const cookieOf = (response) => {
  const raw = response.headers.get("set-cookie");
  if (raw === undefined) return undefined;
  const value = raw.split(";")[0];
  return value === undefined ? undefined : value;
};
const withCookie = (cookie) => ({ headers: { cookie } });

async function enableExternal(enabled = true) {
  return await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled }) });
}

async function createInvite(body = {}) {
  const response = await api("/api/guest/invites", {
    method: "POST",
    body: JSON.stringify({ allowed: [SCOPE], note: "给张三", autoReply: false, requireApproval: false, ...body }),
  });
  assert.equal(response.status, 201, `建码失败：${JSON.stringify(response.body)}`);
  return response.body;
}

async function register(invite, over = {}) {
  return await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", ...over }),
  });
}

// —— 验收 1：建码 / 列表 / 轮换 / 撤销 ——

test("建邀请码：未开放外部的 Agent 被拒；开放后 12 位码 + 元数据", async () => {
  const refused = await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, "agent_not_external", "先要求打开对外开关，而不是含糊的 invalid_request");

  const opened = await enableExternal(true);
  assert.equal(opened.status, 200);
  assert.equal(opened.body.external.enabled, true);
  const onDisk = JSON.parse(await readFile(join(home, "agents", AGENT, "agent.json"), "utf8"));
  assert.equal(onDisk.external.enabled, true, "开关落在 agent.json 里");

  const invite = await createInvite({ maxUses: 2, expiresAt: "2027-01-01T00:00:00.000Z" });
  assert.match(invite.code, /^[A-Z2-9]{12}$/);
  assert.equal(invite.note, "给张三");
  assert.equal(invite.maxUses, 2);
  assert.equal(invite.uses, 0);
  assert.equal(invite.readOnly, true);
  assert.equal(invite.autoReply, false);
  assert.equal(invite.userCount, 0);
  assert.equal(invite.sessionCount, 0);
  assert.deepEqual(invite.allowed, [SCOPE]);

  const list = await api("/api/guest/invites");
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].code, invite.code, "主人要能复制明文码");
});

test("公开探测 /invite/:code：可用 → 轮换后旧码失效 → 撤销后给出原因", async () => {
  await enableExternal();
  const invite = await createInvite();
  const probe = await api(`/api/guest/invite/${invite.code}`);
  assert.equal(probe.status, 200);
  assert.equal(probe.body.valid, true);
  assert.equal(probe.body.note, "给张三");
  assert.equal("id" in probe.body, false, "访客探测不返回邀请码 id（它通向无鉴权的主人段）");

  const rotated = await api(`/api/guest/invites/${invite.id}/rotate`, { method: "POST" });
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.body.code, invite.code);
  const oldProbe = await api(`/api/guest/invite/${invite.code}`);
  assert.equal(oldProbe.body.valid, false);
  assert.equal(oldProbe.body.reason, "invalid", "轮换后旧码彻底查不到");

  const revoked = await api(`/api/guest/invites/${invite.id}/revoke`, { method: "POST" });
  assert.equal(revoked.status, 200);
  assert.equal(typeof revoked.body.revokedAt, "string");
  const revokedProbe = await api(`/api/guest/invite/${rotated.body.code}`);
  assert.equal(revokedProbe.body.reason, "revoked");

  const registerRevoked = await register({ code: rotated.body.code });
  assert.equal(registerRevoked.status, 401);
  assert.equal(registerRevoked.body.error.code, "invite_invalid");

  // 恢复（PATCH 的开关位）
  const restored = await api(`/api/guest/invites/${invite.id}`, { method: "PATCH", body: JSON.stringify({ revoked: false }) });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.revokedAt, undefined);
});

test("DELETE = 撤销（不删行，用户仍可反查）", async () => {
  await enableExternal();
  const invite = await createInvite();
  await register(invite);
  const deleted = await api(`/api/guest/invites/${invite.id}`, { method: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.equal(typeof deleted.body.revokedAt, "string");
  const users = await api(`/api/guest/invites/${invite.id}/users`);
  assert.equal(users.body.items.length, 1, "撤销不清用户");
});

// —— 验收 2：注册 → active/pending → token cookie → /me ——

test("注册：200 + httpOnly cookie，/me 可读，响应体回 token 一次（与 Set-Cookie 同值；R1-124 取代旧契约“不进响应体”）", async () => {
  await enableExternal();
  const invite = await createInvite();
  const response = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com" }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.user.status, "active");
  assert.equal(response.body.user.username, "张三");
  assert.equal(response.body.invite.code, undefined, "邀请码不回显给访客");
  // R1-124（0035）：响应体回明文 token（仅此一次，无头客户端拿它走 Bearer）；仍与 Set-Cookie 同一值。
  assert.equal(typeof response.body.token, "string", "响应体回 token 一次");
  assert.equal(typeof response.body.expiresAt, "string", "响应体回 expiresAt");
  assert.deepEqual(response.body.scopes.map((item) => [item.agentId, item.projectId]), [[AGENT, "workspace"]]);
  assert.equal(response.body.scopes[0].agentName, "Life Agent", "标签取现有实现的名称");

  const raw = response.headers.get("set-cookie");
  assert.match(raw, /lifeos_guest=/);
  assert.match(raw, /HttpOnly/i);
  assert.match(raw, /SameSite=Lax/i);
  assert.match(raw, /Path=\//);
  assert.equal(/Secure/i.test(raw), false, "http 下不加 Secure（本地要能用）");

  const cookie = cookieOf(response);
  const me = await api("/api/guest/me", withCookie(cookie));
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, "zs@example.com");
  assert.equal(me.body.invite.note, "给张三");
  assert.equal(typeof me.body.expiresAt, "string");
});

test("注册失败路径：重复用户名/邮箱 409、邮箱格式 400、无 cookie 的 /me 401", async () => {
  await enableExternal();
  const invite = await createInvite();
  assert.equal((await register(invite)).status, 200);

  const dupName = await register(invite, { username: " 张三 ", email: "other@example.com" });
  assert.equal(dupName.status, 409);
  assert.equal(dupName.body.error.code, "user_exists");
  const dupEmail = await register(invite, { username: "李四", email: "ZS@example.com" });
  assert.equal(dupEmail.body.error.code, "user_exists");

  const badEmail = await register(invite, { username: "李四", email: "not-an-email" });
  assert.equal(badEmail.status, 400);
  assert.equal(badEmail.body.error.code, "invalid_request");

  const anonymous = await api("/api/guest/me");
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.body.error.code, "invalid_credentials");
});

test("requireApproval：注册后 pending，/me 与 /scopes 都被 403 user_pending 挡住；主人 approve 后可用", async () => {
  await enableExternal();
  const invite = await createInvite({ requireApproval: true });
  const response = await register(invite);
  assert.equal(response.status, 200);
  assert.equal(response.body.user.status, "pending");
  const cookie = cookieOf(response);

  const me = await api("/api/guest/me", withCookie(cookie));
  assert.equal(me.status, 403, "契约 §8：pending → 403 user_pending（界面据此显示等待态）");
  assert.equal(me.body.error.code, "user_pending");
  assert.match(me.body.error.message, /批准/);

  const scopes = await api("/api/guest/scopes", withCookie(cookie));
  assert.equal(scopes.status, 403);
  assert.equal(scopes.body.error.code, "user_pending");

  const approved = await api(`/api/guest/users/${response.body.user.id}/approve`, { method: "POST" });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, "active");
  assert.equal((await api("/api/guest/scopes", withCookie(cookie))).status, 200, "批准即时生效（同一个 token）");
});

// —— 验收 3：换设备用一次性登录码 ——

test("登录码：错码 401；正确码换到新 token；复用失败；用户名/邮箱必须与记录一致", async () => {
  await enableExternal();
  const invite = await createInvite();
  const first = await register(invite);
  const userId = first.body.user.id;

  const issued = await api(`/api/guest/users/${userId}/login-code`, { method: "POST" });
  assert.equal(issued.status, 200);
  assert.match(issued.body.code, /^\d{6}$/);

  const wrongCode = issued.body.code === "000000" ? "000001" : "000000";
  const bad = await api("/api/guest/login", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", oneTimeCode: wrongCode }),
  });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.error.code, "invalid_credentials");

  const badIdentity = await api("/api/guest/login", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "wrong@example.com", oneTimeCode: issued.body.code }),
  });
  assert.equal(badIdentity.status, 401, "邮箱不一致不放行");

  const ok = await api("/api/guest/login", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", oneTimeCode: issued.body.code }),
  });
  assert.equal(ok.status, 200);
  const freshCookie = cookieOf(ok);
  assert.ok(freshCookie !== undefined, "换设备拿到新 token cookie");
  assert.equal((await api("/api/guest/me", withCookie(freshCookie))).status, 200);

  const reused = await api("/api/guest/login", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", oneTimeCode: issued.body.code }),
  });
  assert.equal(reused.status, 401, "一次性：用过即废");
});

test("登出撤销当前 token：旧 cookie 之后 401", async () => {
  await enableExternal();
  const invite = await createInvite();
  const registered = await register(invite);
  const cookie = cookieOf(registered);
  assert.equal((await api("/api/guest/logout", { method: "POST", ...withCookie(cookie) })).status, 200);
  const me = await api("/api/guest/me", withCookie(cookie));
  assert.equal(me.status, 401);
  assert.equal(me.body.error.code, "invalid_credentials");
});

// —— 验收 4：禁用 / 恢复 / 改邮箱 ——

test("禁用用户 → 旧 token 立即 403（D3：token 被吊销）；恢复后要重新登录；改邮箱后登录用新邮箱", async () => {
  await enableExternal();
  const invite = await createInvite();
  const registered = await register(invite);
  const cookie = cookieOf(registered);
  const userId = registered.body.user.id;

  const disabled = await api(`/api/guest/users/${userId}/disable`, { method: "POST" });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.status, "disabled");
  const blocked = await api("/api/guest/me", withCookie(cookie));
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, "user_disabled");

  const enabled = await api(`/api/guest/users/${userId}/enable`, { method: "POST" });
  assert.equal(enabled.status, 200);
  // D3：禁用已吊销 token → 恢复后旧 cookie 仍无效，必须重新登录（主人生成登录码）
  const afterEnable = await api("/api/guest/me", withCookie(cookie));
  assert.equal(afterEnable.status, 401);
  assert.equal(afterEnable.body.error.code, "invalid_credentials");

  // 用登录码换回一个新 cookie（证明"恢复后能重新进来"）
  const issued = await api(`/api/guest/users/${userId}/login-code`, { method: "POST" });
  const relogin = await api("/api/guest/login", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", oneTimeCode: issued.body.code }),
  });
  assert.equal(relogin.status, 200, "恢复后可以用登录码重新登录");
  const freshCookie = cookieOf(relogin);
  assert.equal((await api("/api/guest/me", withCookie(freshCookie))).status, 200);

  // 改邮箱（用新 cookie），随后的登录用新邮箱匹配
  const email = await api("/api/guest/me", { method: "PATCH", body: JSON.stringify({ email: "new@example.com" }), ...withCookie(freshCookie) });
  assert.equal(email.status, 200);
  assert.equal(email.body.user.email, "new@example.com");

  const next = await api(`/api/guest/users/${userId}/login-code`, { method: "POST" });
  const oldEmail = await api("/api/guest/login", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", oneTimeCode: next.body.code }),
  });
  assert.equal(oldEmail.status, 401, "旧邮箱不再匹配");
  const newEmail = await api("/api/guest/login", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "new@example.com", oneTimeCode: next.body.code }),
  });
  assert.equal(newEmail.status, 200);
});

test("改邮箱的失败路径：格式 400 / 与同码其他人重复 409", async () => {
  await enableExternal();
  const invite = await createInvite();
  const first = await register(invite);
  await register(invite, { username: "李四", email: "ls@example.com" });
  const cookie = cookieOf(first);

  const bad = await api("/api/guest/me", { method: "PATCH", body: JSON.stringify({ email: "nope" }), ...withCookie(cookie) });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, "invalid_request");

  const clash = await api("/api/guest/me", { method: "PATCH", body: JSON.stringify({ email: "ls@example.com" }), ...withCookie(cookie) });
  assert.equal(clash.status, 409);
  assert.equal(clash.body.error.code, "user_exists");
});

// —— 验收 5：maxUses 用尽 ——

test("maxUses=1：第二次注册被拒（invite_invalid）", async () => {
  await enableExternal();
  const invite = await createInvite({ maxUses: 1 });
  assert.equal((await register(invite)).status, 200);
  const second = await register(invite, { username: "李四", email: "ls@example.com" });
  assert.equal(second.status, 401);
  assert.equal(second.body.error.code, "invite_invalid");
  const probe = await api(`/api/guest/invite/${invite.code}`);
  assert.equal(probe.body.reason, "exhausted");

  const list = await api("/api/guest/invites");
  assert.equal(list.body.items[0].uses, 1, "uses 只记成功注册");
});

// —— 验收 6：/scopes 只返回 allowed；越界校验 ——

test("scope 校验：feature 缺 taskId 400；越界 agent/project 400；/scopes 只含 allowed", async () => {
  await enableExternal();
  const missingTask = await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ ...SCOPE, featureId: "f-default" }] }),
  });
  assert.equal(missingTask.status, 400);
  assert.equal(missingTask.body.error.code, "invalid_request");

  const unknownAgent = await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: "nobody", projectId: "workspace" }] }),
  });
  assert.equal(unknownAgent.status, 400);

  const unknownProject = await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "not-a-project" }] }),
  });
  assert.equal(unknownProject.status, 400);
  assert.equal(unknownProject.body.error.code, "invalid_request");

  const broken = await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: "../outside", projectId: "workspace" }] }),
  });
  assert.equal(broken.status, 400, "路径穿越被拒");

  const invite = await createInvite();
  const registered = await register(invite);
  const scopes = await api("/api/guest/scopes", withCookie(cookieOf(registered)));
  assert.equal(scopes.status, 200);
  assert.equal(scopes.body.items.length, 1);
  assert.deepEqual(scopes.body.items[0], {
    agentId: AGENT, agentName: "Life Agent", projectId: "workspace", projectName: "workspace",
  });
});

// —— 验收 7：限流 ——

test("登录限流：同一用户错码 5 次后第 6 次 → 429 rate_limited（带 Retry-After）", async () => {
  await enableExternal();
  const invite = await createInvite();
  const user = (await register(invite)).body.user;
  await api(`/api/guest/users/${user.id}/login-code`, { method: "POST" });

  for (let i = 0; i < 5; i += 1) {
    const attempt = await api("/api/guest/login", {
      method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", oneTimeCode: "999999" }),
    });
    assert.equal(attempt.status, 401, `第 ${i + 1} 次错码应是 401，实际 ${attempt.status}：${JSON.stringify(attempt.body)}`);
  }
  const blocked = await api("/api/guest/login", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", oneTimeCode: "999999" }),
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, "rate_limited");
  assert.ok(Number(blocked.headers.get("retry-after")) > 0, "要告诉访客还要等多久");
});

test("注册限流：同一邀请码 + IP 第 11 次 → 429", async () => {
  await enableExternal();
  const invite = await createInvite();
  for (let i = 0; i < 10; i += 1) {
    const response = await register(invite, { username: `访客${i}`, email: `v${i}@example.com` });
    assert.equal(response.status, 200, `第 ${i + 1} 次注册：${JSON.stringify(response.body)}`);
  }
  const blocked = await register(invite, { username: "访客X", email: "vx@example.com" });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, "rate_limited");
});

test("登录码被打爆后：正确码也进不来（429）；主人发新码 → 立刻可用", async () => {
  await enableExternal();
  const invite = await createInvite();
  const user = (await register(invite)).body.user;
  const issued = await api(`/api/guest/users/${user.id}/login-code`, { method: "POST" });
  const wrong = issued.body.code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i += 1) {
    await api("/api/guest/login", {
      method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", oneTimeCode: wrong }),
    });
  }
  const withRight = await api("/api/guest/login", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", oneTimeCode: issued.body.code }),
  });
  assert.equal(withRight.status, 429, "同一张码被打爆后，正确码也被限流挡住（库里的 attempts 是同一道闸）");

  // 主人重新发一个码 → 立刻可用（新码 = 新密钥，旧的失败计数不连坐）
  const fresh = await api(`/api/guest/users/${user.id}/login-code`, { method: "POST" });
  const retry = await api("/api/guest/login", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com", oneTimeCode: fresh.body.code }),
  });
  assert.equal(retry.status, 200, `新码应立刻可用：${JSON.stringify(retry.body)}`);
});

// —— 验收 8：审计 ——

test("审计：有 user/invite/action，且不含邮箱、用户名、token、正文", async () => {
  await enableExternal();
  const invite = await createInvite();
  const registered = await register(invite);
  const userId = registered.body.user.id;
  await api(`/api/guest/users/${userId}/login-code`, { method: "POST" });
  await api(`/api/guest/users/${userId}/disable`, { method: "POST" });

  const audit = await api("/api/guest/audit");
  assert.equal(audit.status, 200);
  const actions = audit.body.items.map((item) => item.action);
  for (const expected of ["invite_created", "user_register", "login_code_issued", "user_disabled"]) {
    assert.ok(actions.includes(expected), `审计缺 ${expected}（有：${actions.join(",")}）`);
  }
  const registerRow = audit.body.items.find((item) => item.action === "user_register");
  assert.equal(registerRow.userId, userId);
  assert.equal(registerRow.inviteId, invite.id);

  const raw = JSON.stringify(audit.body.items);
  assert.equal(raw.includes("zs@example.com"), false, "审计不写邮箱");
  assert.equal(raw.includes("张三"), false, "审计不写用户名");
  assert.equal(raw.includes(invite.code), false, "审计不写邀请码明文");

  const filtered = await api(`/api/guest/audit?inviteId=${invite.id}&limit=2`);
  assert.equal(filtered.body.items.length, 2);
});

// —— 对外开关 ——

test("对外开关：非 boolean 400、未知 Agent 404、关闭后不能再建含它的邀请码", async () => {
  await enableExternal();
  const invite = await createInvite();

  const bad = await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: "yes" }) });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, "invalid_request");

  const missing = await api("/api/agents/nobody/external", { method: "PUT", body: JSON.stringify({ enabled: true }) });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "agent_not_found");

  assert.equal((await enableExternal(false)).status, 200);
  const refused = await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, "agent_not_external");
  const patch = await api(`/api/guest/invites/${invite.id}`, { method: "PATCH", body: JSON.stringify({ allowed: [SCOPE] }) });
  assert.equal(patch.status, 400, "改范围同样要求 Agent 已开放");
});

// —— 隔离：两个临时家庭目录互不串库 ——

test("换一个家目录 = 另一套库（邀请码不串）", async () => {
  await enableExternal();
  const invite = await createInvite();
  await close();

  home = await mkdtemp(join(tmpdir(), "lifeos-guest-api-b-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  const other = await api("/api/guest/invites");
  assert.equal(other.body.items.length, 0, "另一个家目录看不到刚才那个码");
  const probe = await api(`/api/guest/invite/${invite.code}`);
  assert.equal(probe.body.valid, false);
});

// —— 主人段全量用户列表（`GET /api/guest/users`）——
//
// 这条接口是补的：前端设置页 `Promise.all([listInvites(), listUsers()])` 里第二个请求打的就是它，
// 之前后端没实现 → 命中 SPA 回退 → 200 + HTML → `response.json()` 抛错 → 整页「连不上服务器」。

test("GET /api/guest/users 无参数返回全部用户（按 createdAt 倒序，字段只有公开项）", async () => {
  await enableExternal();
  const invite1 = await createInvite();
  const invite2 = await createInvite({ note: "第二个码" });
  const first = await register(invite1, { username: "甲", email: "a@example.com" });
  const second = await register(invite1, { username: "乙", email: "b@example.com" });
  const third = await register(invite2, { username: "丙", email: "c@example.com" });

  const response = await api("/api/guest/users");
  assert.equal(response.status, 200);
  const items = response.body.items;
  assert.equal(items.length, 3);
  // 倒序：最后建的在前
  assert.deepEqual(items.map((item) => item.username), ["丙", "乙", "甲"]);

  const row = items.find((item) => item.username === "甲");
  assert.equal(row.id, first.body.user.id);
  assert.equal(row.inviteId, invite1.id, "带 inviteId（主人要知道这人从哪个码来）");
  // 0076：每行补 scopes/role/rooms（两个 PATCH 的读面）——字段集合随之扩展（向后兼容：只加字段）。
  assert.deepEqual(Object.keys(row).sort(),
    ["createdAt", "disabledAt", "email", "id", "inviteId", "lastSeenAt", "role", "rooms", "scopes", "status", "username"],
    "只回公开字段（不含 token / 登录码）");
  const raw = JSON.stringify(response.body);
  assert.equal(raw.includes(invite1.code), false, "不回邀请码明文");
  assert.equal(raw.includes("token"), false);
  assert.ok(items.some((item) => item.id === third.body.user.id && item.inviteId === invite2.id));
  assert.ok(items.some((item) => item.id === second.body.user.id));
});

test("GET /api/guest/users?invite= 只返回该码下的用户", async () => {
  await enableExternal();
  const invite1 = await createInvite();
  const invite2 = await createInvite();
  await register(invite1, { username: "甲", email: "a@example.com" });
  await register(invite1, { username: "乙", email: "b@example.com" });
  await register(invite2, { username: "丙", email: "c@example.com" });

  const filtered = await api(`/api/guest/users?invite=${invite1.id}`);
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body.items.map((item) => item.username).sort(), ["乙", "甲"]);
  assert.ok(filtered.body.items.every((item) => item.inviteId === invite1.id));
});

test("GET /api/guest/users?invite=未知码 → 空数组（不是 404）", async () => {
  await enableExternal();
  const invite = await createInvite();
  await register(invite);
  const unknown = await api("/api/guest/users?invite=gi-nope");
  assert.equal(unknown.status, 200, "它是一次列表过滤，不是资源定位");
  assert.deepEqual(unknown.body.items, []);
  // 空字符串等价于"不过滤"（前端可能传空）
  const blank = await api("/api/guest/users?invite=");
  assert.equal(blank.body.items.length, 1);
});

// ── 0071：POST /api/guest/users（owner 直接加访客）+ 邀请码 name ──────────────

const ownerToken = async () => {
  const { ensureOwnerUser, issueUserSession } = await import("../src/identity.ts");
  return issueUserSession(ensureOwnerUser().id).token;
};

test("0071-A1：owner 直接建用户 → 201 {user}（active、无 token/hash），并落 user_created 审计", async () => {
  await enableExternal();
  const invite = await createInvite();
  const token = await ownerToken();
  const created = await api("/api/guest/users", {
    method: "POST",
    headers: { cookie: `lifeos_session=${token}` },
    body: JSON.stringify({ inviteId: invite.id, username: "王五", email: "ww@example.com" }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.user.username, "王五");
  assert.equal(created.body.user.status, "active", "主人亲手建 = 直接 active");
  for (const key of ["token", "tokenHash", "hash", "password"]) {
    assert.equal(created.body.user[key], undefined, `响应不得含 ${key}`);
  }
  const { openGuestDb } = await import("../src/guest/db.ts");
  const row = openGuestDb().prepare("SELECT action FROM guest_audit WHERE action = 'user_created'").get();
  assert.ok(row !== undefined, "user_created 必须留痕");
});

test("0071-A1：访客 Bearer 调 POST /api/guest/users → 403（guest-scoped 前缀不判主人）", async () => {
  await enableExternal();
  const invite = await createInvite();
  const registered = await register(invite);
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  const denied = await api("/api/guest/users", {
    method: "POST",
    headers: { authorization: `Bearer ${registered.body.token}` },
    body: JSON.stringify({ inviteId: invite.id, username: "路人", email: "passer@example.com" }),
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.error.code, "forbidden");
});

test("0071-A1/A2：缺 inviteId 400 / 码不存在 404 / 撤销·过期·用尽 409（不是注册的 401/403）", async () => {
  await enableExternal();
  const token = await ownerToken();
  const ownerCall = (body) => api("/api/guest/users", {
    method: "POST", headers: { cookie: `lifeos_session=${token}` }, body: JSON.stringify(body),
  });

  const missing = await ownerCall({ username: "甲", email: "a@example.com" });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, "invalid_request");

  const unknown = await ownerCall({ inviteId: "gi-nope", username: "甲", email: "a@example.com" });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, "invite_not_found");

  // 撤销
  const revoked = await createInvite();
  await api(`/api/guest/invites/${revoked.id}`, { method: "DELETE" });
  const revokedCall = await ownerCall({ inviteId: revoked.id, username: "甲", email: "a@example.com" });
  assert.equal(revokedCall.status, 409);
  assert.equal(revokedCall.body.error.code, "invite_invalid");

  // 过期
  const expired = await createInvite({ expiresAt: new Date(Date.now() - 60_000).toISOString() });
  const expiredCall = await ownerCall({ inviteId: expired.id, username: "乙", email: "b@example.com" });
  assert.equal(expiredCall.status, 409);
  assert.equal(expiredCall.body.error.code, "invite_invalid");

  // 用尽：maxUses=1，先建一个，再建第二个 → 409
  const oneShot = await createInvite({ maxUses: 1 });
  const first = await ownerCall({ inviteId: oneShot.id, username: "丙", email: "c@example.com" });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await ownerCall({ inviteId: oneShot.id, username: "丁", email: "d@example.com" });
  assert.equal(second.status, 409, "名额用尽必须 409（registerGuestUser 的 401 在路由层映射）");
  assert.equal(second.body.error.code, "invite_invalid");
});

test("0071-A2：requireApproval 码 —— owner 建 → active；同码 /register 仍 pending（只改了 owner 入口）", async () => {
  await enableExternal();
  const approval = await createInvite({ requireApproval: true });
  const token = await ownerToken();
  const byOwner = await api("/api/guest/users", {
    method: "POST", headers: { cookie: `lifeos_session=${token}` },
    body: JSON.stringify({ inviteId: approval.id, username: "已批", email: "ok@example.com" }),
  });
  assert.equal(byOwner.status, 201, JSON.stringify(byOwner.body));
  assert.equal(byOwner.body.user.status, "active", "主人的动作本身就是批准");

  const byRegister = await register(approval, { username: "待批", email: "wait@example.com" });
  assert.equal(byRegister.status, 200, JSON.stringify(byRegister.body));
  assert.equal(byRegister.body.user.status, "pending", "自助注册仍走审批（行为不变）");
});

test("0071-A3：邀请码 name —— 创建/改/清空；publicInvite 带 name；note 不被顺手改", async () => {
  await enableExternal();
  const created = await createInvite({ name: "产品组" });
  assert.equal(created.name, "产品组");

  const patched = await api(`/api/guest/invites/${created.id}`, {
    method: "PATCH", body: JSON.stringify({ name: "设计组" }),
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.name, "设计组");
  assert.equal(patched.body.note, "给张三", "name 的改动不许顺手改 note");

  const listed = await api("/api/guest/invites");
  assert.equal(listed.body.items.find((item) => item.id === created.id)?.name, "设计组", "列表同源");

  const cleared = await api(`/api/guest/invites/${created.id}`, {
    method: "PATCH", body: JSON.stringify({ name: null }),
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.name, undefined, "name:null = 清除（读侧不返回该键）");
  assert.equal(cleared.body.note, "给张三", "清除 name 后 note 还在（显示回退到 note）");

  // publicInvite（访客可见面）也带 name
  const named = await createInvite({ name: "外部组" });
  const check = await api(`/api/guest/invite/${encodeURIComponent(named.code)}`);
  assert.equal(check.status, 200, JSON.stringify(check.body));
  assert.equal(check.body.name, "外部组", "publicInvite 带 name（只用于显示）");
});

// ── 0073：B1 读点统一（含 feature/task 落 grant）/ B2 角色下沉 / B3 用户级 PATCH ──

const ownerApi = (token) => async (path, init = {}) => api(path, {
  ...init,
  headers: { "content-type": "application/json", cookie: `lifeos_session=${token}`, ...(init.headers ?? {}) },
});

async function makeRoomFor(title) {
  const created = await api("/api/rooms", {
    method: "POST",
    body: JSON.stringify({ title, agentIds: [AGENT], projectId: "workspace" }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.room;
}

test("0073-A2：feature/task 落 grant → scopes == grants 精确一致；改码不影响已注册用户", async () => {
  await enableExternal();
  // validateScopes 会真校验 feature/task 存在：先让默认 task 落盘（agent 自己建一条会话即会建 0001-default）。
  const { createSession } = await import("../src/agent-host.ts");
  await createSession(AGENT, process.cwd(), "workspace");
  const invite = await createInvite({
    allowed: [
      { agentId: AGENT, projectId: "workspace" },
      { agentId: AGENT, projectId: "workspace", featureId: "f-default", taskId: "0001" },
    ],
  });
  const reg = await register(invite, { username: "细粒度", email: "fine@example.com" });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const userId = reg.body.user.id;

  const { grantsOf } = await import("../src/grants.ts");
  const kinds = grantsOf("user", userId).map((grant) => grant.resourceType).sort();
  for (const kind of ["agent", "project", "feature", "task"]) {
    assert.ok(kinds.includes(kind), `注册要落 ${kind} 行（B1'：grants 承载 feature/task）`);
  }

  const scopesList = await api("/api/guest/scopes", withCookie(cookieOf(reg)));
  assert.ok(scopesList.body.items.some((item) => item.taskId === "0001" && item.featureId === "f-default"),
    `细化行要在列表里：${JSON.stringify(scopesList.body.items)}`);

  const patched = await api(`/api/guest/invites/${invite.id}`, {
    method: "PATCH", body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }] }),
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const after = await api("/api/guest/scopes", withCookie(cookieOf(reg)));
  assert.ok(after.body.items.some((item) => item.taskId === "0001"),
    "改码后已注册用户仍保留 feature/task 授权（读 grants，不读码）");
});

test("0073-A3：角色下沉——同码两用户不同角色；改码不改已有用户角色", async () => {
  await enableExternal();
  const invite = await createInvite({ role: "viewer" });
  const regA = await register(invite, { username: "甲-viewer", email: "a@example.com" });
  const regB = await register(invite, { username: "乙-viewer", email: "b@example.com" });
  const token = await ownerToken();
  const ownerCall = ownerApi(token);

  const patched = await ownerCall(`/api/guest/users/${regB.body.user.id}/scopes`, {
    method: "PATCH",
    body: JSON.stringify({ scopes: [SCOPE], role: "editor" }),
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.role, "editor");

  const capA = await api("/api/me", withCookie(cookieOf(regA)));
  const capB = await api("/api/me", withCookie(cookieOf(regB)));
  assert.equal(capA.body.capabilities.canWrite, false, "A 仍是 viewer");
  assert.equal(capB.body.capabilities.canWrite, true, "B 已是 editor（user grants 推导）");

  await api(`/api/guest/invites/${invite.id}`, { method: "PATCH", body: JSON.stringify({ role: "editor" }) });
  const capA2 = await api("/api/me", withCookie(cookieOf(regA)));
  assert.equal(capA2.body.capabilities.canWrite, false, "改码不影响已注册用户（角色下沉）");
});

test("0073-A3：batch 双 guest——码角色与 grants 角色分叉时取 grants 最弱（越权用例）", async () => {
  await enableExternal();
  const invEditor = await createInvite({ role: "editor" });
  const invViewer = await createInvite({ role: "viewer" });
  const ed = await register(invEditor, { username: "编辑者", email: "editor@example.com" });
  const vw = await register(invViewer, { username: "只读者", email: "viewer@example.com" });
  assert.equal(ed.status, 200, JSON.stringify(ed.body));
  assert.equal(vw.status, 200, JSON.stringify(vw.body));
  const editorCodeUserId = ed.body.user.id;   // editor 码的用户
  const viewerCodeUserId = vw.body.user.id;   // viewer 码的用户

  /*
   * 分叉构造（活性②）：**码的角色**与**用户 grants 的角色**必须不同，且不同决定结果——
   * - 用户 A（editor 码）：PATCH 降到 **viewer**（码还是 editor）→ 按码=editor(3)、按 grants=viewer(1)；
   * - 用户 B（viewer 码）：PATCH 升到 **editor**（码还是 viewer）→ 按码=viewer(1)、按 grants=editor(3)。
   * batch origins A 在前：
   * - 按 grants 最弱 → A（正确；A 才是真实最弱）；
   * - 按码最弱（改坏的实现）→ B = 把真实 editor 当发起者 = **越权**。
   */
  const token = await ownerToken();
  const downgradeA = await ownerApi(token)(`/api/guest/users/${editorCodeUserId}/scopes`, {
    method: "PATCH", body: JSON.stringify({ scopes: [SCOPE], role: "viewer" }),
  });
  assert.equal(downgradeA.status, 200, JSON.stringify(downgradeA.body));
  const upgradeB = await ownerApi(token)(`/api/guest/users/${viewerCodeUserId}/scopes`, {
    method: "PATCH", body: JSON.stringify({ scopes: [SCOPE], role: "editor" }),
  });
  assert.equal(upgradeB.status, 200, JSON.stringify(upgradeB.body));

  const { grantsOf } = await import("../src/grants.ts");
  const roleOfUser = (userId) =>
    grantsOf("user", userId).filter((g) => g.resourceType === "agent").map((g) => g.role).join(",");
  assert.equal(roleOfUser(editorCodeUserId), "viewer", "前提：A 的 grants=viewer（码仍 editor）");
  assert.equal(roleOfUser(viewerCodeUserId), "editor", "前提：B 的 grants=editor（码仍 viewer）");

  const { reduceTurnOrigin } = await import("../src/turn-actor.ts");
  const actor = reduceTurnOrigin({
    kind: "batch",
    origins: [
      { kind: "guest", userId: editorCodeUserId, inviteId: invEditor.id },
      { kind: "guest", userId: viewerCodeUserId, inviteId: invViewer.id },
    ],
  });
  assert.equal(actor.kind, "guest");
  assert.equal(actor.userId, editorCodeUserId,
    "batch 必须按 grants 取最弱（A=viewer），不能按码把 B（真实 editor）当最弱");
});

test("0073-A4：PATCH rooms 全量替换；访客 403；重复 PATCH 不产生重复行", async () => {
  await enableExternal();
  const invite = await createInvite();
  const reg = await register(invite, { username: "房间替换", email: "rooms@example.com" });
  const userId = reg.body.user.id;
  const token = await ownerToken();
  const ownerCall = ownerApi(token);

  const room1 = await makeRoomFor("0073 房一");
  const room2 = await makeRoomFor("0073 房二");
  const patch = (rooms) => ownerCall(`/api/guest/users/${userId}/rooms`, { method: "PATCH", body: JSON.stringify({ rooms }) });

  const first = await patch([room1.id, room2.id]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await patch([room1.id]);
  assert.equal(second.status, 200);
  const { openGuestDb } = await import("../src/guest/db.ts");
  const rows = openGuestDb().prepare(
    "SELECT room_id FROM room_members WHERE principal_type='user' AND principal_id=?",
  ).all(userId);
  assert.deepEqual(rows.map((row) => row.room_id).sort(), [room1.id].sort(), "全量替换：只留在想要的房");
  await patch([room1.id]);
  const count = openGuestDb().prepare(
    "SELECT COUNT(*) AS n FROM room_members WHERE principal_type='user' AND principal_id=?",
  ).get(userId);
  assert.equal(count.n, 1, "重复 PATCH 不产生重复行");

  const denied = await api(`/api/guest/users/${userId}/rooms`, {
    method: "PATCH", headers: { authorization: `Bearer ${reg.body.token ?? ""}` },
    body: JSON.stringify({ rooms: [] }),
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
});

test("0073-A4：PATCH scopes 收回全部 → GET /scopes 空、开会话被 scope 拒（非 404）；session/tool grant 保留", async () => {
  await enableExternal();
  const invite = await createInvite();
  const reg = await register(invite, { username: "收回全部", email: "revoke-all@example.com" });
  const userId = reg.body.user.id;
  const cookie = cookieOf(reg);
  const token = await ownerToken();
  const ownerCall = ownerApi(token);

  const session = await api("/api/guest/sessions", {
    method: "POST", headers: { cookie }, body: JSON.stringify({ agentId: AGENT, projectId: "workspace" }),
  });
  assert.equal(session.status, 201, JSON.stringify(session.body));
  const sessionId = session.body.sessionId;

  const cleared = await ownerCall(`/api/guest/users/${userId}/scopes`, {
    method: "PATCH", body: JSON.stringify({ scopes: [] }),
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));

  const scopes = await api("/api/guest/scopes", withCookie(cookie));
  assert.deepEqual(scopes.body.items, [], "收回后 GET /scopes 为空");

  const attempt = await api("/api/guest/sessions", {
    method: "POST", headers: { cookie }, body: JSON.stringify({ agentId: AGENT, projectId: "workspace" }),
  });
  assert.equal(attempt.status, 403, `开不了任何会话：${JSON.stringify(attempt.body)}`);
  assert.equal(attempt.body.error.code, "scope_forbidden", "是 scope 拒绝，不是 404");

  // 替换只删 agent/project/feature/task 行：非这四类的 grants 行不被误删——用 tool 行验证
  const { openGuestDb } = await import("../src/guest/db.ts");
  openGuestDb().prepare(
    "INSERT INTO grants(id, resource_type, resource_id, principal_type, principal_id, role, expires_at, created_at)"
    + " VALUES(?,?,?,?,?,?,NULL,?)",
  ).run(`g-${randomUUID()}`, "tool", "read", "user", userId, "viewer", new Date().toISOString());
  await ownerCall(`/api/guest/users/${userId}/scopes`, {
    method: "PATCH", body: JSON.stringify({ scopes: [{ agentId: AGENT, projectId: "workspace" }] }),
  });
  const toolRow = openGuestDb().prepare(
    "SELECT 1 FROM grants WHERE resource_type='tool' AND principal_id=?",
  ).get(userId);
  assert.ok(toolRow !== undefined, "tool 行不被 scopes 替换误删（保留非四类行）");
  const detail = await api(`/api/guest/sessions/${sessionId}`, withCookie(cookie));
  assert.equal(detail.status, 200, "已建会话的详情仍可读（归属不受 scopes 影响）");
});

test("0073-A5 活性③：PATCH scopes 必须在同事务里（机制活性；行为半份因 validate 全前置不可达，诚实写明）", async () => {
  // 结构活性：tx 是"不留半份"的机制本体。当前实现里 validateScopes 全部前置，
  // 事务内不会失败 → "行为半份"构造不出来（不是没测，是那条路径不存在——写明而不是假装测过）。
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(join(process.cwd(), "src", "guest", "routes.ts"), "utf8");
  const startIdx = text.indexOf(PATCH_SCOPES_MARKER);
  assert.ok(startIdx !== -1, "PATCH scopes 处理器存在");
  const endIdx = text.indexOf(PATCH_ROOMS_MARKER, startIdx);
  const block = text.slice(startIdx, endIdx === -1 ? undefined : endIdx);
  assert.ok(block.includes("tx(db, () => {"), "PATCH scopes 必须包在 tx(db, () => { … }) 里（同事务）");
  assert.ok(
    block.includes("resource_type IN ('agent','project','feature','task')"),
    "删除范围必须是四类（保留 session/tool）",
  );
});

test("0073-A5 行为对照：validateScopes 失败 → 400 且旧 grants 完整 + 审计无行（事务未被触达）", async () => {
  await enableExternal();
  const invite = await createInvite();
  const reg = await register(invite, { username: "事务校验", email: "tx@example.com" });
  const userId = reg.body.user.id;
  const token = await ownerToken();
  const { grantsOf } = await import("../src/grants.ts");
  const before = grantsOf("user", userId)
    .map((grant) => grant.resourceType + ":" + grant.resourceId).sort();

  const bad = await ownerApi(token)(`/api/guest/users/${userId}/scopes`, {
    method: "PATCH",
    body: JSON.stringify({ scopes: [{ agentId: AGENT, projectId: "workspace" }, { agentId: "nope", projectId: "x" }] }),
  });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));

  const after = grantsOf("user", userId)
    .map((grant) => grant.resourceType + ":" + grant.resourceId).sort();
  assert.deepEqual(after, before, "失败后旧 grants 完整保留（同事务回滚）");
  const { openGuestDb } = await import("../src/guest/db.ts");
  const auditRow = openGuestDb().prepare(
    "SELECT 1 FROM guest_audit WHERE action='user_scopes_updated' AND user_id=?",
  ).get(userId);
  assert.equal(auditRow, undefined, "失败不留审计行");
});

test("0073-A1 结构断言：src/guest/ 下 describeScopes / isScopeAllowed 的实参都来自 userScopesOf", async () => {
  const { readFile } = await import("node:fs/promises");
  const files = ["src/guest/routes.ts", "src/guest/sessions.ts", "src/guest/scope.ts"];
  for (const file of files) {
    const text = await readFile(join(process.cwd(), file), "utf8");
    // scope.ts 是**定义处**（形参），只在 routes/sessions 两个调用方文件上断言
    if (file.endsWith("scope.ts")) continue;
    for (const match of text.matchAll(/describeScopes\(([^)]{0,80})\)/g)) {
      assert.match(match[1], /userScopesOf/, `${file}: describeScopes 的实参必须来自 userScopesOf（读到 ${match[1]}）`);
    }
    for (const match of text.matchAll(/isScopeAllowed\(\s*([^,]{1,80}),/g)) {
      assert.match(match[1], /userScopesOf/, `${file}: isScopeAllowed 的 allowed 实参必须来自 userScopesOf（读到 ${match[1]}）`);
    }
  }
  // 且 guest/ 下不再有 invite.allowed 直接喂这两个函数（历史写法清理确认）
  for (const file of files) {
    const text = await readFile(join(process.cwd(), file), "utf8");
    assert.ok(!/(describeScopes|isScopeAllowed)\([^)]*\.invite\.allowed/.test(text.replace(/\/\/[^\n]*/g, "")),
      `${file}: 不得再用 invite.allowed 直接喂 describeScopes/isScopeAllowed`);
  }
});

// 0072 的 MARKER 常量供结构断言用（与实现同源，改名即红）。
const PATCH_SCOPES_MARKER = 'app.patch("/api/guest/users/:id/scopes"';
const PATCH_ROOMS_MARKER = 'app.patch("/api/guest/users/:id/rooms"';

// ── 0076：GET /api/guest/users 每行补 scopes/role/rooms（两个 PATCH 的读面）──

test("0076-A1：两用户各自的 scopes/role/rooms 互不污染（同响应内多用户）", async () => {
  await enableExternal();
  const invA = await createInvite({ role: "runner" });
  const invB = await createInvite({ role: "viewer" });
  const regA = await register(invA, { username: "甲-runner", email: "a-runner@example.com" });
  const regB = await register(invB, { username: "乙-viewer", email: "b-viewer@example.com" });
  const token = await ownerToken();
  const ownerCall = ownerApi(token);

  // B 加 feature 细化（A 没有）
  const patched = await ownerCall(`/api/guest/users/${regB.body.user.id}/scopes`, {
    method: "PATCH",
    body: JSON.stringify({
      scopes: [{ agentId: AGENT, projectId: "workspace", featureId: "f-default", taskId: "0001" }],
      role: "viewer",
    }),
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));

  const list = await ownerCall("/api/guest/users");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const rowA = list.body.items.find((item) => item.id === regA.body.user.id);
  const rowB = list.body.items.find((item) => item.id === regB.body.user.id);
  assert.ok(rowA !== undefined && rowB !== undefined, "两行都要在");

  // A：agent+project，role runner，无细化行
  assert.equal(rowA.role, "runner", "A 的 role 来自自己的 grants");
  assert.equal(rowA.scopes.length, 1, "A 只有一条 scope");
  assert.equal(rowA.scopes[0].featureId, undefined, "A 的 scope 没有细化（不被 B 污染）");
  assert.deepEqual(rowA.rooms, [], "A 不在任何房间");

  // B：细化行（feature/task）+ role viewer
  assert.equal(rowB.role, "viewer", "B 的 role 不被 A 污染");
  const detailed = rowB.scopes.find((scope) => scope.featureId === "f-default" && scope.taskId === "0001");
  assert.ok(detailed !== undefined, `B 的 scope 要有细化行：${JSON.stringify(rowB.scopes)}`);
  assert.equal(rowB.rooms.length, 0, "B 也不在房间");
});

test("0076-A2：rooms 跟随成员关系（加入含它 / 退出不含）", async () => {
  await enableExternal();
  const invite = await createInvite();
  const reg = await register(invite, { username: "房间成员", email: "rooms-user@example.com" });
  const userId = reg.body.user.id;
  const token = await ownerToken();
  const ownerCall = ownerApi(token);
  const room = await makeRoomFor("0076 房间");

  const patched = await ownerCall(`/api/guest/users/${userId}/rooms`, {
    method: "PATCH", body: JSON.stringify({ rooms: [room.id] }),
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const afterJoin = await ownerCall("/api/guest/users");
  assert.deepEqual(afterJoin.body.items.find((item) => item.id === userId)?.rooms, [room.id], "加入后 rooms 含它");

  const left = await ownerCall(`/api/guest/users/${userId}/rooms`, {
    method: "PATCH", body: JSON.stringify({ rooms: [] }),
  });
  assert.equal(left.status, 200);
  const afterLeave = await ownerCall("/api/guest/users");
  assert.deepEqual(afterLeave.body.items.find((item) => item.id === userId)?.rooms, [], "退出后 rooms 不含它");
});

test("0076-A3（存在理由）：PATCH scopes 之后立刻 GET 能读到新值（写读闭环）", async () => {
  await enableExternal();
  const invite = await createInvite({ role: "viewer" });
  const reg = await register(invite, { username: "闭环用户", email: "loop@example.com" });
  const userId = reg.body.user.id;
  const token = await ownerToken();
  const ownerCall = ownerApi(token);

  const patched = await ownerCall(`/api/guest/users/${userId}/scopes`, {
    method: "PATCH",
    body: JSON.stringify({ scopes: [SCOPE], role: "editor" }),
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));

  const list = await ownerCall("/api/guest/users");
  const row = list.body.items.find((item) => item.id === userId);
  assert.equal(row.role, "editor", "PATCH 后立刻 GET：role 是新值（若按邀请码算会红）");
  assert.deepEqual(row.scopes, [{ agentId: AGENT, projectId: "workspace" }], "PATCH 后立刻 GET：scopes 是新值");
});

test("0076-A4：?invite= 过滤后的行同样带三字段", async () => {
  await enableExternal();
  const invite = await createInvite();
  const reg = await register(invite, { username: "过滤用户", email: "filter@example.com" });
  const userId = reg.body.user.id;
  const token = await ownerToken();
  const ownerCall = ownerApi(token);
  await ownerCall(`/api/guest/users/${userId}/scopes`, {
    method: "PATCH", body: JSON.stringify({ scopes: [SCOPE], role: "runner" }),
  });
  const room = await makeRoomFor("0076 过滤房");
  await ownerCall(`/api/guest/users/${userId}/rooms`, { method: "PATCH", body: JSON.stringify({ rooms: [room.id] }) });

  const filtered = await ownerCall(`/api/guest/users?invite=${encodeURIComponent(invite.id)}`);
  assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
  const row = filtered.body.items.find((item) => item.id === userId);
  assert.ok(row !== undefined, "过滤后行在");
  assert.deepEqual(row.scopes, [{ agentId: AGENT, projectId: "workspace" }]);
  assert.equal(row.role, "runner");
  assert.deepEqual(row.rooms, [room.id]);
});

test("0076-A5 活性：role 改回按邀请码算（inviteRoleOf）→ A3 红", async () => {
  // 结构断言（活性②的等价形态，C498 纪律：能分叉才叫测到——A3 用例本身已构造
  // “码 role=viewer、用户 grants role=editor”的分叉，改回按码必红；这里同时锁“必须调 userRoleOf”）。
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(join(process.cwd(), "src", "guest", "routes.ts"), "utf8");
  const idx = text.indexOf('app.get("/api/guest/users"');
  const block = text.slice(idx, text.indexOf("app.post(\"/api/guest/users/:id/disable\"", idx));
  assert.match(block, /userRoleOf\(/, "GET users 的 role 必须来自 userRoleOf（不按邀请码算）");
  assert.match(block, /userScopesOf\(/, "GET users 的 scopes 必须来自 userScopesOf");
  assert.doesNotMatch(block, /inviteRoleOf/, "不得回退到按邀请码算");
});
