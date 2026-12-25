// lifeos_session_abort（f-zdtamigmw11n C1）：打断工具的四层主体鉴权 + HTTP abort owner-only。
//
// 验收映射：
// - 四层主体正反用例（L1 发起者 / L2 派活方 / L3 归属者 / L4 管理员；无关 Agent 拒、无 origin 拒）；
// - purgeQueue 默认清队列 / false 只 abort；idle 态如实（aborted:false + reason:"idle"，不是错误）；
// - HTTP abort：owner（含本机匿名）通、访客 403（owner-only 第二刀）；
// - 活性（testing 2.4）：摘四层判据 → 无关 Agent 用例必红；摘 owner-only → 访客用例必红（三要素记 Task log）。
//
// 鉴权过了的错误是 session_not_found（abortSession 透传），鉴权拒的是 forbidden——用错误类型区分“判据过没过”。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { enqueue } from "../src/session-queue.ts";
import { readQueue } from "../src/session-queue.ts";
import { createAgentTools, LIFEOS_TOOL_NAMES } from "../src/agent-tools.ts";

const STAMP = "2026-12-25T00-00-00-000Z";

/** 造一条带 origin 条目的会话文件（Pi jsonl 形状；scope 预置以免 getSession 补写）。 */
async function makeSession(agentId, sessionId, origins) {
  const home = process.env.LIFEOS_HOME;
  const dir = join(home, "agents", agentId, "projects", "lifeos", "sessions");
  await mkdir(dir, { recursive: true });
  const lines = [JSON.stringify({ type: "session", id: sessionId, cwd: home, timestamp: STAMP })];
  lines.push(JSON.stringify({
    type: "message", id: "e0", parentId: null, timestamp: STAMP,
    message: { role: "user", content: [{ type: "text", text: "干" }], timestamp: Date.now() },
  }));
  let prev = "e0";
  origins.forEach((data, index) => {
    const id = `o${index}`;
    lines.push(JSON.stringify({
      type: "custom", id, parentId: prev, timestamp: STAMP,
      customType: "lifeos_turn_origin", data: { ...data, at: STAMP },
    }));
    prev = id;
  });
  lines.push(JSON.stringify({
    type: "custom", id: "e-scope", parentId: prev, timestamp: STAMP,
    customType: "lifeos_active_scope",
    data: { projectId: "lifeos", featureId: "f-default", taskId: "0001", at: STAMP },
  }));
  await writeFile(join(dir, `${STAMP}_${sessionId}.jsonl`), lines.join("\n") + "\n", "utf8");
}

/** 目标会话的常见形状：coder 派的一条 child（最后一轮是 coder 发起的派活轮）。 */
const CHILD_ORIGIN = { kind: "agent", agentId: "coder", initiatorSessionId: "callee-1", via: "lifeos_send" };

let home;
let server;
let base;
let tools;

const abortTool = () => {
  const tool = tools.find((candidate) => candidate.name === "lifeos_session_abort");
  if (tool === undefined) throw new Error("工具不存在：lifeos_session_abort");
  return tool;
};
const run = async (params) => await abortTool().execute("test-call", params);
/** 鉴权该拒（forbidden）；反之“鉴权过了”走到 abortSession。 */
const rejectsForbidden = async (tool, params, message) => {
  await tool.execute("test-call", params).then(
    () => assert.fail(`${message}：应 forbidden`),
    (error) => assert.match(String(error), /forbidden/, message),
  );
};
/** 鉴权该放行：L3/L4 短路路径不装载目标 → abortSession 透传 not-found（不是 forbidden）。 */
const rejectsNotFound = async (tool, params, message) => {
  await tool.execute("test-call", params).then(
    () => assert.fail(`${message}：应透传 not-found`),
    (error) => assert.match(String(error), /session_not_found/, message),
  );
};
/** 鉴权该放行且目标已被装载（L1/L2 要读目标 branch）：abortSession 走 idle，工具成功返回。 */
const resolvesIdle = async (tool, params, message) => {
  const result = await tool.execute("test-call", params);
  assert.equal(result.details.aborted, false, `${message}：夹具会话没在跑 → idle 如实`);
  assert.equal(result.details.reason, "idle", message);
};

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-abort-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  ({ server, base } = await startOn(home));
  tools = createAgentTools({ agentId: "coder", projectId: "lifeos", sessionId: "callee-1" });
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

