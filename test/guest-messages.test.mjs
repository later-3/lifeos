// 访客消息与可见性（M2b）：全部**打桩**，不调模型（testing 2.25 的打桩三杆）。
//
// 桩：`session.prompt` 换成"把 user 消息与 assistant 文本写进会话"（模拟 Pi 的真实行为），
// `session.model` 置空跳过鉴权守卫；观察杆 = `prompts[]`、`sessionManager.getBranch()`、HTTP 读侧。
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
  home = await mkdtemp(join(tmpdir(), "lifeos-guest-m2b-"));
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

/**
 * 打桩：模拟 Pi 的 prompt（写 user 消息 + 可选工具调用/结果 + assistant 文本），不调模型。
 *
 * `options.tools`：`[{ name, arguments, result?, isError? }]` —— 每个调用写成 assistant 的一个 `toolCall` 内容块，
 * 再补一条 `toolResult` 消息（与真实 Pi 的落盘形状一致，见 `test/api.test.mjs:194-205`）。
 */
function stubPrompt(state, replyText, options = {}) {
  const prompts = [];
  state.session.prompt = async (text) => {
    prompts.push(text);
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    const tools = options.tools ?? [];
    if (tools.length > 0) {
      state.session.sessionManager.appendMessage({
        role: "assistant",
        content: tools.map((tool, index) => ({ type: "toolCall", id: `c${index + 1}`, name: tool.name, arguments: tool.arguments })),
        timestamp: Date.now(),
        stopReason: "toolUse",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
        api: "stub", provider: "stub", model: "stub",
      });
      for (const [index, tool] of tools.entries()) {
        state.session.sessionManager.appendMessage({
          role: "toolResult",
          toolCallId: `c${index + 1}`,
          toolName: tool.name,
          content: [{ type: "text", text: tool.result ?? "ok" }],
          isError: tool.isError === true,
          timestamp: Date.now(),
        });
      }
    }
    state.session.sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: replyText }],
      timestamp: Date.now(),
      stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
      api: "stub",
      provider: "stub",
      model: "stub",
    });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
  return prompts;
}

async function setup(autoReply) {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [SCOPE], autoReply }),
  });
  assert.equal(invite.status, 201, JSON.stringify(invite.body));
  const register = async (username, email) => {
    const response = await api("/api/guest/register", {
      method: "POST", body: JSON.stringify({ code: invite.body.code, username, email }),
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return { user: response.body.user, cookie: cookieOf(response) };
  };
  const a = await register("甲", "a@example.com");
  const b = await register("乙", "b@example.com");
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: a.cookie } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const sessionId = created.body.sessionId;
  const state = await getSession(AGENT, sessionId);
  assert.ok(state !== undefined);
  return { invite: invite.body, a, b, sessionId, state };
}

// —— 验收 1：autoReply=true 直接可见 ——

test("autoReply=true：202 approved；访客读到自己 + 已批准的回复；主人看到完整会话", async () => {
  const { a, sessionId, state } = await setup(true);
  const prompts = stubPrompt(state, "主人批准过的回答");

  const sent = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "你好，我是访客" }), headers: { cookie: a.cookie },
  });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal(sent.body.state, "approved");
  assert.equal(typeof sent.body.messageId, "string");

  await waitFor(() => prompts.length === 1, "回合进入 prompt");
  await waitFor(async () => {
    const list = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie: a.cookie } });
    return list.body.items.some((item) => item.role === "assistant");
  }, "回复进入投影");

  const list = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie: a.cookie } });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.items.map((item) => item.role), ["user", "assistant"]);
  assert.equal(list.body.items[0].text, "你好，我是访客");
  assert.equal(list.body.items[0].id, sent.body.messageId, "202 的 messageId 就是读侧那条 user 消息的 id");
  assert.equal(list.body.items[1].text, "主人批准过的回答");
  assert.ok(list.body.items.every((item) => typeof item.at === "string" && item.at.includes("T")), "at 是 ISO 时间");

  // 主人侧：普通会话接口能看到完整对话（含 assistant 原文）
  const master = await api(`/api/agents/${AGENT}/sessions/${sessionId}`);
  assert.equal(master.status, 200);
  assert.ok(master.body.messages.some((m) => m.role === "assistant" && m.text === "主人批准过的回答"));
  const visitorTurn = master.body.messages.find((m) => m.role === "user");
  assert.equal(visitorTurn.speaker?.kind, "guest", "主人侧能看出这句是访客说的");
  assert.equal(visitorTurn.speaker.userId, a.user.id);
});

