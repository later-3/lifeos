// M3 审批（G1）：待批准列表 / 批准（可改稿）/ 拒绝 / 状态与归属 / 发消息限流。
// 全打桩（不调模型）+ 临时家目录（testing 2.1 / 2.25）。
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
  home = await mkdtemp(join(tmpdir(), "lifeos-guest-m3-"));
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

/** 打桩：模拟 Pi 的 prompt（写 user + assistant），不调模型。 */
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

/** 建码 → 注册 → 建会话 → 发一条消息（autoReply=false → 投影 pending）。 */
async function pendingSet({ autoReply = false, reply = "待批准的回答" } = {}) {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE], autoReply, note: "给张三" }) })).body;
  const registered = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "张三", email: "zs@example.com" }),
  });
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  const cookie = cookieOf(registered);
  const user = registered.body.user;
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const sessionId = created.body.sessionId;
  const state = await getSession(AGENT, sessionId);
  assert.ok(state !== undefined);
  stubPrompt(state, reply);
  const sent = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "问题一" }), headers: { cookie },
  });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  await waitFor(async () => {
    const row = openGuestDb().prepare("SELECT * FROM guest_replies WHERE session_id = ?").get(sessionId);
    return row !== undefined && row.state === (autoReply ? "approved" : "pending");
  }, "投影落盘");
  const replyRow = openGuestDb().prepare("SELECT * FROM guest_replies WHERE session_id = ?").get(sessionId);
  return { invite, user, cookie, sessionId, replyId: replyRow.id };
}

// —— 1 待批准列表 ——

test("GET /api/guest/replies 默认只回 pending，形状含 user/invite", async () => {
  const { invite, user, replyId } = await pendingSet();
  const list = await api("/api/guest/replies");
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  const item = list.body.items[0];
  assert.equal(item.id, replyId);
  assert.equal(item.state, "pending");
  assert.equal(item.text, "待批准的回答");
  assert.equal(typeof item.createdAt, "string");
  assert.deepEqual(item.user, { id: user.id, username: "张三" });
  assert.deepEqual(item.invite, { id: invite.id, note: "给张三" });
});

test("过滤：?session= / ?user= / ?invite= 生效；?state=all 不筛；非法 state 400", async () => {
  const a = await pendingSet();
  const bySession = await api(`/api/guest/replies?session=${a.sessionId}`);
  assert.equal(bySession.body.items.length, 1);
  const byOtherSession = await api("/api/guest/replies?session=nope");
  assert.deepEqual(byOtherSession.body.items, []);
  assert.equal((await api(`/api/guest/replies?user=${a.user.id}`)).body.items.length, 1);
  assert.equal((await api(`/api/guest/replies?invite=${a.invite.id}`)).body.items.length, 1);
  assert.equal((await api(`/api/guest/replies?invite=nope`)).body.items.length, 0);
  assert.equal((await api("/api/guest/replies?state=all")).body.items.length, 1);
  const bad = await api("/api/guest/replies?state=bogus");
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.code, "invalid_request");
});

// —— 2 批准（含改稿，只改投影） ——

test("approve：pending → approved、访客看到正文、approved_at/by 落库；不改 session 文件", async () => {
  const { replyId, sessionId, cookie } = await pendingSet();
  const stateBefore = await getSession(AGENT, sessionId);
  const entriesBefore = stateBefore.session.sessionManager.getBranch().length;

  const approved = await api(`/api/guest/replies/${replyId}/approve`, { method: "POST" });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.state, "approved");
  assert.equal(typeof approved.body.approvedAt, "string");
  assert.equal(approved.body.approvedBy, "owner");

  const list = await api("/api/guest/replies");
  assert.deepEqual(list.body.items, [], "批准后不再出现在 pending 列表");

  const visible = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie } });
  assert.deepEqual(visible.body.items.map((item) => item.role), ["user", "assistant"]);
  assert.equal(visible.body.items[1].text, "待批准的回答");

  // 契约 §4：改稿只改 projection；session 文件条目数不变（没有新条目）
  const stateAfter = await getSession(AGENT, sessionId);
  assert.equal(stateAfter.session.sessionManager.getBranch().length, entriesBefore, "不回写 session 文件");
});

test("approve 带 text = 改稿：访客看到改写后的正文，会话文件里仍是 agent 原文", async () => {
  const { replyId, sessionId, cookie } = await pendingSet({ reply: "agent 原文" });
  const edited = await api(`/api/guest/replies/${replyId}/approve`, {
    method: "POST", body: JSON.stringify({ text: "  主人改稿后的回答  " }),
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.text, "主人改稿后的回答", "trim 后写投影");

  const visible = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie } });
  assert.equal(visible.body.items[1].text, "主人改稿后的回答", "访客看到改稿版");

  const master = await api(`/api/agents/${AGENT}/sessions/${sessionId}`);
  assert.ok(master.body.messages.some((m) => m.role === "assistant" && m.text === "agent 原文"), "会话文件仍是原文（唯一事实源）");

  const row = openGuestDb().prepare("SELECT text FROM guest_replies WHERE id = ?").get(replyId);
  assert.equal(row.text, "主人改稿后的回答");
});