test("工具注册：all 档在清单里，位置与策略表一致，说明含四层判据与三态", () => {
  assert.ok(LIFEOS_TOOL_NAMES.includes("lifeos_session_abort"), "策略表（= allowlist）里有 lifeos_session_abort");
  assert.ok(tools.some((tool) => tool.name === "lifeos_session_abort"), "工具集里有它");
  const tool = abortTool();
  assert.ok(tool.description.includes("owner-only"), "description 写明 HTTP 是 owner-only、Agent 走本工具");
  assert.ok(tool.description.includes("idle"), "description 写明 idle 三态");
  assert.ok(tool.description.includes("purgeQueue"), "description 写明清队列默认值");
  assert.ok(tool.promptGuidelines.some((g) => g.includes("打断")), "promptGuidelines 有「打断而非发消息」条文");
});

test("L1 当前轮发起者：同一 Agent 的派活轮能停自己的 child（成功→idle 如实）", async () => {
  await makeSession("coder", "sid-l1", [CHILD_ORIGIN]);
  // 调用者会话 callee-1：当前轮是 coder 另一个 child 的回执到达（归约 agent/coder）。
  // 注：CHILD_ORIGIN.initiatorSessionId === ctx.sessionId，本用例 L1/L2 均可命中——纯 L1 由下一条用例守护。
  await makeSession("coder", "callee-1", [{ kind: "agent", agentId: "coder", initiatorSessionId: "other-child", receipt: true }]);
  await resolvesIdle(abortTool(), { agent: "coder", sessionId: "sid-l1" }, "coder 派活轮停自己的 child 应放行");
});

test("L1 纯判据：同 Agent 另一会话派的 child（initiatorSessionId ≠ 调用者会话，L2 不中）", async () => {
  // 目标 child 是 coder 从 callee-9 派的；调用者在 callee-1——L2 的 initiatorSessionId 比对不命中，
  // 只有 L1 的 agentId 分支（actor.agentId === ctx.agentId）能放行。变异摘掉 agentId 分支时本用例必红。
  await makeSession("coder", "sid-l1-pure", [{ kind: "agent", agentId: "coder", initiatorSessionId: "callee-9", via: "lifeos_send" }]);
  await makeSession("coder", "callee-1-pure", [{ kind: "agent", agentId: "coder", initiatorSessionId: "other-child", receipt: true }]);
  const pureTools = createAgentTools({ agentId: "coder", projectId: "lifeos", sessionId: "callee-1-pure" });
  const pureTool = pureTools.find((candidate) => candidate.name === "lifeos_session_abort");
  await resolvesIdle(pureTool, { agent: "coder", sessionId: "sid-l1-pure" }, "同 Agent 的 agentId 分支应放行（与 L2 可区分）");
});

test("L1 跨 Agent 回执轮：arch 处理 coder 回执的那轮，仍是派活发起方", async () => {
  await makeSession("arch", "sid-l1b", [{ kind: "agent", agentId: "arch", initiatorSessionId: "arch-1", via: "lifeos_send" }]);
  // arch-1 的当前轮是 coder 发来的回执（origin 地址对称）→ 调用者归约 agent/coder；
  // 但目标最后一条 origin 是 arch 派活（归约 agent/arch === ctx.agentId）→ L1 命中。
  const archTools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-1" });
  const tool = archTools.find((candidate) => candidate.name === "lifeos_session_abort");
  await makeSession("arch", "arch-1", [{ kind: "agent", agentId: "coder", initiatorSessionId: "callee-1", receipt: true }]);
  await resolvesIdle(tool, { agent: "arch", sessionId: "sid-l1b" }, "L1 跨 Agent（发起方归约命中）应放行");
});

test("L2 派活发起方：目标会话后来被用户插话，派活方会话仍可停", async () => {
  // 目标会话 origins：arch 派活在前、用户插话在后（最后一条 origin=user → L1 归约 owner≠agent/arch）。
  await makeSession("coder", "sid-l2", [
    { kind: "agent", agentId: "arch", initiatorSessionId: "arch-1", via: "lifeos_send" },
    { kind: "user" },
  ]);
  // 调用者 arch-1：此刻跑的是回执轮（caller 归约 agent/coder）；L1 不中；L2 靠目标 origin 的 initiatorSessionId 命中。
  const archTools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-1" });
  const tool = archTools.find((candidate) => candidate.name === "lifeos_session_abort");
  await makeSession("arch", "arch-1", [{ kind: "agent", agentId: "coder", initiatorSessionId: "callee-1", receipt: true }]);
  await resolvesIdle(tool, { agent: "coder", sessionId: "sid-l2" }, "L2 派活发起方应放行");
});

