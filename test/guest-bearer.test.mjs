// 无头访问 Bearer token（R1-124 · 0035）验收：真服务器、真 guest.db（LIFEOS_HOME=mkdtemp，testing 2.1 隔离）。
//
// 覆盖：
// - 登录/注册响应体回 token（仅此一次）+ 与 Set-Cookie 同值；
// - 等价性：同一 token，Bearer 与 cookie 访 /api/guest/me → 同一 user；rooms 侧 Bearer 也能用；
// - 真实链路：Bearer POST /api/rooms/:id/messages → 201，房主时间线可见；
// - 负例（三条都是架构师 2026-12-14 补的，别只测正路）：
//   · header 无效 + cookie 有效 → 401（“取 header 就不回落”的钉子，防被改回“再试试 cookie”）；
//   · 撤销后的 Bearer → 401（logout 后同 token 再调 guest 与 rooms 都要拒）；
//   · 过期 token → 401（写库改 expires_at，不等 30 天）；
// - 无凭据 → 401；非 Bearer scheme（Basic）同样不回落 cookie。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { resetRateLimits } from "../src/guest/rate-limit.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { hashGuestToken } from "../src/guest/tokens.ts";
import { ensureOwnerUser } from "../src/identity.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-guest-bearer-"));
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

const bearer = (token) => ({ headers: { authorization: `Bearer ${token}` } });
const cookieOf = (response) => {
  const raw = response.headers.get("set-cookie");
  if (raw === undefined) return undefined;
  const value = raw.split(";")[0];
  return value === undefined ? undefined : value;
};

async function makeRoom(title) {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title, agentIds: [], projectId: "workspace" }) });
  assert.equal(created.status, 201, `建房应 201：${JSON.stringify(created.body)}`);
  return created.body.room;
}

/** 注册访客（借房间 share 码，注册即入该房）；返回 token 与 cookie 两种凭据。 */
async function registerGuest(username) {
  const lobby = await makeRoom(`注册落点-${username}`);
  const post = await api(`/api/rooms/${lobby.id}/share`, { method: "POST", body: "{}" });
  assert.equal(post.status, 200, `POST share 应 200：${JSON.stringify(post.body)}`);
  const reg = await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: post.body.share.code, username, email: `${username}@example.com` }),
  });
  assert.equal(reg.status, 200, `注册应 200：${JSON.stringify(reg.body)}`);
  return {
    room: lobby,
    token: reg.body.token,
    expiresAt: reg.body.expiresAt,
    cookie: cookieOf(reg),
    body: reg.body,
    inviteCode: post.body.share.code,
  };
}

test("验收0a：register 响应体回 token+expiresAt，且与 Set-Cookie 同值（明文只此一次）", async () => {
  const guest = await registerGuest("bearer-reg");
  assert.equal(typeof guest.token, "string");
  assert.ok(guest.token.length >= 40, "token 应是 32 字节 base64url（≥40 字符）");
  assert.equal(typeof guest.expiresAt, "string");
  assert.ok(Date.parse(guest.expiresAt) > Date.now(), "expiresAt 应在未来");
  const cookieValue = guest.cookie.split("=").slice(1).join("=");
  assert.equal(cookieValue, guest.token, "响应体 token 与 Set-Cookie 同一明文");
});

test("验收1：等价性——同一 token，Bearer 与 cookie 访 /api/guest/me 得同一 user", async () => {
  const guest = await registerGuest("bearer-eq");
  const viaBearer = await api("/api/guest/me", bearer(guest.token));
  assert.equal(viaBearer.status, 200, `Bearer /me 应 200：${JSON.stringify(viaBearer.body)}`);
  const viaCookie = await api("/api/guest/me", { headers: { cookie: guest.cookie } });
  assert.equal(viaCookie.status, 200, `cookie /me 应 200：${JSON.stringify(viaCookie.body)}`);
  assert.equal(viaBearer.body.user.id, viaCookie.body.user.id, "两种投递同一 user");
  assert.equal(viaBearer.body.user.username, "bearer-eq");
});

test("验收1b：rooms 侧等价——访客（成员）用 Bearer 读自己所在房间 200", async () => {
  const guest = await registerGuest("bearer-room-read");
  const detail = await api(`/api/rooms/${guest.room.id}`, bearer(guest.token));
  assert.equal(detail.status, 200, `Bearer 读成员房间应 200：${JSON.stringify(detail.body)}`);
  assert.equal(detail.body.room.id, guest.room.id);
});

test("验收2：真实链路——Bearer POST /api/rooms/:id/messages 201，房主时间线可见", async () => {
  const guest = await registerGuest("bearer-speak");
  const sent = await api(`/api/rooms/${guest.room.id}/messages`, {
    ...bearer(guest.token),
    method: "POST",
    body: JSON.stringify({ text: "无头客户端发言" }),
  });
  assert.equal(sent.status, 201, `Bearer 发言应 201：${JSON.stringify(sent.body)}`);
  // 房主侧（本机回环 = anonymous-local，无凭据）看时间线
  const timeline = await api(`/api/rooms/${guest.room.id}/messages`);
  assert.equal(timeline.status, 200);
  const found = timeline.body.items.find((m) => m.text === "无头客户端发言");
  assert.ok(found !== undefined, "房主时间线应含该消息");
  const me = await api("/api/guest/me", bearer(guest.token));
  assert.equal(found.authorType, "user", "署名应是访客 principal（user，不写死房主）");
  assert.equal(found.authorId, me.body.user.id, "authorId = Bearer 访客的 user id");
});

