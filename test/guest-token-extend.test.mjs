// 0059 · A1/A2/A6：延长访客 token 有效期（HTTP + 唯一实现 + 审计闭集）。
//
// 真服务器 + 真 guest.db（LIFEOS_HOME=mkdtemp，testing 2.1）；不调模型。
//
// 时钟（A2 的做法）：`verifyToken(token, now)` 接受注入时间，所以直接把时钟拨到**原到期之后**
// 再验一次，不需要 mock `Date`——"延长前 401 / 延长后通过"在同一张 token 上前后对照。
//
// 活性（testing 2.4）：把 `extendUserTokens` 里那条 UPDATE 去掉，A2 的"拨过原到期仍有效"必红。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { resetRateLimits } from "../src/guest/rate-limit.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { isGuestError } from "../src/guest/errors.ts";
import { verifyToken, hashGuestToken } from "../src/guest/tokens.ts";
import { listAudit } from "../src/guest/audit.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };
const DAY_MS = 24 * 60 * 60 * 1000;

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-extend-token-"));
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
const bearer = (token) => ({ headers: { authorization: `Bearer ${token}` } });

async function enableExternal() {
  const opened = await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
}

async function createInvite(body = {}) {
  const response = await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE], ...body }) });
  assert.equal(response.status, 201, `建码失败：${JSON.stringify(response.body)}`);
  return response.body;
}

async function register(invite, username = "张三") {
  const response = await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: invite.code, username, email: `${username}@example.com` }),
  });
  assert.equal(response.status, 200, `注册失败：${JSON.stringify(response.body)}`);
  return response.body; // { user, token, expiresAt }
}

/** 近 1 天到期的邀请码：token 到期 = now + 1 天（tokenExpiry 取早），便于把时钟拨过它。 */
async function inviteExpiringSoon() {
  const expiresAt = new Date(Date.now() + DAY_MS).toISOString();
  return await createInvite({ expiresAt });
}

test("A1：owner 调 extend-token {days:4} → 200 + 新 expiresAt = 原到期 + 4 天", async () => {
  await enableExternal();
  const guest = await register(await inviteExpiringSoon());
  const original = Date.parse(guest.expiresAt);
  assert.ok(Number.isFinite(original), "注册响应带 expiresAt（测试时钟的锚点）");

  const extended = await api(`/api/guest/users/${guest.user.id}/extend-token`, {
    method: "POST", body: JSON.stringify({ days: 4 }),
  });
  assert.equal(extended.status, 200, JSON.stringify(extended.body));
  assert.equal(extended.body.userId, guest.user.id);
  assert.equal(extended.body.tokens, 1, "一个有效 token 被延长");
  assert.equal(extended.body.expiresAt, new Date(original + 4 * DAY_MS).toISOString(), "原到期 + 4 天（不是 now + 4 天）");
});

test("A2：时钟拨过**原**到期时间 → 延长前 401、延长后同一 token 仍通过（+4 天后又过期）", async () => {
  await enableExternal();
  const guest = await register(await inviteExpiringSoon());
  const original = Date.parse(guest.expiresAt);
  const pastOriginal = new Date(original + 60 * 60 * 1000); // 原到期后 1 小时

  const before = verifyToken(guest.token, pastOriginal);
  assert.equal(isGuestError(before), true, "延长之前，拨过原到期就是过期");
  assert.equal(before.status, 401);

  const extended = await api(`/api/guest/users/${guest.user.id}/extend-token`, {
    method: "POST", body: JSON.stringify({ days: 4 }),
  });
  assert.equal(extended.status, 200, JSON.stringify(extended.body));

  const stillValid = verifyToken(guest.token, pastOriginal);
  assert.equal(isGuestError(stillValid), false, "延长后同一 token 在原到期之后仍然有效");
  assert.equal(stillValid.user.id, guest.user.id);

  // 恰好 +4 天：原到期 + 4 天 + 1 小时 → 过期（证明不是无上限地延）。
  const pastExtended = verifyToken(guest.token, new Date(original + 4 * DAY_MS + 60 * 60 * 1000));
  assert.equal(isGuestError(pastExtended), true, "新到期 = 原到期 + 4 天，再往后就过期");
});

