// 场景一 · 全链路（阶段 F 的桩测版）。
//
// ## 为什么要单独一个文件
//
// 已有的用例都是**分段**证明的：
// - `send-contract.test.mjs` 证明六参数与校验链；
// - `session-read.test.mjs` 的 D-8 证明"唤醒文案说去读" + "read 读得到"；
// - `queue-dispatch.test.mjs` 证明队列三结局。
//
// 但没有一条**真的把 send → 目标跑完 → 唤醒发起方 → 发起方 read** 连起来跑。
// D-8 里那条通知是手搓的（直接调 `wakeMessage`），它证明不了 `runTurn` 收尾时
// 真的会去叫醒发起方。本文件补的就是这一段。
//
// ## 打桩三杆（`specs/code/testing/testing.md` 2.25）
//
// ① **挂起**：对端的 `session.prompt` 换成不 resolve 的 Promise → 造"目标正在跑"；
// ② **观察**：`prompts[]` 记录实际发出的文本、`wakes[]` 记录唤醒调用；
// ③ **失败**：让某一次 prompt 抛错 → 造"目标失败"，断言它照样唤醒且带上 failureKind。
//
// 全程**不调真模型**。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { getSession, createSession } from "../src/agent-host.ts";
import { peerConversation } from "../src/peer.ts";

/** 与 `src/feature.ts` 的 `DEFAULT_FEATURE_ID` 同值（测试里不 import 常量，避免"两边一起改就一起错"）。 */
const DEFAULT_FEATURE_ID_EXPECTED = "f-default";

/**
 * 起一个家目录 + 两个 Agent（arch 发起、coder 干活）。
 *
 * 顺序纪律（reviewer 0005 · P2-r1 的实测）：**先 installHome、再设 env** ——
 * 反过来会让别的用例的异步尾巴抢在这个新家目录里写东西，installHome 于是返回 exists，
 * 模板缺失导致随机红。
 */
async function setup() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-chain-"));
  const installed = await installHome(process.cwd(), home);
  if (installed.status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "arch", name: "Architect" });
  await createAgent({ id: "coder", name: "Coder" });

  const initiatorSessionId = await createSession("arch", process.cwd(), "workspace");
  const peer = await peerConversation("arch", "coder", "workspace", home, { newSession: true });
  assert.equal(peer.ok, true, "对端会话要能建出来");
  const targetSessionId = peer.conversation.sessionId;

  const initiatorState = await getSession("arch", initiatorSessionId, home);
  const targetState = await getSession("coder", targetSessionId, home);
  assert.ok(initiatorState !== undefined);
  assert.ok(targetState !== undefined);

  // 跳过鉴权守卫（`runTurn` 在 model !== undefined 时会 checkAuth，桩环境没有真凭据）
  Object.defineProperty(initiatorState.session, "model", { value: undefined, configurable: true });
  Object.defineProperty(targetState.session, "model", { value: undefined, configurable: true });

  return { home, initiatorSessionId, targetSessionId, initiatorState, targetState };
}

/**
 * 让某一侧的一轮**挂起**（不 resolve），并记录收到什么。
 * `failNext()` 让**当前挂起的那一轮**在 release 时抛错（造失败）。
 */
function hang(state) {
  const prompts = [];
  let releases = [];
  let throwOnRelease = false;
  state.session.prompt = async (text) => {
    prompts.push(text);
    // 模拟 Pi 的真实行为：prompt 会把这条 user 消息写进会话（不模拟就测不了配对）
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    await new Promise((resolve) => releases.push(resolve));
    if (throwOnRelease) { throwOnRelease = false; throw new Error("model exploded"); }
  };
  return {
    prompts,
    release: () => { const list = releases; releases = []; for (const resolve of list) resolve(); },
    failNextRelease: () => { throwOnRelease = true; },
    pending: () => releases.length,
    restore: () => { state.session.prompt = async () => {}; },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, label, tries = 400) {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return;
    await sleep(20);
  }
  throw new Error(`等不到：${label}`);
}

