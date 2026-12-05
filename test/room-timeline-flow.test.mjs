// Task 0056 · 房间时间线链路（打桩三杆，不调真模型；testing 2.25）。
//
// 场景（02-design §6）：
//   T-1  房间会话 done 一轮 → 时间线多一行 system 完成行（含摘要与 task 归属）
//   T-2  prompt 抛错 → 失败行（含 failureKind）
//   T-3  同一 turnId 二次收尾（直接调 IO）→ 不重写（幂等）
//   T-4  无房间会话 → 时间线零写
//
// 活性（testing 2.4）：T-1 的「时间线出现完成行」就是挂点的活性断言——
// 把 agent-host done 分支的 appendRoomTimelineForTurn 调用删掉，T-1 必红（等不到行）。
//
// 打桩：与 test/delegate-flow.test.mjs 同一手法（patch AgentSession.prototype 的 prompt + model getter）；
// T-2 的失败杆 = 实例级覆盖 prompt 抛错（own property 优先于原型 stub）。
// 房间事实：createRoom（root=arch 会话）+ attachSession 把 coder 会话挂进房间；
// 回合直接 runTurn（时间线挂在终态，与谁发起无关）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForIt(fn, label, tries = 300) {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return;
    await sleepMs(20);
  }
  throw new Error(`等不到：${label}`);
}