test("A1 失败路径：days 为 0 / 负 / 小数 / 字符串 → 400 invalid_request；未知用户 404", async () => {
  await enableExternal();
  const guest = await register(await createInvite());
  const url = `/api/guest/users/${guest.user.id}/extend-token`;

  for (const days of [0, -1, 1.5, "4", null]) {
    const response = await api(url, { method: "POST", body: JSON.stringify({ days }) });
    assert.equal(response.status, 400, `days=${JSON.stringify(days)} 应 400：${JSON.stringify(response.body)}`);
    assert.equal(response.body.error.code, "invalid_request", `days=${JSON.stringify(days)}`);
  }

  const missing = await api("/api/guest/users/gu-does-not-exist/extend-token", {
    method: "POST", body: JSON.stringify({ days: 4 }),
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "user_not_found");
});

test("A1：访客 Bearer 调 extend-token → 403（owner-only，不进 PRINCIPAL_SCOPED）", async () => {
  await enableExternal();
  const guest = await register(await createInvite());
  const denied = await api(`/api/guest/users/${guest.user.id}/extend-token`, {
    ...bearer(guest.token), method: "POST", body: JSON.stringify({ days: 4 }),
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.error.code, "forbidden");
});

test("A1：没有有效 token（已登出）→ 409 token_not_found，不静默签发", async () => {
  await enableExternal();
  const guest = await register(await createInvite());
  const out = await api("/api/guest/logout", { ...bearer(guest.token), method: "POST" });
  assert.equal(out.status, 200);

  const result = await api(`/api/guest/users/${guest.user.id}/extend-token`, {
    method: "POST", body: JSON.stringify({ days: 4 }),
  });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.error.code, "token_not_found");
});

test("A6：审计闭集含 token_extended；调一次接口 → 一行 token_extended（detail=days=4，不写 token）", async () => {
  await enableExternal();
  const invite = await createInvite();
  const guest = await register(invite);
  const extended = await api(`/api/guest/users/${guest.user.id}/extend-token`, {
    method: "POST", body: JSON.stringify({ days: 4 }),
  });
  assert.equal(extended.status, 200, JSON.stringify(extended.body));

  const audits = listAudit({ action: "token_extended" });
  assert.equal(audits.length, 1, "一次调用一行审计");
  assert.equal(audits[0].userId, guest.user.id);
  assert.equal(audits[0].inviteId, invite.id, "审计带邀请码归属（publicUser 不含 inviteId，用建码结果对）");
  assert.equal(audits[0].detail, "days=4");
  assert.ok(!JSON.stringify(audits[0]).includes(guest.token), "审计里不得出现 token 明文");

  // 通过 HTTP 读也行（闭集在写与读两侧都认这个动作名——读侧不认识会把行滤掉）。
  const viaHttp = await api("/api/guest/audit?action=token_extended");
  assert.equal(viaHttp.status, 200);
  assert.equal(viaHttp.body.items.length, 1, "读侧闭集也认 token_extended");
});

test("多设备：两条有效 token 各自 +days（逐条写，不是统一置一个值）", async () => {
  await enableExternal();
  const invite = await createInvite();
  const guest = await register(invite);

  // 第二次登录拿第二条 token（真路径：主人生成一次性登录码 → 访客登录）。
  const issued = await api(`/api/guest/users/${guest.user.id}/login-code`, { method: "POST" });
  assert.equal(issued.status, 200, JSON.stringify(issued.body));
  const login = await api("/api/guest/login", {
    method: "POST",
    body: JSON.stringify({ code: invite.code, username: "张三", email: "张三@example.com", oneTimeCode: issued.body.code }),
  });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.notEqual(login.body.token, guest.token, "第二条 token 是新签的");

  // 把第一条改成"明天到期"制造差异（按 token_hash 精确定位，不靠行序）。
  const firstExpiry = new Date(Date.now() + DAY_MS).toISOString();
  openGuestDb().prepare("UPDATE guest_tokens SET expires_at = ? WHERE user_id = ? AND token_hash = ?")
    .run(firstExpiry, guest.user.id, hashGuestToken(guest.token));
  const secondOriginal = Date.parse(login.body.expiresAt);

  const extended = await api(`/api/guest/users/${guest.user.id}/extend-token`, {
    method: "POST", body: JSON.stringify({ days: 4 }),
  });
  assert.equal(extended.status, 200, JSON.stringify(extended.body));
  assert.equal(extended.body.tokens, 2, "两条有效 token 都被延");

  const rows = new Map(
    openGuestDb().prepare("SELECT token_hash, expires_at FROM guest_tokens WHERE user_id = ?").all(guest.user.id)
      .map((row) => [row.token_hash, row.expires_at]),
  );
  assert.equal(rows.get(hashGuestToken(guest.token)), new Date(Date.parse(firstExpiry) + 4 * DAY_MS).toISOString(),
    "第一条：它自己的到期 + 4 天");
  assert.equal(rows.get(hashGuestToken(login.body.token)), new Date(secondOriginal + 4 * DAY_MS).toISOString(),
    "第二条：它自己的到期 + 4 天（差异保留）");
  assert.equal(extended.body.expiresAt, new Date(Math.max(Date.parse(firstExpiry), secondOriginal) + 4 * DAY_MS).toISOString(),
    "回包 expiresAt = 最晚那条的到期（用户的会话视界）");
});