const sendTool = (agentId, sessionId) =>
  createAgentTools({ agentId, projectId: "workspace", sessionId, get taskId() { return undefined; }, onEnterTask: async () => {} })
    .find((tool) => tool.name === "lifeos_send");

/**
 * send 的参数：`session.kind = "id"` 指向 setup 里**已经建好的那条**对端会话。
 *
 * 为什么不用 `kind: "new"`：那会另开一条新会话，而 `getSession()` 打桩的是 setup 那条 ——
 * 于是 send 起的回合跑在没有桩的会话上（真去调模型），断言里的 sessionId 也对不上。
 */
const sendArgs = (targetSessionId) => ({
  agent: "coder",
  message: "内容实体的接口现在能用了吗？",
  session: { kind: "id", sessionId: targetSessionId },
  projectId: "workspace",
  featureId: "f-default",
  task: { kind: "one", taskId: "0001" },
  receipt: "required",
});

// ─────────────────────────────────────────────────────────────
// F-3 + F-4 + F-5 + F-6 全链路
// ─────────────────────────────────────────────────────────────

test("F 全链路：send 立即返回 → 目标跑完 → 发起方被真的唤醒 → read 读到正文", async () => {
  const { initiatorSessionId, targetSessionId, initiatorState, targetState } = await setup();
  const target = hang(targetState);
  const initiator = hang(initiatorState);

  // 目标已经装载在内存里（上面 getSession 做过），send 会走到 reserveTurn + runTurn
  const send = sendTool("arch", initiatorSessionId);
  assert.ok(send !== undefined, "前置：send 工具存在");

  // ① send 立即返回：不 await 整轮（目标那轮还挂着）
  const startedAt = Date.now();
  const result = await send.execute("call-chain-1", sendArgs(targetSessionId));
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 3000, `send 必须立即返回（实测 ${elapsed}ms）—— 它不 await 整轮`);
  const details = result.details;
  assert.equal(details.agent, "coder");
  assert.equal(details.sessionId, targetSessionId, "回执里带对端会话 id（界面据此给「查看过程」）");

  // ② 目标真的开跑了（prompt 被调用），而且带着 send 的消息
  await waitFor(async () => target.prompts.length === 1, "目标回合开跑");
  assert.equal(target.prompts[0], "内容实体的接口现在能用了吗？");

  // ③ 目标跑完 → R1-126 新契约：required 派活执行者没发 back → 系统代发一条兜底给发起方
  //（「完成不叫醒发起方」不再成立——至少一次回执；【系统代回执】前缀能分辨是代发不是主动）
  target.release();
  await waitFor(async () => initiator.prompts.length >= 1, "发起方收到兜底回合");
  assert.equal(initiator.prompts.length, 1, "恰 1 条（系统代发，不是主动回执）");
  assert.match(initiator.prompts[0], /【系统代回执】[Cc]oder 本轮已结束，未主动回执。结果见会话/, "兜底文案可辨（前缀 + 执行者名）");
  assert.doesNotMatch(initiator.prompts[0], /内容实体的接口/, "兜底不含派活原文（只有结论）");

  // ④ 兜底还在：通知中心有用户提醒（peer_done），不含正文
  const { readNotices } = await import("../src/notices.ts");
  const notices = await readNotices("coder"); // 通知提醒的是这条回合所在 Agent 的用户（owner 视角）
  const doneNotice = notices.items.find((n) => n.kind === "peer_done" && n.sessionId === targetSessionId);
  assert.ok(doneNotice !== undefined, "通知中心有「完成了」的用户提醒（执行者忘发回执时的兜底）");
  assert.doesNotMatch(doneNotice.text, /内容实体的接口现在能用了吗/, "通知也不含用户原文");

  // ④ 发起方（或用户）仍读得到 → 主动 read 的能力不变（回执链路在 send-contract B-2 / e2e 另证）
  targetState.session.sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "能用了：GET /api/feed 返回 200。" }],
    timestamp: Date.now(),
  });
  const { readPeerSession } = await import("../src/session-read.ts");
  const read = await readPeerSession({ agentId: "coder", sessionId: targetSessionId });
  assert.equal(read.ok, true);
  assert.match(read.messages[0]?.text ?? "", /GET \/api\/feed 返回 200/, "read 读到目标的答复正文");

  initiator.release();
  target.restore();
  initiator.restore();
  await sleep(100);
});

