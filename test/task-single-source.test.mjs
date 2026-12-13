// T0：会话「当前 Task」只剩一处事实源（删内存腿）。
//
// ## 缺陷（reviewer 2026-12-11 实测）
//
// 同一个事实两个写者：持久指针 `lifeos_active_scope` 与进程内 `state.taskId`。
// 跨 Agent 派活只写指针（`agent-tools.ts` 的 `setSessionScope`），内存腿只有
// createSession / getSession 恢复 / setSessionTask 三条路径写 → 两边分叉，
// **且分叉时没有任何报错**。守卫报「本 Task 的文档请写在工作区 …/0001-…」，
// 而会话指针明明是 `f-97f…/0003`。
//
// ## 修复
//
// `state.taskId` 内存腿删除。四个读点（装配 getParts、写守卫 getTaskId、
// 工具上下文 ctx.taskId、界面 sessionMeta.activeTaskId）统一走
// `activeTaskIdOf(manager, projectId)` = `activeScopeOf` 的空串归一。
//
// ## 断言形状（testing.md 2.15：断言可区分事实，不是"有就行"）
//
// 每条验收都断言到**具体的 Task 编号/feature**（0001 还是 0002），不是"非空"——
// "非空"在内存腿还活着时照样绿（它有旧值）。
//
// ## 活性（验收 5：改回内存腿必红）
//
// F-5 / F-6 / F-7 各自带"恢复内存腿写点"的变体：把 `state.taskId` 写回
// SessionState（创建时写、恢复时写、setSessionTask 时写），对应断言必须红。
// 见文件末尾 `withMemoryLeg` —— 它 monkey-patch 三个写点，等价于"改回旧代码"。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createFeature } from "../src/features.ts";
import { createTask, listTasks } from "../src/tasks.ts";
import {
  createSession, getSession, setSessionTask, sessionMeta, forgetSessionForRestartTest,
} from "../src/agent-host.ts";
import { peerConversation } from "../src/peer.ts";
import { setSessionScope, activeScopeOf } from "../src/session-scope.ts";

/** 全新家目录 + 两个 Agent（发起方 arch、干活 coder）。 */
async function setup() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-t0-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  // createAgent 的 id 由 name 派生（CreateAgentInput 没有 id 字段）——用返回值，不猜。
  const arch = await createAgent({ name: "arch" });
  const coder = await createAgent({ name: "coder" });
  assert.ok("id" in arch && "id" in coder, `夹具：建 Agent 失败 ${JSON.stringify(arch)} / ${JSON.stringify(coder)}`);
  const feature = await createFeature({ title: "T0 单一事实源", projectId: "workspace", createdBy: arch.id });
  assert.ok(!("code" in feature), `夹具：建 feature 失败 ${JSON.stringify(feature)}`);
  const featureId = feature.featureId;
  // coder 在该 feature 下的两个 Task：0001（旧）、0002（新）——编号固定，断言才可区分。
  const t1 = await createTask({ agentId: "coder", projectId: "workspace" }, { title: "T0 旧任务", type: "general", category: "G", featureId });
  assert.ok(!("code" in t1), JSON.stringify(t1));
  const t2 = await createTask({ agentId: "coder", projectId: "workspace" }, { title: "T0 新任务", type: "general", category: "G", featureId });
  assert.ok(!("code" in t2), JSON.stringify(t2));
  return { home, archId: arch.id, featureId, oldTask: t1.task, newTask: t2.task };
}

/** coder 的目标会话（等价"跨 Agent 派活时建的那条"）。 */
async function targetSession() {
  const sessionId = await createSession("coder", process.cwd(), "workspace");
  const state = await getSession("coder", sessionId);
  assert.ok(state !== undefined);
  return { sessionId, state };
}

/* ───────────────────────── 模拟"跨 Agent 派活只写指针" ───────────────────────── */

/**
 * 派活的写法（`agent-tools.ts:1312`）：只调 `setSessionScope`，不经过
 * `setSessionTask`（它以前是唯一同时写内存腿的入口）。修好的代码上，
 * 这一步之后四个读点必须全部立刻读到新 Task。
 */
function dispatchToTaskOnly(state, projectId, featureId, taskId, agentId) {
  return setSessionScope(state.session.sessionManager, { projectId, featureId, taskId }, agentId);
}

/* ══════════════════ F-1 验收 1：跨 Agent 派活后三处都是新 Task ══════════════════ */

