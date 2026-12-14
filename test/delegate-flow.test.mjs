// Task 0054 · delegate 链路（打桩三杆，不调真模型；testing 2.25）。
//
// 场景（02-design §5）：
//   D-1  delegate 2 children → 一回执**不唤醒** → 全回执**恰一次汇合**（含两个 child 摘要）
//   D-2  一 child 校验失败（feature 不存在）→ failed 如实入账；另一回执后汇合列出失败行
//   D-3  循环依赖（1 层）：目标正等你（它的 open call 派给你）→ 再派它被拒
//   D-4  重复回执：幂等，不覆盖首次摘要、不二次汇合
//
// 活性（testing 2.4）：D-1 的「arch 恰好收到一条新回合」就是汇合触发的活性断言——
// 把 settleDelegateReceiptIfMatched 里的 dispatchPeerTurn（汇合投递）删掉，D-1 必红（arch 永远等不到）。
//
// 打桩手法：patch `AgentSession.prototype`（pi-coding-agent 公开导出）的两个成员——
//   ① `prompt`：delegate 的 child 会话是工具内部新建的，无法逐个 stub，原型 patch 一次覆盖全部；
//   ② `model` getter 置 undefined：跳过 runTurn 的凭据预检（预检只拦非 undefined 的模型，
//      agent-host.ts 的发送前守卫；与 send-contract B 系列对已有会话 defineProperty 同一目的）。
// finally 恢复。prompts 记 session 引用（sessionManager.sessionId 是 private，不依赖它），
// 测试里 getSession 拿 state 后按引用过滤。其余手法与 test/send-contract.test.mjs B 系列同一套。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitForIt(fn, label, tries = 400) {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return;
    await sleepMs(20);
  }
  throw new Error(`等不到：${label}`);
}

async function fullHome3() {
  const { createAgent } = await import("../src/agents.ts");
  const { createSession } = await import("../src/agent-host.ts");
  const home = await mkdtemp(join(tmpdir(), "lifeos-delegate-"));
  const installed = await installHome(process.cwd(), home);
  if (installed.status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "coder", name: "coder" });
  await createAgent({ id: "reviewer", name: "reviewer" });
  // 触发各 Agent 的默认 Task（dispatch 校验路径要用）
  await createSession("arch", process.cwd(), "workspace");
  await createSession("coder", process.cwd(), "workspace");
  await createSession("reviewer", process.cwd(), "workspace");
  return home;
}

async function patchPrompt({ hold = false } = {}) {
  const { AgentSession } = await import("@earendil-works/pi-coding-agent");
  const originalPrompt = AgentSession.prototype.prompt;
  const originalModel = Object.getOwnPropertyDescriptor(AgentSession.prototype, "model");
  const prompts = []; // { session, text }
  // 挂起杆（R1-126）：hold=true 时回合停在 prompt 里不结束，直到 releaseAll。
  // 为什么需要它：兑底在回合收尾（finally）立即执行——child 的回合一旦结束，
  // 未 back 的 marker 马上被兑底结算（delegate → 汇合 failed）。
  // 真实链路里模型 back 发生在回合内（prompt 返回前），窗口不存在；
  // 测试要复现“回合内 back”就必须把回合撑住（打桩三杆的挂起杆）。
  const pending = [];
  AgentSession.prototype.prompt = async function (text) {
    prompts.push({ session: this, text: typeof text === "string" ? text : JSON.stringify(text) });
    this.sessionManager?.appendMessage?.({ role: "user", content: [{ type: "text", text: typeof text === "string" ? text : "(payload)" }], timestamp: Date.now() });
    if (hold) await new Promise((resolve) => pending.push(resolve));
  };
  Object.defineProperty(AgentSession.prototype, "model", {
    get() { return undefined; },
    configurable: true,
  });
  return {
    prompts,
    /** 放行全部挂起的回合（模拟回合自然结束；之后 finally 的兑底 sweep 才会跑）。 */
    releaseAll: () => { const list = pending.splice(0); for (const resolve of list) resolve(); },
    restore: () => {
      AgentSession.prototype.prompt = originalPrompt;
      Object.defineProperty(AgentSession.prototype, "model", originalModel);
    },
  };
}

const originsOfState = (state) => state.session.sessionManager.getBranch()
  .filter((entry) => entry?.type === "custom" && entry.customType === "lifeos_turn_origin")
  .map((entry) => entry.data);

