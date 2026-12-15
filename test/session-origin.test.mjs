// Task 0014 · 身份（这一轮是谁说的）+ 并发准入：全部打桩，不调模型。
//
// 覆盖 05-test-matrix.md：
//   T6  两请求并发打同一空闲会话 → 恰好一个 202、一个 409
//   T34 HTTP 发送写 `{kind:"user"}` origin，紧接那条 user
//   T35/T36 ask / send 写 `{kind:"agent", via}` origin
//   T37 steer / followUp 排队也写 origin
//   T38 messagesOf 逐条配对（用户轮 / Agent 轮交替）
//   T39 一条 origin 只用一次（连续两条 user 不重复消费）
//   T40 老会话无 origin → 回落 user
//   T41 系统提示身份段（有 origin 才有，内容正确）
//   T42 重启（重新打开会话）后 speaker 不变
//
// 打桩手法与 `test/annotation-lifecycle-e2e.test.mjs:36-46` 同一套：
// 把 `session.prompt` 换成记录器、把 `session.model` 置空以跳过鉴权守卫。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";

const setup = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-origin-"));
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

/** 轮询直到条件成立（后台回合是异步的，断言不能"立刻读"）。 */
const waitFor = async (fn, label) => {
  for (let i = 0; i < 300; i += 1) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等不到：${label}`);
};

/**
 * 打桩：让 prompt 立即返回（回合正常结束，不调模型）。
 *
 * `appendUser`（默认 true）会**模拟 Pi 的行为**：真实 `prompt()` 会把这条 user 消息写进会话
 * （`agent-session.ts` 的 `_startRun` → `appendMessage`）。不模拟的话，读侧断言看不到消息，
 * 就变成"测了打桩、没测配对"。参考 `test/annotation-lifecycle-e2e.test.mjs:36-46` 的同一手法。
 */
const stubPrompt = (state, options = {}) => {
  const prompts = [];
  const appendUser = options.appendUser !== false;
  state.session.prompt = async (text) => {
    prompts.push(text);
    if (appendUser) state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
  return prompts;
};

/** 等这一轮真的跑完（`running=false` 且 origin 已落）。 */
const settle = async (agentId, sid, base, state) => {
  await waitFor(async () => {
    const meta = await (await fetch(`${base}/api/agents/${agentId}/sessions/${sid}`)).json();
    return meta.meta?.running !== true && originsOf(state).length > 0;
  }, "回合结束");
};

const originsOf = (state) => state.session.sessionManager.getBranch()
  .filter((entry) => entry?.type === "custom" && entry.customType === "lifeos_turn_origin")
  .map((entry) => entry.data);

// ─────────────────────────────────────────────────────────────
// T6 并发准入
// ─────────────────────────────────────────────────────────────

test("T6 两个请求并发打同一空闲会话：恰好一个 202、一个 409（准入是同步占位）", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    let release;
    let promptCalled = false;
    state.session.prompt = async () => {
      promptCalled = true;
      await new Promise((resolve) => { release = resolve; });
    };
    Object.defineProperty(state.session, "model", { value: undefined, configurable: true });

    const post = () => fetch(`${base}/api/agents/${agentId}/sessions/${sid}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "并发" }),
    });
    const [a, b] = await Promise.all([post(), post()]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [202, 409], "必须一个受理、一个打架（不能两个都 202，也不能两个都 409）");
    const rejected = a.status === 409 ? a : b;
    assert.equal((await rejected.json()).error.code, "session_running");

    // 第二轮被拒的那一刻，第一轮必须仍被判定为"忙"——这正是"拒"的理由。
    // 注意**不能**断言 `meta.running === true`：meta 读的是 `isRunning`（session-runtime），
    // 而这一瞬间第一轮可能还没走到 `markRunning`（runTurn 开头有两个 await）。
    // "已受理未开跑也算忙"恰恰就是 `startingTurns` 存在的理由，所以这里查 `sessionBusyOf`。
    const { sessionBusyOf } = await import("../src/agent-host.ts");
    assert.equal(sessionBusyOf(agentId, sid), true, "被拒的那一刻第一轮应当仍被判为忙（含已受理未开跑的窗口）");

    // 放行：等 prompt 真的被调到（它在两个 await 之后），再释放
    await waitFor(() => promptCalled, "第一轮进入 prompt");
    release?.();
    await settle(agentId, sid, base, state);
  } finally { server.close(); }
});