test("写进会话的 origin 是 guest（userId / inviteId / username / turnId 都在）", async () => {
  const { a, invite, sessionId, state } = await setup(true);
  stubPrompt(state, "嗯");
  await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "在吗" }), headers: { cookie: a.cookie },
  });
  await waitFor(() => state.session.sessionManager.getBranch()
    .some((entry) => entry?.type === "custom" && entry.customType === "lifeos_turn_origin"), "origin 落盘");
  const origin = state.session.sessionManager.getBranch()
    .filter((entry) => entry?.type === "custom" && entry.customType === "lifeos_turn_origin")
    .at(-1)?.data;
  assert.equal(origin.kind, "guest");
  assert.equal(origin.userId, a.user.id);
  assert.equal(origin.inviteId, invite.id);
  assert.equal(origin.username, "甲");
  assert.equal(typeof origin.turnId, "string");
});

// —— 验收 2：autoReply=false 待批准不可见 ——

test("autoReply=false：202 pending；访客只看到自己的那条；pending 不在读侧；主人能看到", async () => {
  const { a, sessionId, state } = await setup(false);
  stubPrompt(state, "还没被批准的回答");
  const sent = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "问题一" }), headers: { cookie: a.cookie },
  });
  assert.equal(sent.status, 202);
  assert.equal(sent.body.state, "pending");

  await waitFor(async () => {
    const row = openGuestDb().prepare("SELECT * FROM guest_replies WHERE session_id = ?").get(sessionId);
    return row !== undefined;
  }, "投影落盘");

  const pending = openGuestDb().prepare("SELECT * FROM guest_replies WHERE session_id = ?").get(sessionId);
  assert.equal(pending.state, "pending", "投影状态是 pending");
  assert.equal(pending.text, "还没被批准的回答", "投影保存原文（M3 批准时用）");

  const list = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie: a.cookie } });
  assert.deepEqual(list.body.items.map((item) => item.role), ["user"], "pending 不返回：访客只看到自己那条");
  assert.equal(list.body.items[0].text, "问题一");

  const master = await api(`/api/agents/${AGENT}/sessions/${sessionId}`);
  assert.ok(master.body.messages.some((m) => m.role === "assistant" && m.text === "还没被批准的回答"), "主人侧照旧看得到原文");
});

// —— (a) 失败也要可见：访客不能一直停在"等待" ——

test("回合失败 → 读侧出现通用失败提示（state=failed），且不带原始错误", async () => {
  const { a, sessionId, state } = await setup(true);
  state.session.prompt = async (text) => {
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    throw new Error("provider exploded: secret-token-xyz");
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });

  const sent = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "这一轮会失败" }), headers: { cookie: a.cookie },
  });
  assert.equal(sent.status, 202);

  await waitFor(async () => {
    const row = openGuestDb().prepare("SELECT * FROM guest_replies WHERE session_id = ?").get(sessionId);
    return row !== undefined && row.state === "failed";
  }, "失败投影落盘");

  const list = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie: a.cookie } });
  assert.deepEqual(list.body.items.map((item) => item.role), ["user", "assistant"], "user + 失败提示");
  const failedItem = list.body.items[1];
  assert.equal(failedItem.text, "处理失败，请稍后再试", "通用文案，不透出原始错误");
  assert.equal(failedItem.state, "failed", "带 state=failed（前端据此渲染失败态）");
  assert.equal(JSON.stringify(list.body).includes("secret-token-xyz"), false, "原始错误不外泄");
  assert.equal("state" in list.body.items[0], false, "user 行不带 state");
});

// —— 验收 3：归属与 scope ——

test("访客 B 对 A 的会话发/读 → 404 session_not_found（不泄露存在性）", async () => {
  const { a, b, sessionId, state } = await setup(true);
  stubPrompt(state, "答案");
  const read = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie: b.cookie } });
  assert.equal(read.status, 404);
  assert.equal(read.body.error.code, "session_not_found");
  const write = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "插话" }), headers: { cookie: b.cookie },
  });
  assert.equal(write.status, 404);
  assert.equal(write.body.error.code, "session_not_found");

  const anonymous = await api(`/api/guest/sessions/${sessionId}/messages`, { method: "POST", body: JSON.stringify({ text: "x" }) });
  assert.equal(anonymous.status, 401);
});

test("空 text 400 invalid_request（不进入回合）", async () => {
  const { a, sessionId, state } = await setup(true);
  const prompts = stubPrompt(state, "答案");
  const empty = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "   " }), headers: { cookie: a.cookie },
  });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, "invalid_request");
  assert.deepEqual(prompts, [], "空消息不该开一轮");

  const missing = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({}), headers: { cookie: a.cookie },
  });
  assert.equal(missing.status, 400);
});

