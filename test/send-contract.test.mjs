// 阶段 C：send 六参数 + 完成唤醒 + 通知不带正文（先红后绿）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = process.cwd();

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-c-"));
  for (const d of [
    "interaction-harness/skeleton",
    "agents/arch/projects/lifeos",
    "agents/coder/projects/lifeos/features/f-ok/tasks/0038-x",
    "projects/lifeos/features/f-ok",
  ]) await mkdir(join(home, d), { recursive: true });
  const { readdir, readFile } = await import("node:fs/promises");
  const srcDir = join(REPO, ".lifeos/interaction-harness/skeleton");
  for (const f of await readdir(srcDir)) {
    if (!f.endsWith(".md")) continue;
    await writeFile(join(home, "interaction-harness/skeleton", f), await readFile(join(srcDir, f), "utf8"), "utf8");
  }
  await writeFile(join(home, "agents/arch/agent.json"), JSON.stringify({ schemaVersion: 1, id: "arch", name: "arch" }), "utf8");
  await writeFile(join(home, "agents/coder/agent.json"), JSON.stringify({ schemaVersion: 1, id: "coder", name: "coder" }), "utf8");
  await writeFile(join(home, "projects/lifeos/project.json"), JSON.stringify({ schemaVersion: 1, id: "lifeos", name: "lifeos", path: home }), "utf8");
  await writeFile(join(home, "projects/lifeos/features/f-ok/feature.json"), JSON.stringify({
    schemaVersion: 1, id: "f-ok", title: "OK", projectId: "lifeos",
    members: ["arch", "coder"],
    tasks: [{ agentId: "coder", projectId: "lifeos", taskId: "0038" }, { agentId: "arch", projectId: "lifeos", taskId: "0039" }],
    createdBy: "arch", createdAt: "2026-11-29T00:00:00.000Z",
  }), "utf8");
  await writeFile(join(home, "agents/coder/projects/lifeos/features/f-ok/tasks/0038-x/task.md"),
    "# x\n\nID: 0038\n类型：development\n类别：A\n状态：进行中\nFeature: f-ok\n归属：coder/lifeos/0038\n目标：测试\n", "utf8");
  await mkdir(join(home, "agents/arch/projects/lifeos/features/f-ok/tasks/0039-x"), { recursive: true });
  await writeFile(join(home, "agents/arch/projects/lifeos/features/f-ok/tasks/0039-x/task.md"),
    "# x\n\nID: 0039\n类型：development\n类别：A\n状态：进行中\nFeature: f-ok\n归属：arch/lifeos/0039\n目标：测试\n", "utf8");
  process.env.LIFEOS_HOME = home;
  return home;
}

const fresh = async (mod) => await import(`../src/${mod}.ts?c=${Date.now()}`);

// ---------- C-7 通知不带正文 ----------

test("C-7 唤醒通知：只有状态 + 会话 id + 读取指引，不含回复正文", async () => {
  await freshHome();
  const { wakeMessage } = await fresh("peer-wakeup");
  const done = wakeMessage({ origin: { kind: "agent", agentId: "arch" }, targetAgentId: "coder", targetSessionId: "01a2abc", state: "done" });
  assert.match(done, /完成了/);
  assert.match(done, /01a2abc/, "必须带会话 id");
  assert.match(done, /lifeos_session_read/, "必须给读取指引");
  assert.doesNotMatch(done, /lastReply|回复正文/, "不许出现正文相关字样");

  const failed = wakeMessage({ origin: { kind: "agent", agentId: "arch" }, targetAgentId: "coder", targetSessionId: "01a2abc", state: "error", failureKind: "timeout" });
  assert.match(failed, /失败/);
  assert.match(failed, /timeout/, "失败要带原因");
  assert.match(failed, /01a2abc/);
});

// ---------- C-6 叫醒谁：地址随消息走 ----------

test("C-6 没有 initiatorSessionId → 不叫醒（no_addr）", async () => {
  await freshHome();
  const { wakeInitiator, setWakeSender } = await fresh("peer-wakeup");
  const calls = [];
  setWakeSender(async (input) => { calls.push(input); return "started"; });
  const r = await wakeInitiator({
    origin: { kind: "agent", agentId: "arch" },   // 老 origin：没有地址
    targetAgentId: "coder", targetSessionId: "s1", state: "done",
  });
  assert.equal(r, "no_addr");
  assert.equal(calls.length, 0, "没有地址就不许发出任何唤醒");
});