// ─────────────────────────────────────────────────────────────
// T34 / T38 / T40 读取侧配对
// ─────────────────────────────────────────────────────────────

test("T34 用户经 HTTP 发送：写入 {kind:'user'} origin，speaker 为 user", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    stubPrompt(state);
    const r = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "用户说的话" }),
    });
    assert.equal(r.status, 202);
    await waitFor(() => originsOf(state).length > 0, "origin 落盘");
    await settle(agentId, sid, base, state);

    const origins = originsOf(state);
    assert.equal(origins.length, 1, "每轮一条 origin");
    assert.equal(origins[0].kind, "user");

    const detail = await (await fetch(`${base}/api/agents/${agentId}/sessions/${sid}`)).json();
    const users = detail.messages.filter((m) => m.role === "user");
    assert.equal(users.length, 1);
    assert.deepEqual(users[0].speaker, { kind: "user" });
  } finally { server.close(); }
});

test("T38 用户轮 / Agent 轮交替：逐条 speaker 正确（不串）", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    const { createAgent } = await import("../src/agents.ts");
    const { appendTurnOrigin } = await import("../src/agent-host.ts");
    const other = await createAgent({ name: "Origin Peer" });
    assert.ok("id" in other);

    const mgr = state.session.sessionManager;
    const userTurn = (text) => {
      appendTurnOrigin(mgr, { kind: "user" });
      mgr.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    };
    const agentTurn = (text, from) => {
      appendTurnOrigin(mgr, { kind: "agent", agentId: from, name: "Origin Peer", via: "lifeos_send" });
      mgr.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    };

    userTurn("用户第一句");
    agentTurn("Agent 说的一句", other.id);
    userTurn("用户第二句");

    const detail = await (await fetch(`${base}/api/agents/${agentId}/sessions/${sid}`)).json();
    const users = detail.messages.filter((m) => m.role === "user");
    assert.equal(users.length, 3, `应有三条 user 消息，实际 ${users.map((m) => m.text).join(" | ")}`);
    assert.deepEqual(users[0].speaker, { kind: "user" }, "第一条是用户");
    assert.equal(users[1].speaker?.kind, "agent", "第二条来自 Agent");
    assert.equal(users[1].speaker?.agentId, other.id, "要点名是哪个 Agent");
    assert.equal(users[1].speaker?.via, "lifeos_send");
    assert.deepEqual(users[2].speaker, { kind: "user" }, "第三条又是用户（不串）");
  } finally { server.close(); }
});

test("T39 一条 origin 只用一次：连续两条 user 时第二条回落 user（不重复消费）", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    stubPrompt(state);
    const { appendTurnOrigin } = await import("../src/agent-host.ts");
    const mgr = state.session.sessionManager;
    appendTurnOrigin(mgr, { kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send" });
    mgr.appendMessage({ role: "user", content: [{ type: "text", text: "一" }], timestamp: Date.now() });
    mgr.appendMessage({ role: "user", content: [{ type: "text", text: "二" }], timestamp: Date.now() });

    const detail = await (await fetch(`${base}/api/agents/${agentId}/sessions/${sid}`)).json();
    const users = detail.messages.filter((m) => m.role === "user");
    assert.equal(users[0].speaker?.kind, "agent");
    assert.deepEqual(users[1].speaker, undefined, "第二条没有自己的 origin → 不带 speaker（D12a），绝不复制上一条；回落用户是读侧的事");
  } finally { server.close(); }
});

test("T40 老会话（无 origin）：不带 speaker（D12a），读侧回落用户与今天行为一致", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    const mgr = state.session.sessionManager;
    mgr.appendMessage({ role: "user", content: [{ type: "text", text: "老数据" }], timestamp: Date.now() });
    const detail = await (await fetch(`${base}/api/agents/${agentId}/sessions/${sid}`)).json();
    const users = detail.messages.filter((m) => m.role === "user");
    assert.equal(users[0].speaker, undefined, "无 origin：投影不猜；前端 author 缺省 → 当前用户，可见行为不变");
    assert.equal("author" in users[0], false, "无 origin：也不带 author（D12a）");
  } finally { server.close(); }
});

