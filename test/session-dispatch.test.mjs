// `dispatchToSession()` 的定向测试（Task 0005 · A-1）：三种结局 + 两条活性。
//
// ## 为什么这几条断言是"活性"的
//
// 每一条都对应一个**真实发生过的缺陷**，而不是"写个测试配一下"：
// - D-2（未装载 vs 忙）：「占位成功但回合没起来」在旧实现里是一条 warn，
//   于是"会话没装载 → 202 → 什么都没发生"这种事故从诞生起就没被当真过；
// - D-3（占位）：去掉 `reserveTurn` 就没有并发守卫，两个请求都 202。
//
// ## 打桩手法
//
// 与 `test/session-origin.test.mjs` 同一套：把 `session.prompt` 换成记录器、`session.model` 置空。
// 不调真模型（testing 2.25 的三根控制杆：挂起 / 失败 / 观察）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createSession, getSession, sessionBusyOf } from "../src/agent-host.ts";
import { dispatchToSession } from "../src/session-dispatch.ts";

const repo = process.cwd();

/** 全新家目录 + 一个 Agent + 一条会话，并把 `prompt` 打桩。 */
async function setup() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-dispatch-"));
  await installHome(repo, home);
  process.env.LIFEOS_HOME = home;
  const { createAgent } = await import("../src/agents.ts");
  await createAgent({ id: "dispatcher", name: "Dispatcher" });
  const sessionId = await createSession("dispatcher", home, "workspace");
  const state = await getSession("dispatcher", sessionId, home);
  assert.ok(state !== undefined, "夹具：会话必须能装载");
  const prompts = [];
  state.session.prompt = async (text) => {
    prompts.push(text);
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
  return { home, sessionId, state, prompts };
}

/** 轮询直到条件成立（后台回合是异步的）。 */
const waitFor = async (fn, label) => {
  for (let i = 0; i < 200; i += 1) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`等不到：${label}`);
};

test("D-1 成功：返回 ok + turnId，且那一轮真的跑起来了", async () => {
  const { sessionId, prompts } = await setup();
  const result = await dispatchToSession({ agentId: "dispatcher", sessionId, text: "你好" });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.match(result.turnId, /\S+/, "turnId 必须带回（202 与排查工具都靠它认领这一轮）");
  await waitFor(() => prompts.includes("你好"), "prompt 被调到");
});

test("D-2 【活性·未装载】会话不在内存 → session_not_found，不是 session_running", async () => {
  await setup();
  /*
   * 造一个"磁盘上有、内存里没有"的现场：真会话 id 存在，但本进程从没装载它。
   * 这是**常态**（上一个进程建的会话就是这种），不是构造出来的怪状态。
   *
   * 活性：把 `dispatchToSession` 里的 `getSession()` 检查删掉 → 这条必红
   * （占位成功 → 返回 ok:true，而 runTurn 根本跑不起来）。
   */
  const result = await dispatchToSession({ agentId: "dispatcher", sessionId: "s-does-not-exist", text: "在吗" });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "session_not_found", "会话没了 ≠ 忙：两个码给调用方的下一步完全不同");
  assert.doesNotMatch(result.message, /还没结束/, "不得把它说成'正在跑'");
});

test("D-2b 会话文件真的不存在时同样给 session_not_found", async () => {
  await setup();
  const result = await dispatchToSession({ agentId: "dispatcher", sessionId: "s-nope", text: "x" });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "session_not_found");
});

test("D-3 【活性·占位】这一轮还没结束时再派 → session_running + 三种出口文案", async () => {
  const { sessionId, state } = await setup();
  /*
   * 挂起：让第一轮永远不结束（三根控制杆之一）。
   * **必须等它真的进到 prompt**（`turn` 前面还有 `ensureTurnShard` 等 await）——
   * 早一步调 release 会作用在 `undefined` 上，第一轮就永远挂在那里。
   */
  let release;
  let entered;
  const inPrompt = new Promise((resolve) => { entered = resolve; });
  state.session.prompt = async () => { entered(); await new Promise((resolve) => { release = resolve; }); };
  const first = await dispatchToSession({ agentId: "dispatcher", sessionId, text: "第一轮" });
  assert.equal(first.ok, true);
  await inPrompt;

  const second = await dispatchToSession({ agentId: "dispatcher", sessionId, text: "第二轮" });
  assert.equal(second.ok, false, "同一会话同一时刻最多一轮（api 2.11）");
  if (second.ok) return;
  assert.equal(second.code, "session_running");
  /*
   * 文案必须可行动（review 规范 §4 交付四问：看到后能做什么）。
   * 断言的是**两条出口都在**，不锁逐字措辞 —— 那句话会随交互模型演进，
   * 但"等它跑完"与"打断"这两条路必须始终存在。
   */
  assert.match(second.message, /等它跑完/, "出口一：等它跑完");
  assert.match(second.message, /打断/, "出口二：打断后重发");
  assert.match(second.message, /dispatcher/, "说清是谁的会话（多 Agent 场景下文案必须能区分）");

  release();
  await waitFor(() => !sessionBusyOf("dispatcher", sessionId), "第一轮收尾");
});

test("D-4 命名只在 nameFromFirstMessage: true 时发生", async () => {
  const { sessionId, state } = await setup();
  const nameOf = () => state.session.sessionManager.getSessionName?.() ?? "";

  await dispatchToSession({ agentId: "dispatcher", sessionId, text: "这是第一条不该命名的消息" });
  await waitFor(() => !sessionBusyOf("dispatcher", sessionId), "第一轮收尾");
  const before = nameOf();

  // 不传 nameFromFirstMessage → 名字不变（复用一条老会话不该改它的标题）
  await dispatchToSession({ agentId: "dispatcher", sessionId, text: "第二条也不该改名" });
  await waitFor(() => !sessionBusyOf("dispatcher", sessionId), "第二轮收尾");
  assert.equal(nameOf(), before, "不传开关时不得给老会话改名");

  // 传 true → 命名（新建会话时调用方会传）
  await dispatchToSession({ agentId: "dispatcher", sessionId, text: "这是新会话的第一句", nameFromFirstMessage: true });
  await waitFor(() => !sessionBusyOf("dispatcher", sessionId), "第三轮收尾");
  assert.equal(nameOf(), "这是新会话的第一句", "传 true 时标题在 202 返回前就生效（backend 2.16）");
});

test("D-5 会话不存在时**不占位**（不留永久忙标记）", async () => {
  await setup();
  await dispatchToSession({ agentId: "dispatcher", sessionId: "s-nope", text: "x" });
  assert.equal(sessionBusyOf("dispatcher", "s-nope"), false, "失败路径不得漏掉占位");
});