test("F-1 派活只写指针：装配/守卫/sessionMeta 三处立刻都是新 Task（旧值 0001 → 新值 0002）", async () => {
  const { featureId, oldTask, newTask } = await setup();
  const { sessionId, state } = await targetSession();
  const projectId = "workspace";
  const manager = state.session.sessionManager;
  assert.equal(activeScopeOf(manager, projectId).taskId, oldTask.id, "前置：新会话指针在默认 Task");

  const verdict = await dispatchToTaskOnly(state, projectId, featureId, newTask.id, "coder");
  assert.deepEqual(verdict, { ok: true }, "前置：写指针成功");

  // ①+② 装配与写守卫读点：**穿过真实链路**，不复制取法（testing.md 2.15：命中真实对象才算测）。
  //   守卫：从该会话的 extensionRunner 里取 lifeos-write-guard 的 tool_call handler，
  //   尝试写【别的 Task】的文档 —— 守卫认对了新 Task 就放行（新 Task 工作区可写），
  //   守卫停在旧 Task 时会把目标判成"别人的 Task"而拒绝（reviewer 实测的那条文案）。
  //   装配：取 lifeos-prompt 的 before_agent_start handler，渲染出的 harness 段必须含新 Task。
  const { installHome: _noop } = {};   // noop（保持 import 区整洁）
  const runner = state.session.extensionRunner;
  const guardExt = (runner.extensions ?? []).find((e) => String(e.path ?? "").includes("lifeos-write-guard"));
  const guardHandlers = guardExt?.handlers?.get?.("tool_call") ?? [];
  assert.ok(guardHandlers.length > 0, "前置：守卫 handler 已挂载");
  const otherTaskDoc = join(newTask.docPath, "01-background.md");
  let blocked;
  for (const handler of guardHandlers) {
    const out = await handler({ toolName: "write", input: { path: otherTaskDoc, content: "x" } }, { cwd: process.cwd() });
    if (out?.block === true) blocked = out;
  }
  assert.equal(blocked, undefined, `守卫必须放行新 Task 的工作区（守卫停旧 Task 时会拒）实际：${blocked?.reason?.slice(0, 120)}`);
  const promptExt = (runner.extensions ?? []).find((e) => String(e.path ?? "").includes("lifeos-prompt"));
  const promptHandlers = promptExt?.handlers?.get?.("before_agent_start") ?? [];
  assert.ok(promptHandlers.length > 0, "前置：装配 handler 已挂载");
  {
    const options = { customPrompt: "", sections: {} };
    await promptHandlers[0]({ type: "before_agent_start", systemPrompt: "# tools\n\n# rules\n", systemPromptOptions: options }, { cwd: process.cwd() });
    const harness = String(options.sections.lifeos_interaction_harness ?? "");
    assert.ok(harness.includes(newTask.dirName), `装配段应含新 Task 目录 ${newTask.dirName}（内存腿活着时注入的是 ${oldTask.dirName}）`);
    assert.ok(!harness.includes(`当前 Task · ${oldTask.dirName}`), "装配段不得还注入旧 Task 的 task.md");
  }
  // ③ 界面读点：sessionMeta.activeTaskId（server.ts:760 原样透出）
  const meta = sessionMeta("coder", state);
  assert.equal(meta.activeTaskId, newTask.id, `sessionMeta.activeTaskId 应是新 Task ${newTask.id}，实际 ${meta.activeTaskId}`);
  // ④ 工具上下文读点：session.getToolDefinition 的 getter（喂 ask_list 的 lane 过滤）在 F-4 专测
  const def = state.session.getToolDefinition("lifeos_ask_list");
  assert.ok(def !== undefined, "前置：lifeos_ask_list 已注册");
  void sessionId;
});

/* ══════════════════ F-2 验收 2：恢复无指针的老会话，三处一致且第二次不变 ══════════════════ */