test("T42 重启（重新从文件打开会话）后 speaker 不变", async () => {
  const { server, base, agentId, sid, state, home } = await setup();
  try {
    stubPrompt(state);
    const { appendTurnOrigin, displayMessagesOf } = await import("../src/agent-host.ts");
    const mgr = state.session.sessionManager;
    appendTurnOrigin(mgr, { kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_ask" });
    mgr.appendMessage({ role: "user", content: [{ type: "text", text: "落盘的身份" }], timestamp: Date.now() });
    mgr.flush?.();

    // 丢掉内存态后重新打开（等价于后端重启）
    const fresh = await import("../src/agent-host.ts");
    fresh.resetSessionsForTests?.();
    const reopened = await fresh.getSession(agentId, sid, home);
    assert.ok(reopened !== undefined, "会话应能从文件重新打开");
    const users = displayMessagesOf(reopened).filter((m) => m.role === "user");
    assert.equal(users.length, 1);
    assert.equal(users[0].speaker?.kind, "agent", "身份是落盘事实，重启后仍然正确");
    assert.equal(users[0].speaker?.agentId, "coder");
    void base;
  } finally { server.close(); }
});

// ─────────────────────────────────────────────────────────────
// T37 插话 / 排队也写身份
// ─────────────────────────────────────────────────────────────

test("T37 运行中发消息 → 进我们自己的队列（不再写 origin，也不再走 Pi 的 steer）", async () => {
  /*
   * 语义变更（E 阶段，用户 2026-11-30）：运行中发的消息**进我们自己的队列**，
   * 由 queue-dispatch 在回合结束后按顺序下发。
   *
   * 旧断言是"插话也要记一条 origin"——那对应的是 Pi 的 steer（当场入 Pi 队列）。
   * 现在队列项不是一轮，**不写 origin**；等真正下发时 `runTurn` 才写。
   * 所以这条改成断言"队列里多了一条"，而 origin 仍然是 1（只有第一轮那条）。
   */
  const { server, base, agentId, sid, state } = await setup();
  try {
    let release;
    state.session.prompt = async () => { await new Promise((resolve) => { release = resolve; }); };
    Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
    const { readQueue, clearQueued } = await import("../src/session-queue.ts");

    await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "第一轮" }),
    });
    for (let i = 0; i < 100 && originsOf(state).length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal(originsOf(state).length, 1, "前置：第一轮已经记了 origin");

    const queued = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "排队一条", behavior: "steer" }),
    });
    assert.equal(queued.status, 202, "在跑时发消息应被受理（入队）");
    const queue = await readQueue(agentId, sid);
    assert.equal(queue.items.length, 1, "进的是我们自己的队列");
    assert.equal(queue.items[0].text, "排队一条");
    assert.deepEqual(queue.items[0].from, { kind: "user" }, "来源是用户");
    assert.equal(originsOf(state).length, 1, "队列项**不是一轮**，不写 origin");

    release?.();
    await settle(agentId, sid, base, state);
    await clearQueued(agentId, sid);
  } finally { server.close(); }
});

// ─────────────────────────────────────────────────────────────
// T41 系统提示身份段
// ─────────────────────────────────────────────────────────────

