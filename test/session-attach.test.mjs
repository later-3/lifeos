// `lifeos_session_attach`（Task 0005 · 跨 Agent 子树的 manual 边）。
//
// 活性：
// - 去掉"会话必须存在"的检查 → A-2 红（挂了一条永远读不到的边）；
// - 去掉幂等判据 → A-3 红（同一条会话挂两次 → 前端两行）；
// - 把边写到**子会话**而不是父会话 → A-1 红（父的树里依然没有它）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, getSession } from "../src/agent-host.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { childLinksFromBranch } from "../src/child-link.ts";

const rejects = async (promise, pattern) => {
  await promise.then(() => assert.fail(`期望抛错但不抛：${pattern}`), (error) => assert.match(String(error?.message ?? error), pattern));
};

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-attach-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "alpha", name: "Alpha" });
  await createAgent({ id: "beta", name: "Beta" });
  await mkdir(join(home, "projects", "lifeos"), { recursive: true });
  await writeFile(join(home, "projects", "lifeos", "project.json"),
    JSON.stringify({ schemaVersion: 1, id: "lifeos", name: "lifeos", path: join(home, "fake-project") }), "utf8");

  const rootSid = await createSession("alpha", home, "workspace");
  const rootState = await getSession("alpha", rootSid);
  assert.ok(rootState !== undefined);
  // 一条别人的会话：建在 beta 名下（跨 Agent）
  const betaSid = await createSession("beta", home, "workspace");
  return { home, rootSid, rootState, betaSid };
}

const toolsFor = (state, agentId, sessionId) => createAgentTools({
  agentId, projectId: "workspace", sessionId,
  sessionEntries: state.session.sessionManager,
});

test("A-1 manual 边写在**父会话**里，指向子会话（跨 Agent）", async () => {
  const { rootSid, rootState, betaSid } = await fixture();
  const attach = toolsFor(rootState, "alpha", rootSid).find((tool) => tool.name === "lifeos_session_attach");
  assert.ok(attach !== undefined, "lifeos_session_attach 必须注册");

  const result = await attach.execute("call-1", { sessionId: betaSid, agentId: "beta" });
  assert.equal(result.details.attached, true);
  assert.equal(result.details.sessionId, betaSid);

  const links = childLinksFromBranch(rootState.session.sessionManager.getBranch());
  assert.equal(links.length, 1, "边记在父会话上（子会话的文件不动）");
  assert.equal(links[0].sessionId, betaSid);
  assert.equal(links[0].agentId, "beta");
  assert.equal(links[0].origin, "manual");
  assert.equal(links[0].toolCallId, undefined, "manual 边没有工具调用 id");
});

test("A-2 【活性·存证】子会话不存在 → session_not_found，不留坏边", async () => {
  const { rootSid, rootState } = await fixture();
  const attach = toolsFor(rootState, "alpha", rootSid).find((tool) => tool.name === "lifeos_session_attach");
  await rejects(attach.execute("call-2", { sessionId: "s-nope" }), /session_not_found/);
  assert.deepEqual(childLinksFromBranch(rootState.session.sessionManager.getBranch()), [], "错误要错在写入时");
});

test("A-3 幂等：重复挂同一条会话 → 不重复写边", async () => {
  const { rootSid, rootState, betaSid } = await fixture();
  const attach = toolsFor(rootState, "alpha", rootSid).find((tool) => tool.name === "lifeos_session_attach");
  const first = await attach.execute("call-3", { sessionId: betaSid, agentId: "beta" });
  assert.equal(first.details.attached, true);
  const second = await attach.execute("call-4", { sessionId: betaSid, agentId: "beta" });
  assert.equal(second.details.attached, false, "第二次什么都不改");
  assert.equal(childLinksFromBranch(rootState.session.sessionManager.getBranch()).length, 1,
    "两条边会让前端把同一会话挂两次");
});

test("A-4 拒绝把会话挂到它自己下面", async () => {
  const { rootSid, rootState } = await fixture();
  const attach = toolsFor(rootState, "alpha", rootSid).find((tool) => tool.name === "lifeos_session_attach");
  await rejects(attach.execute("call-5", { sessionId: rootSid }), /invalid_request/);
});

test("A-5 目标 Agent 不存在/已归档 → unknown_agent", async () => {
  const { rootSid, rootState, betaSid } = await fixture();
  const attach = toolsFor(rootState, "alpha", rootSid).find((tool) => tool.name === "lifeos_session_attach");
  await rejects(attach.execute("call-6", { sessionId: betaSid, agentId: "nobody" }), /unknown_agent/);

  const file = join(process.env.LIFEOS_HOME, "agents", "beta", "agent.json");
  const data = JSON.parse(await (await import("node:fs/promises")).readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...data, archivedAt: "2026-12-01T00:00:00.000Z" }), "utf8");
  await rejects(attach.execute("call-7", { sessionId: betaSid, agentId: "beta" }), /unknown_agent[\s\S]*归档/);
});