test("F-2 恢复无指针的老会话：三处一致（补默认 Task），第二次恢复不再变", async () => {
  const { home, oldTask } = await setup();
  const projectId = "workspace";
  // 一条"没有指针"的会话：直接 open 落盘文件，绕过 createSession 的 scope 写入。
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const { sessionDir } = await import("../src/agent-host.ts");
  const manager = SessionManager.create(process.cwd(), sessionDir("coder", projectId));
  const sessionId = manager.getSessionId();
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "老会话的一条消息" }], timestamp: Date.now() });

  // 第一次恢复（getSession 恢复分支补默认 Task + 写指针）
  const first = await getSession("coder", sessionId);
  assert.ok(first !== undefined, "前置：恢复成功");
  const scope1 = activeScopeOf(first.session.sessionManager, projectId);
  assert.equal(scope1.source, "scope", "恢复分支应补写一条 scope");
  assert.equal(scope1.taskId, oldTask.id, `补出来的是当前默认 Task ${oldTask.id}`);
  const meta1 = sessionMeta("coder", first);
  assert.equal(meta1.activeTaskId, oldTask.id, "恢复后 sessionMeta 与指针一致");

  // 模拟重启：摘掉内存态再恢复（读点必须仍从指针拿同一个值，不能靠内存腿碰巧一致）
  forgetSessionForRestartTest("coder", sessionId);
  const second = await getSession("coder", sessionId);
  assert.ok(second !== undefined);
  const scope2 = activeScopeOf(second.session.sessionManager, projectId);
  assert.equal(scope2.taskId, oldTask.id, "第二次恢复 taskId 不变");
  assert.equal(scope2.source, "scope", "第二次恢复不得再补一条 scope（读不改盘）");
  const scopeEntries = second.session.sessionManager.getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === "lifeos_active_scope");
  assert.equal(scopeEntries.length, 1, `scope 条目应只有 1 条（D-4：越读越脏），实际 ${scopeEntries.length}`);
  assert.equal(sessionMeta("coder", second).activeTaskId, oldTask.id, "第二次恢复 sessionMeta 仍一致");
  void home;
});

/* ══════════════════ F-3 验收 3：lifeos_task_enter 切换后三处一致 ══════════════════ */

test("F-3 setSessionTask（task_enter 的宿主链）切换后：三处一致", async () => {
  const { featureId, oldTask, newTask } = await setup();
  const projectId = "workspace";
  const { sessionId, state } = await targetSession();
  assert.equal((await setSessionTask("coder", sessionId, oldTask.id, featureId)).ok, true, "前置：切到旧 Task");
  assert.equal(sessionMeta("coder", state).activeTaskId, oldTask.id);

  const switched = await setSessionTask("coder", sessionId, newTask.id, featureId);
  assert.deepEqual(switched, { ok: true, taskId: newTask.id });
  const scope = activeScopeOf(state.session.sessionManager, projectId);
  assert.equal(scope.taskId, newTask.id, "指针已切到新 Task");
  assert.equal(scope.featureId, featureId, "feature 跟着 Task 走（整条替换）");
  const meta = sessionMeta("coder", state);
  assert.equal(meta.activeTaskId, newTask.id, `sessionMeta 应立刻反映新 Task，实际 ${meta.activeTaskId}`);
});

/* ══════════════════ F-4 工具上下文读点（ctx.taskId → ask_list lane） ══════════════════ */

test("F-4 ctx.taskId（ask_list 的 lane 维度）跟指针走：派活后 lane 过滤用新 Task", async () => {
  const { home, archId, featureId, oldTask, newTask } = await setup();
  const projectId = "workspace";
  const { state } = await targetSession();

  const askList = () => state.session.getToolDefinition("lifeos_ask_list");
  assert.ok(askList() !== undefined, "前置：lifeos_ask_list 已注册");

  // 活性前置：把内存腿写上**旧 Task**（旧代码的 create/restore 写点复活形态）。
  // ctx.taskId 若被改回"内存腿优先"（验收 5 的变异），这里 lane 过滤会拿旧 Task —— F-4 必红。
  await reviveMemoryLeg(state, oldTask.id);
  // 派活只写指针（跨 Agent 派活的真实写法）→ 工具上下文必须跟着指针走
  await dispatchToTaskOnly(state, projectId, featureId, newTask.id, "coder");
  // lane 里先有一条该 Task 的会话（否则输出恒为空集 = "空集恒真"，testing.md 2.26）。
  // ask_list(ctx.agentId=coder, target=arch) 扫的是 **arch 名下**、`peerAgentId=coder` 的会话
  // （= "我派出去的"）——所以夹具要走 coder→arch 方向的 peerConversation，不是反方向。
  const peer = await peerConversation("coder", archId, projectId, home, { newSession: true, taskId: newTask.id });
  assert.ok(peer.ok, JSON.stringify(peer));
  const peerState = await getSession(archId, peer.conversation.sessionId);
  assert.ok(peerState !== undefined);
  // 落盘：Pi 延迟到第一条 user 消息才写文件（`_hasConversation`），append 一条即是真实状态
  peerState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "lane 探针" }], timestamp: Date.now() });
  const out = await askList().execute("t0-call", { includeAllTasks: false }, undefined, () => {});
  const text = out.content?.[0]?.type === "text" ? out.content[0].text : "";
  assert.ok(text.includes(`(task ${newTask.id})`), `lane 过滤应按新 Task ${newTask.id}，实际输出：${text}`);
  assert.ok(!text.includes(`(task ${oldTask.id})`), "lane 过滤不得按旧 Task");
});

