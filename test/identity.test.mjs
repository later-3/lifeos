// D1 身份地基：纯判定矩阵 + 真 HTTP 行为（临时家目录起真实服务）。
//
// 纪律（`32-demo1-plan-and-dispatch.md` §0 · C4/C6）：夹具**照抄真响应**，
// 关键路径至少一条走真 HTTP（不是 mock 一个形状然后断言它）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import {
  SESSION_COOKIE, authConfig, ensureOwnerUser, isIdentityFreePath, issueUserSession, listIdentityUsers,
  pickPrincipal, revokeUserSession, verifyUserSession,
} from "../src/identity.ts";

// ─────────────────────────────────────────────────────────────
// 1. 纯判定矩阵（穷举：四种 principal × 两种 requireLogin）
// ─────────────────────────────────────────────────────────────

test("pickPrincipal：用户 cookie 优先于一切", () => {
  const user = { id: "u1", username: "owner", isOwner: true };
  for (const requireLogin of [true, false]) {
    for (const loopback of [true, false]) {
      assert.deepEqual(
        pickPrincipal({ hasUser: true, hasGuest: true, loopback, requireLogin, user, guest: { userId: "g1", inviteId: "i1" } }),
        { kind: "user", userId: "u1", username: "owner", isOwner: true },
        `requireLogin=${requireLogin} loopback=${loopback}`,
      );
    }
  }
});

test("pickPrincipal：访客 cookie = 有身份（不因非回环被拒）", () => {
  assert.deepEqual(
    pickPrincipal({ hasUser: false, hasGuest: true, loopback: false, requireLogin: true, guest: { userId: "g1", inviteId: "i1", username: "甲" } }),
    { kind: "guest", userId: "g1", inviteId: "i1", username: "甲" },
  );
});

test("pickPrincipal：回环 + 未开登录 = anonymous-local；开了登录就不是", () => {
  assert.deepEqual(pickPrincipal({ hasUser: false, hasGuest: false, loopback: true, requireLogin: false }), { kind: "anonymous-local" });
  assert.deepEqual(pickPrincipal({ hasUser: false, hasGuest: false, loopback: true, requireLogin: true }), { kind: "anonymous" });
});

test("pickPrincipal：非回环且无 cookie = anonymous（两种 requireLogin 都一样）", () => {
  for (const requireLogin of [true, false]) {
    assert.deepEqual(pickPrincipal({ hasUser: false, hasGuest: false, loopback: false, requireLogin }), { kind: "anonymous" });
  }
});

test("isIdentityFreePath：白名单四条 + 其余都要求身份", () => {
  for (const path of ["/api/lan", "/api/guest/invite/ABC", "/api/guest/register", "/api/guest/login", "/api/guest/logout"]) {
    assert.equal(isIdentityFreePath(path), true, `${path} 应当免身份`);
  }
  for (const path of ["/api/agents", "/api/tasks", "/api/guest/users", "/api/guest/sessions", "/api/guest/invites"]) {
    assert.equal(isIdentityFreePath(path), false, `${path} 应当要求身份`);
  }
});

// ─────────────────────────────────────────────────────────────
// 2. 真 HTTP（临时家目录）
// ─────────────────────────────────────────────────────────────

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-identity-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
}
const close = async () => {
  if (server === undefined) return;
  const current = server;
  server = undefined;
  await new Promise((resolve) => current.close(resolve));
};

before(boot);
after(async () => { await close(); closeGuestDb(); });

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let body;
  try { body = text === "" ? undefined : JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
};

test("默认 requireLogin=false：本机 /api/agents 200（行为与现状一致）", async () => {
  assert.equal(authConfig(home).requireLogin, false, "没有 config/auth.json 就是不开登录");
  const response = await api("/api/agents");
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(response.body.items));
});

test("启动自检：没有 owner 就建一个，且不重复建", async () => {
  const first = ensureOwnerUser();
  assert.equal(first.kind, "owner");
  assert.equal(first.username, "owner");
  assert.equal(first.status, "active");
  const again = ensureOwnerUser();
  assert.equal(again.id, first.id, "幂等");
  assert.equal(listIdentityUsers("owner").length, 1);
  assert.equal(listIdentityUsers("external").length, 0);
});