test("F-4b 目标失败 → 系统代回执说清失败（通知中心带失败原因，让用户知道该不该重试）", async () => {
  const { initiatorSessionId, targetSessionId, initiatorState, targetState } = await setup();
  const target = hang(targetState);
  const initiator = hang(initiatorState);

  const send = sendTool("arch", initiatorSessionId);
  await send.execute("call-chain-2", sendArgs(targetSessionId));
  await waitFor(async () => target.prompts.length === 1, "目标回合开跑");

  // 让这一轮以**抛错**结束（catch 分支）
  target.failNextRelease();
  target.release();
  await waitFor(async () => {
    const { isRunning } = await import("../src/session-runtime.ts");
    return !isRunning("coder", targetSessionId);
  }, "失败回合收尾");
  await waitFor(async () => initiator.prompts.length >= 1, "失败也有兜底回合（R1-126：error 结局同样补发）");
  assert.equal(initiator.prompts.length, 1, "恰 1 条");
  assert.match(initiator.prompts[0], /【系统代回执】[Cc]oder 本轮失败.+未完成/, "error 文案：含失败与未完成");

  const { readNotices } = await import("../src/notices.ts");
  const notices = await readNotices("coder"); // 通知提醒的是这条回合所在 Agent 的用户（owner 视角）
  const failNotice = notices.items.find((n) => (n.kind === "peer_error" || n.kind === "turn_error") && n.sessionId === targetSessionId);
  assert.ok(failNotice !== undefined, "通知中心有失败提醒");
  assert.match(failNotice.text, /失败/, "失败原因可见（用户据此决定重试）");

  initiator.release();
  target.restore();
  initiator.restore();
  await sleep(100);
});

// ─────────────────────────────────────────────────────────────
// C-4 / C-5：不阻塞 + 两条投递路径
// ─────────────────────────────────────────────────────────────

test("C-4 send 不阻塞：目标回合永不结束时，send 仍在 2s 内返回", async () => {
  const { initiatorSessionId, targetSessionId, targetState } = await setup();
  const target = hang(targetState);
  const send = sendTool("arch", initiatorSessionId);

  const startedAt = Date.now();
  const result = await send.execute("call-c4", sendArgs(targetSessionId));
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 2000, `目标不结束时 send 也必须立即返回（实测 ${elapsed}ms）`);
  assert.equal(result.details.queued, false, "这一条是直接起跑的（不是排队）");
  /*
   * send 是"占位 + `void runTurn` 起跑就返回"：`prompt()` 要等 runTurn 走过前几个
   * 异步步骤（分片、projectId）才会被调到。所以这里不能立刻断言 `pending() === 1`
   * （第一版就是这么写的，恒失败）；要等它真的挂上 —— 而"send 已经返回了"这件事
   * 由上面那个 elapsed 断言证明。
   */
  await waitFor(async () => target.pending() === 1, "目标回合挂上（证明 send 没有等它）");

  target.release();
  target.restore();
  await sleep(100);
});

