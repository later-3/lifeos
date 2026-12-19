// 0074 · T5a：human 进 allow-list（分享我自己）——6+3 条 UT。
//
// 覆盖：validateScopes 两向（human 可分享 / 未开 external 不可）、describeScopes 真实 label、
// sendGuestMessage 打 human（落消息 + 人侧未读 + 无 turn + 形状与 ai 一致）、visibleMessagesOf 两类
// （访客自己的 user / 人与 AI 的 assistant）、pendingReply 恒 false 但字段在、sessionRowOf entityKind 真实、
// 入口存在（PUT external 对 human 可写）。
// 活性见各用例注释（entityKind 硬编码 / shareable 恒 true / "其余→assistant"改回 continue 各有对应红）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";

const AGENT = "lifeosagent";
const HUMAN = "me";

let home;
let server;
let base;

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
const withCookie = (cookie) => ({ headers: { cookie } });

const ownerToken = async () => {
  const { ensureOwnerUser, issueUserSession } = await import("../src/identity.ts");
  return issueUserSession(ensureOwnerUser().id).token;
};

/** 造一个 human 实体并打开对外开关（实体文件 = agent.json，与 ai 同形；直接写文件——createAgent 只建 ai）。 */
async function makeHuman() {
  const { mkdir } = await import("node:fs/promises");
  const dir = join(home, "agents", HUMAN);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "agent.json"), JSON.stringify({
    schemaVersion: 1, id: HUMAN, name: "我", description: "分享我自己", kind: "human",
  }, null, 2));
  const token = await ownerToken();
  const opened = await api(`/api/agents/${HUMAN}/external`, {
    method: "PUT", headers: { cookie: `lifeos_session=${token}` }, body: JSON.stringify({ enabled: true }),
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  return opened.body;
}

async function makeInviteWithHuman() {
  const token = await ownerToken();
  const response = await api("/api/guest/invites", {
    method: "POST", headers: { cookie: `lifeos_session=${token}` },
    body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }, { agentId: HUMAN, projectId: "workspace" }] }),
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body;
}

async function registerGuest(invite, over = {}) {
  return await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: invite.code, username: "外部访客", email: "ext@example.com", ...over }),
  });
}

let shared;
before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-human-share-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  await makeHuman();
  const invite = await makeInviteWithHuman();
  const reg = await registerGuest(invite);
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  shared = { invite, cookie: cookieOf(reg), userId: reg.body.user.id };
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

