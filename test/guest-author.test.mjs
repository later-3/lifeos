// D12a（Task 0028）端到端：会话详情每条 user 消息的 author（验收 1–3 走真 HTTP）。
//
// 打桩手法与 guest-messages.test.mjs 同源（stubPrompt：不调模型，写真实 Pi 落盘形状）；
// 临时 HOME 隔离（testing 2.1）：installHome 到 mkdtemp，跑前跑后不碰真实家目录。
//
// 三个场景：
// 1. 访客会话（主人视角）：guest 发的那条 author = {kind:"guest", id: userId, name: username}（验收 1）
// 2. 主人自己的会话：user 消息 author = {kind:"user", id: profile.id, name: profile.name}（验收 2）
// 3. 老会话（无 origin）：user 消息**不带 author 也不带 speaker**（验收 3）
// 外加：author 上不得泄漏 TurnOrigin 的内部字段（inviteId/turnId/initiatorSessionId/callId/receipt/via）。

import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { resetRateLimits } from "../src/guest/rate-limit.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { getSession } from "../src/agent-host.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-guest-author-"));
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

const waitFor = async (fn, label) => {
  for (let i = 0; i < 300; i += 1) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等不到：${label}`);
};

/** 与 guest-messages.test.mjs 同一手法的打桩（写真实 Pi 落盘形状，不调模型）。 */
function stubPrompt(state, replyText) {
  const prompts = [];
  state.session.prompt = async (text) => {
    prompts.push(text);
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    state.session.sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: replyText }],
      timestamp: Date.now(),
      stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
      api: "stub", provider: "stub", model: "stub",
    });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
  return prompts;
}

/** 建邀请码 + 注册访客 + 访客建会话（与 guest-messages.test.mjs 的 setup 同源）。 */
async function guestSession(username, email) {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [SCOPE], autoReply: true }),
  });
  assert.equal(invite.status, 201, JSON.stringify(invite.body));
  const register = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.body.code, username, email }),
  });
  assert.equal(register.status, 200, JSON.stringify(register.body));
  const cookie = cookieOf(register);
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const state = await getSession(AGENT, created.body.sessionId);
  assert.ok(state !== undefined);
  return { user: register.body.user, cookie, sessionId: created.body.sessionId, state };
}

const AUTHOR_KEYS = ["kind", "id", "name"];

test("验收 1：主人视角的访客会话里，guest 发的那条 author=guest/username/userId", async () => {
  const guest = await guestSession("laterzxhp@gmail.com", "laterzxhp@gmail.com");
  const prompts = stubPrompt(guest.state, "访客你好");

  const sent = await api(`/api/guest/sessions/${guest.sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "hi" }), headers: { cookie: guest.cookie },
  });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await waitFor(() => prompts.length === 1, "回合进入 prompt");

  const detail = await api(`/api/agents/${AGENT}/sessions/${guest.sessionId}`);
  assert.equal(detail.status, 200);
  const turn = detail.body.messages.find((m) => m.role === "user" && m.text === "hi");
  assert.ok(turn !== undefined, "访客那条 user 消息在详情里");
  assert.deepEqual(turn.author, { kind: "guest", id: guest.user.id, name: "laterzxhp@gmail.com" });
  assert.deepEqual(Object.keys(turn.author).sort(), ["id", "kind", "name"], "author 上只有 kind/id/name");
});

test("验收 2：主人自己的会话里，user 消息 author=user/profile 名（name 与 /api/profile 同源）", async () => {
  const created = await api(`/api/agents/${AGENT}/sessions`, { method: "POST", body: JSON.stringify({}) });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const sessionId = created.body.sessionId;
  const state = await getSession(AGENT, sessionId);
  assert.ok(state !== undefined);
  const prompts = stubPrompt(state, "好的");
  const sent = await api(`/api/agents/${AGENT}/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "主人的问题" }),
  });
  assert.ok(sent.status === 200 || sent.status === 202, JSON.stringify(sent.body));
  await waitFor(() => prompts.length === 1, "回合进入 prompt");

  // 0001 载体唯一：author 与 **GET /api/profile** 同源（id = identity users.id、name = human 实体名）
  const profile = (await api("/api/profile")).body;
  assert.ok(profile.name.trim() !== "", "profile 有名字（实体继承链：user.json name → identity username）");
  const detail = await api(`/api/agents/${AGENT}/sessions/${sessionId}`);
  assert.equal(detail.status, 200);
  const turn = detail.body.messages.find((m) => m.role === "user" && m.text === "主人的问题");
  assert.ok(turn !== undefined);
  assert.deepEqual(turn.author, { kind: "user", id: profile.id, name: profile.name });
});

test("验收 3：老会话（无 origin 的轮次）不带 author 也不带 speaker；不泄漏 origin 内部字段", async () => {
  const guest = await guestSession("乙", "b@example.com");
  const prompts = stubPrompt(guest.state, "答");
  await api(`/api/guest/sessions/${guest.sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "访客在吗" }), headers: { cookie: guest.cookie },
  });
  await waitFor(() => prompts.length === 1, "回合进入 prompt");

  // 再塞一条**不经 runTurn** 的 user+assistant（老会话形态：没有 origin 条目）
  const state = await getSession(AGENT, guest.sessionId);
  assert.ok(state !== undefined);
  state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "很早的提问" }], timestamp: Date.now() });
  state.session.sessionManager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "很早的回答" }], timestamp: Date.now(),
    stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
    api: "stub", provider: "stub", model: "stub",
  });

  const detail = await api(`/api/agents/${AGENT}/sessions/${guest.sessionId}`);
  assert.equal(detail.status, 200);
  const old = detail.body.messages.find((m) => m.role === "user" && m.text === "很早的提问");
  assert.ok(old !== undefined);
  assert.equal("author" in old, false, "无 origin：不带 author");
  assert.equal(old.speaker, undefined, "无 origin：也不带 speaker（读侧回落，不猜）");

  // 有 origin 的那条：author 裁剪，内部字段不出现在 author 上
  const turn = detail.body.messages.find((m) => m.role === "user" && m.text === "访客在吗");
  assert.ok(turn !== undefined);
  const serialized = JSON.stringify(turn.author);
  for (const forbidden of ["inviteId", "turnId", "initiatorSessionId", "callId", "receipt", "via"]) {
    assert.equal(serialized.includes(forbidden), false, `author 不含内部字段 ${forbidden}`);
  }
});
