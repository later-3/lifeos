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
//   PT-4 跨 Agent 同号 → 取**目标 Agent** 名下那条的题目（Task 0058）
//   PT-5 发起方有、目标没有 → 仍回落，不拿发起方那条凑（Task 0058）
//   PT-6 同 Agent（发起方 = 目标）→ 行为不变（Task 0058）
// 纯逻辑（任务名优先级 / 回落 / 只设一次）在 session-title.test.mjs；`namePeerSession` 的规则变了，两处一起改。
//
// 活性：去掉调用点传的任务名（改回「与 X 的对话」）→ PT-1/PT-2 必红；
// 把回落那一侧改回目标名 → PT-3 必红；
// 把 taskTitle 的 owner 改回发起方（ctx.agentId）→ PT-4/PT-5 必红（PT-1/2/3 的夹具两侧同名，看不出来）。
// 期望的任务名取自真实来源（`listTasks` 读 task.md 第一行），不复制字符串——默认 Task 改名，测试跟着它走。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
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
 * 期望标题的真实来源：send 的调用点按「**目标 Agent** × project」的 Task 列表取任务名
 * （Task 0058 起；此前误查发起方——见 src/agent-tools.ts 的 send → `listTasks({ agentId: targetAgent, … })`）。
 * 这里同源取（目标 = peer-b），不复制字符串：默认 Task 的标题改了，断言跟着它走。
 */
const taskTitleOf = async (taskId = "0001", featureId = "f-default") => {
  const task = (await listTasks({ agentId: "peer-b", projectId: "workspace" }))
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
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" }, receipt: "required",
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
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" }, receipt: "required",
  }).catch(() => {});
  const result = await send.execute("call-t2b", {
    agent: "peer-b", message: "第二件",
    session: { kind: "new" },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" }, receipt: "required",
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
  // peer-b 名下没有 0099 这条 Task（f-default 的成员是算出来的，validateScope 不查 tasks[]）→ 取不到任务名
  const result = await send.execute("call-t3", {
    agent: "peer-b", message: "派个活",
    session: { kind: "id", sessionId: firstConversation.sessionId },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0099" }, receipt: "required",
  }).catch((error) => { throw new Error(`send 失败：${error.message}`); });
  const sid = result?.details?.sessionId;
  assert.ok(typeof sid === "string" && sid !== "", "send 的 details 必须带 sessionId");
  const title = await sessionTitleOf("peer-b", sid, home);
  assert.equal(title, "与 Peer A 的对话",
    `取不到任务名时回落发起方名字（0068）；实际：${title}`);
});

/**
 * 手搓一条 Task 文档（只服务标题读取：`listTasks` 读 task.md 第一行）。
 * 不建工作区：临时家目录不是 git 仓，`taskDocRootOf` 会直接读主区这份。
 */
const seedTask = async (home, { agentId, featureId, taskId, dirName, title }) => {
  const dir = join(home, "agents", agentId, "projects", "workspace", "features", featureId, "tasks", `${taskId}-${dirName}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "task.md"), `# ${title}\n\nID: ${taskId}\n类型：development\n类别：A\n状态：进行中\n日期：2026-12-09\n`, "utf8");
};

/** 共享层 feature.json：非 f-default 的 feature 派活前 `validateScope` 会核对 tasks[]（agent × project × task）。 */
const seedFeature = async (home, { featureId, title, tasks }) => {
  const dir = join(home, "projects", "workspace", "features", featureId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "feature.json"), JSON.stringify({
    schemaVersion: 1, id: featureId, title, projectId: "workspace",
    members: ["peer-a", "peer-b"], tasks, docs: [], createdBy: "peer-a", createdAt: new Date().toISOString(),
  }, null, 2), "utf8");
};