test("同一会话同时只跑一轮：第二轮 409 session_running（并发纪律不分来源）", async () => {
  const { a, sessionId, state } = await setup(true);
  let release;
  state.session.prompt = async (text) => {
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    await new Promise((resolve) => { release = resolve; });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });

  const first = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "第一条" }), headers: { cookie: a.cookie },
  });
  assert.equal(first.status, 202);
  const second = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "第二条" }), headers: { cookie: a.cookie },
  });
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, "session_running");
  release?.();
});

// ─────────────────────────────────────────────────────────────
// B3b：已批准回合要能回看“过程”（工具条目）
// ─────────────────────────────────────────────────────────────

/** 发一条并等它的投影落地（避免后台回合与断言抢跑）。 */
async function sendAndSettle(cookie, sessionId, text, expectedState = "approved") {
  const sent = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text }), headers: { cookie },
  });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await waitFor(async () => {
    const row = openGuestDb().prepare("SELECT * FROM guest_replies WHERE session_id = ? ORDER BY created_at DESC").get(sessionId);
    return row !== undefined && row.state === expectedState;
  }, `投影进入 ${expectedState}`);
  return sent;
}

test("B3b：已批准的回合返回工具条目（名称/状态/摘要），文本条目字段与顺序不变", async () => {
  const { a, sessionId, state } = await setup(true);
  stubPrompt(state, "看完了", {
    tools: [
      { name: "bash", arguments: { command: "ls -la /Users/xulater/Code/lifeos" }, result: "SECRET-ENV-OUTPUT" },
      { name: "read", arguments: { path: "/tmp/demo/notes.md" }, result: "note body" },
    ],
  });

  await sendAndSettle(a.cookie, sessionId, "看看目录");

  const list = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie: a.cookie } });
  assert.equal(list.status, 200);
  const items = list.body.items;
  assert.deepEqual(items.map((item) => (item.kind === "tool" ? `tool:${item.name}` : item.role)),
    ["user", "tool:bash", "tool:read", "assistant"], "顺序：user → 工具（会话时间序）→ assistant 文本");

  const bashItem = items.find((item) => item.kind === "tool" && item.name === "bash");
  const readItem = items.find((item) => item.kind === "tool" && item.name === "read");
  assert.equal(bashItem.status, "ok");
  assert.equal(bashItem.argsSummary, "ls -la /Users/xulater/Code/lifeos", "命令摘要原样（短于 80 字符）");
  assert.equal(typeof bashItem.at, "string");
  assert.equal(readItem.argsSummary, "notes.md", "路径只给 basename");

  const user = items[0];
  assert.deepEqual(Object.keys(user).sort(), ["at", "id", "role", "text"], "user 条目字段不变");
  const assistant = items.at(-1);
  assert.deepEqual(Object.keys(assistant).sort(), ["at", "id", "role", "text"], "assistant 条目字段不变");
  assert.equal(assistant.text, "看完了");

  const raw = JSON.stringify(list.body);
  assert.equal(raw.includes("SECRET-ENV-OUTPUT"), false, "工具输出不下发");
  assert.equal(raw.includes("note body"), false, "工具输出不下发");
});

test("B3b：pending 回合的工具条目**不返回**（与文本同一闸门）", async () => {
  const { a, sessionId, state } = await setup(false);
  stubPrompt(state, "还没被批准", { tools: [{ name: "bash", arguments: { command: "pwd" } }] });

  await sendAndSettle(a.cookie, sessionId, "问题一", "pending");

  const list = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie: a.cookie } });
  assert.deepEqual(list.body.items.map((item) => item.role), ["user"], "只有 user；工具与文本一起不可见");
  assert.equal(list.body.items.some((item) => item.kind === "tool"), false);
});

test("B3b：argsSummary 截断到 80 字符并带省略号；错误工具 status=error", async () => {
  const { a, sessionId, state } = await setup(true);
  const long = `echo ${"x".repeat(200)}`;
  stubPrompt(state, "跑完了", { tools: [{ name: "bash", arguments: { command: long }, isError: true, result: "boom" }] });

  await sendAndSettle(a.cookie, sessionId, "跑个长命令");

  const list = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie: a.cookie } });
  const tool = list.body.items.find((item) => item.kind === "tool");
  assert.ok(tool !== undefined);
  assert.equal(tool.status, "error", "isError=true → status=error");
  assert.ok(tool.argsSummary.length <= 81, `摘要过长：${tool.argsSummary.length}`);
  assert.ok(tool.argsSummary.endsWith("…"), "截断要有省略号（让“还有更多”可见）");
  assert.equal(tool.argsSummary.startsWith("echo xxxx"), true);
});