test("L3 归属者：owner 快速通道（用户在 agent 会话里发起的轮）", async () => {
  await makeSession("coder", "sid-l3", [CHILD_ORIGIN]);
  // 调用者会话必须是**从未被装载**的独立会话：callee-1 在前面的用例已被 getSession 装进内存，
  // 磁盘覆盖写不影响内存态（reviewer rc_my2rk2x0_3de8llm5 的假覆盖证据）。
  // 先新进程语义写文件，再由本轮工具执行时装载 → origin=[user] 归约 owner → L3 快速通道。
  await makeSession("coder", "callee-l3-owner", [{ kind: "user" }]);
  const ownerTools = createAgentTools({ agentId: "coder", projectId: "lifeos", sessionId: "callee-l3-owner" });
  const ownerTool = ownerTools.find((candidate) => candidate.name === "lifeos_session_abort");
  // L3 短路在装载目标之前 return → abortSession 透传 not-found（与 L4 同款断言）。
  await rejectsNotFound(ownerTool, { agent: "coder", sessionId: "sid-l3" }, "owner 轮应放行（短路透传）");
});

test("L4 管理员：Life Agent（holdsTool 唯一判据）无 origin 也可停", async () => {
  await makeSession("coder", "sid-l4", [CHILD_ORIGIN]);
  const lifeTools = createAgentTools({ agentId: "lifeosagent", projectId: "workspace", sessionId: "life-1" });
  const tool = lifeTools.find((candidate) => candidate.name === "lifeos_session_abort");
  await tool.execute("test-call", { agent: "coder", sessionId: "sid-l4" }).then(
    () => assert.fail("L4 应走 abortSession"),
    (error) => assert.match(String(error), /session_not_found/, "L4 管理员应放行（短路不装载目标 → 透传 not-found）"),
  );
});

test("无关 Agent 拒：reviewer 的派活轮停不了 coder 的 child（四层全不匹配）", async () => {
  await makeSession("coder", "sid-deny", [CHILD_ORIGIN]);
  const reviewerTools = createAgentTools({ agentId: "reviewer", projectId: "lifeos", sessionId: "rev-1" });
  const tool = reviewerTools.find((candidate) => candidate.name === "lifeos_session_abort");
  await makeSession("reviewer", "rev-1", [{ kind: "agent", agentId: "arch", initiatorSessionId: "arch-9", via: "lifeos_send" }]);
  await tool.execute("test-call", { agent: "coder", sessionId: "sid-deny" }).then(
    () => assert.fail("无关 Agent 应拒"),
    (error) => assert.match(String(error), /forbidden.*四层判据全不匹配/, "拒文案要列四层判据"),
  );
});

test("无 origin（none）拒：fail-closed", async () => {
  await makeSession("coder", "sid-none", [CHILD_ORIGIN]);
  const plainTools = createAgentTools({ agentId: "reviewer", projectId: "lifeos", sessionId: "rev-none" });
  const tool = plainTools.find((candidate) => candidate.name === "lifeos_session_abort");
  await tool.execute("test-call", { agent: "coder", sessionId: "sid-none" }).then(
    () => assert.fail("无 origin 应拒"),
    (error) => assert.match(String(error), /forbidden/, "none（最严）应拒"),
  );
});

