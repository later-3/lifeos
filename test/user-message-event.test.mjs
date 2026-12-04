// Task 0030 · 事一：回执/排队下发的 user 消息到达时，事件必须发出（接收方标签页才有东西可画）。
//
// 打桩三杆（testing 2.25），不调模型：
//   挂起/立即返回 —— `session.prompt` 换成记录器（模拟 Pi：真实 prompt 会把 user 消息写进会话）；
//   观察          —— `subscribeBus` 收集发布的事件，断言 `user_message` 带文本与 speaker。
//
// 覆盖：
//   U1  runTurn 直投（回执路径）：turn(running) 之后到达 user_message，text/speaker 正确；
//   U2  发起方是用户（HTTP 同路径）→ speaker = {kind:"user"}；
//   U3  assistant 的 message_start 照旧映射（user 分支不挤出 assistant 段事件）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { runTurn } from "../src/agent-host.ts";
import { subscribeBus } from "../src/events.ts";

const setup = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-usermsg-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home);
  const agents = await (await fetch(`${base}/api/agents`)).json();
  const agentId = agents.items[0].id;
  const created = await (await fetch(`${base}/api/agents/${agentId}/projects/workspace/sessions`, { method: "POST" })).json();
  const sid = created.sessionId;
  const { getSession } = await import("../src/agent-host.ts");
  const state = await getSession(agentId, sid, home);
  assert.ok(state !== undefined);
  return { server, base, home, agentId, sid, state };
};

/** 打桩：prompt 立即返回，但**模拟 Pi 行为**先发 user 的 message_start 再落盘（真实 prompt 的顺序）。 */
const stubPrompt = (state) => {
  const prompts = [];
  // Pi 的 `_emit` 是私有的；它的效果 = 逐个调用 `_eventListeners`（agent-session.js:707-711）。
  // 测试用同一通道：直接调监听器，让 runTurn 的订阅处看到与真实运行一致的事件序列。
  const emit = (event) => { for (const listener of state.session._eventListeners ?? []) listener(event); };
  state.session.prompt = async (text) => {
    prompts.push(text);
    // 真实 prompt：先落盘（appendMessage），user 的 message_start 由 agent loop 的事件通道发出。
    // 这里手动模拟同一序列，让订阅处（runTurn 的 subscribe）看到完整路径。
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
  return prompts;
};

/** 收集总线事件直到谓词成立（后台回合异步，不能"立刻读"）。 */
const collectUntil = async (collector, predicate, label) => {
  for (let i = 0; i < 300; i += 1) {
    if (predicate(collector.sub.events)) return collector.sub.events;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等不到：${label}`);
};

const makeCollector = (agentId, sessionId) => {
  const sub = {
    id: `test-${Math.random().toString(36).slice(2)}`,
    events: [],
    // 细节级事件只投给焦点连接（events.ts deliver → matchesFocus）：收集器要假装正在看这条会话。
    focus: { agentId, sessionId, visible: true },
    offer(event) { this.events.push(event); return true; },
    overflowed() {},
  };
  const handle = subscribeBus(sub);
  handle.ready();
  return { sub, ...handle };
};

test("U1 runTurn 直投：user_message 事件带文本与 speaker（回执路径）", async () => {
  const { server, agentId, sid, state } = await setup();
  const collector = makeCollector(agentId, sid);
  stubPrompt(state);
  try {
    const agentOrigin = { kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send", initiatorSessionId: "s-dispatch", callId: "call_1" };
    const result = await runTurn(agentId, sid, "回执：任务已完成", { origin: agentOrigin });
    assert.equal(result.ok, true);
    const events = await collectUntil(collector,
      (events) => events.some((event) => event.type === "user_message"),
      "user_message 事件");
    const message = events.find((event) => event.type === "user_message");
    assert.equal(message.text, "回执：任务已完成");
    assert.deepEqual(message.speaker, agentOrigin);
    assert.equal(message.sessionId, sid);
    // 顺序：turn(running) 在 user_message 之前（先受理、后落盘）
    const turnIndex = events.findIndex((event) => event.type === "turn" && event.state === "running");
    const messageIndex = events.findIndex((event) => event.type === "user_message");
    assert.ok(turnIndex >= 0 && turnIndex < messageIndex, `turn(running) 应在 user_message 之前（${turnIndex} vs ${messageIndex}）`);
  } finally {
    collector.close();
    server.close();
    server.closeAllConnections?.();
  }
});

test("U2 用户发起（缺省 origin）→ speaker = {kind:\"user\"}；assistant 段事件不回归", async () => {
  const { server, agentId, sid, state } = await setup();
  const collector = makeCollector(agentId, sid);
  stubPrompt(state);
  try {
    // 模拟 Pi 的 assistant 事件也照常发出（user 分支不得影响 assistant 映射）
    const originalPrompt = state.session.prompt;
    state.session.prompt = async (text) => {
      await originalPrompt(text);
      for (const listener of state.session._eventListeners ?? []) listener({ type: "message_start", message: { role: "assistant", timestamp: Date.now() } });
    };
    const result = await runTurn(agentId, sid, "用户的问题");
    assert.equal(result.ok, true);
    const events = await collectUntil(collector,
      (events) => events.some((event) => event.type === "message_start") && events.some((event) => event.type === "user_message"),
      "user_message + assistant message_start");
    const message = events.find((event) => event.type === "user_message");
    assert.deepEqual(message.speaker, { kind: "user" });
    assert.equal(message.text, "用户的问题");
    const assistantStart = events.find((event) => event.type === "message_start");
    assert.ok(assistantStart !== undefined && typeof assistantStart.segment === "string");
  } finally {
    collector.close();
    server.close();
    server.closeAllConnections?.();
  }
});