async function patchPrompt() {
  const { AgentSession } = await import("@earendil-works/pi-coding-agent");
  const originalPrompt = AgentSession.prototype.prompt;
  const originalModel = Object.getOwnPropertyDescriptor(AgentSession.prototype, "model");
  const prompts = [];
  AgentSession.prototype.prompt = async function (text) {
    prompts.push({ session: this, text });
    // 模拟真实回合：user 消息 + assistant 回复（后者是时间线摘要的来源；不写则摘要为空）
    this.sessionManager?.appendMessage?.({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    this.sessionManager?.appendMessage?.({ role: "assistant", content: [{ type: "text", text: `结论：${String(text)} 已完成` }], timestamp: Date.now() });
  };
  Object.defineProperty(AgentSession.prototype, "model", { get() { return undefined; }, configurable: true });
  return {
    prompts,
    restore: () => {
      AgentSession.prototype.prompt = originalPrompt;
      Object.defineProperty(AgentSession.prototype, "model", originalModel);
    },
  };
}

async function setup() {
  const { createAgent } = await import("../src/agents.ts");
  const { createSession, getSession } = await import("../src/agent-host.ts");
  const home = await mkdtemp(join(tmpdir(), "lifeos-timeline-"));
  const installed = await installHome(process.cwd(), home);
  if (installed.status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "coder", name: "coder" });
  const archSid = await createSession("arch", process.cwd(), "workspace");
  const coderSid = await createSession("coder", process.cwd(), "workspace");
  const archState = await getSession("arch", archSid);
  const coderState = await getSession("coder", coderSid);
  assert.ok(archState !== undefined && coderState !== undefined, "前置：两个会话装载");
  // 房间事实：root = arch 会话；coder 会话挂进去（via=send，模拟"被派活进房间"）
  const { createRoom, attachSession } = await import("../src/room.ts");
  const created = await createRoom({
    title: "协作房", projectId: "workspace", members: ["arch", "coder"],
    caller: { agentId: "arch", sessionId: archSid },
  });
  assert.ok(created.ok, "前置：房间创建成功");
  const room = created.room;
  const attached = await attachSession("workspace", room.id, {
    agentId: "coder", sessionId: coderSid, via: "send", addedBy: "arch", peerAgentId: "arch",
  });
  assert.ok(attached.ok, "前置：coder 会话已挂进房间");
  const { readRoomMessages } = await import("../src/room-messages.ts");
  const linesOf = async () => await readRoomMessages({ projectId: "workspace", roomId: room.id });
  return { coderSid, coderState, linesOf };
}

const setTaskScope = async (state) => {
  const { setSessionScope } = await import("../src/session-scope.ts");
  setSessionScope(state.session.sessionManager, { projectId: "workspace", featureId: "f-default", taskId: "0001" }, "coder");
};

test("T-1 房间会话 done 一轮 → 时间线多一行 system 完成行（含摘要与 task 归属）", async () => {
  const { coderSid, coderState, linesOf } = await setup();
  const { prompts, restore } = await patchPrompt();
  try {
    // 前置断言（testing 2.26）：房间此刻没有时间线行——避免空集恒真
    const before = await linesOf();
    assert.equal(before.length, 0, "前置：房间时间线初始为空");

    await setTaskScope(coderState);
    const { runTurn } = await import("../src/agent-host.ts");
    const verdict = await runTurn("coder", coderSid, "查一下接口再总结");
    assert.equal(verdict.ok, true, "前置：回合正常结束");

    await waitForIt(async () => (await linesOf()).length > 0, "时间线出现完成行（活性断言：删挂点此红）");
    const lines = await linesOf();
    assert.equal(lines.length, 1, "恰好一行");
    const line = lines[0];
    assert.equal(line.authorKind, "system", "系统事实行（非 agent/user 发言）");
    assert.equal(line.authorId, "coder", "who 标 agent 名");
    assert.match(line.body, /^\[coder 完成了 task 0001：/, "带 task 归属 + 冒号摘要");
    assert.match(line.body, /结论：查一下接口再总结 已完成/, "摘要是本轮末条 assistant 文本（截断到 60 字）");
  } finally { restore(); }
});

test("T-2 prompt 抛错 → 失败行（含 failureKind）", async () => {
  const { coderSid, coderState, linesOf } = await setup();
  const { restore } = await patchPrompt();
  try {
    const before = await linesOf();
    assert.equal(before.length, 0, "前置：时间线初始为空");
    // 失败杆：实例级覆盖 prompt 抛错（own property 优先于原型 stub）。
    // 注意 Pi 不把 handler 异常抛出（转成 stopReason error 写进会话文件）——所以 runTurn 仍返回 ok:true，
    // 但 done 分支的 outcomeOfSessionFile 读到 failedKind → 挂点写**失败行**（这正是被测行为）。
    coderState.session.prompt = async () => { throw new Error("boom：模型炸了"); };
    const { runTurn } = await import("../src/agent-host.ts");
    await runTurn("coder", coderSid, "这一轮会失败");

    await waitForIt(async () => (await linesOf()).length > 0, "时间线出现失败行");
    const lines = await linesOf();
    assert.equal(lines.length, 1);
    assert.equal(lines[0].authorKind, "system");
    assert.match(lines[0].body, /^\[coder 失败了：/, "失败行格式");
  } finally { restore(); }
});

test("T-3 同一 turnId 二次收尾 → 不重写（幂等）", async () => {
  const { coderSid, coderState, linesOf } = await setup();
  const { restore } = await patchPrompt();
  try {
    const { runTurn } = await import("../src/agent-host.ts");
    await runTurn("coder", coderSid, "第一轮");
    await waitForIt(async () => (await linesOf()).length > 0, "第一轮完成行落线");
    const afterFirst = (await linesOf()).length;

    // 直接调 IO 模拟"同一回合重复收尾"（同 agentId+sessionId+turnId）
    const { appendRoomTimelineForTurn } = await import("../src/room-timeline.ts");
    const turnId = (await import("../src/agent-host.ts")).turnLastOf
      ? (await (await import("../src/agent-host.ts")).turnLastOf("coder", coderSid)).turn?.turnId ?? ""
      : "";
    assert.ok(turnId !== "", "前置：能取到本轮 turnId");
    await appendRoomTimelineForTurn({
      agentId: "coder", sessionId: coderSid, manager: coderState.session.sessionManager,
      projectId: "workspace", turnId, state: "done",
    });
    await sleepMs(80);
    assert.equal((await linesOf()).length, afterFirst, "同一 turnId 二次收尾零写");
  } finally { restore(); }
});

test("T-4 无房间会话 → 时间线零写", async () => {
  const { coderSid, linesOf } = await setup();
  const { restore } = await patchPrompt();
  try {
    const { createSession, runTurn } = await import("../src/agent-host.ts");
    const before = (await linesOf()).length;
    // 新会话不挂房间，跑一轮
    const lonerSid = await createSession("coder", process.cwd(), "workspace");
    void coderSid;
    await runTurn("coder", lonerSid, "无房间的独白");
    await sleepMs(200);
    assert.equal((await linesOf()).length, before, "无房间会话的回合不产生时间线行");
  } finally { restore(); }
});