test("guest 名下会话：调用者 guest 归属命中放行，别的 guest 拒", async () => {
  // 造访客名下会话：guest_sessions link（owner_principal=user:<uid>）。
  const { insertLink } = await import("../src/guest/sessions.ts");
  insertLink({
    sessionId: "sid-guest", agentId: "coder", projectId: "lifeos", userId: "gu-owner-of-it", inviteId: "inv-1",
    createdAt: STAMP, lastActiveAt: STAMP,
  });
  // 调用者 guest：目标会话最后 origin=guest/gu-owner-of-it → L1（也 L3）命中。
  await makeSession("coder", "sid-guest", [{ kind: "guest", userId: "gu-owner-of-it", inviteId: "inv-1" }]);
  const guestTools = createAgentTools({ agentId: "coder", projectId: "lifeos", sessionId: "guest-caller" });
  const tool = guestTools.find((candidate) => candidate.name === "lifeos_session_abort");
  // guest 轮在真实运行时拿不到本工具（tool-guard）；这里直接调 execute 验判据本身。
  await makeSession("coder", "guest-caller", [{ kind: "guest", userId: "gu-owner-of-it", inviteId: "inv-1" }]);
  // guest 命中 L3（owner_principal 相等）→ 短路不装载目标 → abortSession 透传 not-found。
  await rejectsNotFound(tool, { agent: "coder", sessionId: "sid-guest" }, "guest 停自己名下的会话应放行（短路透传）");
  // 另一个 guest → 拒。
  await makeSession("coder", "guest-other", [{ kind: "guest", userId: "gu-someone-else", inviteId: "inv-2" }]);
  const otherTools = createAgentTools({ agentId: "coder", projectId: "lifeos", sessionId: "guest-other" });
  const otherTool = otherTools.find((candidate) => candidate.name === "lifeos_session_abort");
  await rejectsForbidden(otherTool, { agent: "coder", sessionId: "sid-guest" }, "别的 guest 应拒");
});

// ── 语义（真服务内存态）+ HTTP owner-only ─────────────────────────────

test("idle 如实 + purgeQueue 默认清队列 / false 只 abort", async () => {
  const created = await (await fetch(`${base}/api/agents/lifeosagent/projects/workspace/sessions`, { method: "POST" })).json();
  const sid = created.sessionId;
  await enqueue("lifeosagent", sid, { text: "排队一", from: { kind: "user" } });
  await enqueue("lifeosagent", sid, { text: "排队二", from: { kind: "user" } });

  // idle：不是错误，aborted:false + reason:"idle"
  const lifeTools = createAgentTools({ agentId: "lifeosagent", projectId: "workspace", sessionId: "life-1" });
  const tool = lifeTools.find((candidate) => candidate.name === "lifeos_session_abort");
  const idle = await tool.execute("test-call", { agent: "lifeosagent", sessionId: sid });
  assert.equal(idle.details.aborted, false, "空闲会话没有可打断的轮");
  assert.equal(idle.details.reason, "idle", "idle 要如实标注");
  assert.equal(idle.details.removed, 2, "默认清队列：removed=2");
  assert.deepEqual((await readQueue("lifeosagent", sid)).items, [], "队列被清空");

  // purgeQueue=false：只 abort、队列保留
  await enqueue("lifeosagent", sid, { text: "保留我", from: { kind: "user" } });
  const keep = await tool.execute("test-call", { agent: "lifeosagent", sessionId: sid, purgeQueue: false });
  assert.equal(keep.details.purgeQueue, false);
  assert.equal(keep.details.removed, undefined, "不清队列就没有 removed");
  assert.equal((await readQueue("lifeosagent", sid)).items.length, 1, "队列保留");
  // 清场：把测试队列清掉，不污染后续用例
  await tool.execute("test-call", { agent: "lifeosagent", sessionId: sid });
});

test("HTTP abort：owner（本机匿名）通；访客 403（owner-only 第二刀）", async () => {
  const created = await (await fetch(`${base}/api/agents/lifeosagent/projects/workspace/sessions`, { method: "POST" })).json();
  const sid = created.sessionId;
  const ok = await api(`/api/agents/lifeosagent/sessions/${sid}/abort`, { method: "POST" });
  assert.equal(ok.status, 200, `owner 通道应通：${JSON.stringify(ok.body)}`);

  // 访客：注册 + bearer → 403
  await api("/api/agents/lifeosagent/external", { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] }) })).body;
  const registered = await api("/api/guest/register", { method: "POST", body: JSON.stringify({ code: invite.code, username: "abort访客", email: "abort@example.com" }) });
  assert.equal(registered.status, 200);
  const denied = await api(`/api/agents/lifeosagent/sessions/${sid}/abort`, {
    method: "POST", headers: { authorization: `Bearer ${registered.body.token}` },
  });
  assert.equal(denied.status, 403, `访客应 403：${JSON.stringify(denied.body)}`);
  assert.equal(denied.body.error.code, "forbidden");
});
