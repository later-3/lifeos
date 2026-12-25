// 0075 · T5b：`lifeos_bridge_reply`（代我回复）——判据 = 会话属主是我的 human 实体。
//
// 6+1 条 UT：
// 1 正例（落盘、作者=人、messageId、审计）/ 2 拒·ai 会话 / 3 拒·别的 human / 4 拒·访客会话（别人的）/
// 5 拒·空文本与超长 / 6 guest 轮工具集 + 守卫双断言 / 7「访客↔我」的会话必须能代发（正对本轮纠正）。
// 活性：把 ② 改成"有 link 就拒" → UT-7 红（C498 纪律：先证分叉）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { createAgent, ensureOwnerEntity } from "../src/agents.ts";

const AGENT = "lifeosagent";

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
const ownerToken = async () => {
  const { ensureOwnerUser, issueUserSession } = await import("../src/identity.ts");
  return issueUserSession(ensureOwnerUser().id).token;
};

let ownerId;
let ownerTool;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-bridge-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const entity = await ensureOwnerEntity();
  ownerId = entity.id;
  const { createSession, getSession } = await import("../src/agent-host.ts");
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const sessionId = await createSession(AGENT, process.cwd(), "workspace");
  await getSession(AGENT, sessionId);
  const tools = createAgentTools({
    agentId: AGENT, projectId: "workspace", sessionId, taskId: undefined, onEnterTask: async () => {},
  });
  ownerTool = tools.find((candidate) => candidate.name === "lifeos_bridge_reply");
  assert.ok(ownerTool !== undefined, "lifeos_bridge_reply 必须注册（agent 轮 unrestricted 可用）");
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

/** owner 的 human 会话（T2 透传建：owner 名下直接 createSession）。 */
async function ownerHumanSession() {
  const { createSession } = await import("../src/agent-host.ts");
  return await createSession(ownerId, process.cwd(), "workspace");
}

/** 访客（普通码）↔ 我的 human 实体的会话（guest_sessions.agent_id = ownerId）。 */
async function guestSessionWithHuman() {
  // 邀请码要求 Agent 已开 external——human 实体（ownerId）也要开（T5a 语义：同一开关）。
  const token = await ownerToken();
  await api(`/api/agents/${ownerId}/external`, {
    method: "PUT", headers: { cookie: `lifeos_session=${token}` }, body: JSON.stringify({ enabled: true }),
  });
  const invite = (await api("/api/guest/invites", {
    method: "POST",
    body: JSON.stringify({ allowed: [{ agentId: ownerId, projectId: "workspace" }], role: "viewer" }),
  })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: `访客${randomUUID().slice(0, 6)}`, email: `${randomUUID().slice(0, 6)}@example.com` }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const created = await api("/api/guest/sessions", {
    method: "POST", headers: { cookie: cookieOf(reg) }, body: JSON.stringify({ agentId: ownerId, projectId: "workspace" }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return { sessionId: created.body.sessionId, userId: reg.body.user.id, cookie: cookieOf(reg) };
}

test("UT-1 正例：属主是我的 human 会话 → 落 user 侧消息、作者=人、messageId 返回、审计留痕", async () => {
  const sessionId = await ownerHumanSession();
  const result = await ownerTool.execute("b-1", { sessionId, text: "我在的，稍后细说" });
  assert.equal(result.details.sessionId, sessionId);
  assert.equal(typeof result.details.messageId, "string");

  const { getSession } = await import("../src/agent-host.ts");
  const state = await getSession(ownerId, sessionId);
  const { displayMessagesOf } = await import("../src/agent-host.ts");
  const messages = displayMessagesOf(state);
  const mine = messages.find((message) => message.text === "我在的，稍后细说");
  assert.ok(mine !== undefined, "消息落盘");
  assert.equal(mine.id, result.details.messageId, "messageId = 会话条目 id");
  assert.equal(mine.role, "user", "user 侧消息（作者=人）");

  const row = openGuestDb().prepare("SELECT 1 FROM guest_audit WHERE action='human_bridge_reply' AND session_id=?").get(sessionId);
  assert.ok(row !== undefined, "审计 human_bridge_reply 留痕");
});

test("UT-2 拒：ai 会话（lifeosagent 名下）→ not_my_human_session（活性目标）", async () => {
  const { createSession } = await import("../src/agent-host.ts");
  const aiSession = await createSession(AGENT, process.cwd(), "workspace");
  // 活性分叉构造：往这条 ai 会话里写 OWNER_LANE 标记（模拟"有 lane 就放过"的判据会把它放过）。
  // 正确判据（属主=我的 human）必须仍拒——两条路径在此分叉。
  const state = await (await import("../src/agent-host.ts")).getSession(AGENT, aiSession);
  const { OWNER_LANE_ENTRY } = await import("../src/human-session.ts");
  state.session.sessionManager.appendCustomEntry(OWNER_LANE_ENTRY, { by: AGENT });
  await assert.rejects(
    async () => await ownerTool.execute("b-2", { sessionId: aiSession, text: "x" }),
    /not_my_human_session/,
    "ai 会话不是我的 human 实体（活性：判据改回按 lane 时这条必须红）",
  );
});

test("UT-3 拒：别的 human 实体名下的会话 → not_my_human_session", async () => {
  const other = `other-human-${randomUUID().slice(0, 6)}`;
  const dir = join(home, "agents", other);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "agent.json"), JSON.stringify({ schemaVersion: 1, id: other, name: "别人", kind: "human" }, null, 2));
  const { createSession } = await import("../src/agent-host.ts");
  const otherSession = await createSession(other, process.cwd(), "workspace");
  await assert.rejects(
    async () => await ownerTool.execute("b-3", { sessionId: otherSession, text: "x" }),
    /not_my_human_session/,
    "别人的 human 会话不能代发",
  );
});

test("UT-4 拒：别人的访客会话（guest_sessions.agent_id ≠ 我的 human）→ guest_session_forbidden", async () => {
  const invite = (await api("/api/guest/invites", {
    method: "POST",
    body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }] }),
  })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "访客X", email: "x@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const created = await api("/api/guest/sessions", {
    method: "POST", headers: { cookie: cookieOf(reg) }, body: JSON.stringify({ agentId: AGENT, projectId: "workspace" }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  // 这条 link.agentId = lifeosagent ≠ 我的 human id → ② 的"别人的访客会话"分支
  await assert.rejects(
    async () => await ownerTool.execute("b-4", { sessionId: created.body.sessionId, text: "x" }),
    /not_my_human_session|guest_session_forbidden/,
    "别人的访客会话不能代发（归属判据先命中 not_my_human_session；语义=不是你的会话）",
  );
});