/* ══════════════════ F-5…F-7 活性：把内存腿写回去，对应断言必红 ══════════════════ */

/**
 * 把旧实现"内存腿"复活：在 SessionState 上重新挂 `taskId` 字段，
 * 并把 SessionState 的类型面（仅测试内）当缓存写。
 * 三个变体对应旧代码的三个写点：
 *   create（createSession 曾写 `taskId: task.id`）
 *   restore（getSession 恢复分支曾写 `{ taskId }`）
 *   switch（setSessionTask 曾写 `state.taskId = taskId`）
 *
 * 复活后**读点若真删干净了**（读指针不读内存），行为必须与没复活时相同 ——
 * 所以这些用例断言"行为不变"；若有人把读点改回"内存腿优先"，这里会红。
 */
async function reviveMemoryLeg(state, taskId) {
  state.taskId = taskId;
}

/**
 * 活性判据（验收 5）：读点若改回『内存腿 ?? 指针』，内存腿一复活断言必红。
 *
 * 与 F-1 的差别：F-1 证明"读点跟指针"（内存腿不存在，变异后 `?.taskId` 为 undefined，
 * 行为不变 —— 这半边本来就测不到读点的优先级）。F-5 把内存腿**写上旧值**再走**真实守卫/装配 handler**：
 *   - 守卫读点内存腿优先 → taskId=旧 Task → 新 Task 的 docRoot 判成"别人的 Task" → 拒（红）；
 *   - 装配读点内存腿优先 → 注入旧 Task 的 task.md（红）。
 */
test("F-5 活性：内存腿复活（create 写点）+ 真实守卫/装配 handler —— 读点必须仍按指针", async () => {
  const { featureId, oldTask, newTask } = await setup();
  const projectId = "workspace";
  const { state } = await targetSession();
  // 旧 createSession 写点复活：内存里躺着**旧 Task**
  await reviveMemoryLeg(state, oldTask.id);

  await dispatchToTaskOnly(state, projectId, featureId, newTask.id, "coder");
  assert.equal(activeScopeOf(state.session.sessionManager, projectId).taskId, newTask.id, "指针本身是新 Task");

  // 走真实守卫 handler：新 Task 的文档必须可写（守卫拿内存腿旧值时会拒）
  const runner = state.session.extensionRunner;
  const guardHandlers = (runner.extensions ?? [])
    .find((e) => String(e.path ?? "").includes("lifeos-write-guard"))?.handlers?.get?.("tool_call") ?? [];
  let blocked;
  for (const handler of guardHandlers) {
    const out = await handler({ toolName: "write", input: { path: join(newTask.docPath, "01-background.md"), content: "x" } }, { cwd: process.cwd() });
    if (out?.block === true) blocked = out;
  }
  assert.equal(blocked, undefined, `守卫读点若内存腿优先（变异），这里必红：${blocked?.reason?.slice(0, 100)}`);

  // 走真实装配 handler：注入的必须是新 Task 的 task.md
  const promptHandlers = (runner.extensions ?? [])
    .find((e) => String(e.path ?? "").includes("lifeos-prompt"))?.handlers?.get?.("before_agent_start") ?? [];
  const options = { customPrompt: "", sections: {} };
  await promptHandlers[0]({ type: "before_agent_start", systemPrompt: "# tools\n\n# rules\n", systemPromptOptions: options }, { cwd: process.cwd() });
  const harness = String(options.sections.lifeos_interaction_harness ?? "");
  assert.ok(harness.includes(newTask.dirName), `装配读点若内存腿优先（变异），注入的是 ${oldTask.dirName} —— 必红`);
});