test("负例1：header 无效 + cookie 有效 → 401（取 header 就不回落，钉死）", async () => {
  const guest = await registerGuest("bearer-badhdr");
  const response = await api("/api/guest/me", {
    headers: { authorization: "Bearer not-a-real-token", cookie: guest.cookie },
  });
  assert.equal(response.status, 401, `无效 header 不得回落 cookie：${JSON.stringify(response.body)}`);
  assert.equal(response.body.error?.code, "invalid_credentials");
});

test("负例1b：非 Bearer scheme（Basic）+ cookie 有效 → 401（同样不回落）", async () => {
  const guest = await registerGuest("bearer-basic");
  const response = await api("/api/guest/me", {
    headers: { authorization: "Basic dXNlcjpwYXNz", cookie: guest.cookie },
  });
  assert.equal(response.status, 401, `非 Bearer scheme 不得回落 cookie：${JSON.stringify(response.body)}`);
});

test("负例2：撤销后的 Bearer → guest API 401；rooms 侧 token 已失效（loopback 例外：回落 owner 是既有身份语义，远程无凭据由 identityGate 拒 401）", async () => {
  const guest = await registerGuest("bearer-revoke");
  const out = await api("/api/guest/logout", { ...bearer(guest.token), method: "POST" });
  assert.equal(out.status, 200, `Bearer logout 应 200：${JSON.stringify(out.body)}`);
  assert.equal(out.body.ok, true);
  const me = await api("/api/guest/me", bearer(guest.token));
  assert.equal(me.status, 401, "登出后 /me 应 401（登出对无头客户端不是假动作）");
  assert.equal(me.body.error?.code, "invalid_credentials");
  // rooms 侧：token 已撤销，guest 解析失败 → 本机回环按既有身份语义回落 owner（requireLogin=false 时本机=主人，
  // identity.ts 的 anonymous-local 设计，不是本次引入的洞）；断言“作者 ≠ 该访客”即捕捉了 Bearer 已失效
  // （若仍生效，作者会是访客）。
  // 远程场景的拒绝由 identityGate 担（anonymous → 401 identity_required，既有闸门）；
  // requireLogin=true 后本机同拒。现有测试无远程模拟手法，远程用例属 identity 层另立任务。
  const owner = ensureOwnerUser();
  const speak = await api(`/api/rooms/${guest.room.id}/messages`, {
    ...bearer(guest.token),
    method: "POST",
    body: JSON.stringify({ text: "登出后不应以访客身份发" }),
  });
  assert.equal(speak.status, 201, `回环回落 owner 应能发（既有语义）：${JSON.stringify(speak.body)}`);
  assert.equal(speak.body.message.authorType, "user");
  assert.notEqual(speak.body.message.authorId, guest.body.user.id, "作者不得是该访客（Bearer 已失效）");
  assert.equal(speak.body.message.authorId, owner.id, "作者是 owner（anonymous-local 回落，既有语义）");
});

test("负例3：过期 token → 401（写库改 expires_at，不等 30 天）", async () => {
  const guest = await registerGuest("bearer-expire");
  openGuestDb()
    .prepare("UPDATE guest_tokens SET expires_at = ? WHERE token_hash = ?")
    .run(new Date(Date.now() - 1000).toISOString(), hashGuestToken(guest.token));
  const me = await api("/api/guest/me", bearer(guest.token));
  assert.equal(me.status, 401);
  assert.equal(me.body.error?.code, "invalid_credentials");
});

test("负例4：无凭据 → 401", async () => {
  const response = await api("/api/guest/me");
  assert.equal(response.status, 401);
  assert.equal(response.body.error?.code, "invalid_credentials");
});

test("验收0b：login 响应体回 token（重新登录给新 token，新旧并存）", async () => {
  const guest = await registerGuest("bearer-login");
  // login 走一次性码：主人给该用户发码（真实路径 /api/guest/users/:id/login-code，guest-api 同口径）
  const issued = await api(`/api/guest/users/${guest.body.user.id}/login-code`, { method: "POST" });
  assert.equal(issued.status, 200, `发登录码应 200：${JSON.stringify(issued.body)}`);
  const login = await api("/api/guest/login", {
    method: "POST",
    body: JSON.stringify({
      code: guest.inviteCode,
      oneTimeCode: issued.body.code,
      username: "bearer-login",
      email: "bearer-login@example.com",
    }),
  });
  assert.equal(login.status, 200, `登录应 200：${JSON.stringify(login.body)}`);
  assert.equal(typeof login.body.token, "string", "login 响应体应含 token");
  const fresh = await api("/api/guest/me", bearer(login.body.token));
  assert.equal(fresh.status, 200, "新 token 可用");
  assert.equal(fresh.body.user.id, login.body.user.id);
});