test("C-5 目标在跑 → send 进我们自己的队列（带 from:agent，带唤醒地址）", async () => {
  const { initiatorSessionId, targetSessionId, targetState } = await setup();
  const target = hang(targetState);
  const send = sendTool("arch", initiatorSessionId);

  // 第一次：直接起跑，目标挂住 → 它现在是"在跑"
  await send.execute("call-c5-1", sendArgs(targetSessionId));
  await waitFor(async () => target.pending() === 1, "目标已在跑");

  // 第二次：撞上"在跑" → 进队列
  const second = await send.execute("call-c5-2", { ...sendArgs(targetSessionId), message: "第二件事：顺便把 README 也更新一下" });
  assert.equal(second.details.queued, true, "在跑时 send 要报 queued（不谎报已投递）");

  const { readQueue } = await import("../src/session-queue.ts");
  const queue = await readQueue("coder", targetSessionId);
  assert.equal(queue.items.length, 1, "进的是我们自己的队列");
  const item = queue.items[0];
  assert.equal(item?.text, "第二件事：顺便把 README 也更新一下");
  assert.equal(item?.from.kind, "agent", "来源是 Agent（不是用户）");
  assert.equal(item?.from.agentId, "arch", "来源点名是 arch");
  /*
   * **唤醒地址随队列项落盘**：这是"排队的那条跑完也能叫醒发起方"的唯一依据。
   * 只存 `{kind, agentId}` 会让排队路径断掉（C-6 在排队路径上的等价断言）。
   */
  assert.equal(item?.from.initiatorSessionId, initiatorSessionId, "队列项带发起方会话 id");
  assert.equal(item?.from.callId, "call-c5-2", "队列项带 callId（精确配对）");

  // 队列里的这条也会被唤醒：先放行第一轮 → 队列自动下发 → release → 发起方再被叫一次
  target.release();
  await waitFor(async () => target.prompts.length === 2, "队列里的下一条被自动下发");
  assert.equal(target.prompts[1], "第二件事：顺便把 README 也更新一下");
  target.release();
  await waitFor(async () => (await readQueue("coder", targetSessionId)).items.length === 0, "队列被消费");
  target.restore();
  await sleep(200);
});

// ─────────────────────────────────────────────────────────────
// B-6：四个入口都成对写 active_scope
// ─────────────────────────────────────────────────────────────

test("B-6 四个入口都写 active_scope：createSession / getSession / setSessionTask / send", async () => {
  const { home, initiatorSessionId, targetSessionId, targetState } = await setup();
  const { activeScopeOf, ACTIVE_SCOPE_ENTRY } = await import("../src/session-scope.ts");
  const { createSession: makeSession, getSession: loadSession, setSessionTask } = await import("../src/agent-host.ts");

  const scopeEntries = (state) => state.session.sessionManager.getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === ACTIVE_SCOPE_ENTRY);

  // ① createSession：新会话有 scope（f-default + 默认 task）
  const freshId = await makeSession("arch", process.cwd(), "workspace");
  const freshState = await loadSession("arch", freshId, home);
  assert.ok(freshState !== undefined);
  assert.ok(scopeEntries(freshState).length >= 1, "① createSession 写了一条 active_scope");
  assert.equal(activeScopeOf(freshState.session.sessionManager, "workspace").featureId, "f-default");

  // ② getSession：打开一条老会话（只有旧 active_task）→ 读侧回落，不写盘
  const before = scopeEntries(targetState).length;
  await loadSession("coder", targetSessionId, home);
  assert.equal(scopeEntries(targetState).length, before, "② getSession 对已有 scope 的会话不重复追加");

  // ③ setSessionTask：切 Task 时 featureId 跟着 task 走
  const switched = await setSessionTask("arch", initiatorSessionId, "0001");
  assert.equal(switched.ok, true, "③ setSessionTask 成功");
  const initiatorState = await getSession("arch", initiatorSessionId, home);
  assert.ok(initiatorState !== undefined);
  const afterSwitch = activeScopeOf(initiatorState.session.sessionManager, "workspace");
  assert.equal(afterSwitch.taskId, "0001");
  assert.equal(afterSwitch.source, "scope", "切换后读的是新 scope（不是旧 active_task）");

  // ④ send：见上面 C-5 的链路（send 里调 setSessionScope 给对端写）
  const targetScopes = scopeEntries(targetState);
  assert.ok(targetScopes.length >= 1, "④ send 给对端会话也写了一条 scope");
  const targetScope = activeScopeOf(targetState.session.sessionManager, "workspace");
  assert.equal(targetScope.featureId, "f-default", "对端会话的 featureId 是 send 传的那个");
});

// ─────────────────────────────────────────────────────────────
// A-6：存量 task 全部可读、归属可见（HTTP 层，覆盖"读侧算出来"那条规则）
// ─────────────────────────────────────────────────────────────