test("C-6 有地址且空闲 → 叫醒（started），地址与文本都对", async () => {
  await freshHome();
  const { wakeInitiator, setWakeSender, wakeMessage } = await fresh("peer-wakeup");
  const calls = [];
  setWakeSender(async (input) => { calls.push(input); return "started"; });
  const origin = { kind: "agent", agentId: "arch", initiatorSessionId: "arch-sess-1", callId: "call-x" };
  const r = await wakeInitiator({ origin, targetAgentId: "coder", targetSessionId: "coder-sess-9", state: "done" });
  assert.equal(r, "woke");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agentId, "arch");
  assert.equal(calls[0].sessionId, "arch-sess-1", "叫醒的是发起方会话，不是目标会话");
  assert.equal(calls[0].text, wakeMessage({ origin, targetAgentId: "coder", targetSessionId: "coder-sess-9", state: "done" }));
});

test("C-6 叫醒失败不抛（不影响目标回合收尾）", async () => {
  await freshHome();
  const { wakeInitiator, setWakeSender } = await fresh("peer-wakeup");
  setWakeSender(async () => { throw new Error("发起方会话不在"); });
  const r = await wakeInitiator({
    origin: { kind: "agent", agentId: "arch", initiatorSessionId: "s" },
    targetAgentId: "coder", targetSessionId: "t", state: "done",
  });
  assert.equal(r, "failed", "失败要作为结果返回，而不是抛出去");
});

// ---------- C-2/C-3 六参数校验 ----------

