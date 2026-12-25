// 0062 · T3：AI → owner 人实体投递 + 人的会话未读（复用 session-views）。
//
// 真服务器 + 真家目录（LIFEOS_HOME=mkdtemp，testing 2.1）；工具直接 `tool.execute`（不经模型）。
//
// 覆盖：
// - A1 投递落在人的 lane（一人一条：同 Agent 复用、不同 Agent 各一条），作者 = 该 Agent，无 assistant/turn；
// - A2 送达即**发 row 补丁**（带 unread）+ 行 `activity.state==="unread"`；`PUT /api/events/focus`（真 WS 连接）后清除；
// - A3 owner 在该会话回一条（T2 透传 + **T8′ 服务端派生**：lane 上发言 = 标记的 by 那个 Agent）→ 可读、与投递消息同作者；
// - A3b 无标记的人会话仍按本人（author=user）；客户端传 origin 仍 400（不开口子）；
// - A4 `resolvePeer` 拒人（send/delegate 同一判据），AI↔AI 不受影响；
// - A5 guest 轮调不到（tool-guard），活性：改坏守卫 → 必红。
//
// 活性（A6）：删掉 `deliverToOwner` 里的 `recordDeliveryUnread(...)` → A2（补丁 + unread）必红。已实测。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { createAgent, ensureOwnerEntity, readAgent } from "../src/agents.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { createAgentTools, LIFEOS_TOOL_NAMES } from "../src/agent-tools.ts";
import { policyOf } from "../src/tool-policy.ts";
import { TOOL_SETS } from "../src/authorize/tool.ts";
import { resolvePeer } from "../src/peer.ts";
import { decideToolCall } from "../src/tool-guard.ts";
import { TURN_ORIGIN_ENTRY } from "../src/turn-origin.ts";
import { subscribeBus } from "../src/events.ts";

const AGENT = "lifeosagent";

let home;
let server;
let base;
let ownerId;
let peerId;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-owner-delivery-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  ownerId = ensureOwnerUser().id;
  await ensureOwnerEntity();
  const peer = await createAgent({ name: "delivery-peer" });
  assert.ok("id" in peer && peer.created === true, `建对照 AI 失败：${JSON.stringify(peer)}`);
  peerId = peer.id;
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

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

function toolOf(agentId, name, projectId = "workspace") {
  const tool = createAgentTools({ agentId, projectId }).find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`工具不存在：${name}`);
  return tool;
}

const rows = async () => (await api(`/api/agents/${ownerId}/sessions`)).body.items;
const detail = async (sessionId) => await api(`/api/agents/${ownerId}/sessions/${sessionId}`);

/** 全局总线上的事件收集（`row` 是回合级事件，所有连接都收）。 */
function collectEvents() {
  const seen = [];
  const reg = subscribeBus({
    id: `owner-delivery-${Math.random().toString(36).slice(2)}`,
    focus: undefined,
    offer(event) { seen.push(event); return true; },
    overflowed() { throw new Error("不该过载"); },
  });
  reg.ready();
  return { seen, close: () => reg.close() };
}

/** 开一条真 WS 连接拿到 connectionId（focus 只对已存在的事件连接生效；同 focus-scope 用例手法）。 */
async function openConnection() {
  const { WebSocket } = await import("ws");
  const port = Number(new URL(base).port);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers: {} });
  const connectionId = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error("等不到快照")); }, 5000);
    ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.t !== "snapshot") return;
      clearTimeout(timer);
      resolve(frame.d.connectionId);
    });
    ws.on("error", reject);
  });
  return { ws, connectionId };
}

// ── A1：投递落在人的 lane ────────────────────────────────────────────