async function callsFileOf(home) {
  const raw = await readFile(join(home, "projects", "workspace", "state", "delegate-calls.json"), "utf8");
  return JSON.parse(raw);
}

test("D-1 两个 child：一回执不唤醒，全回执恰一次汇合（含两个摘要）", async () => {
  const home = await fullHome3();
  // R1-126：hold=true —— child 回合挂在 prompt 里，back 发生在回合内（与真实链路同时序），
  // release 之后回合才结束、sweep 才跑（此时 marker 已清，无兑底）。
  const { prompts, restore, releaseAll } = await patchPrompt({ hold: true });
  try {
    const { createAgentTools, } = await import("../src/agent-tools.ts");
    const { getSession, createSession } = await import("../src/agent-host.ts");

    const archSid = await createSession("arch", process.cwd(), "workspace");
    const archTools = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid });
    const delegate = archTools.find((t) => t.name === "lifeos_delegate");
    assert.ok(delegate !== undefined, "前置：delegate 工具要注册");
    const archState = await getSession("arch", archSid);
    assert.ok(archState !== undefined, "前置：arch 会话装载");
    const archPrompts = () => prompts.filter((p) => p.session === archState.session);

    const result = await delegate.execute("d1-call", {
      children: [
        { agent: "coder", message: "任务一：查接口" },
        { agent: "reviewer", message: "任务二：检视文档" },
      ], receipt: "required",
    });
    const d = result.details;
    assert.ok(typeof d.callId === "string" && d.callId.startsWith("dc-"), "返回 callId");
    assert.equal(d.children.length, 2);
    assert.ok(d.children.every((c) => c.status === "open"), "两条都 open（已投递待回执）");
    const coderSid = d.children.find((c) => c.agent === "coder").sessionId;
    const reviewerSid = d.children.find((c) => c.agent === "reviewer").sessionId;
    assert.ok(coderSid && reviewerSid && coderSid !== reviewerSid, "每条 child 独立新会话");

    const coderState = await getSession("coder", coderSid);
    const reviewerState = await getSession("reviewer", reviewerSid);
    assert.ok(coderState !== undefined && reviewerState !== undefined, "前置：两个 child 会话装载");
    const promptsOf = (state) => prompts.filter((p) => p.session === state.session);
    await waitForIt(async () => promptsOf(coderState).length >= 1 && promptsOf(reviewerState).length >= 1, "child 派活回合开跑");

    // child1 回执：只核销，不唤醒（arch 无新回合）
    const before = archPrompts().length;
    const coderTools = createAgentTools({ agentId: "coder", projectId: "workspace", sessionId: coderSid });
    const back1 = await coderTools.find((t) => t.name === "lifeos_send")
      .execute("d1-back1", { message: "coder 完成：接口返回 200", session: { kind: "back" } });
    assert.ok(/已核销/.test(back1.content[0].text), "child1 的 back 被核销分叉接管");
    assert.ok(/还剩 1 个/.test(back1.content[0].text), "如实告知还剩多少");
    assert.equal(archPrompts().length, before, "child1 回执不打断 arch（单次汇合的半个承诺）");
    const file1 = await callsFileOf(home);
    assert.equal(file1.calls[0].children.find((c) => c.childAgentId === "coder").status, "done");
    assert.equal(file1.calls[0].children.find((c) => c.childAgentId === "reviewer").status, "open");

    // child2 回执：归零 → 恰一次汇合
    const reviewerTools = createAgentTools({ agentId: "reviewer", projectId: "workspace", sessionId: reviewerSid });
    const back2 = await reviewerTools.find((t) => t.name === "lifeos_send")
      .execute("d1-back2", { message: "reviewer 完成：文档检视通过", session: { kind: "back" } });
    assert.ok(/全部子任务已终态/.test(back2.content[0].text), "child2 触发汇合");
    assert.ok(/已送达派活方 arch/.test(back2.content[0].text), "汇合去向如实");

    await waitForIt(async () => archPrompts().length === before + 1, "arch 恰好收到一条汇合回合");
    releaseAll(); // 放行两个 child 的挂起回合（收尾 sweep：markers 已清，无兑底——下面的断言锁它）
    await waitForIt(async () => {
      const { effectiveMarkersOf } = await import("../src/receipt-ledger.ts");
      return effectiveMarkersOf(coderState.session.sessionManager.getBranch())
        .concat(effectiveMarkersOf(reviewerState.session.sessionManager.getBranch()))
        .every((marker) => marker.settledAt !== undefined);
    }, "两个 child 的 marker 全部结算（back 清的，不是兑底）");
    const convergence = prompts.find((p) => p.session === archState.session && p.text.includes("delegate 汇合"));
    assert.ok(convergence !== undefined, "汇合文本到达 arch");
    assert.match(convergence.text, /\[完成\] coder/, "含 coder 摘要");
    assert.match(convergence.text, /接口返回 200/, "含 coder 回执原文");
    assert.match(convergence.text, /\[完成\] reviewer/, "含 reviewer 摘要");
    assert.equal(archPrompts().length, before + 1, "汇合恰好一次（不逐条打断）");

    /*
     * 汇合回合的 origin：最后核销 child 的身份 + via=lifeos_delegate + 无回执地址 + 无 callId。
     *
     * 断言口径在 Task 0031 · P2-② 改过一次（reviewer 指出旧断言描述的行为已不存在）：
     * 修前这里写「parent 对它 back 会得到可行动报错」，而 P1-3 之后**无地址的 origin 只是"继续往前找"**，
     * 所以单跳场景报错、多跳场景会投给更早的派活方。两条各自成立、互不矛盾：
     * 单跳没有更早的派活 → no_initiator_session；多跳有 → 投出去（这是**改进**，见下一条用例）。
     * 本断言只管"汇合通知自己不带地址与 callId"这件事（它不该冒充派活）。
     */
    const archOrigin = originsOfState(archState).at(-1);
    assert.equal(archOrigin?.via, "lifeos_delegate");
    assert.equal(archOrigin?.agentId, "reviewer", "origin 用最后核销 child 的身份");
    assert.equal(archOrigin?.initiatorSessionId, undefined, "汇合通知自己不带回执地址（不冒充派活）");
    assert.equal(archOrigin?.callId, undefined, "汇合通知自己不带 callId（否则会被当成 child 派发）");

    // 账本：settledAt 落盘
    const file2 = await callsFileOf(home);
    assert.ok(typeof file2.calls[0].settledAt === "string", "汇合时刻落盘");
  } finally { restore(); }
});

