// `GET /api/me`：当前身份 + capabilities（前端 P2a 按它渲染）。
//
// 夹具照抄真响应（C4/C6）：断言的是服务端真实返回的字段名与值，不是前端假想。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-me-"));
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
  const response = await fetch(`${base}${path}`, {
    ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};

const setupInvite = async (role) => {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  return (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [SCOPE], ...(role !== undefined ? { role } : {}) }),
  })).body;
};

const registerGuest = async (invite, username) => {
  const response = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username, email: `${username}@example.com` }),
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return (response.headers.get("set-cookie") ?? "").split(";")[0];
};

test("本机无 cookie → 200 anonymous-local，canAdmin/canWrite 都为 true", async () => {
  const response = await api("/api/me");
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(response.body).sort(), ["capabilities", "kind", "user"]);
  assert.equal(response.body.kind, "anonymous-local");
  assert.equal(response.body.user, null);
  assert.deepEqual(response.body.capabilities, { canAdmin: true, canWrite: true });
});

test("访客 viewer / runner → canAdmin:false 且 canWrite:false；editor → canWrite:true", async () => {
  for (const role of ["viewer", "runner"]) {
    const invite = await setupInvite(role);
    const cookie = await registerGuest(invite, `${role}用户`);
    const response = await api("/api/me", { headers: { cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.body.kind, "guest");
    assert.equal(response.body.user.kind, "external");
    assert.equal(response.body.user.username, `${role}用户`);
    assert.deepEqual(response.body.capabilities, { canAdmin: false, canWrite: false }, `role=${role}`);
  }
  const editorInvite = await setupInvite("editor");
  const editorCookie = await registerGuest(editorInvite, "editor用户");
  const editor = await api("/api/me", { headers: { cookie: editorCookie } });
  assert.deepEqual(editor.body.capabilities, { canAdmin: false, canWrite: true });
});

test("登录 owner 的 cookie → kind:user、user.kind:owner、两个都 true", async () => {
  const { ensureOwnerUser, issueUserSession } = await import("../src/identity.ts");
  const owner = ensureOwnerUser();
  const { token } = issueUserSession(owner.id);
  const response = await api("/api/me", { headers: { cookie: `lifeos_session=${token}` } });
  assert.equal(response.status, 200);
  assert.equal(response.body.kind, "user");
  assert.deepEqual(response.body.user, { id: owner.id, username: "owner", kind: "owner" });
  assert.deepEqual(response.body.capabilities, { canAdmin: true, canWrite: true });
});

test("纯匿名（开 requireLogin 后本机也不再是 local）→ 401 identity_required", async () => {
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "auth.json"), JSON.stringify({ requireLogin: true }));
  const response = await api("/api/me");
  assert.equal(response.status, 401);
  assert.equal(response.body.error.code, "identity_required");
});
