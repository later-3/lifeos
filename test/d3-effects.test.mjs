// D3 生效性与审计：禁用即时、撤销语义、消息限流、审计分页/过滤。
// 真 HTTP + 临时 HOME；夹具照抄真响应（C4/C6）。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { getSession } from "../src/agent-host.ts";
import { resetRateLimits } from "../src/guest/rate-limit.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-d3-"));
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
    ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};
const cookieOf = (response) => (response.headers.get("set-cookie") ?? "").split(";")[0];

async function setup(autoReply = false) {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [SCOPE], autoReply }),
  })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: cookieOf(reg) } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { invite, user: reg.body.user, cookie: cookieOf(reg), sessionId: created.body.sessionId };
}

// ─────────────────────────────────────────────────────────────
// 1 禁用即时
// ─────────────────────────────────────────────────────────────

test("禁用用户 → 旧 cookie 立刻 403；guest_tokens 被吊销（同一事务）；恢复后要重新登录", async () => {
  const { user, cookie } = await setup();
  assert.equal((await api("/api/guest/me", { headers: { cookie } })).status, 200);

  const disabled = await api(`/api/guest/users/${user.id}/disable`, { method: "POST" });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.status, "disabled");

  // 旧 cookie 立刻不可用（用户状态闸门 + token 已吊销，两道都指向 403/401）
  const after = await api("/api/guest/me", { headers: { cookie } });
  assert.ok([401, 403].includes(after.status), `禁用后旧 cookie 应 401/403，实际 ${after.status}`);
  assert.equal(after.body.error.code, "user_disabled", "语义上要说清是「被禁用」而不是「登录过期」");

  // 库里：该用户所有 guest token 都已吊销（审计与排查要看这个事实）
  const rows = openGuestDb().prepare("SELECT token_hash, revoked_at FROM guest_tokens WHERE user_id = ?").all(user.id);
  assert.ok(rows.length > 0);
  assert.ok(rows.every((row) => row.revoked_at !== null), "禁用必须吊销全部 token");

  // 恢复：状态回 active，但 token 不复活（禁用 = 作废凭据）
  const enabled = await api(`/api/guest/users/${user.id}/enable`, { method: "POST" });
  assert.equal(enabled.status, 200);
  const stillDead = await api("/api/guest/me", { headers: { cookie } });
  assert.equal(stillDead.status, 401, "恢复后旧 token 仍是无效的（要主人生成新登录码）");
});

// ─────────────────────────────────────────────────────────────
// 2 撤销语义：只停新注册，已登录用户继续可用
// ─────────────────────────────────────────────────────────────

test("撤销邀请码：新注册 401；已登录用户仍可用（语义「只停新注册」）", async () => {
  const { invite, cookie, sessionId } = await setup();

  const revoked = await api(`/api/guest/invites/${invite.id}/revoke`, { method: "POST" });
  assert.equal(revoked.status, 200);
  assert.equal(typeof revoked.body.revokedAt, "string");

  const fresh = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "乙", email: "b@example.com" }),
  });
  assert.equal(fresh.status, 401);
  assert.equal(fresh.body.error.code, "invite_invalid");

  // 已登录用户不受影响：/me、/scopes、自己会话都还能用
  assert.equal((await api("/api/guest/me", { headers: { cookie } })).status, 200);
  assert.equal((await api("/api/guest/scopes", { headers: { cookie } })).status, 200);
  assert.equal((await api(`/api/guest/sessions/${sessionId}`, { headers: { cookie } })).status, 200);
});

// ─────────────────────────────────────────────────────────────
// 3 消息限流（真 HTTP）
// ─────────────────────────────────────────────────────────────