test("D-2 一 child 校验失败（feature 不存在）→ failed 如实；另一回执后汇合列出失败行", async () => {
  const home = await fullHome3();
  const { prompts, restore, releaseAll } = await patchPrompt({ hold: true }); // R1-126：同 D-1，back 在回合内
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession, createSession } = await import("../src/agent-host.ts");
    const archSid = await createSession("arch", process.cwd(), "workspace");
    const archState = await getSession("arch", archSid);
    const delegate = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid })
      .find((t) => t.name === "lifeos_delegate");

    const result = await delegate.execute("d2-call", {
      children: [
        { agent: "coder", message: "任务一", featureId: "f-nope", taskId: "0001" },
        { agent: "reviewer", message: "任务二" },
      ], receipt: "required",
    });
    const coderEntry = result.details.children.find((c) => c.agent === "coder");
    const reviewerEntry = result.details.children.find((c) => c.agent === "reviewer");
    assert.equal(coderEntry.status, "failed", "feature 不存在 → 该 child failed（不中断整个 delegate）");
    assert.match(coderEntry.reason, /f-nope/, "失败原因如实可读");
    assert.equal(reviewerEntry.status, "open");
    assert.match(result.content[0].text, /1 条失败/, "汇总行如实");

    const reviewerState = await getSession("reviewer", reviewerEntry.sessionId);
    await waitForIt(async () => prompts.some((p) => p.session === reviewerState.session), "reviewer 派活回合开跑");
    const reviewerTools = createAgentTools({ agentId: "reviewer", projectId: "workspace", sessionId: reviewerEntry.sessionId });
    await reviewerTools.find((t) => t.name === "lifeos_send")
      .execute("d2-back", { message: "reviewer 完成", session: { kind: "back" } });

    await waitForIt(async () => prompts.some((p) => p.session === archState.session && p.text.includes("delegate 汇合")), "汇合到达");
    const convergence = prompts.find((p) => p.session === archState.session && p.text.includes("delegate 汇合"));
    assert.match(convergence.text, /1 失败/, "汇合头行列出失败计数");
    assert.match(convergence.text, /\[失败\] coder/, "失败 child 如实列出");
    assert.match(convergence.text, /f-nope/, "失败原因随行");
    assert.match(convergence.text, /\[完成\] reviewer/, "完成 child 如实列出");
    releaseAll(); // 放行 reviewer 挂起回合：marker 已被 back 清掉，无兑底重复（下面的断言锁它）
    await waitForIt(async () => {
      const { effectiveMarkersOf } = await import("../src/receipt-ledger.ts");
      return effectiveMarkersOf(reviewerState.session.sessionManager.getBranch())
        .every((marker) => marker.settledAt !== undefined);
    }, "reviewer 的 marker 已结算（back 清的）");
  } finally { restore(); }
});