test("T41 系统提示身份段：有 origin 才有段，内容写明是哪个 Agent", async () => {
  const { speakerSection, USER_ORIGIN } = await import("../src/turn-origin.ts");
  const agentSection = speakerSection({ kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send" });
  assert.match(agentSection, /<lifeos_current_speaker>/);
  assert.match(agentSection, /Coder/);
  assert.match(agentSection, /不是用户本人/);
  assert.match(agentSection, /lifeos_send/);

  const userSection = speakerSection(USER_ORIGIN);
  assert.match(userSection, /<lifeos_current_speaker>/);
  assert.match(userSection, /用户本人/);
});

// Task 0052 · P2：back 回执带执行者的任务归属，speakerSection 显示「回执自 task NNNN」。
test("T41c 归属透传：带 initiatorTaskId 显示回执自 task；缺省不显示（不猜）", async () => {
  const { speakerSection, parseOrigin } = await import("../src/turn-origin.ts");
  // 带归属：显示
  const withTask = speakerSection({ kind: "agent", agentId: "fd", name: "Frontend", via: "lifeos_send", initiatorTaskId: "0025" });
  assert.match(withTask, /回执自 task 0025/);
  // 缺省（老回执）：与现状文案逐字一致，不含「回执自」；工具-120 起尾部是回执段（老 origin 按 none 渲染）
  const withoutTask = speakerSection({ kind: "agent", agentId: "fd", name: "Frontend", via: "lifeos_send" });
  assert.ok(!withoutTask.includes("回执自"), "老回执不猜归属");
  assert.match(withoutTask, /（OR 判定）。<\/lifeos_current_speaker>$/, "老 origin 尾部 = 不要求回执段（工具-120：两种情况都写）");
  // parseOrigin 归属分支：保留合法值；空白/缺失/非字符串 → 字段缺席
  const stored = { kind: "agent", agentId: "fd", initiatorSessionId: "s1", initiatorTaskId: " 0052 ", callId: "c1" };
  assert.equal(parseOrigin(stored)?.initiatorTaskId, "0052", "trim 后保留");
  assert.equal(parseOrigin({ kind: "agent", agentId: "fd", initiatorTaskId: "   " })?.initiatorTaskId, undefined);
  assert.equal(parseOrigin({ kind: "agent", agentId: "fd" })?.initiatorTaskId, undefined);
  assert.equal(parseOrigin({ kind: "agent", agentId: "fd", initiatorTaskId: 42 })?.initiatorTaskId, undefined);
  // 回执地址不受归属字段影响（receiptRoute 仍解析同一条 origin）
  const { receiptRouteOf } = await import("../src/receipt-route.ts");
  const route = receiptRouteOf([parseOrigin(stored)]);
  assert.deepEqual(route, { ok: true, agentId: "fd", sessionId: "s1", callId: "c1" }, "callId 随 route 走（R1-126 清标识用）");
});

test("T41b 每轮重算：上一轮的 Agent 身份不漏到用户的下一轮", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    const prompts = stubPrompt(state);
    const { appendTurnOrigin } = await import("../src/agent-host.ts");
    const { buildPromptParts } = await import("../src/assembly.ts");
    const { currentOriginOf } = await import("../src/agent-host.ts");
    const mgr = state.session.sessionManager;

    appendTurnOrigin(mgr, { kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send" });
    assert.equal(currentOriginOf(mgr)?.kind, "agent");
    appendTurnOrigin(mgr, { kind: "user" });
    assert.equal(currentOriginOf(mgr)?.kind, "user", "最新一条 origin 说了算（与 activeTaskOf 同一手法）");

    // 装配本身能产出身份段（agent-host 的 getParts 把它塞进 speakerSection）
    const parts = await buildPromptParts(agentId, "workspace");
    assert.ok(parts.harnessSection.length > 0);
    void prompts;
    void base;
  } finally { server.close(); }
});

// T1（f-97foptuixy5f/0003）：定时任务轮的来源走真实链路——
// 落盘 origin（plain custom）→ 详情端点 author → 当前身份段。纯函数测试证明不了"接通了"（quality 1）。
test("T43 schedule origin：详情 author=定时任务 S1；当前身份段是定时任务（T1 验收 5）", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    const { appendTurnOrigin, currentOriginOf } = await import("../src/agent-host.ts");
    const { speakerSection } = await import("../src/turn-origin.ts");
    const mgr = state.session.sessionManager;
    const origin = {
      kind: "schedule",
      agentId,
      scheduleId: "lifeos--f-97foptuixy5f--0003--S1",
      itemId: "S1",
      task: { projectId: "lifeos", featureId: "f-97foptuixy5f", taskId: "0003" },
      seq: 3,
    };
    appendTurnOrigin(mgr, origin);
    mgr.appendMessage({ role: "user", content: [{ type: "text", text: "[S1] 每 10 分钟检查 3000 端口" }], timestamp: Date.now() });

    const detail = await (await fetch(`${base}/api/agents/${agentId}/sessions/${sid}`)).json();
    const user = detail.messages.find((m) => m.role === "user");
    assert.equal(user?.speaker?.kind, "schedule", "读侧按真实条目配对出 speaker");
    assert.deepEqual(
      user?.author,
      { kind: "schedule", id: origin.scheduleId, name: "定时任务 S1" },
      "详情端点必经 withMessageAuthors：author 不是 undefined，也不会回落成「我」",
    );
    assert.equal(currentOriginOf(mgr)?.kind, "schedule", "本条 origin 立即落盘、可重算（重启后同一判据）");
    const section = speakerSection(currentOriginOf(mgr));
    assert.match(section, /定时任务 S1/);
    assert.ok(!section.includes("另一个 Agent"), "模型侧不能收到 Agent 派活的措辞");
  } finally { server.close(); }
});