test("PT-4 跨 Agent 同号：标题取【目标 Agent】名下那条的题目，不是发起方那条（0058）", async () => {
  const home = await freshHome("lifeos-peer-title-cross-");
  const { tools, firstConversation } = await peerTools(home);
  // 同一 feature 里两个 Agent 各自有 0001（feature 内编号按 Agent 各自连续，同号是合法数据）
  // 先建 Agent 再 seed：createAgent 的 mkdir 是非递归的，seed 先占掉 agents/<id>/ 会让它报 id_taken。
  await seedFeature(home, {
    featureId: "f-cross", title: "跨 Agent 需求",
    tasks: [
      { agentId: "peer-a", projectId: "workspace", taskId: "0001" },
      { agentId: "peer-b", projectId: "workspace", taskId: "0001" },
    ],
  });
  await seedTask(home, { agentId: "peer-a", featureId: "f-cross", taskId: "0001", dirName: "发起方", title: "发起方 Task 题目" });
  await seedTask(home, { agentId: "peer-b", featureId: "f-cross", taskId: "0001", dirName: "对端", title: "对端 Task 题目" });
  const send = tools.find((tool) => tool.name === "lifeos_send");
  assert.ok(send !== undefined);
  const result = await send.execute("call-t4", {
    agent: "peer-b", message: "派个活",
    session: { kind: "id", sessionId: firstConversation.sessionId },
    projectId: "workspace", featureId: "f-cross", task: { kind: "one", taskId: "0001" }, receipt: "required",
  }).catch((error) => { throw new Error(`send 失败：${error.message}`); });
  const sid = result?.details?.sessionId;
  assert.ok(typeof sid === "string" && sid !== "", "send 的 details 必须带 sessionId");
  const title = await sessionTitleOf("peer-b", sid, home);
  assert.equal(title, "对端 Task 题目",
    `Task 属于目标 Agent（peer-b）：同号时也必须取它名下那条。实际：${title}`);
});

test("PT-5 发起方有、目标没有：仍回落「与 Peer A 的对话」，不拿发起方那条凑（0058）", async () => {
  const home = await freshHome("lifeos-peer-title-cross-miss-");
  const { tools, firstConversation } = await peerTools(home);
  // 只有发起方 peer-a 有 0099；目标 peer-b 没有 → 查目标列表必须落空、回落
  await seedTask(home, { agentId: "peer-a", featureId: "f-default", taskId: "0099", dirName: "发起方独有", title: "发起方独有 Task 题目" });
  const send = tools.find((tool) => tool.name === "lifeos_send");
  assert.ok(send !== undefined);
  const result = await send.execute("call-t5", {
    agent: "peer-b", message: "派个活",
    session: { kind: "id", sessionId: firstConversation.sessionId },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0099" }, receipt: "required",
  }).catch((error) => { throw new Error(`send 失败：${error.message}`); });
  const sid = result?.details?.sessionId;
  assert.ok(typeof sid === "string" && sid !== "", "send 的 details 必须带 sessionId");
  const title = await sessionTitleOf("peer-b", sid, home);
  assert.equal(title, "与 Peer A 的对话",
    `目标 Agent 名下没有这条 Task → 回落发起方名字；取到「发起方独有 Task 题目」说明查错了侧。实际：${title}`);
});

test("PT-6 同 Agent 派活：标题行为不变（owner 在发起方 = 目标时是恒等）（0058）", async () => {
  const home = await freshHome("lifeos-peer-title-self-");
  const { tools } = await peerTools(home);
  await seedFeature(home, {
    featureId: "f-cross", title: "跨 Agent 需求",
    tasks: [{ agentId: "peer-a", projectId: "workspace", taskId: "0001" }],
  });
  await seedTask(home, { agentId: "peer-a", featureId: "f-cross", taskId: "0001", dirName: "自己的", title: "自己的 Task 题目" });
  const send = tools.find((tool) => tool.name === "lifeos_send");
  assert.ok(send !== undefined);
  const result = await send.execute("call-t6", {
    agent: "peer-a", message: "派给自己", session: { kind: "new" },
    projectId: "workspace", featureId: "f-cross", task: { kind: "one", taskId: "0001" }, receipt: "required",
  }).catch((error) => { throw new Error(`send 失败：${error.message}`); });
  const sid = result?.details?.sessionId;
  assert.ok(typeof sid === "string" && sid !== "", "send 的 details 必须带 sessionId");
  const title = await sessionTitleOf("peer-a", sid, home);
  assert.equal(title, "自己的 Task 题目", `同 Agent 派活仍按 Task 名；实际：${title}`);
});