test("D-3 循环依赖（1 层）：reviewer 名下有派给 arch 的 open call → arch 再派 reviewer 被拒", async () => {
  const home = await fullHome3();
  const { prompts, restore } = await patchPrompt();
  try {
    const { registerCall } = await import("../src/delegate-coordination.ts");
    // 造事实：reviewer 派了 arch（open，未结）——reviewer 正在等 arch
    await registerCall("workspace", {
      id: "dc-loop", parentAgentId: "reviewer", parentSessionId: "reviewer-sess", projectId: "workspace",
      createdAt: new Date().toISOString(),
      children: [{ callId: "loop#1", childAgentId: "arch", childSessionId: "arch-sess", projectId: "workspace", featureId: "", taskId: "", status: "open", dispatchedAt: new Date().toISOString() }],
    });

    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { createSession } = await import("../src/agent-host.ts");
    const archSid = await createSession("arch", process.cwd(), "workspace");
    const delegate = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid })
      .find((t) => t.name === "lifeos_delegate");
    const result = await delegate.execute("d3-call", { children: [{ agent: "reviewer", message: "再派回去" }], receipt: "required" });
    const entry = result.details.children[0];
    assert.equal(entry.status, "failed", "环被拒");
    assert.match(entry.reason, /循环依赖/, "拒绝理由可读（报错给人，D4）");
    assert.equal(prompts.filter((p) => p.text.includes("再派回去")).length, 0, "被拒的 child 没有被投递");
    const file = await callsFileOf(home);
    assert.equal(file.calls.length, 2, "账本两份：环事实 + 本次 delegate（failed child 也登记——回执事实可查）");
    const thisCall = file.calls.find((c) => c.parentAgentId === "arch");
    assert.ok(thisCall !== undefined && thisCall.children.every((c) => c.status === "failed"), "本次 call 全 failed（含拒绝原因）");
  } finally { restore(); }
});

test("D-4 重复回执幂等：不覆盖首次摘要、不二次汇合", async () => {
  const home = await fullHome3();
  const { prompts, restore, releaseAll } = await patchPrompt({ hold: true }); // R1-126：同 D-1，back 在回合内
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession, createSession } = await import("../src/agent-host.ts");
    const archSid = await createSession("arch", process.cwd(), "workspace");
    const archState = await getSession("arch", archSid);
    const delegate = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid })
      .find((t) => t.name === "lifeos_delegate");
    const result = await delegate.execute("d4-call", { children: [{ agent: "coder", message: "单任务" }], receipt: "required" });
    const coderSid = result.details.children[0].sessionId;
    const coderState = await getSession("coder", coderSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "child 派活回合开跑");
    const coderTools = createAgentTools({ agentId: "coder", projectId: "workspace", sessionId: coderSid });
    const back1 = await coderTools.find((t) => t.name === "lifeos_send")
      .execute("d4-back1", { message: "第一次回执", session: { kind: "back" } });
    assert.ok(/全部子任务已终态/.test(back1.content[0].text), "单 child：一回执即归零汇合");
    await waitForIt(async () => prompts.some((p) => p.session === archState.session && p.text.includes("delegate 汇合")), "汇合到达");
    const archCount = () => prompts.filter((p) => p.session === archState.session).length;
    const afterFirst = archCount();

    const back2 = await coderTools.find((t) => t.name === "lifeos_send")
      .execute("d4-back2", { message: "第二次回执（迟到重发）", session: { kind: "back" } });
    assert.match(back2.content[0].text, /已经核销过/, "重复回执幂等");
    assert.equal(archCount(), afterFirst, "不二次汇合");
    const file = await callsFileOf(home);
    assert.equal(file.calls[0].children[0].summary, "第一次回执", "首次摘要不被覆盖");
    releaseAll(); // 放行 child 挂起回合：marker 已清（back + already_terminal 分支都清），无兑底
  } finally { restore(); }
});