test("UT-9 入口存在：PUT external 用 readAgent，human 实体可写、读回 true（before 里已开，这里显式断言）", async () => {
  const token = await ownerToken();
  const read = await api(`/api/agents/${HUMAN}`, { headers: { cookie: `lifeos_session=${token}` } });
  assert.equal(read.body.external?.enabled, true, "human 的对外开关开着（分享我自己唯一入口可达）");
  // 结构断言：guest/routes 的 PUT external 用 readAgent（不是 listAgents——那是 ai 名册，会漏 human）。
  const text = await readFile(join(process.cwd(), "src", "guest", "routes.ts"), "utf8");
  const idx = text.indexOf('app.put("/api/agents/:id/external"');
  const block = text.slice(idx, idx + 400);
  assert.match(block, /readAgent\(/, "PUT external 必须用 readAgent（按 id 读实体）");
});

test("UT-1 validateScopes：human 已开 external 可分享；未开的 human → agent_not_external（两向）", async () => {
  // 已开：注册成功本身就是 validateScopes 放行的证据（before）；这里再显式验证"未开"方向。
  const hiddenDir = join(home, "agents", "hidden-human");
  await mkdir(hiddenDir, { recursive: true });
  await writeFile(join(hiddenDir, "agent.json"), JSON.stringify({
    schemaVersion: 1, id: "hidden-human", name: "未开放的我", kind: "human",
  }, null, 2)); // 不开 external
  const token = await ownerToken();
  const denied = await api("/api/guest/invites", {
    method: "POST", headers: { cookie: `lifeos_session=${token}` },
    body: JSON.stringify({ allowed: [{ agentId: "hidden-human", projectId: "workspace" }] }),
  });
  assert.equal(denied.status, 400, JSON.stringify(denied.body));
  assert.equal(denied.body.error.code, "agent_not_external", "未开的 human 与 ai 同语义");
});

test("UT-2 describeScopes：human 的 label = 实体显示名（不是 undefined）", async () => {
  const scopes = await api("/api/guest/scopes", withCookie(shared.cookie));
  assert.equal(scopes.status, 200);
  const human = scopes.body.items.find((item) => item.agentId === HUMAN);
  assert.ok(human !== undefined, `human 要在 scopes 列表里：${JSON.stringify(scopes.body.items)}`);
  assert.equal(human.agentName, "我", "label 用实体显示名");
});

async function ensureHumanSession() {
  const created = await api("/api/guest/sessions", {
    method: "POST", headers: { cookie: shared.cookie }, body: JSON.stringify({ agentId: HUMAN, projectId: "workspace" }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.sessionId;
}

test("UT-3 sendGuestMessage 打 human：落消息 + 人侧未读 +1 + 无 turn + 响应形状与 ai 一致", async () => {
  const sessionId = await ensureHumanSession();
  const { grantsOf } = await import("../src/grants.ts");
  const before = await api(`/api/guest/sessions/${sessionId}`, withCookie(shared.cookie));

  const sent = await api(`/api/guest/sessions/${sessionId}/messages`, {
    method: "POST", headers: { cookie: shared.cookie }, body: JSON.stringify({ text: "在吗？" }),
  });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  // 形状与 ai 逐字段一致（同字段同名同类型）
  assert.deepEqual(Object.keys(sent.body).sort(), ["messageId", "state"]);
  assert.equal(typeof sent.body.messageId, "string");
  assert.equal(sent.body.state, "approved", "human 无待批准语义");

  // 人侧未读 +1（T3 机制：recordDeliveryUnread 写 sessionViews 终态 + 行补丁）。
  // 直接读 sessionViews 的 unread 索引（与主人侧列表同源），不打 HTTP（行建时序不影响事实）。
  const { sessionViewsOf } = await import("../src/session-views.ts");
  const unreadIds = sessionViewsOf().unread().map((item) => item.sessionId);
  assert.ok(unreadIds.includes(sessionId), `人侧未读应含该会话：${JSON.stringify(unreadIds)}`);

  // 无 turn：会话分支里没有 assistant 消息
  const messages = await api(`/api/guest/sessions/${sessionId}/messages`, withCookie(shared.cookie));
  assert.equal(messages.body.items.some((item) => item.role === "assistant" && item.text !== "在吗？"), false,
    "human 会话不该有 assistant 生成内容");
  assert.ok(messages.body.items.some((item) => item.role === "user" && item.text === "在吗？"), "访客自己的消息在");
});

test("UT-7（活性目标）人写一条 → 访客能看到：role=assistant、id=条目 id、无需审批", async () => {
  const sessionId = await ensureHumanSession();
  const { appendHumanMessage } = await import("../src/human-session.ts");
  const { getSession } = await import("../src/agent-host.ts");
  const state = await getSession(HUMAN, sessionId);
  const written = appendHumanMessage({
    agentId: HUMAN, sessionId, text: "我在的，说吧", session: state,
    origin: { kind: "user" },                       // 人自己写的（owner 投影）
  });
  const messages = await api(`/api/guest/sessions/${sessionId}/messages`, withCookie(shared.cookie));
  const reply = messages.body.items.find((item) => item.text === "我在的，说吧");
  assert.ok(reply !== undefined, `人的回复必须在访客窗口里：${JSON.stringify(messages.body.items)}`);
  assert.equal(reply.role, "assistant", "人与 AI 送达都按 assistant 投影");
  assert.equal(reply.id, written.messageId, "id = 会话条目 id");
});

test("UT-8 AI 送达（origin kind agent）写进同一会话 → 也按 assistant 投影（不冒充访客的话）", async () => {
  const sessionId = await ensureHumanSession();
  const { appendHumanMessage } = await import("../src/human-session.ts");
  const { getSession } = await import("../src/agent-host.ts");
  const state = await getSession(HUMAN, sessionId);
  appendHumanMessage({
    agentId: HUMAN, sessionId, text: "（Agent 送达）任务跑完了", session: state,
    origin: { kind: "agent", agentId: AGENT },
  });
  const messages = await api(`/api/guest/sessions/${sessionId}/messages`, withCookie(shared.cookie));
  const delivered = messages.body.items.find((item) => item.text === "（Agent 送达）任务跑完了");
  assert.ok(delivered !== undefined, "AI 送达要在访客窗口里");
  assert.equal(delivered.role, "assistant", "按 assistant 投影（不冒充访客自己的话）");
});

test("UT-4 human 会话：pendingReply 恒 false 但字段必须在", async () => {
  const sessionId = await ensureHumanSession();
  const detail = await api(`/api/guest/sessions/${sessionId}`, withCookie(shared.cookie));
  assert.equal(detail.status, 200);
  assert.equal(detail.body.pendingReply, false, "恒 false（人没有待批准）");
  assert.ok("pendingReply" in detail.body, "字段必须在（形状不变）");
});

test("UT-5 sessionRowOf：human 会话 entityKind === human（ai 对照 ai）", async () => {
  const humanSession = await ensureHumanSession();
  const aiSession = (await api("/api/guest/sessions", {
    method: "POST", headers: { cookie: shared.cookie }, body: JSON.stringify({ agentId: AGENT, projectId: "workspace" }),
  }).then((r) => r.body.sessionId));
  const humanDetail = await api(`/api/guest/sessions/${humanSession}`, withCookie(shared.cookie));
  assert.equal(humanDetail.body.entityKind, "human");
  const aiDetail = await api(`/api/guest/sessions/${aiSession}`, withCookie(shared.cookie));
  assert.equal(aiDetail.body.entityKind, "ai", "ai 会话照旧");
});

test("UT-6 A4：GET /api/agents 不含 human（listAgents 语义不动）", async () => {
  const agents = await api("/api/agents");
  assert.equal(agents.body.items.some((item) => item.id === HUMAN), false, "Agent 列表不含 human");
});