test("A1：AI 投递 → 人的会话可读（作者=该 Agent），无 assistant / 不 running / 无 turn；同 Agent 复用同一条 lane", async () => {
  const messageOwner = toolOf(AGENT, "lifeos_message_owner");
  const first = await messageOwner.execute("t1", { text: "主人，第一次汇报" });
  assert.equal(typeof first.details.sessionId, "string");
  assert.equal(first.details.created, true, "第一次投递新建了 lane");
  assert.equal(first.details.ownerId, ownerId);

  const again = await messageOwner.execute("t2", { text: "主人，第二次汇报" });
  assert.equal(again.details.sessionId, first.details.sessionId, "同一 Agent 复用同一条 lane");
  assert.equal(again.details.created, false);

  // 另一个 Agent → 自己的 lane（每 Agent 一条）。
  const otherAgent = toolOf(peerId, "lifeos_message_owner");
  const other = await otherAgent.execute("t3", { text: "peers 也有话说" });
  assert.notEqual(other.details.sessionId, first.details.sessionId, "不同的 AI 各一条 lane");

  const page = await detail(first.details.sessionId);
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.deepEqual(page.body.messages.map((item) => item.role), ["user", "user"], "只有消息，没有 assistant");
  const firstMessage = page.body.messages[0];
  assert.equal(firstMessage.text, "主人，第一次汇报");
  assert.equal(firstMessage.author?.kind, "agent", "作者投影 = 发消息的 Agent");
  assert.equal(firstMessage.author?.id, AGENT);
  assert.equal(firstMessage.author?.name, (await readAgent(AGENT))?.name);

  const row = (await rows()).find((item) => item.sessionId === first.details.sessionId);
  assert.ok(row !== undefined, "人的 lane 在列表里可见");
  assert.equal(row.entityKind, "human");
  assert.equal(row.counts.assistant, 0);
  assert.notEqual(row.activity.state, "running", "不 running");

  const turns = await api(`/api/agents/${ownerId}/sessions/${first.details.sessionId}/turns/last`);
  assert.equal(turns.body.turn, null, "没有回合");
});

// ── A2：未读 = 行补丁 + 行状态；打开后清除 ─────────────────────────────

test("A2：送达发 row 补丁（unread），行 activity=unread；PUT focus（真连接）后清除为 idle", async () => {
  const events = collectEvents();
  try {
    const delivered = await toolOf(AGENT, "lifeos_message_owner").execute("t4", { text: "有一条新消息" });
    const sessionId = delivered.details.sessionId;

    const patch = events.seen.find((event) => event.type === "row" && event.sessionId === sessionId);
    assert.ok(patch !== undefined, `送达必须发 row 补丁（刷新前也要看到未读）：${JSON.stringify(events.seen.map((e) => e.type))}`);
    assert.equal(patch.agentId, ownerId);
    assert.ok(patch.patch?.unread?.since !== undefined, "补丁带 unread.since");
    assert.equal(typeof patch.patch?.lastActivityAt, "string", "补丁带 lastActivityAt");

    const unreadRow = (await rows()).find((item) => item.sessionId === sessionId);
    assert.equal(unreadRow.activity.state, "unread", "行上出现未读");

    // 人"打开"该会话 = 既有焦点端点（T4 的入口）；focus 只对已连接的事件连接生效 → 开一条真 WS。
    const { ws, connectionId } = await openConnection();
    try {
      const focus = await api("/api/events/focus", {
        method: "PUT",
        body: JSON.stringify({ connectionId, agentId: ownerId, sessionId, visible: true }),
      });
      assert.equal(focus.status, 200, JSON.stringify(focus.body));
    } finally {
      ws.close();
    }

    const after = (await rows()).find((item) => item.sessionId === sessionId);
    assert.equal(after.activity.state, "idle", "打开后未读清除（复用 session-views，不造第二套）");
  } finally {
    events.close();
  }
});

// ── A3：owner 回一句（T2 透传）──────────────────────────────────────

