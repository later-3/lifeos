// 0058 · A4：访客会话详情 `pendingReply` 三态（跑 / 待批准 / 可读）。
//
// 打桩三杆（testing 2.25）：挂起 `session.prompt`（不 resolve）造"正在跑"；释放后模拟 Pi 写完
// user + assistant；观察点 = `GET /api/guest/sessions/:id` 的 `activity.state` 与 `pendingReply`。
// 不调模型（`model` 置 undefined 跳过鉴权守卫）。
//
// 活性（testing 2.4）：把路由里的 `pendingReply` 固定成 `false`，「释放后 → true」必红；
// 把 `hasPendingReply` 改成恒 `false` 同样必红。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { resetRateLimits } from "../src/guest/rate-limit.ts";
import { closeGuestDb } from "../src/guest/db.ts";
import { getSession } from "../src/agent-host.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-guest-pending-"));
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

const waitFor = async (fn, label) => {
  for (let i = 0; i < 300; i += 1) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等不到：${label}`);
};

/**
 * 可挂起的 prompt 桩：append 一条 user 后停在 gate 上；release() 后 append assistant 并 resolve。
 * 模拟 Pi 的 prompt 行为（真 prompt 会把 user 写进会话，testing 2.25）。
 */
function stubPromptWithGate(state, replyText) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  state.session.prompt = async (text) => {
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    await gate;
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
  return release;
}

/** 建码 → 注册 → 建会话 → 发一条消息（此时 prompt 已挂起，回合在跑）。 */
async function startTurn({ autoReply = false, reply = "待批准的回复" } = {}) {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [SCOPE], autoReply }),
  })).body;
  const registered = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "三态甲", email: "three@example.com" }),
  });
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  const token = registered.body.token;

  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), ...bearer(token) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const sessionId = created.body.sessionId;

  const state = await getSession(AGENT, sessionId);
  assert.ok(state !== undefined, "会话应已装载（夹具第一条断言：被测对象存在）");
  const release = stubPromptWithGate(state, reply);

  const detailBefore = await api(`/api/guest/sessions/${sessionId}`, bearer(token));
  assert.equal(detailBefore.status, 200, JSON.stringify(detailBefore.body));
  assert.equal(detailBefore.body.pendingReply, false, "还没发消息：不是待批准");

  const sent = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "问题一" }), ...bearer(token),
  });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  return { token, sessionId, release };
}

test("A4 ①：Agent 还在跑 → activity.state=running 且 pendingReply=false（不是「等批准」）", async () => {
  const { token, sessionId } = await startTurn();
  await waitFor(async () => {
    const detail = await api(`/api/guest/sessions/${sessionId}`, bearer(token));
    return detail.body.activity?.state === "running";
  }, "回合进入 running");
  const detail = await api(`/api/guest/sessions/${sessionId}`, bearer(token));
  assert.equal(detail.body.activity.state, "running");
  assert.equal(detail.body.pendingReply, false, "跑动中还没有可批准的回复");
});

test("A4 ②：已回但待主人批准 → pendingReply=true（不再是 running）；批准后翻 false 且消息可读", async () => {
  const { token, sessionId, release } = await startTurn();
  release();
  await waitFor(async () => {
    const detail = await api(`/api/guest/sessions/${sessionId}`, bearer(token));
    return detail.body.pendingReply === true;
  }, "投影落 pending");
  const pending = await api(`/api/guest/sessions/${sessionId}`, bearer(token));
  assert.notEqual(pending.body.activity.state, "running", "回合已结束（running 只由运行态决定）");

  // 待批准期间 /messages 看不到 assistant（既有可见性投影）
  const beforeApprove = await api(`/api/guest/sessions/${sessionId}/messages`, bearer(token));
  assert.deepEqual(beforeApprove.body.items.map((item) => item.role), ["user"]);

  const pendingList = await api("/api/guest/replies");
  const reply = pendingList.body.items.find((item) => item.sessionId === sessionId);
  assert.ok(reply !== undefined, "主人待办里有这条投影");
  const approved = await api(`/api/guest/replies/${reply.id}/approve`, { method: "POST", body: "{}" });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));

  await waitFor(async () => {
    const detail = await api(`/api/guest/sessions/${sessionId}`, bearer(token));
    return detail.body.pendingReply === false;
  }, "批准后 pendingReply 翻 false");
  const after = await api(`/api/guest/sessions/${sessionId}/messages`, bearer(token));
  assert.deepEqual(after.body.items.map((item) => item.role), ["user", "assistant"], "批准后可读");
});

test("A4 ③：autoReply 码 → 回合结束后 pendingReply=false 且回复直接可读", async () => {
  const { token, sessionId, release } = await startTurn({ autoReply: true, reply: "直接可读的回复" });
  release();
  // 等"回复真的可读"再断言：只等 pendingReply=false 会在回合还没开跑时提前通过（假绿）。
  await waitFor(async () => {
    const messages = await api(`/api/guest/sessions/${sessionId}/messages`, bearer(token));
    return messages.body.items.some((item) => item.role === "assistant");
  }, "已批准的回复可读");
  const detail = await api(`/api/guest/sessions/${sessionId}`, bearer(token));
  assert.equal(detail.body.pendingReply, false);
  assert.notEqual(detail.body.activity.state, "running", "回合已结束");
  const messages = await api(`/api/guest/sessions/${sessionId}/messages`, bearer(token));
  assert.deepEqual(messages.body.items.map((item) => item.role), ["user", "assistant"]);
  assert.equal(messages.body.items.at(-1).text, "直接可读的回复");
});
