// peer 会话标题：方向（Task 0002 补充缺陷，2026-12-06）与命名规则（Task 0068）。
//
// 现象（2026-12-06 用户实测）：coder 派活给 fd → 会话建在 fd 名下，标题却是「与 Frontend Developer 的对话」
// ——owner 自己的名字。fd 的列表里看，这条会话的对端是 coder，应该说「与 Coder 的对话」。
// 当时的根因：send 的调用点把**目标 Agent** 的名字传给了 `namePeerSession`；修法是改传**发起方**名字。
//
// 0068（607b89d）起规则变了（用户 2026-12-08：「以任务名来命名，如果多个 session 对应一个任务，就有编号」）：
// 标题优先用 **Task 名**，拿不到任务名才回落「与 <发起方> 的对话」。本文件验证 send 的**接线**：
//   PT-1 派活带 taskId → 目标会话的标题 = 那条 Task 的标题
//   PT-2 同一 lane 第二条 → `<Task 名> #2`
//   PT-3 查不到任务名 → 回落「与 <发起方> 的对话」（方向仍是发起方，不是目标名）
// 纯逻辑（任务名优先级 / 回落 / 只设一次）在 session-title.test.mjs；`namePeerSession` 的规则变了，两处一起改。
//
// 活性：去掉调用点传的任务名（改回「与 X 的对话」）→ PT-1/PT-2 必红；
// 把回落那一侧改回目标名 → PT-3 必红。
// 期望的任务名取自真实来源（`listTasks` 读 task.md 第一行），不复制字符串——默认 Task 改名，测试跟着它走。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, getSession } from "../src/agent-host.ts";
import { peerConversation } from "../src/peer.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { listTasks } from "../src/tasks.ts";

const freshHome = async (prefix) => {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home;
  return home;
};

/** 发起方 peer-a + 对端 peer-b 的最小现场（peer-call.test.mjs 的 peerTools 同款，不复制口径）。 */
const peerTools = async (home) => {
  await createAgent({ id: "peer-a", name: "Peer A" });
  await createAgent({ id: "peer-b", name: "Peer B" });
  const initiatorSessionId = await createSession("peer-a", process.cwd(), "workspace");
  const peer = await peerConversation("peer-a", "peer-b", "workspace", home, { newSession: true });
  assert.equal(peer.ok, true, JSON.stringify(peer));
  const peerState = await getSession("peer-b", peer.conversation.sessionId, home);
  assert.ok(peerState !== undefined);
  Object.defineProperty(peerState.session, "model", { value: undefined, configurable: true });
  peerState.session.prompt = async () => {};   // 不跑真模型（testing 2.25 打桩三杆）
  const initiatorState = await getSession("peer-a", initiatorSessionId, home);
  assert.ok(initiatorState !== undefined);
  const tools = createAgentTools({
    agentId: "peer-a", projectId: "workspace", sessionId: initiatorSessionId,
    get taskId() { return undefined; },
    onEnterTask: async () => {},
    sessionEntries: initiatorState.session.sessionManager,
  });
  return { tools, firstConversation: peer.conversation };
};

const sessionTitleOf = async (agentId, sessionId, home) => {
  const state = await getSession(agentId, sessionId, home);
  assert.ok(state !== undefined, "会话应可装载");
  return state.session.sessionManager.getSessionName();
};

/**
 * 期望标题的真实来源：send 的调用点按「发起方 × project」的 Task 列表取任务名
 * （src/agent-tools.ts 的 send → `listTasks({ agentId: ctx.agentId, projectId: ctx.projectId })`）。
 * 这里同源取，不复制字符串：默认 Task 的标题改了，断言跟着它走。
 */
const taskTitleOf = async (taskId = "0001", featureId = "f-default") => {
  const task = (await listTasks({ agentId: "peer-a", projectId: "workspace" }))
    .find((item) => item.id === taskId && item.featureId === featureId);
  assert.ok(task !== undefined, `夹具里应有 ${featureId}/${taskId} 的 Task，才能取到标题`);
  return task.title;
};

test("PT-1 复用会话：peer-b 名下标题 = 派活那条 Task 的标题（0068）", async () => {
  const home = await freshHome("lifeos-peer-title-reuse-");
  const { tools, firstConversation } = await peerTools(home);
  const send = tools.find((tool) => tool.name === "lifeos_send");
  assert.ok(send !== undefined);
  // 会话已存在但还没有标题（peerConversation 不起名）→ send 的 namePeerSession 补名
  const result = await send.execute("call-t1", {
    agent: "peer-b", message: "派个活",
    session: { kind: "id", sessionId: firstConversation.sessionId },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
  }).catch((error) => { throw new Error(`send 失败：${error.message}`); });
  const sid = result?.details?.sessionId;
  assert.ok(typeof sid === "string" && sid !== "", "send 的 details 必须带 sessionId");
  const title = await sessionTitleOf("peer-b", sid, home);
  assert.equal(title, await taskTitleOf(),
    `0068 起标题取 Task 名（f-default/0001 的 task.md 第一行）；实际：${title}`);
});

test("PT-2 新建会话（kind=new）：同 lane 第二条带序号（<Task 名> #2）", async () => {
  const home = await freshHome("lifeos-peer-title-new-");
  const { tools, firstConversation } = await peerTools(home);
  const send = tools.find((tool) => tool.name === "lifeos_send");
  assert.ok(send !== undefined);
  // 先给第一条起名（复用路径），再 kind=new 建第二条 → 序号 #2
  await send.execute("call-t2a", {
    agent: "peer-b", message: "第一件",
    session: { kind: "id", sessionId: firstConversation.sessionId },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
  }).catch(() => {});
  const result = await send.execute("call-t2b", {
    agent: "peer-b", message: "第二件",
    session: { kind: "new" },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
  }).catch((error) => { throw new Error(`send 失败：${error.message}`); });
  const sid = result?.details?.sessionId;
  assert.ok(typeof sid === "string" && sid !== "" && sid !== firstConversation.sessionId, "kind=new 应新建会话");
  const title = await sessionTitleOf("peer-b", sid, home);
  assert.equal(title, `${await taskTitleOf()} #2`, `同一 Task 的第二条应带序号；实际：${title}`);
});

test("PT-3 查不到任务名：回落「与 Peer A 的对话」（方向 = 发起方，不是目标名）", async () => {
  const home = await freshHome("lifeos-peer-title-fallback-");
  const { tools, firstConversation } = await peerTools(home);
  const send = tools.find((tool) => tool.name === "lifeos_send");
  assert.ok(send !== undefined);
  // peer-a 名下没有 0099 这条 Task（f-default 的成员是算出来的，validateScope 不查 tasks[]）→ 取不到任务名
  const result = await send.execute("call-t3", {
    agent: "peer-b", message: "派个活",
    session: { kind: "id", sessionId: firstConversation.sessionId },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0099" },
  }).catch((error) => { throw new Error(`send 失败：${error.message}`); });
  const sid = result?.details?.sessionId;
  assert.ok(typeof sid === "string" && sid !== "", "send 的 details 必须带 sessionId");
  const title = await sessionTitleOf("peer-b", sid, home);
  assert.equal(title, "与 Peer A 的对话",
    `取不到任务名时回落发起方名字（0068）；实际：${title}`);
});