test("UT-5 拒：空文本与超长 → invalid_request（上限 64KB，与 server.ts:1560 同值）", async () => {
  const sessionId = await ownerHumanSession();
  await assert.rejects(
    async () => await ownerTool.execute("b-5a", { sessionId, text: "   " }),
    /invalid_request/,
    "空文本拒绝",
  );
  await assert.rejects(
    async () => await ownerTool.execute("b-5b", { sessionId, text: "x".repeat(64 * 1024 + 1) }),
    /invalid_request/,
    "超长拒绝（>64KB）",
  );
});

test("UT-6 guest 轮拿不到：工具集不含 + 守卫 block（双保险）", async () => {
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }], role: "editor" }),
  })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "editor访客", email: "ed@example.com" }),
  });
  const inviteId = String(openGuestDb().prepare("SELECT invite_id FROM guest_users WHERE id = ?").get(reg.body.user.id).invite_id);
  const branch = [{
    type: "custom", customType: "lifeos_turn_origin",
    data: { kind: "guest", userId: reg.body.user.id, inviteId },
  }];

  // ① 工具集断言（guest 轮 TOOL_SETS 白名单外）
  const { allowedToolsOf } = await import("../src/tool-guard.ts");
  const allowed = allowedToolsOf({ kind: "guest", userId: reg.body.user.id, inviteId }, false);
  assert.ok(allowed !== undefined && !allowed.includes("lifeos_bridge_reply"), "guest 轮工具集不含 lifeos_bridge_reply");

  // ② 守卫断言（decideToolCall）
  const { decideToolCall } = await import("../src/tool-guard.ts");
  const verdict = decideToolCall({
    home, cwd: process.cwd(), branch, toolName: "lifeos_bridge_reply",
    params: { sessionId: "x", text: "y" },
  });
  assert.equal(verdict?.block, true, "守卫也必须 block（双保险）");
});

test("UT-7（本轮纠正）：「访客 ↔ 我」的会话必须能代发成功——按原顺序会 403 的那条", async () => {
  const guestThread = await guestSessionWithHuman();
  const sessionId = guestThread.sessionId;
  const result = await ownerTool.execute("b-7", { sessionId, text: "（代我回复）收到，明天给你结论" });
  assert.equal(result.details.sessionId, sessionId, "代发成功");

  const { readGuestSessionLink } = await import("../src/guest/sessions.ts");
  const link = readGuestSessionLink(sessionId);
  assert.equal(link?.agentId, ownerId, "这条会话的 guest_sessions.agent_id = 我的 human id");
});

test("UT-8（T9）拒：主人 lane → owner_lane_forbidden，文案指向 lifeos_message_owner + 审计留痕", async () => {
  // 先用 lifeos_message_owner 建一条真 lane（marker.by = lifeosagent，属主 = 我的 human）。
  const messageOwner = (await import("../src/agent-tools.ts")).createAgentTools({
    agentId: AGENT, projectId: "workspace",
  }).find((candidate) => candidate.name === "lifeos_message_owner");
  assert.ok(messageOwner !== undefined, "lifeos_message_owner 必须注册");
  const delivered = await messageOwner.execute("b-8", { text: "lane 种子消息" });
  const laneSession = delivered.details.sessionId;
  assert.equal(delivered.details.ownerId, ownerId);

  // bridge_reply 必须拒（活性：去掉 agent-tools 里的 lane 检查 → 本用例红）。
  await assert.rejects(
    async () => await ownerTool.execute("b-8r", { sessionId: laneSession, text: "想在 lane 里代主人发言" }),
    (error) => {
      const message = error instanceof Error ? error.message : String(error);
      return /owner_lane_forbidden/.test(message) && message.includes("lifeos_message_owner");
    },
    "主人 lane 拒绝且文案指向正确工具",
  );
  const row = openGuestDb().prepare("SELECT 1 FROM guest_audit WHERE action='human_bridge_reply_denied' AND session_id=?").get(laneSession);
  assert.ok(row !== undefined, "拒绝也审计留痕");
});