test("approve 空改稿 400；不存在 404；重复批准 409", async () => {
  const { replyId } = await pendingSet();
  const empty = await api(`/api/guest/replies/${replyId}/approve`, { method: "POST", body: JSON.stringify({ text: "   " }) });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, "invalid_request");

  const missing = await api("/api/guest/replies/gr-nope/approve", { method: "POST" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "reply_not_found");

  assert.equal((await api(`/api/guest/replies/${replyId}/approve`, { method: "POST" })).status, 200);
  const again = await api(`/api/guest/replies/${replyId}/approve`, { method: "POST" });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, "reply_not_pending");
});

// —— 3 拒绝 ——

test("reject：→ rejected；访客侧不再出现该条；重复处理 409", async () => {
  const { replyId, sessionId, cookie } = await pendingSet();
  const rejected = await api(`/api/guest/replies/${replyId}/reject`, { method: "POST" });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(rejected.body.state, "rejected");

  const visible = await api(`/api/guest/sessions/${sessionId}/messages`, { headers: { cookie } });
  assert.deepEqual(visible.body.items.map((item) => item.role), ["user"], "被拒绝的回复对访客不存在");
  assert.deepEqual((await api("/api/guest/replies")).body.items, [], "也不再是 pending");

  const again = await api(`/api/guest/replies/${replyId}/reject`, { method: "POST" });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, "reply_not_pending");
  // 已拒绝的不能被"批准"复活
  const approveAfter = await api(`/api/guest/replies/${replyId}/approve`, { method: "POST" });
  assert.equal(approveAfter.status, 409);
});

test("autoReply=true 的回复不在 pending 列表里（已经是 approved）", async () => {
  await pendingSet({ autoReply: true });
  assert.deepEqual((await api("/api/guest/replies")).body.items, []);
  assert.equal((await api("/api/guest/replies?state=all")).body.items.length, 1);
  assert.equal((await api("/api/guest/replies?state=approved")).body.items.length, 1);
});

// —— 4 审计 ——

test("审计：reply_approved / reply_rejected 带 session，且不写正文", async () => {
  const a = await pendingSet({ reply: "敏感正文-甲" });
  await api(`/api/guest/replies/${a.replyId}/approve`, { method: "POST" });
  const b = await pendingSet({ reply: "敏感正文-乙" });
  await api(`/api/guest/replies/${b.replyId}/reject`, { method: "POST" });

  const audit = await api("/api/guest/audit?limit=50");
  const actions = audit.body.items.map((item) => item.action);
  assert.ok(actions.includes("reply_approved"));
  assert.ok(actions.includes("reply_rejected"));
  const approvedRow = audit.body.items.find((item) => item.action === "reply_approved");
  assert.equal(approvedRow.sessionId, a.sessionId);
  assert.equal(approvedRow.userId, a.user.id);
  const raw = JSON.stringify(audit.body.items);
  assert.equal(raw.includes("敏感正文-甲"), false, "审计不写正文");
  assert.equal(raw.includes("敏感正文-乙"), false, "审计不写正文");
});

/** 发一条并等它被受理（上一轮还没释放占位时是 409，重试到 202）。 */
async function sendAccepted(cookie, sessionId, text) {
  for (let i = 0; i < 300; i += 1) {
    const sent = await api(`/api/guest/sessions/${sessionId}/messages`, {
      method: "POST", body: JSON.stringify({ text }), headers: { cookie },
    });
    if (sent.status !== 409) return sent;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("这一轮一直没释放占位");
}

// —— 5 发消息限流 ——

test("发消息限流：同一 guest user 每分钟 20 条，第 21 条 429 + Retry-After", async () => {
  const { cookie, sessionId, state } = await (async () => {
    const set = await pendingSet();
    return { ...set, state: await getSession(AGENT, set.sessionId) };
  })();
  // 每轮都立刻结束（stub 一开始就写完了），所以 20 次能连着发
  // `pendingSet()` 里那条"问题一"已经用掉 1 次额度 → 再发 19 条正好到 20。
  for (let i = 0; i < 19; i += 1) {
    const sent = await sendAccepted(cookie, sessionId, `第${i}条`);
    assert.equal(sent.status, 202, `第 ${i + 2} 条应是 202，实际 ${sent.status}：${JSON.stringify(sent.body)}`);
  }
  const blocked = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "第21条（应被挡）" }), headers: { cookie },
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error.code, "rate_limited");
  assert.ok(Number(blocked.headers.get("retry-after")) > 0, "要告诉访客还要等多久");
  assert.ok(state !== undefined);
});

test("限流按用户算：另一个访客不受影响", async () => {
  const a = await pendingSet();
  const registered = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: a.invite.code, username: "李四", email: "ls@example.com" }),
  });
  const otherCookie = cookieOf(registered);
  for (let i = 0; i < 20; i += 1) await sendAccepted(a.cookie, a.sessionId, `刷${i}`);
  const secondSession = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: otherCookie } });
  assert.equal(secondSession.status, 201);
  const other = await api(`/api/guest/sessions/${secondSession.body.sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "我是另一个访客" }), headers: { cookie: otherCookie },
  });
  assert.equal(other.status, 202, `另一个访客不该被前一个人的额度挡住：${JSON.stringify(other.body)}`);
});
