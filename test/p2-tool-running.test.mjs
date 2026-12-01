// P2 · T-A5 / T-A6 / T-A7：`displayMessagesOf()` 给"在跑且没结果"的 toolCall 标 `running: true`。
//
// 为什么这条必须存在（M1 真机实测，2026-11-24）：
// 刷新一个**正在跑**的会话后，`meta.running` 是 `true`，
// 界面却把正在执行的那条工具行写成「未完成」+「正在执行中（上一轮曾被中断）」。
// 根因：`displayMessagesOf()` 从不给 `block.running`，而前端 `live` 只认它。
//
// 三条判据（`phases/P2-执行中与未完成.md` §3.3）：
//   T-A5  会话在跑 + 该块无 result      → running: true
//   T-A6  会话不在跑 + 该块无 result    → **没有** running 字段（前端回落 busy=false → 未完成）
//   T-A7  会话在跑 + 该块**有** result  → **没有** running 字段（已完成不能被标成执行中）
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, getSession, displayMessagesOf } from "../src/agent-host.ts";
import { clearRunning, markRunning } from "../src/session-runtime.ts";

/** 先装、后设 env（`cases/2026-11-24.md` C004 的纪律）。 */
const freshHome = async (prefix) => {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  return home;
};

/** 起一条真会话，往里面塞一条"带 toolCall 的 assistant"，并可选塞 toolResult。 */
const sessionWithToolCall = async (prefix, options = {}) => {
  await freshHome(prefix);
  await createAgent({ id: "p2-agent", name: "P2 Agent" });
  const sessionId = await createSession("p2-agent", process.cwd(), "workspace");
  const state = await getSession("p2-agent", sessionId, process.env.LIFEOS_HOME);
  assert.ok(state !== undefined, "会话要能拿到");

  const manager = state.session.sessionManager;
  // 一条 assistant，里面有一个 toolCall（**还没有结果**）
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 60" } }],
    timestamp: Date.now(),
    stopReason: "toolUse",
  });
  if (options.withResult === true) {
    manager.appendMessage({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "bash",
      isError: false,
      content: [{ type: "text", text: "done" }],
      timestamp: Date.now(),
    });
  }
  return { state, sessionId };
};

const toolBlockOf = (out, id) => {
  for (const item of out) {
    for (const block of item.blocks) {
      if (block.type === "toolCall" && block.id === id) return block;
    }
  }
  return undefined;
};

test("T-A5 会话在跑 + 该块没有 result → running: true", async () => {
  const { state, sessionId } = await sessionWithToolCall("lifeos-p2-a5-");
  markRunning("p2-agent", { sessionId, startedAt: new Date().toISOString() });
  try {
    const block = toolBlockOf(displayMessagesOf(state), "call-1");
    assert.ok(block !== undefined, "夹具：工具块要在");
    assert.equal(block.result, undefined, "夹具：这一轮确实还没结束");
    assert.equal(block.running, true, "在跑且没结果 → 必须标 running（前端据此显示「执行中」）");
  } finally {
    clearRunning("p2-agent", sessionId);
  }
});

test("T-A6 会话不在跑 + 该块没有 result → 没有 running 字段（前端判「未完成」）", async () => {
  const { state } = await sessionWithToolCall("lifeos-p2-a6-");
  const block = toolBlockOf(displayMessagesOf(state), "call-1");
  assert.ok(block !== undefined);
  assert.equal("running" in block, false, "不在跑时不出现该字段（不是 undefined 而是键不存在）");
  assert.equal(block.result, undefined, "确实是'没有结果'的那种未完成");
});

test("T-A7 会话在跑 + 该块**有** result → 没有 running 字段（已完成的不能被标成执行中）", async () => {
  const { state, sessionId } = await sessionWithToolCall("lifeos-p2-a7-", { withResult: true });
  markRunning("p2-agent", { sessionId, startedAt: new Date().toISOString() });
  try {
    const block = toolBlockOf(displayMessagesOf(state), "call-1");
    assert.ok(block !== undefined);
    assert.notEqual(block.result, undefined, "夹具：这块已经有结果了");
    assert.equal("running" in block, false, "有结果 = 已完成，绝不能标 running");
  } finally {
    clearRunning("p2-agent", sessionId);
  }
});

test("T-A7b 同一条会话里：前面那块有结果、后面那块在跑 → 只有后面标 running", async () => {
  await freshHome("lifeos-p2-a7b-");
  await createAgent({ id: "p2-agent", name: "P2 Agent" });
  const sessionId = await createSession("p2-agent", process.cwd(), "workspace");
  const state = await getSession("p2-agent", sessionId, process.env.LIFEOS_HOME);
  assert.ok(state !== undefined);
  const manager = state.session.sessionManager;

  // 前一块：有结果
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "call-done", name: "bash", arguments: { command: "ls" } }],
    timestamp: Date.now(), stopReason: "toolUse",
  });
  manager.appendMessage({
    role: "toolResult", toolCallId: "call-done", toolName: "bash", isError: false,
    content: [{ type: "text", text: "a.txt" }], timestamp: Date.now(),
  });
  // 后一块：没有结果
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "call-live", name: "bash", arguments: { command: "sleep 60" } }],
    timestamp: Date.now(), stopReason: "toolUse",
  });

  markRunning("p2-agent", { sessionId, startedAt: new Date().toISOString() });
  try {
    const out = displayMessagesOf(state);
    const done = toolBlockOf(out, "call-done");
    const live = toolBlockOf(out, "call-live");
    assert.equal("running" in (done ?? {}), false, "已完成的那块不许标 running");
    assert.equal(live?.running, true, "还在跑的那块要标 running");
  } finally {
    clearRunning("p2-agent", sessionId);
  }
});