test("A-6 存量 task 全部归 f-default 且可读（HTTP /api/tasks 覆盖真实家目录）", async () => {
  /*
   * 这一条**不用临时家目录**：它要验的正是"用户的真实存量能不能读出来"。
   * 协议 §6.4：没有登记在任何 feature 的 tasks[] 里的 Task 归 f-default，成员是**算出来**的
   * —— 所以不能靠"f-default.tasks[] 里有多少条"判断，必须看 listTasks 的返回。
   *
   * 夹具不写数据（只读）：老 Task 早就在家目录里了。若列表为空说明"读不到"，
   * 那正是 2026-11-27 迁移那次要防的事（当时 listTasks 因为扫旧路径而返回 0 条）。
   */
  const { listTasks } = await import("../src/tasks.ts");
  /*
   * 读**真实家目录**（临时摘掉 LIFEOS_HOME）：本用例要验的是"用户存量能不能读出来"，
   * 用临时空目录等于没测。`listTasks` 的入参只有 {agentId, projectId}（TaskContext）。
   */
  const savedHome = process.env.LIFEOS_HOME;
  delete process.env.LIFEOS_HOME;
  let listed;
  try {
    listed = await listTasks({ agentId: "coder", projectId: "lifeos" });
  } finally {
    if (savedHome !== undefined) process.env.LIFEOS_HOME = savedHome;
  }
  assert.ok(listed.length > 0, `coder/lifeos 下应当能列出 Task（实测 ${listed.length} 条）`);
  assert.ok(listed.every((task) => task.id !== ""), "每条都有 id");
  assert.ok(listed.every((task) => typeof task.featureId === "string"), "每条都答得出属于哪个 feature（算出来的也算）");
  const defaults = listed.filter((task) => task.featureId === DEFAULT_FEATURE_ID_EXPECTED);
  assert.ok(defaults.length > 0, "存量 Task 至少有一条归 f-default");
});

// ─────────────────────────────────────────────────────────────
// B-3：owner 错 → 拒绝且说清正确 owner
// ─────────────────────────────────────────────────────────────

test("B-3 task 属于别的 Agent → 拒绝，错误里点名正确 owner", async () => {
  await setup();
  const { validateScope } = await import("../src/session-scope.ts");
  /*
   * f-default 的成员是**算出来的**（协议 §6.4）：任何 agent 的 task 都在它名下，
   * 所以这里要造一个"显式登记在别的 feature 里、owner 是别人"的 task 才能触发 owner 错。
   * 用真实结构造：写一条 feature.json + task.md。
   */
  const { mkdir, writeFile } = await import("node:fs/promises");
  const home = process.env.LIFEOS_HOME;
  assert.ok(home !== undefined);
  const fid = "f-owner-probe";
  await mkdir(join(home, "projects/workspace/features", fid), { recursive: true });
  await writeFile(join(home, "projects/workspace/features", fid, "feature.json"), JSON.stringify({
    schemaVersion: 1, id: fid, title: "owner 探针", projectId: "workspace",
    members: ["coder", "reviewer"], tasks: [{ agentId: "coder", projectId: "workspace", taskId: "0007" }],
    docs: [], createdBy: "arch", createdAt: new Date().toISOString(),
  }), "utf8");

  // 正确 owner：通过
  const ok = await validateScope({ projectId: "workspace", featureId: fid, taskId: "0007" }, "coder");
  assert.equal(ok.ok, true, "owner 对 → 通过");

  // 错 owner：拒绝，且**错误信息里出现正确的那一个**（可行动）
  const wrong = await validateScope({ projectId: "workspace", featureId: fid, taskId: "0007" }, "reviewer");
  assert.equal(wrong.ok, false, "owner 错 → 拒绝");
  if (!wrong.ok) {
    assert.equal(wrong.code, "task_not_in_feature");
    assert.match(wrong.message, /coder/, "错误里点名真正拥有它的 Agent（用户/模型据此改参数）");
  }
});