test("user_sessions：签发的 token 能验回用户；吊销后失效", async () => {
  const owner = ensureOwnerUser();
  const { token } = issueUserSession(owner.id, { clientLabel: "test" });
  const verified = verifyUserSession(token);
  assert.equal(verified?.id, owner.id);
  assert.equal(verifyUserSession("not-a-token"), undefined, "野 token 不认");

  assert.equal(revokeUserSession(token), true);
  assert.equal(verifyUserSession(token), undefined, "吊销后失效");
  assert.equal(revokeUserSession(token), false, "重复吊销是空操作");
});

test("开 requireLogin=true：无 cookie → 401 identity_required；白名单端点仍 200", async () => {
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "auth.json"), JSON.stringify({ requireLogin: true }));
  // mtime 缓存：写文件后立刻读（同一进程内生效，不必重启）
  assert.equal(authConfig(home).requireLogin, true);

  const blocked = await api("/api/agents");
  assert.equal(blocked.status, 401);
  assert.equal(blocked.body.error.code, "identity_required");

  const guestList = await api("/api/guest/users");
  assert.equal(guestList.status, 401, "主人段接口同样要身份");

  const lan = await api("/api/lan");
  assert.equal(lan.status, 200, "/api/lan 在白名单里");
  assert.ok(Array.isArray(lan.body.items));

  const probe = await api("/api/guest/invite/DOESNOTEXIST");
  assert.equal(probe.status, 200, "邀请码探测是公开的（200 + valid:false）");
  assert.equal(probe.body.valid, false);

  const register = await api("/api/guest/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: "NOPE", username: "x", email: "x@example.com" }),
  });
  assert.equal(register.status, 401, "业务层回 401（码无效）——但要确认拒绝它的**不是**闸门");
  assert.equal(register.body.error.code, "invite_invalid", "白名单放行到业务层，不是 identity_required");
});

test("开 requireLogin=true：带登录 cookie 的请求 200；野 cookie 仍 401", async () => {
  const owner = ensureOwnerUser();
  const { token } = issueUserSession(owner.id, { clientLabel: "test-cookie" });
  const ok = await api("/api/agents", { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
  assert.equal(ok.status, 200);
  assert.ok(Array.isArray(ok.body.items));

  const forged = await api("/api/agents", { headers: { cookie: `${SESSION_COOKIE}=forged` } });
  assert.equal(forged.status, 401, "伪造的 cookie 不算身份");
  assert.equal(forged.body.error.code, "identity_required");
});

test("关回 requireLogin=false：本机恢复 200（回滚点）", async () => {
  await writeFile(join(home, "config", "auth.json"), JSON.stringify({ requireLogin: false }));
  assert.equal(authConfig(home).requireLogin, false);
  const response = await api("/api/agents");
  assert.equal(response.status, 200, "requireLogin=false 等同现状");
});

test("坏配置按默认处理（不静默改变行为）", async () => {
  await writeFile(join(home, "config", "auth.json"), "{ not json");
  assert.equal(authConfig(home).requireLogin, false, "坏 JSON → 默认 false（并会记一条 warn）");
  await writeFile(join(home, "config", "auth.json"), JSON.stringify({ requireLogin: false }));
});

test("users / user_sessions 表已建且形状正确（照真库读，不 mock）", () => {
  const db = openGuestDb();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name);
  assert.ok(tables.includes("users"));
  assert.ok(tables.includes("user_sessions"));
  const columns = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name).sort();
  assert.deepEqual(columns("users"), ["created_at", "email", "id", "kind", "last_seen_at", "status", "username"]);
  assert.deepEqual(columns("user_sessions"),
    ["client_label", "created_at", "id", "last_seen_at", "revoked_at", "token_hash", "user_id"]);
  // 唯一约束：同 kind 下用户名不能重
  const owner = listIdentityUsers("owner")[0];
  assert.ok(owner !== undefined);
  assert.throws(() => {
    db.prepare("INSERT INTO users(id, kind, username, email, status, created_at, last_seen_at) VALUES(?, 'owner', ?, NULL, 'active', ?, NULL)")
      .run("u-dup", owner.username, new Date().toISOString());
  }, /UNIQUE constraint failed/, "owner 用户名唯一");
});
