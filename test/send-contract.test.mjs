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

// ---------- C-2/C-3 六参数校验 ----------

test("C-3b 目标 session 是当前会话 → invalid_request（self 限制在 session 层，用户 2026-12-04 拍板）", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  // 发起方 arch 正在 arch-sess 里；给自己（arch）指定 arch-sess → 拒
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  assert.ok(send !== undefined, "前置：send 要存在");
  await assert.rejects(
    send.execute("c3b", { agent: "arch", message: "x", session: { kind: "id", sessionId: "arch-sess" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0038" }, receipt: "required" }),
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
    send.execute("c3b-x", { agent: "arch", message: "x", session: { kind: "id", sessionId: "arch-sess-other" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0039" }, receipt: "required" }),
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
    send.execute("c1", { agent: "coder", message: "x", session: { kind: "id" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0038" }, receipt: "required" }),
    /invalid_request/,
  );
});

test("C-2 task 不属于该 feature → task_not_in_feature（不静默降级）", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  await assert.rejects(
    send.execute("c2", { agent: "coder", message: "x", session: { kind: "new" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "0099" }, receipt: "required" }),
    /task_not_in_feature/,
  );
});

test("C-1 task 编号不是四位 → invalid_request", async () => {
  await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "arch", projectId: "lifeos", sessionId: "arch-sess" });
  const send = tools.find((t) => t.name === "lifeos_send");
  await assert.rejects(
    send.execute("c3", { agent: "coder", message: "x", session: { kind: "new" }, projectId: "lifeos", featureId: "f-ok", task: { kind: "one", taskId: "38" }, receipt: "required" }),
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

  /*
   * `sessionEntries` 是生产里 `createHostedSession` 一定会传的那个 writer（`ctx.sessionEntries`）。
   * 不传的话 `appendPeerCall` / `appendChildLink` 都会静默跳过（它们的契约是"没有 writer 就不写"）——
   * 那么下面那条子边断言就变成在测"没写"，恒红且原因不明。
   */
  const archSend = createAgentTools({
    agentId: "arch", projectId: "workspace", sessionId: archSid,
    sessionEntries: archState.session.sessionManager,
  }).find((t) => t.name === "lifeos_send");
  // 先给 arch 发起一轮并挂住 → 它真的在跑 → back 走排队路径
  {
    const { runTurn } = await import("../src/agent-host.ts");
    void runTurn("arch", archSid, "开工", { origin: { kind: "user" } });
    await waitForIt(async () => archPrompts.length === 1, "arch 第一轮挂住（在跑）");
  }

  const receipt = await archSend.execute("b2-dispatch", {
    agent: "coder", message: "帮我看看接口", session: { kind: "id", sessionId: coderSid },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" }, receipt: "required",
  });
  assert.equal(receipt.details.sessionId, coderSid);
  await waitForIt(async () => coderPrompts.length === 1, "coder 派活回合开跑");

  /*
   * 子边（Task 0005 · 跨 Agent 子树）：派活必须在**发起方**会话里留一条 `lifeos_child_link`，
   * 否则那条会话在 arch 的树里根本不存在（真实数据 22/26 条父边跨 Agent）。
   */
  {
    const { childLinksFromBranch } = await import("../src/child-link.ts");
    const links = childLinksFromBranch(archState.session.sessionManager.getBranch());
    const edge = links.find((link) => link.sessionId === coderSid);
    assert.ok(edge !== undefined, "send 派活要往父会话写 lifeos_child_link");
    assert.equal(edge.agentId, "coder", "边记的是**子会话所属** Agent（不是发起方）");
    assert.equal(edge.projectId, "workspace");
    assert.equal(edge.origin, "tool");
    assert.equal(edge.toolCallId, "b2-dispatch", "toolCallId 与那次调用一致（配对判据靠它）");
  }

  // 派活写进 coder 会话的 origin：agentId=arch（发起方）、name=arch 自己的名字（不是目标的名字）
  const coderOrigin = coderState.session.sessionManager.getBranch()
    .filter((e) => e.type === "custom" && e.customType === "lifeos_turn_origin").at(-1)?.data;
  assert.equal(coderOrigin?.agentId, "arch");
  assert.equal(coderOrigin?.name, "arch", "origin.name 必须是发起方自己的名字（Task 0051 修正；resolved.name 是目标的名字）");
  assert.equal(coderOrigin?.initiatorSessionId, archSid);

  // coder back → arch 在跑 → 排队（返回值即送达确认）
  //
  // `sessionEntries` 是生产里 `createHostedSession` 一定传的 writer（`ctx.sessionEntries`）。
  // 不传的话回执那条 `lifeos_peer_call` 静默不写 —— 下面 Task 0007 的三条断言就变成在测"没写"。
  const coderSend = createAgentTools({
    agentId: "coder", projectId: "workspace", sessionId: coderSid,
    sessionEntries: coderState.session.sessionManager,
  }).find((t) => t.name === "lifeos_send");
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
  assert.equal(queued[0]?.from.receipt, true, "回执项带 receipt 标记：arch 侧这一轮是回执到达不是新派活（Task 0057）");

  /*
   * Task 0007：回执是**向上**边（执行者 → 派活方）。
   *
   * 现场：architect 的 `01a252b8`（被 coder 派活开出来）back 了 3 次，3 条 peer_call 全指向
   * 自己的父 `01a21597`；读侧把它们当子边 → coder 的主会话出现在 architect 的列表里。
   *
   * 这里用真实工具链验证：回执落盘带 `direction:"back"`，且**上下文知道父是谁时**读不出子边。
   */
  {
    const { childLinksFromBranch } = await import("../src/child-link.ts");
    const coderBranch = coderState.session.sessionManager.getBranch();
    const receiptEntry = coderBranch
      .filter((entry) => entry.type === "custom" && entry.customType === "lifeos_peer_call")
      .map((entry) => entry.data)
      .find((data) => data?.toolCallId === "b2-back");
    assert.ok(receiptEntry !== undefined, "回执必须落一条 peer_call（否则刷新后工具块没有句柄）");
    assert.equal(receiptEntry.direction, "back", "回执的 peer_call 要显式标方向（与派活同形状，只有它能区分）");
    assert.equal(receiptEntry.sessionId, archSid, "方向指向派活方");

    assert.equal(
      childLinksFromBranch(coderBranch).some((link) => link.sessionId === archSid), false,
      "新数据仅靠方向标记就不成边（不依赖知道自己的父是谁）",
    );
    assert.equal(
      childLinksFromBranch(coderBranch, { ownParentSessionId: archSid }).some((link) => link.sessionId === archSid), false,
      "知道自己父是谁时也不成边（两道判据合一）—— 存量无 direction 的条目靠这条（S-13 锁）",
    );

    const { clearSessionScanCache, sessionRowsWithChildren } = await import("../src/session-rows.ts");
    clearSessionScanCache();
    const coderRows = await sessionRowsWithChildren("coder", "workspace");
    assert.equal(coderRows.some((row) => row.sessionId === archSid), false,
      "用户可见的现象：派活方的会话不能作为子行出现在执行者的列表里");
  }

// 归属透传（Task 0052）：执行者 back 时它自己的 active_scope（派活时写入的 taskId=0001）随消息走
  assert.equal(queued[0]?.from.initiatorTaskId, "0001", "队列项带执行者的任务归属");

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
  assert.equal(backTurnOrigin?.initiatorSessionId, coderSid, "地址随消息走：执行者会话在 origin 上");
  assert.equal(backTurnOrigin?.receipt, true, "回执轮落盘带 receipt 标记（Task 0057）：接收方 receiptRouteOf 跳过它");
assert.equal(backTurnOrigin?.initiatorSessionId, coderSid, "地址对称：arch 再 back 解析到执行者会话");
  assert.equal(backTurnOrigin?.initiatorTaskId, "0001", "落盘的回执 origin 带执行者的任务归属（speakerSection 显示用）");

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
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" }, receipt: "required",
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
    send.execute("b4b", { message: "x", session: { kind: "new" }, agent: "coder", projectId: "workspace", featureId: "f-default", receipt: "required" }),
    /invalid_request[\s\S]*task/,
    "缺 task 同样报错",
  );
});