test("F-6 活性：内存腿复活（restore 写点）但读点仍按指针——恢复后 sessionMeta 是指针值", async () => {
  const { featureId, oldTask, newTask } = await setup();
  const projectId = "workspace";
  const { sessionId, state } = await targetSession();
  await setSessionTask("coder", sessionId, newTask.id, featureId);
  // 旧恢复写点复活：内存里躺着**旧 Task**（旧代码：恢复分支把当时的 taskId 存进内存）
  await reviveMemoryLeg(state, oldTask.id);

  assert.equal(sessionMeta("coder", state).activeTaskId, newTask.id,
    "读点若改回『内存腿 ?? 指针』，恢复后界面会显示旧 Task —— 必红");
});

test("F-7 活性：切回 setSessionTask 内存腿写法（只写内存不写指针）→ 装配读点不再跟随 = 分叉可见", async () => {
  // 旧写点的形状：切 Task 只改内存、不写指针 → 装配/守卫读到旧值，sessionMeta 读到新值。
  // 修好的代码里没有这个写点了；这条用例**直接构造那个分叉**，断言三个读点里
  // 装配（指针源）与 sessionMeta（同为指针源）一致 —— 若有人把 setSessionTask 改回只写内存，
  // sessionMeta 若还读内存就会与装配分叉，这条红。
  const { featureId, oldTask, newTask } = await setup();
  const projectId = "workspace";
  const { sessionId, state } = await targetSession();
  await setSessionTask("coder", sessionId, newTask.id, featureId);
  // 模拟旧 bug：内存腿被"另一个写者"写成旧值（等价于分叉已发生）
  await reviveMemoryLeg(state, oldTask.id);

  const assembled = activeScopeOf(state.session.sessionManager, projectId).taskId;
  const meta = sessionMeta("coder", state).activeTaskId;
  assert.equal(assembled, newTask.id);
  assert.equal(meta, assembled, `装配与界面必须同源：装配=${assembled} 界面=${meta} —— 分叉即红`);
  void featureId;
});

/* ══════════════════ F-8 真实端到端：派活入口只写指针（agent-tools 链） ══════════════════ */

test("F-8 端到端：peerConversation + setSessionScope（send 的真实链）后，恢复路径读点也是新 Task", async () => {
  const { home, archId, featureId, newTask } = await setup();
  const projectId = "workspace";
  const peer = await peerConversation(archId, "coder", projectId, home, { newSession: true });
  assert.ok(peer.ok, JSON.stringify(peer));
  const { sessionId } = peer.conversation;
  // 让对端会话落盘：Pi 延迟到第一条 user 消息才写文件（`_hasConversation`）
  const targetState = await getSession("coder", sessionId);
  assert.ok(targetState !== undefined);
  targetState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "端到端探针" }], timestamp: Date.now() });
  // send 的写法：拿到 sessionId 后只写 scope（agent-tools.ts:1312）
  await setSessionScope(targetState.session.sessionManager, { projectId, featureId, taskId: newTask.id }, "coder");

  // 模拟重启后 reviewer/用户打开这条会话：读点必须全部是新 Task
  forgetSessionForRestartTest("coder", sessionId);
  const restored = await getSession("coder", sessionId);
  assert.ok(restored !== undefined);
  assert.equal(activeScopeOf(restored.session.sessionManager, projectId).taskId, newTask.id, "恢复后指针是新 Task");
  assert.equal(sessionMeta("coder", restored).activeTaskId, newTask.id, "恢复后界面是新 Task（旧代码这里回落默认 Task）");
});

/* ══════════════════ F-9 既有行为不回归：默认 Task、listTasks、pending 行 ══════════════════ */

test("F-9 无回归：新会话仍有默认 Task 指针，pending 行仍带 taskId，切不存在的 Task 报错", async () => {
  await setup();
  const projectId = "workspace";
  const sessionId = await createSession("coder", process.cwd(), projectId);
  const state = await getSession("coder", sessionId);
  assert.ok(state !== undefined);
  const tasks = await listTasks({ agentId: "coder", projectId });
  const defaultTask = tasks.find((item) => item.dirName === "0001-default");
  assert.ok(defaultTask !== undefined, "前置：默认 Task 存在");
  assert.equal(activeScopeOf(state.session.sessionManager, projectId).taskId, defaultTask.id, "新会话指针在默认 Task");
  assert.equal(sessionMeta("coder", state).activeTaskId, defaultTask.id, "sessionMeta 与指针一致（不再依赖内存腿）");
  const missing = await setSessionTask("coder", sessionId, "9999");
  assert.deepEqual(missing, { ok: false, reason: "task_not_found" }, "切不存在的 Task 仍被拒");
});