test("A3：owner 在该 lane 回一条 → 可读；T8′：发言者由服务端派生为标记的 by（同 Agent）", async () => {
  const delivered = await toolOf(AGENT, "lifeos_message_owner").execute("t5", { text: "请回复我" });
  const sessionId = delivered.details.sessionId;

  const reply = await api(`/api/agents/${ownerId}/sessions/${sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "收到，谢谢" }),
  });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  assert.equal(reply.body.transport, "human", "人的回话仍走 T2 的透传路径");

  const page = await detail(sessionId);
  const tail = page.body.messages.slice(-2);
  // T8′：lane 上的发言（含不带身份的 POST）由服务端派生为 lane 标记的 by——
  // 活性：去掉 server.ts 人类分支的 origin 派生 → 这里第二条变回 user，本用例红。
  assert.deepEqual(tail.map((item) => item.author?.kind), ["agent", "agent"], "两条都归属 lane 的 Agent（by）");
  assert.deepEqual(tail.map((item) => item.text), ["请回复我", "收到，谢谢"]);
  assert.equal(tail[1]?.author?.id, AGENT, "派生自 marker.by");
});

test("A3b：T8′ 两边界——无标记会话仍按本人；客户端传 origin 仍 400", async () => {
  // ① 无标记：owner 新建普通会话 POST → author = user（本人）
  const { createSession } = await import("../src/agent-host.ts");
  const plain = await createSession(ownerId, process.cwd(), "workspace");
  const post = await api(`/api/agents/${ownerId}/sessions/${plain}/messages`, {
    method: "POST", body: JSON.stringify({ text: "我本人说的" }),
  });
  assert.equal(post.status, 201, JSON.stringify(post.body));
  const page = await detail(plain);
  const mine = page.body.messages.find((item) => item.text === "我本人说的");
  assert.equal(mine?.author?.kind, "user", "无标记 → 本人（活性：派生逻辑误伤无标记会话时这条红）");

  // ② 客户端传 origin → 400（不开口子；T8′ 后文案指向服务端派生）
  const delivered = await toolOf(AGENT, "lifeos_message_owner").execute("t5b", { text: "先投一条建 lane" });
  const withOrigin = await api(`/api/agents/${ownerId}/sessions/${delivered.details.sessionId}/messages`, {
    method: "POST", body: JSON.stringify({ text: "x", origin: { kind: "user" } }),
  });
  assert.equal(withOrigin.status, 400, JSON.stringify(withOrigin.body));
  assert.equal(withOrigin.body.error?.code, "invalid_request");
  assert.match(withOrigin.body.error?.message ?? "", /origin/);
});

// ── A4：resolvePeer 拒人（send/delegate 同一判据）──────────────────────

test("A4：resolvePeer 对人 → human_target；lifeos_send / lifeos_delegate 指向人 → 都拒；AI↔AI 不受影响", async () => {
  await ensureOwnerEntity();
  assert.deepEqual(await resolvePeer(AGENT, ownerId), { ok: false, code: "human_target" }, "人不是可派活的 Agent");
  const toPeer = await resolvePeer(AGENT, peerId);
  assert.equal(toPeer.ok, true, "AI → AI 照旧");

  // send：同一处 resolvePeer → 报错文案必须指路新工具（人能照着做）。
  const send = toolOf(AGENT, "lifeos_send");
  const sendError = await send.execute("t6", {
    agent: ownerId, message: "hi", session: { kind: "new" }, projectId: "workspace",
    featureId: "f-default", task: { kind: "one", taskId: "0001" }, receipt: "none",
  }).then(() => undefined, (error) => error);
  assert.ok(sendError !== undefined, "send 指向人必须失败");
  assert.match(sendError.message, /is a human/, `应报「这是人」：${sendError.message}`);
  assert.match(sendError.message, /lifeos_message_owner/, "文案要指路新工具");

  // delegate：同一处 resolvePeer（测它走的是同一个判据）。它要求会话上下文（汇合通知要投回发起方会话）。
  const created = await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST", body: "{}" });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const delegate = createAgentTools({ agentId: AGENT, projectId: "workspace", sessionId: created.body.sessionId })
    .find((tool) => tool.name === "lifeos_delegate");
  assert.ok(delegate !== undefined);
  const delegateOutcome = await delegate.execute("t7", {
    receipt: "none",
    children: [{ agent: ownerId, message: "hi", projectId: "workspace", featureId: "f-default", taskId: "0001" }],
  }).then((result) => JSON.stringify(result) + String(result.content?.[0]?.text ?? ""), (error) => String(error.message));
  assert.match(delegateOutcome, /is a human/, `delegate 目标是人同样被拒（同一判据）：${delegateOutcome.slice(0, 400)}`);
});

// ── A5：guest 调不到（守卫）───────────────────────────────────────────

test("A5：guest 轮调 lifeos_message_owner 被守卫拒；owner/agent 轮放行；TOOL_SETS 不含它", () => {
  // 夹具先断言被测对象存在（testing 2.26）。
  const registered = new Set(createAgentTools({ agentId: AGENT, projectId: "workspace" }).map((tool) => tool.name));
  assert.ok(registered.has("lifeos_message_owner"));
  assert.ok(LIFEOS_TOOL_NAMES.includes("lifeos_message_owner"));
  assert.equal(policyOf("lifeos_message_owner")?.access, "all");
  for (const [role, set] of Object.entries(TOOL_SETS)) {
    assert.ok(!set.includes("lifeos_message_owner"), `TOOL_SETS.${role} 不得包含它（包含即给 guest 开口子）`);
  }

  const originEntry = (data) => ({ type: "custom", customType: TURN_ORIGIN_ENTRY, data });
  const roleOf = () => "editor"; // 最强 guest 角色
  const guestBranch = [originEntry({ kind: "guest", userId: "gu-1", inviteId: "inv-editor" })];
  const blocked = decideToolCall({ home, cwd: home, branch: guestBranch, toolName: "lifeos_message_owner", params: {}, roleOf });
  assert.equal(blocked?.block, true, "guest 轮必须被拦");

  assert.equal(decideToolCall({ home, cwd: home, branch: [originEntry({ kind: "user" })], toolName: "lifeos_message_owner", params: {}, roleOf }), undefined);
  assert.equal(decideToolCall({ home, cwd: home, branch: [originEntry({ kind: "agent", agentId: AGENT })], toolName: "lifeos_message_owner", params: {}, roleOf }), undefined);
});


// ─────────── Task 0008：lane 的项目维 ───────────

test("B1 存量 lane 不动：marker 没有 projectId → 视为 workspace 且**复用**（同 sessionId、不新建）", async () => {
  const tool = toolOf(AGENT, "lifeos_message_owner", "workspace");
  const first = await tool.execute("b1-1", { text: "第一次" });
  const sessionId = first.details.sessionId;

  const dir = join(home, "agents", ownerId, "projects", "workspace", "sessions");
  const before = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  assert.ok(before.some((name) => name.includes(sessionId)), "前提：lane 文件在 workspace 项目目录里");

  // 把这一条 marker 改写成**旧形状**（不带 projectId）——模拟 0008 之前建的 lane
  const file = join(dir, before.find((name) => name.includes(sessionId)));
  const lines = (await readFile(file, "utf8")).split("\n").map((line) => {
    if (!line.includes("lifeos_owner_lane")) return line;
    const entry = JSON.parse(line);
    delete entry.data.projectId;
    return JSON.stringify(entry);
  });
  await writeFile(file, lines.join("\n"));

  const second = await tool.execute("b1-2", { text: "第二次" });
  assert.equal(second.details.sessionId, sessionId, "旧 marker（无 projectId）必须复用，不得重建 lane");
  const after = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  assert.equal(after.length, before.length, "jsonl 文件数不变（没有新建会话）");
});

test("B2 跨项目不串线：同一 Agent 在 lifeos 与 workspace 各一条 lane，文件落在各自项目目录（位置型）", async () => {
  const wsTool = toolOf(AGENT, "lifeos_message_owner", "workspace");
  const lifeosTool = toolOf(AGENT, "lifeos_message_owner", "lifeos");

  const ws = await wsTool.execute("b2-1", { text: "workspace 项目的一条" });
  const lifeos = await lifeosTool.execute("b2-2", { text: "lifeos 项目的一条" });
  assert.notEqual(ws.details.sessionId, lifeos.details.sessionId, "不同项目必须是不同 lane");
  assert.equal(ws.details.projectId, "workspace");
  assert.equal(lifeos.details.projectId, "lifeos");

  // 位置型断言：每条会话文件必须落在**它自己项目**的 sessions 目录里（只断言 id 会漏掉错目录）
  const read = async (pid) => (await readdir(join(home, "agents", ownerId, "projects", pid, "sessions")).catch(() => []))
    .filter((name) => name.endsWith(".jsonl"));
  const wsFiles = await read("workspace");
  const lifeosFiles = await read("lifeos");
  assert.ok(wsFiles.some((name) => name.includes(ws.details.sessionId)), "workspace lane 落在 workspace 项目目录");
  assert.ok(lifeosFiles.some((name) => name.includes(lifeos.details.sessionId)), "lifeos lane 落在 lifeos 项目目录");
  assert.ok(!wsFiles.some((name) => name.includes(lifeos.details.sessionId)), "lifeos 的会话不得出现在 workspace 目录");

  // 再发一次仍然复用（同项目幂等）
  const again = await lifeosTool.execute("b2-3", { text: "lifeos 再一条" });
  assert.equal(again.details.sessionId, lifeos.details.sessionId, "同项目复用同一条 lane");
});

test("B3 laneProjectOf：缺省/空串 → workspace；有值原样", async () => {
  const { laneProjectOf } = await import("../src/human-session.ts");
  assert.equal(laneProjectOf({}), "workspace");
  assert.equal(laneProjectOf({ projectId: "" }), "workspace");
  assert.equal(laneProjectOf({ projectId: "   " }), "workspace");
  assert.equal(laneProjectOf({ projectId: " lifeos " }), "lifeos");
});