test("C-3b 目标 session 是当前会话 → invalid_request（self 限制在 session 层，用户 2026-12-04 拍板）", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  // 发起方 arch 正在 arch-sess 里；给自己（arch）指定 arch-sess → 拒
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  assert.ok(send !== undefined, "前置：send 要存在");
  await assert.rejects(
    send.execute("c3b", { agent: "arch", message: "x", session: { kind: "id", sessionId: "arch-sess" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0038" } }),
    /invalid_request/,
    "同 agent + 同 session（当前会话）必须拒",
  );
});

test("C-3b-反例 发给自己的其他 session → 不被挡（走到后面的校验步骤）", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  // 给自己指定另一条 session：不报 self/当前会话错误；因 session 不存在，报 session_not_found（说明已通过 ①b 这道闸）
  await assert.rejects(
    send.execute("c3b-x", { agent: "arch", message: "x", session: { kind: "id", sessionId: "arch-sess-other" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0039" } }),
    /session_not_found/,
    "同 agent 但不同 session → 合法，闸放行（后续因 session 不存在报 session_not_found）",
  );
});

test("C-3 session.kind='id' 但没给 sessionId → invalid_request", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  assert.ok(send !== undefined, "前置：send 要存在");
  await assert.rejects(
    send.execute("c1", { agent: "coder", message: "x", session: { kind: "id" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0038" } }),
    /invalid_request/,
  );
});

test("C-2 task 不属于该 feature → task_not_in_feature（不静默降级）", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  await assert.rejects(
    send.execute("c2", { agent: "coder", message: "x", session: { kind: "new" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0099" } }),
    /task_not_in_feature/,
  );
});

test("C-1 task 编号不是四位 → invalid_request", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  await assert.rejects(
    send.execute("c3", { agent: "coder", message: "x", session: { kind: "new" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "38" } }),
    /invalid_request/,
  );
});

// ─────────────────────────────────────────────────────────────
// Task 0051 · back 回执路由（04-P1-5）
// ─────────────────────────────────────────────────────────────

// B 系列用完整安装夹具：createSession 会触发 ensureDefaultTask（要任务类型模板与
// 工作区），freshHome 的手搭夹具不够；项目用 workspace（无 path → 不建项目 worktree）。
async function fullHome() {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { installHome } = await import("../src/home.ts");
  const { createAgent } = await import("../src/agents.ts");
  const { createSession } = await import("../src/agent-host.ts");
  const home = await mkdtemp(join(tmpdir(), "lifeos-send-b-"));
  const installed = await installHome(process.cwd(), home);
  if (installed.status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "coder", name: "coder" });
  // 触发两个 Agent 的默认 Task（0001，workspace/f-default）：dispatch 校验要用
  await createSession("arch", process.cwd(), "workspace");
  await createSession("coder", process.cwd(), "workspace");
  return home;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForIt(fn, label, tries = 300) {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return;
    await sleepMs(20);
  }
  throw new Error(`等不到：${label}`);
}

test("B-1 back：无 origin 的普通会话 → invalid_request，文案说清『不是被派活的会话』", async () => {
  await fullHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const { createSession } = await import("../src/agent-host.ts");
  const sid = await createSession("arch", process.cwd(), "workspace");
  const tools = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: sid });
  const send = tools.find((t) => t.name === "lifeos_send");
  await assert.rejects(
    send.execute("b1", { message: "回执内容", session: { kind: "back" } }),
    /invalid_request[\s\S]*不是被派活的会话/,
    "没有派活记录的会话不能 back",
  );
});

test("B-2 back 全链路（排队路径）：路由到派活方会话、不新建；origin 三件套 + name 都是发起方/执行者自己", async () => {
  await fullHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const { createSession, getSession } = await import("../src/agent-host.ts");
  const { peerConversation } = await import("../src/peer.ts");

  const archSid = await createSession("arch", process.cwd(), "workspace");
  const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
  assert.equal(peer.ok, true);
  const coderSid = peer.conversation.sessionId;

  const archState = await getSession("arch", archSid);
  const coderState = await getSession("coder", coderSid);
  Object.defineProperty(archState.session, "model", { value: undefined, configurable: true });
  Object.defineProperty(coderState.session, "model", { value: undefined, configurable: true });

  // arch 挂起（正忙）→ back 走排队路径；coder 挂起承接派活回合
  const archReleases = [];
  const archPrompts = [];
  archState.session.prompt = async (text) => {
    archPrompts.push(text);
    archState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    await new Promise((resolve) => archReleases.push(resolve));
  };
  const coderReleases = [];
  const coderPrompts = [];
  coderState.session.prompt = async (text) => {
    coderPrompts.push(text);
    coderState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    await new Promise((resolve) => coderReleases.push(resolve));
  };

  const archSend = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid })
    .find((t) => t.name === "lifeos_send");
  // 先给 arch 发起一轮并挂住 → 它真的在跑 → back 走排队路径
  {
    const { runTurn } = await import("../src/agent-host.ts");
    void runTurn("arch", archSid, "开工", { origin: { kind: "user" } });
    await waitForIt(async () => archPrompts.length === 1, "arch 第一轮挂住（在跑）");
  }

  const receipt = await archSend.execute("b2-dispatch", {
    agent: "coder", message: "帮我看看接口", session: { kind: "id", sessionId: coderSid },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
  });
  assert.equal(receipt.details.sessionId, coderSid);
  await waitForIt(async () => coderPrompts.length === 1, "coder 派活回合开跑");

  // 派活写进 coder 会话的 origin：agentId=arch（发起方）、name=arch 自己的名字（不是目标的名字）
  const coderOrigin = coderState.session.sessionManager.getBranch()
    .filter((e) => e.type === "custom" && e.customType === "lifeos_turn_origin").at(-1)?.data;
  assert.equal(coderOrigin?.agentId, "arch");
  assert.equal(coderOrigin?.name, "arch", "origin.name 必须是发起方自己的名字（Task 0051 修正；resolved.name 是目标的名字）");
  assert.equal(coderOrigin?.initiatorSessionId, archSid);

  // coder back → arch 在跑 → 排队（返回值即送达确认）
  const coderSend = createAgentTools({ agentId: "coder", projectId: "workspace", sessionId: coderSid })
    .find((t) => t.name === "lifeos_send");
  const back = await coderSend.execute("b2-back", { message: "做完了：GET /api/feed 返回 200", session: { kind: "back" } });
  assert.equal(back.details.agent, "arch", "路由到派活方");
  assert.equal(back.details.sessionId, archSid, "回执进派活方的原会话，不新建");
  assert.equal(back.details.queued, true, "arch 在跑 → 排队（排队也算送达）");
  assert.equal(back.details.conversationCreated, false, "back 不新建会话");

  const { readQueue } = await import("../src/session-queue.ts");
  const queued = (await readQueue("arch", archSid)).items;
  assert.equal(queued.length, 1, "回执在 arch 的队列上");
  assert.equal(queued[0]?.from.kind, "agent");
  assert.equal(queued[0]?.from.agentId, "coder", "来源是执行者");
  assert.equal(queued[0]?.from.initiatorSessionId, coderSid, "队列项带执行者会话（arch 再 back 时解析到它）");

  // 放行 arch 第一轮 → 队列自动下发 → 回执成为新 turn；再放行回执轮收尾
  for (const resolve of archReleases) resolve();
  await waitForIt(async () => archPrompts.length === 2, "回执被下发为 arch 的新回合");
  assert.equal(archPrompts[1], "做完了：GET /api/feed 返回 200");
  const archBranch = archState.session.sessionManager.getBranch()
    .filter((e) => e.type === "custom" && e.customType === "lifeos_turn_origin");
  const backTurnOrigin = archBranch.at(-1)?.data;
  assert.equal(backTurnOrigin?.kind, "agent");
  assert.equal(backTurnOrigin?.agentId, "coder", "回执轮的 origin 是执行者");
  assert.equal(backTurnOrigin?.name, "coder", "back 的 origin.name 也是发起方（执行者）自己的名字");
  assert.equal(backTurnOrigin?.initiatorSessionId, coderSid, "地址对称：arch 再 back 解析到执行者会话");

  for (const resolve of archReleases) resolve();
  await waitForIt(async () => (await readQueue("arch", archSid)).items.length === 0, "回执队列消费完");
  for (const resolve of coderReleases) resolve();
  await sleepMs(100);
});

test("B-3 back 不走派活校验：task/featureId 缺省、甚至带坏 task 也不报 task 错（回执不是派活）", async () => {
  await fullHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const { createSession, getSession } = await import("../src/agent-host.ts");
  const { peerConversation } = await import("../src/peer.ts");

  const archSid = await createSession("arch", process.cwd(), "workspace");
  const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
  const coderSid = peer.conversation.sessionId;
  const archState = await getSession("arch", archSid);
  const coderState = await getSession("coder", coderSid);
  Object.defineProperty(archState.session, "model", { value: undefined, configurable: true });
  Object.defineProperty(coderState.session, "model", { value: undefined, configurable: true });
  // arch 挂桩：承接 runTurn 造出的“在跑”回合（B-3 断言只看队列，不放行也能安全收尾）
  const archReleases = [];
  archState.session.prompt = async (text) => {
    archState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    await new Promise((resolve) => archReleases.push(resolve));
  };
  const coderReleases = [];
  coderState.session.prompt = async (text) => {
    coderState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    await new Promise((resolve) => coderReleases.push(resolve));
  };

  const archSend = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid })
    .find((t) => t.name === "lifeos_send");
  // 先挂住 arch 一轮 → 在跑 → back 走排队路径（与 B-2 同一手法）
  const { runTurn } = await import("../src/agent-host.ts");
  void runTurn("arch", archSid, "开工", { origin: { kind: "user" } });
  await waitForIt(async () => archReleases.length === 1, "arch 第一轮挂住（在跑）");

  await archSend.execute("b3-dispatch", {
    agent: "coder", message: "x", session: { kind: "id", sessionId: coderSid },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
  });
  await waitForIt(async () => coderReleases.length === 1, "coder 开跑");

  // 最小参数：只有 message + session.kind=back；还额外塞非法 task 与不存在的 feature —— 都不触发派活校验链
  const coderSend = createAgentTools({ agentId: "coder", projectId: "workspace", sessionId: coderSid })
    .find((t) => t.name === "lifeos_send");
  const back = await coderSend.execute("b3-back", {
    message: "done", session: { kind: "back" },
    task: { kind: "one", taskId: "nope" }, featureId: "f-nonexistent",
  });
  assert.equal(back.details.agent, "arch", "back 成功：没有 task/feature 校验报错");

  const { readQueue } = await import("../src/session-queue.ts");
  assert.equal((await readQueue("arch", archSid)).items.length, 1);
  for (const resolve of archReleases) resolve();
  for (const resolve of coderReleases) resolve();
  await sleepMs(100);
});

test("B-4 派活缺 agent → invalid_request 且文案指路 back（Optional 化后的守门）", async () => {
  await fullHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const { createSession } = await import("../src/agent-host.ts");
  const sid = await createSession("arch", process.cwd(), "workspace");
  const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: sid })
    .find((t) => t.name === "lifeos_send");
  await assert.rejects(
    send.execute("b4", { message: "x", session: { kind: "new" } }),
    /invalid_request[\s\S]*kind='back'/,
    "缺 agent 的派活要报错并指路 back",
  );
  await assert.rejects(
    send.execute("b4b", { message: "x", session: { kind: "new" }, agent: "coder", projectId: "workspace", featureId: "f-default" }),
    /invalid_request[\s\S]*task/,
    "缺 task 同样报错",
  );
});