test("消息限流：第 21 条 429 + Retry-After（按 guest user 计）", async () => {
  const { cookie, sessionId } = await setup(true);
  const state = await getSession(AGENT, sessionId);
  assert.ok(state !== undefined);
  state.session.prompt = async (text) => {
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    state.session.sessionManager.appendMessage({
      role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: Date.now(), stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
      api: "stub", provider: "stub", model: "stub",
    });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });

  const send = async (text) => {
    for (let i = 0; i < 200; i += 1) {
      const result = await api(`/api/guest/sessions/${sessionId}/messages`, {
        method: "POST", body: JSON.stringify({ text }), headers: { cookie },
      });
      if (result.status !== 409) return result;   // 409 = 上一轮还没释放占位，重试（不消耗额度）
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("一直 409");
  };

  for (let i = 0; i < 20; i += 1) {
    const result = await send(`第${i}条`);
    assert.equal(result.status, 202, `第 ${i + 1} 条应 202，实际 ${result.status}`);
  }
  const blocked = await send("第21条");
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, "rate_limited");
  const retryAfter = Number(blocked.headers.get("retry-after"));
  assert.ok(Number.isFinite(retryAfter) && retryAfter > 0, `Retry-After 应是正数秒，实际 ${blocked.headers.get("retry-after")}`);
});

// ─────────────────────────────────────────────────────────────
// 4 审计：limit / offset / invite 过滤 + total
// ─────────────────────────────────────────────────────────────

test("审计接口：{items,total} + limit/offset 分页 + ?invite= 过滤 + 三类记录可查", async () => {
  const { invite, user, cookie, sessionId } = await setup(false);
  // 制造三类记录：reply_approved、user_disabled、invite_revoked
  const state = await getSession(AGENT, sessionId);
  state.session.prompt = async (text) => {
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    state.session.sessionManager.appendMessage({
      role: "assistant", content: [{ type: "text", text: "待批" }], timestamp: Date.now(), stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
      api: "stub", provider: "stub", model: "stub",
    });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
  await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "问题" }), headers: { cookie },
  });
  const pendingRow = await (async () => {
    for (let i = 0; i < 200; i += 1) {
      const row = openGuestDb().prepare("SELECT * FROM guest_replies WHERE session_id = ? AND state = 'pending'").get(sessionId);
      if (row !== undefined) return row;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return undefined;
  })();
  assert.ok(pendingRow !== undefined);
  assert.equal((await api(`/api/guest/replies/${pendingRow.id}/approve`, { method: "POST" })).status, 200);
  assert.equal((await api(`/api/guest/users/${user.id}/disable`, { method: "POST" })).status, 200);
  assert.equal((await api(`/api/guest/invites/${invite.id}/revoke`, { method: "POST" })).status, 200);

  const all = await api("/api/guest/audit?limit=200");
  assert.equal(all.status, 200);
  assert.deepEqual(Object.keys(all.body).sort(), ["items", "total"], "形状：{items,total}");
  const actions = all.body.items.map((item) => item.action);
  for (const expected of ["reply_approved", "user_disabled", "invite_revoked"]) {
    assert.ok(actions.includes(expected), `审计缺 ${expected}（有：${actions.join(",")}）`);
  }
  // 六列形状
  // B1 起多了 `detail` 与 `agentId`（变更摘要 / 资源列）；仍是固定六列 + 两列
  assert.deepEqual(Object.keys(all.body.items[0]).sort(),
    ["action", "agentId", "createdAt", "detail", "id", "inviteId", "sessionId", "userId"]);
  assert.equal(all.body.total, all.body.items.length, "limit 足够时 total = items.length");

  // 分页：limit=2 时只回 2 条，total 仍是全量
  const page = await api("/api/guest/audit?limit=2&offset=0");
  assert.equal(page.body.items.length, 2);
  assert.equal(page.body.total, all.body.total);
  const page2 = await api("/api/guest/audit?limit=2&offset=2");
  assert.notDeepEqual(page2.body.items.map((item) => item.id), page.body.items.map((item) => item.id), "offset 要换页");

  // 过滤：?invite=（与 ?inviteId= 同义）只回这个码的记录
  const byInvite = await api(`/api/guest/audit?invite=${invite.id}&limit=200`);
  assert.ok(byInvite.body.items.length > 0);
  assert.ok(byInvite.body.items.every((item) => item.inviteId === invite.id));
  const byInviteLegacy = await api(`/api/guest/audit?inviteId=${invite.id}&limit=200`);
  assert.equal(byInviteLegacy.body.total, byInvite.body.total, "?invite 与 ?inviteId 同义");
});
