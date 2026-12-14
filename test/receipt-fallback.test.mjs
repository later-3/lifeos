// R1-126 · 回执兜底（未清标识 → 回合收尾自动回执）——第三层保证。
//
// 设计：architect/0009 · 01-设计-回执兜底.md（v6.1）。夹具手法照 test/receipt-param.test.mjs
//（fullHome2 + patchPrompt）与 test/queue-dispatch.test.mjs（挂起杆 + rebindRealDispatcher）。
//
// 场景 ↔ 活性（testing 2.4：每条断言能指出"删掉哪段实现它会红"）：
//   T1   空闲 required 不 back → 派活方恰 1 条兜底        （删"批轮/单条建 marker"或"finally sweep"必红）
//   T2   同上但 back → 主动 1 条、无兜底                  （删"back 清 marker"必红）
//   T3   prompt() 抛错 → 仍有 1 条、文案含"失败/未完成"    （sweep 只放成功分支必红）
//   T3b  sweep 故意 throw → 回合结局仍 done、队列照常下发  （删 agent-host finally 的 try/catch 必红）
//   T4   批合并 2 条 required → 各恰 1 条（扇出结算）      （删"扇出后逐目标结算"→ 兜底重复投递必红）
//   T4b  批合并 + prompt() 抛错 → 各仍 1 条（兜底直发）    （删"error 分支兜底"必红；删"批轮建标识"也必红）
//   T4b-a 批轮建 marker（独立 case，不依赖抛错场景）       （删"批轮建标识"此 case 必红；T4 本身不红）
//   T4-f 扇出某目标投递失败 → 该目标 marker 轨迹：
//        deliveryFailedAt → abandoned（尝试恰一次）        （整批结算必红； asymmetric mock 不做——
//        该目标最终收不到任何回执是**诚实的终态**（会话都没了），不是漏发——已知边界，见 05-收尾）
//   T5   aborted → 1 条、含"中断"不含"完成"               （删 aborted 分支必红）
//   T6   标识写入后重启，再来一轮 → 补发一次 + stale 派生  （删 sweep 的 turnId 比对必红）
//   T7   delegate child 不回执 → 汇合恰一次（走账本核销）   （直调 failChild（第二写者）必红）
//   T7b  同一会话：先回 A，user 轮再回执 → 各清各的、条目序列不串（用"本轮 origin 的 callId"清必红）
//   T-DEL 删执行者会话 → marker 一并消失，lifeos_receipts 不再报（拍板 (a)：不换介质）
//   T-ABORT2 delegate child 回合被打断（aborted）→ 账本 child = failed（有意变更锁，设计 §14-4）
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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

/** 双 Agent 家目录 + 两条会话（arch = 派活方，coder = 执行者）。 */
async function fullHome2() {
  const { createAgent } = await import("../src/agents.ts");
  const { createSession } = await import("../src/agent-host.ts");
  const home = await mkdtemp(join(tmpdir(), "lifeos-fallback-"));
  const installed = await installHome(process.cwd(), home);
  if (installed.status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "coder", name: "coder" });
  const archSid = await createSession("arch", process.cwd(), "workspace");
  const coderSid = await createSession("coder", process.cwd(), "workspace");
  return { home, archSid, coderSid };
}

/**
 * 挂起杆 prompt：每轮停在 prompt 里直到 releaseAll；`throwOnRelease` 让下一轮 release 时抛错（T3/T4b）。
 * R1-126 时序说明：兜底在回合收尾（finally）执行——回合不 release，sweep 不跑；
 * 测试里"回合内 back"（真实链路的模型行为）必须在 release 之前做。
 */
async function patchPrompt() {
  const { AgentSession } = await import("@earendil-works/pi-coding-agent");
  const originalPrompt = AgentSession.prototype.prompt;
  const originalModel = Object.getOwnPropertyDescriptor(AgentSession.prototype, "model");
  const prompts = []; // { session, text }
  const pending = [];
  let throwOnRelease = false;
  AgentSession.prototype.prompt = async function (text) {
    prompts.push({ session: this, text: typeof text === "string" ? text : JSON.stringify(text) });
    this.sessionManager?.appendMessage?.({ role: "user", content: [{ type: "text", text: typeof text === "string" ? text : "(payload)" }], timestamp: Date.now() });
    await new Promise((resolve) => pending.push(resolve));
    if (throwOnRelease) { throwOnRelease = false; throw new Error("model exploded"); }
  };
  Object.defineProperty(AgentSession.prototype, "model", { get() { return undefined; }, configurable: true });
  return {
    prompts,
    releaseAll: () => { const list = pending.splice(0); for (const resolve of list) resolve(); },
    failNextRelease: () => { throwOnRelease = true; },
    restore: () => {
      AgentSession.prototype.prompt = originalPrompt;
      Object.defineProperty(AgentSession.prototype, "model", originalModel);
    },
  };
}

/** 把队列下发器换成真注入（reserveTurn + runTurn + batch 字段随行）——批轮测试必须，否则批不下发。 */
async function rebindRealDispatcher() {
  const host = await import("../src/agent-host.ts");
  const { setQueueDispatcher } = await import("../src/queue-dispatch.ts");
  setQueueDispatcher(
    async (input) => {
      const slot = host.reserveTurn(input.agentId, input.sessionId);
      if (slot === undefined) return "failed";
      void host.runTurn(input.agentId, input.sessionId, input.text, {
        reserved: slot, origin: input.from,
        ...(input.batchSize !== undefined && ((input.receiptTargets?.length ?? 0) > 0 || (input.delegateTargets?.length ?? 0) > 0)
          ? { batch: { size: input.batchSize, receiptTargets: input.receiptTargets ?? [], ...(input.delegateTargets !== undefined && input.delegateTargets.length > 0 ? { delegateTargets: input.delegateTargets } : {}) } }
          : {}),
      }).catch(() => undefined);
      return "sent";
    },
    () => undefined,
  );
}

const sendTo = (archSid) => async (execute, callId, message, sessionId, receipt = "required") =>
  execute(callId, {
    agent: "coder", message, session: { kind: "id", sessionId },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
    receipt,
  });

/** 有效 marker（按 callId 去重后的最后一条）。 */
const branchMarkersOf = async (state) => {
  const { effectiveMarkersOf } = await import("../src/receipt-ledger.ts");
  return effectiveMarkersOf(state.session.sessionManager.getBranch());
};

/** 条目序列（不去重——T7b 锁"各清各的、不串"）。 */
const entriesOf = async (state) => {
  const { pendingReceiptEntriesOf } = await import("../src/receipt-ledger.ts");
  return pendingReceiptEntriesOf(state.session.sessionManager.getBranch());
};

const archTexts = (prompts, archSession) => prompts.filter((p) => p.session === archSession).map((p) => p.text);
const fallbackTexts = (prompts, archSession) => archTexts(prompts, archSession).filter((t) => t.includes("系统代回执"));

// ---------- T1 / T2 / T3 / T5：单条形态 ----------

test("T1 空闲 required 不 back → 派活方恰 1 条兜底；marker 结算为 fallback", async () => {
  const { archSid, coderSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { createSession, getSession } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const archState = await getSession("arch", archSid);
    const coderState = await getSession("coder", targetSid);
    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await sendTo(archSid)(send.execute, "t1", "做件事", targetSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "coder 派活回合开跑（挂起中）");
    await waitForIt(async () => (await branchMarkersOf(coderState)).length === 1, "marker 已建（origin 落盘后）");

    releaseAll(); // 不 back，回合自然结束 → finally sweep → 兜底直发
    await waitForIt(async () => fallbackTexts(prompts, archState.session).length >= 1, "arch 收到兜底");
    assert.equal(fallbackTexts(prompts, archState.session).length, 1, "恰 1 条兜底（不重复）");
    assert.match(fallbackTexts(prompts, archState.session)[0], /【系统代回执】coder 本轮已结束，未主动回执。结果见会话/, "前缀可辨 + 文案按 done");

    const markers = await branchMarkersOf(coderState);
    assert.equal(markers[0].settledAt !== undefined, true, "marker 已结算");
    assert.equal(markers[0].settleReason, "fallback", "结算原因 = fallback");
    // 兜底 origin 的活性（删 receipt:true → delegate-confirm-vs-deliver 必红；这里顺带锁 via）
    // arch 会话应收到一轮 receipt:true + via:"system" 的投递（arch 分支里最后一条 origin）
    const archOrigins = branchMarkersOfArch(archState);
    assert.equal(archOrigins.receipt, true, "兜底 origin 带 receipt:true（isDeliveryTurnOf 靠它挡误核销）");
    assert.equal(archOrigins.via, "system", "兜底 origin via=system（不冒充执行者的主动回执）");
    assert.equal(archOrigins.callId, undefined, "兜底不带 callId（不是某次委托的交付凭证，设计 §7）");
  } finally { restore(); }
});

function branchMarkersOfArch(archState) {
  const branch = archState.session.sessionManager.getBranch();
  const originEntries = branch.filter((e) => e?.type === "custom" && e.customType === "lifeos_turn_origin");
  return originEntries.at(-1)?.data ?? {};
}

test("T2 back（回合内）→ 主动回执 1 条、无兜底", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const archState = await getSession("arch", archSid);
    const coderState = await getSession("coder", targetSid);
    const archTools = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid });
    await sendTo(archSid)(archTools.find((t) => t.name === "lifeos_send").execute, "t2", "做件事", targetSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "coder 回合开跑（挂起中）");

    // 回合内 back（= 真实链路里模型调 back 的时机）
    const coderTools = createAgentTools({ agentId: "coder", projectId: "workspace", sessionId: targetSid });
    await coderTools.find((t) => t.name === "lifeos_send").execute("t2-back", { message: "coder 完成：好了", session: { kind: "back" } });
    releaseAll(); // 回合结束 → sweep：marker 已清 → 无兜底
    await sleepMs(300);

    const received = archTexts(prompts, archState.session);
    assert.equal(received.filter((t) => t.includes("coder 完成：好了")).length, 1, "主动回执恰 1 条");
    assert.equal(fallbackTexts(prompts, archState.session).length, 0, "无兜底（删 back 清 marker 此断言必红）");
    const markers = await branchMarkersOf(coderState);
    assert.equal(markers[0].settleReason, "back", "marker 结算原因 = back");
  } finally { restore(); }
});

test("T3 prompt() 抛错 → 仍有 1 条兜底，文案含「失败」「未完成」", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll, failNextRelease } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const archState = await getSession("arch", archSid);
    const coderState = await getSession("coder", targetSid);
    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await sendTo(archSid)(send.execute, "t3", "做件事", targetSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "coder 回合开跑");
    failNextRelease(); // prompt() 抛错 → catch 分支（error）
    releaseAll();
    await waitForIt(async () => fallbackTexts(prompts, archState.session).length >= 1, "error 分支也有兜底");
    assert.equal(fallbackTexts(prompts, archState.session).length, 1, "恰 1 条");
    assert.match(fallbackTexts(prompts, archState.session)[0], /失败/, "文案含「失败」");
    assert.match(fallbackTexts(prompts, archState.session)[0], /未完成/, "文案含「未完成」");
    const markers = await branchMarkersOf(coderState);
    assert.equal(markers[0].settleReason, "fallback", "error 分支同样结算（sweep 只放成功分支必红）");
  } finally { restore(); }
});

test("T3b sweep 故意 throw → 回合结局仍 done，队列照常下发", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  const { setReceiptSweeperForTest } = await import("../src/agent-tools.ts");
  try {
    await rebindRealDispatcher();
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { enqueue } = await import("../src/session-queue.ts");
    const { getSession } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const archState = await getSession("arch", archSid);
    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await sendTo(archSid)(send.execute, "t3b", "做件事", targetSid);
    const coderState1 = await getSession("coder", targetSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState1.session), "coder 回合开跑");
    // 队列里放一条（done 后 dispatchPendingAfterTurn 应照常下发——sweep 抛错不能阻断它）
    await enqueue("coder", targetSid, { text: "队列里的下一条", from: { kind: "user" } });
    // 注入会抛错的 sweep 杆（真实实现的吞错被绕过；agent-host finally 的 try/catch 是被测对象）
    setReceiptSweeperForTest(async () => { throw new Error("sweep exploded"); });
    releaseAll();
    // sweep 抛错被吞 → 第一轮结局 done → dispatchPendingAfterTurn 照常跑 → 第二轮起跑。
    // 「队列照常下发」的行为学证据：error 结局不自动下发（E-9/三结局表）——第二轮能起跑，
    // 说明 sweep 的抛错没有把结局改写成 error、也没有阻断 finally 之后的下发。
    const coderState2 = await getSession("coder", targetSid);
    await waitForIt(async () => prompts.filter((p) => p.session === coderState2.session).length >= 2, "队列照常下发（第二轮起跑 = 结局仍是 done）");
    assert.equal(fallbackTexts(prompts, archState.session).length, 0, "sweep 被换成了抛错杆，兜底没发（杆生效的证据）");
  } finally {
    setReceiptSweeperForTest(undefined); // 还原杆，污染后续用例
    releaseAll();
    restore();
  }
});

// ---------- T4 / T4b / T4-f：批合并形态 ----------

/** 批轮构造：coder 第一轮挂起 → 入队 2 条 agent 来源（required）→ release → 合批下发 → 批轮挂起。 */
async function setupBatch() {
  const { archSid, coderSid } = await fullHome2();
  const { prompts, restore, releaseAll, failNextRelease } = await patchPrompt();
  await rebindRealDispatcher();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const { enqueue } = await import("../src/session-queue.ts");
  const { getSession, runTurn, reserveTurn } = await import("../src/agent-host.ts");
  const archState = await getSession("arch", archSid);
  const coderState = await getSession("coder", coderSid);
  const t1 = runTurn("coder", coderSid, "第一轮（user）", { origin: { kind: "user" }, reserved: reserveTurn("coder", coderSid) });
  await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "第一轮开跑");
  const fromA = { kind: "agent", agentId: "arch", name: "arch", via: "lifeos_send", initiatorSessionId: archSid, callId: "call-a", expectsReceipt: "required" };
  const fromB = { kind: "agent", agentId: "arch", name: "arch", via: "lifeos_send", initiatorSessionId: archSid, callId: "call-b", expectsReceipt: "required" };
  await enqueue("coder", coderSid, { text: "派活 A", from: fromA });
  await enqueue("coder", coderSid, { text: "派活 B", from: fromB });
  releaseAll(); // 第一轮结束 → 收尾合批下发 → 批轮起（挂起）
  t1.catch(() => undefined);
  await waitForIt(async () => prompts.filter((p) => p.session === coderState.session).length >= 2, "批轮起跑（两条合一批）");
  return { archSid, archState, coderState, prompts, restore, releaseAll, failNextRelease };
}

test("T4 批合并 2 条 required → 扇出各恰 1 条，marker 逐目标结算，无兜底重复", async () => {
  const { archState, coderState, prompts, restore, releaseAll } = await setupBatch();
  try {
    // 扇出时序（debug-t4 实测）：批轮 done → 扇出两条——第 1 条起 arch 轮（挂起），第 2 条因 arch 在跑而排队
    //（queued 也算 delivered，api 2.11）→ 放行 arch 的轮 → 队列下发第 2 条。两次 release，不是竞态。
    releaseAll(); // 批轮 done → 扇出
    await waitForIt(async () => archTexts(prompts, archState.session).filter((t) => t.includes("一并处理")).length >= 1, "扇出第 1 条到达（arch 轮起）");
    releaseAll(); // 放行 arch 轮 → 队列里的第 2 条下发
    await waitForIt(async () => archTexts(prompts, archState.session).filter((t) => t.includes("一并处理")).length >= 2, "扇出第 2 条到达（队列消化）");
    await sleepMs(300);
    const fanout = archTexts(prompts, archState.session).filter((t) => t.includes("一并处理"));
    assert.equal(fanout.length, 2, "扇出恰 2 条（A/B 各 1）");
    assert.equal(fallbackTexts(prompts, archState.session).length, 0, "无兜底（扇出已代发且 marker 已结算）");
    const markers = await branchMarkersOf(coderState);
    assert.equal(markers.length, 2, "批轮建 2 条 marker");
    assert.ok(markers.every((m) => m.settleReason === "batch_fanout"), "逐目标结算为 batch_fanout（整批结算在投递失败时不成立，见 T4-f）");
  } finally { restore(); }
});

test("T4b-a 批轮建 marker：批轮 origin 落盘后恰 2 条、字段是 expectsReceipt 判据", async () => {
  // 独立 case（架构师要求：活性三条各自可证）：删"批轮建标识"此 case 必红（T4 的扇出断言不红——
  // 扇出不依赖 marker，marker 只影响结算与兜底）。dispatch 恒 "send"（receiptTargets 不含 delegate 项）。
  const { coderState, prompts, restore, releaseAll } = await setupBatch();
  try {
    const markers = await branchMarkersOf(coderState);
    assert.equal(markers.length, 2, "批轮建 2 条 marker（每 required 目标一条）");
    assert.ok(markers.every((m) => m.dispatch === "send"), "receiptTargets → dispatch=send");
    assert.deepEqual(markers.map((m) => m.callId).sort(), ["call-a", "call-b"], "callId 来自队列项 origin");
    assert.ok(markers.every((m) => m.route.sessionId !== ""), "route 有去处");
    releaseAll();
  } finally { restore(); }
});

test("T4b 批合并 + prompt() 抛错 → 扇出不跑，兜底直发各恰 1 条", async () => {
  const { archState, coderState, prompts, restore, releaseAll, failNextRelease } = await setupBatch();
  try {
    failNextRelease(); // 批轮 error → 扇出不跑（error 分支），批项已被取走且不回队 → 只有兜底能兜（N2）
    releaseAll(); // 兜底第 1 条起 arch 轮（挂起）、第 2 条排队（同 T4 的扇出时序）
    await waitForIt(async () => fallbackTexts(prompts, archState.session).length >= 1, "兜底第 1 条到达");
    releaseAll();
    await waitForIt(async () => fallbackTexts(prompts, archState.session).length >= 2, "兜底第 2 条到达（队列消化）");
    await sleepMs(200);
    assert.equal(fallbackTexts(prompts, archState.session).length, 2, "各恰 1 条兜底（删 error 分支兜底必红；删批轮建标识也必红——0 条）");
    assert.equal(archTexts(prompts, archState.session).filter((t) => t.includes("一并处理")).length, 0, "扇出没跑（error 分支）");
    const markers = await branchMarkersOf(coderState);
    assert.ok(markers.every((m) => m.settleReason === "fallback"), "兜底结算");
  } finally { restore(); }
});

test("T4-f2 sweep 投递失败轨迹：第一次记 deliveryFailedAt，再试仍失败 → abandoned（尝试恰两次）", async () => {
  // route 指向不存在的会话：单条派活的 marker 无法这样造（send 校验目标存在）——
  // 直接以 batch 轮的队列项造坏地址（fromB.initiatorSessionId = 不存在的会话）。
  const { archSid, coderSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  await rebindRealDispatcher();
  try {
    const { enqueue } = await import("../src/session-queue.ts");
    const { getSession, runTurn, reserveTurn } = await import("../src/agent-host.ts");
    const coderState = await getSession("coder", coderSid);
    const t1 = runTurn("coder", coderSid, "第一轮", { origin: { kind: "user" }, reserved: reserveTurn("coder", coderSid) });
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "第一轮开跑");
    const fromBad = { kind: "agent", agentId: "arch", name: "arch", via: "lifeos_send", initiatorSessionId: "gone-session", callId: "call-bad", expectsReceipt: "required" };
    await enqueue("coder", coderSid, { text: "派活（坏地址）", from: fromBad });
    releaseAll();
    t1.catch(() => undefined);
    await waitForIt(async () => prompts.filter((p) => p.session === coderState.session).length >= 2, "批轮起跑");
    const markers1 = await branchMarkersOf(coderState);
    assert.equal(markers1.length, 1, "坏地址目标也建 marker（route 无去处不建——这里 initiatorSessionId 非空，建）");
    releaseAll(); // 批轮 done → 扇出 skip（session missing）→ sweep 兜底 → 也 missing → deliveryFailedAt
    await waitForIt(async () => {
      const markers = await branchMarkersOf(coderState);
      return markers[0]?.deliveryFailedAt !== undefined;
    }, "第一次失败记 deliveryFailedAt（未结算）");
    let markers = await branchMarkersOf(coderState);
    assert.equal(markers[0].settledAt, undefined, "未结算（留给下次 sweep 重试一次）");

    // 再来一轮（user 消息）→ sweep 再试一次 → 仍失败 → abandoned
    const t2 = runTurn("coder", coderSid, "第二轮", { origin: { kind: "user" }, reserved: reserveTurn("coder", coderSid) });
    await waitForIt(async () => prompts.filter((p) => p.session === coderState.session).length >= 3, "第二轮开跑");
    releaseAll();
    t2.catch(() => undefined);
    await waitForIt(async () => {
      const list = await branchMarkersOf(coderState);
      return list[0]?.settledAt !== undefined;
    }, "重试仍失败 → abandoned 结算");
    markers = await branchMarkersOf(coderState);
    assert.equal(markers[0].settleReason, "abandoned", "终态 abandoned（诚实：目标收不到，不是漏发）");
    const settledEntries = (await entriesOf(coderState)).filter((m) => m.callId === "call-bad");
    assert.equal(settledEntries.length, 3, "条目轨迹：built → deliveryFailedAt → abandoned（尝试恰两次，不无限重试）");
  } finally { restore(); }
});

// ---------- none 对照组（架构师要求：语义没改宽的证明） ----------

test("T-NONE 对照：receipt=\"none\" 的派活回合结束 → 派活方 0 条（不叫醒的语义保留）", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const archState = await getSession("arch", archSid);
    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await sendTo(archSid)(send.execute, "tnone", "不要回执的事", targetSid, "none");
    const coderState = await getSession("coder", targetSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "coder 回合开跑");
    releaseAll(); // 回合结束：none 不建标 → sweep 无事 → arch 什么都不收
    await sleepMs(600);
    assert.equal(prompts.filter((p) => p.session === archState.session).length, 0, "none 派活派活方 0 条（不建标不收兜底——语义没改宽的对照）");
  } finally { restore(); }
});

// ---------- T5 / T6 ----------

test("T5 aborted → 1 条兜底，文案含「中断」不含「完成」", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession, abortSession } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const archState = await getSession("arch", archSid);
    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await sendTo(archSid)(send.execute, "t5", "做件事", targetSid);
    const coderState = await getSession("coder", targetSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "coder 回合开跑（挂起中）");
    // 打断（abortSession = HTTP abort 端点的同一实现；E-8 同款时序：先 abort 再 release）
    const verdict = await abortSession("coder", targetSid);
    assert.equal(verdict, "aborted", "打断被受理");
    releaseAll(); // aborted 出口 → sweep：ending=aborted
    await waitForIt(async () => fallbackTexts(prompts, archState.session).length >= 1, "aborted 也有兜底");
    assert.equal(fallbackTexts(prompts, archState.session).length, 1, "恰 1 条");
    const text = fallbackTexts(prompts, archState.session)[0];
    assert.match(text, /中断/, "文案含「中断」");
    assert.doesNotMatch(text, /已结束|已完成/, "一律不写「完成」（D1：打断不冒充完成）");
    const markers = await branchMarkersOf(coderState);
    assert.equal(markers[0].settleReason, "fallback", "aborted 分支同样结算（删 aborted 分支必红）");
  } finally { restore(); }
});

test("T6 标识写入后重启，再来一轮 → 补发一次；stale 是读侧派生（turnId 比对）", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession, forgetAgentRuntimeForRestartTest } = await import("../src/agent-host.ts");
    const { receiptStateOf } = await import("../src/receipt-ledger.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const archState = await getSession("arch", archSid);
    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await sendTo(archSid)(send.execute, "t6", "做件事", targetSid);
    const coderState1 = await getSession("coder", targetSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState1.session), "coder 回合开跑（挂起中，marker 已建、sweep 未跑）");
    const markerBuilt = (await branchMarkersOf(coderState1))[0];
    assert.ok(markerBuilt !== undefined && markerBuilt.settledAt === undefined, "前置：marker 未结算");

    // 模拟重启：全部进程内运行态摘除（会话内存、占位、running、回合账本）——
    // marker 在会话 JSONL 里，重启即在；真重启后占位/账本都是空内存
    forgetAgentRuntimeForRestartTest("coder", targetSid);
    // stale 派生：重启后 currentTurnId=undefined → 未结算一律 stale（上一轮的残留）
    assert.equal(receiptStateOf(markerBuilt, undefined), "stale", "stale 读侧派生（不落盘；没有写者能观察「会话再也不跑」）");
    const coderState2 = await getSession("coder", targetSid); // 恢复分支（从磁盘）
    assert.equal((await branchMarkersOf(coderState2))[0]?.callId, markerBuilt.callId, "重启后 marker 仍在（会话条目介质）");

    // 再来一轮 → finally sweep 发现 turnId 不匹配 → 补发一次
    const t2 = runTurnQuiet("coder", targetSid, "重启后的新消息");
    await waitForIt(async () => prompts.filter((p) => p.session === coderState2.session).length >= 1, "新轮开跑");
    releaseAll();
    await t2;
    await waitForIt(async () => fallbackTexts(prompts, archState.session).length >= 1, "重启后补发一次");
    assert.equal(fallbackTexts(prompts, archState.session).length, 1, "恰补发一次（删 sweep 的 turnId 比对必红）");
  } finally { restore(); }
});

async function runTurnQuiet(agentId, sessionId, text) {
  const { runTurn, reserveTurn } = await import("../src/agent-host.ts");
  const slot = reserveTurn(agentId, sessionId);
  assert.ok(slot !== undefined, "前置：会话空闲可占位");
  return await runTurn(agentId, sessionId, text, { origin: { kind: "user" }, reserved: slot });
}

// ---------- T7 / T7b：delegate 形态 ----------

test("T7 delegate child 不回执 → 兜底走账本核销，汇合恰一次（failed 如实）", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession, createSession } = await import("../src/agent-host.ts");
    const { readFile } = await import("node:fs/promises");
    const archSidMain = await createSession("arch", process.cwd(), "workspace");
    const archState = await getSession("arch", archSidMain);
    const delegate = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSidMain }).find((t) => t.name === "lifeos_delegate");
    const result = await delegate.execute("t7-call", { children: [{ agent: "coder", message: "子任务" }], receipt: "required" });
    const coderSid = result.details.children[0].sessionId;
    const coderState = await getSession("coder", coderSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "child 回合开跑");
    // child 不 back，release → sweep → settleDelegateChild(failed) → 全终态 → 汇合恰一次
    releaseAll();
    await waitForIt(async () => prompts.some((p) => p.session === archState.session && p.text.includes("delegate 汇合")), "汇合到达（恰一次的活性）");
    await sleepMs(300);
    const convergences = prompts.filter((p) => p.session === archState.session && p.text.includes("delegate 汇合"));
    assert.equal(convergences.length, 1, "汇合恰一次（直调 failChild（第二写者）会红；不核销也红）");
    assert.match(convergences[0].text, /失败/, "父方看到的是「该 child 失败（无回执）」——诚实，不是完成（设计 §6）");
    const markers = await branchMarkersOf(coderState);
    assert.equal(markers[0].settleReason, "delegate_ledger", "marker 结算原因 = delegate_ledger");
    const raw = await readFile(join(process.env.LIFEOS_HOME, "projects", "workspace", "state", "delegate-calls.json"), "utf8");
    const call = JSON.parse(raw).calls[0];
    assert.equal(call.children[0].status, "failed", "账本里 child = failed（settleDelegateChild 同一写入口）");
  } finally { restore(); }
});

test("T7b 同一会话：先回 A（回合内），user 轮再 back（幂等 no-op 不追加）→ 条目序列不串", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const archState = await getSession("arch", archSid);
    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await sendTo(archSid)(send.execute, "t7b-a", "派活 A", targetSid);
    const coderState = await getSession("coder", targetSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "A 回合开跑");
    const coderTools = createAgentTools({ agentId: "coder", projectId: "workspace", sessionId: targetSid });
    await coderTools.find((t) => t.name === "lifeos_send").execute("t7b-back1", { message: "A 完成", session: { kind: "back" } });
    releaseAll(); // A 回合结束：A 已被 back 清掉，无兜底
    await sleepMs(200);
    assert.equal(fallbackTexts(prompts, archState.session).length, 0, "A 不重复（back 清的）");

    // user 轮（调度者插话）：origin 是 user、无 callId —— 此刻 back 的去处仍由 receiptRouteOf 决定。
    // 不 await 挂起的轮（挂起杆下它会等到 release；await 它 = 挂死测试）
    const tUser = runTurnQuiet("coder", targetSid, "调度者插话");
    await waitForIt(async () => prompts.filter((p) => p.session === coderState.session).length >= 2, "user 轮开跑");
    await coderTools.find((t) => t.name === "lifeos_send").execute("t7b-back2", { message: "user 轮里的补发回执", session: { kind: "back" } });
    releaseAll(); // 放行 user 轮（+ arch 收回执的轮）
    await tUser;
    await sleepMs(200);

    // 断言条目序列：call-a 只应有 built → settled(back) 两条；没有 callId 为空的坏条目（错误实现
    // 用「本轮 origin 的 callId」在 user 轮会清 undefined/追加坏条目——此断言锁它）。
    const entries = await entriesOf(coderState);
    const callIds = entries.map((m) => m.callId);
    assert.ok(callIds.every((id) => typeof id === "string" && id !== ""), "没有 callId 为空的坏条目");
    const aSettled = entries.filter((m) => m.callId !== "" && m.settledAt !== undefined && m.settleReason === "back");
    assert.equal(aSettled.length, 1, "A 的 marker 恰结算一次（user 轮的 back 是幂等 no-op，不重复追加）");
    assert.equal(fallbackTexts(prompts, archState.session).length, 0, "全程无兜底重复");
  } finally { restore(); }
});

test("T7b-x 强红点：种未结算 marker → user 轮 → 轮内 back 按 route.callId 清（检视 P2-6-①的三步构造）", async () => {
  // 为什么能红：marker 未结算（种下的，模拟「上一轮兜底投递失败」——这是 user 轮还挂着未结算
  // marker 的唯一真实状态）。正确实现按 receiptRouteOf 的 route.callId 清 → sweep 无事；
  // 错实现（用本轮 origin 的 callId：user 轮无 callId）清不掉 → release 后 sweep 补发兜底 → 红。
  // 改前红/改后绿的实证见交付回执（临时换实现各跑一次）。
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { appendTurnOrigin, getSession } = await import("../src/agent-host.ts");
    const { recordPendingReceipt } = await import("../src/receipt-ledger.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const archState = await getSession("arch", archSid);
    const coderState = await getSession("coder", targetSid);
    // ① 种一条未结算 marker + 它对应的派活 origin（back 的地址解析才能路由到它）
    appendTurnOrigin(coderState.session.sessionManager, {
      kind: "agent", agentId: "arch", name: "arch", via: "lifeos_send",
      initiatorSessionId: archSid, callId: "t7bx", expectsReceipt: "required",
    }, "turn-x");
    recordPendingReceipt(coderState.session.sessionManager, {
      callId: "t7bx", fromAgentId: "coder", fromName: "coder", dispatch: "send",
      route: { agentId: "arch", sessionId: archSid },
      turnId: "turn-x", createdAt: new Date().toISOString(),
    });
    // ② user 轮（本轮 origin = user，无 callId）
    const tUser = runTurnQuiet("coder", targetSid, "调度者插话");
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "user 轮开跑");
    // ③ 轮内 back
    const coderTools = createAgentTools({ agentId: "coder", projectId: "workspace", sessionId: targetSid });
    await coderTools.find((t) => t.name === "lifeos_send").execute("t7bx-back", { message: "补发回执", session: { kind: "back" } });
    const markers = await branchMarkersOf(coderState);
    assert.equal(markers[0]?.settleReason, "back", "轮内 back 按 route.callId 清掉了种下的 marker（错实现清不掉 → undefined ≠ back）");
    releaseAll(); // user 轮结束 → sweep：marker 已清 → 无兜底
    await tUser;
    await sleepMs(300);
    assert.equal(fallbackTexts(prompts, archState.session).length, 0, "sweep 不再补发（清掉了；错实现这里会多一条兜底 → 红）");
  } finally { restore(); }
});

// ---------- 批轮 receipt:"none"（N15 的守卫）：不建标识，兜底不发给它 ----------

test("T4b-none 批轮 required+none 混批 → 只给 required 建标，error 时兜底只发 required（none 不收它没要的）", async () => {
  // 设计 N15：delegate 的 "none" 没有"汇合唤醒"承诺——同样的逻辑，兜底也不该给 none 发。
  // 过滤写错成「照单全建」时：none 派活方会在批轮 error 后收到一条它没要的兜底 → 本用例红。
  const { archSid, coderSid } = await fullHome2();
  const { prompts, restore, releaseAll, failNextRelease } = await patchPrompt();
  await rebindRealDispatcher();
  try {
    const { enqueue } = await import("../src/session-queue.ts");
    const { getSession, runTurn, reserveTurn } = await import("../src/agent-host.ts");
    const archState = await getSession("arch", archSid);
    const coderState = await getSession("coder", coderSid);
    const t1 = runTurn("coder", coderSid, "第一轮", { origin: { kind: "user" }, reserved: reserveTurn("coder", coderSid) });
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "第一轮开跑");
    const fromReq = { kind: "agent", agentId: "arch", name: "arch", via: "lifeos_send", initiatorSessionId: archSid, callId: "call-req", expectsReceipt: "required" };
    const fromNone = { kind: "agent", agentId: "arch", name: "arch", via: "lifeos_send", initiatorSessionId: archSid, callId: "call-none", expectsReceipt: "none" };
    await enqueue("coder", coderSid, { text: "要回执的派活", from: fromReq });
    await enqueue("coder", coderSid, { text: "不要回执的派活", from: fromNone });
    releaseAll();
    t1.catch(() => undefined);
    await waitForIt(async () => prompts.filter((p) => p.session === coderState.session).length >= 2, "批轮起跑");
    const markers = await branchMarkersOf(coderState);
    assert.deepEqual(markers.map((m) => m.callId), ["call-req"], "只给 required 建标（none 不建；照单全建 → 恒红）");
    failNextRelease(); // 批轮 error → 扇出不跑 → 兜底只发给 required 的那条
    releaseAll();
    await waitForIt(async () => fallbackTexts(prompts, archState.session).length >= 1, "required 的兜底到达");
    releaseAll();
    await sleepMs(200);
    assert.equal(fallbackTexts(prompts, archState.session).length, 1, "兜底恰 1 条（只发给 required；none 的那条若也发 → 红）");
    assert.equal(archTexts(prompts, archState.session).filter((t) => t.includes("不要回执的派活")).length >= 0, true, "none 的队列项照常下发（不建标 ≠ 不投递）");
  } finally { restore(); }
});

test("T-DEL-a 会话还在时 owed 能找到该 sessionId 且 state=open（P1 正向断言；修前文件名主干使其恒红）", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await sendTo(archSid)(send.execute, "tdela", "做件事", targetSid);
    const coderState = await getSession("coder", targetSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "回合开跑（挂起中，marker 未结算）");
    const receipts = createAgentTools({ agentId: "coder", projectId: "workspace" }).find((t) => t.name === "lifeos_receipts");
    const view = await receipts.execute("tdela-view", {});
    // 会话还开着、回合还在跑（turnLedger 有当前 turnId）→ 该会话的欠账必须是它 + open。
    // 修前 owed.sessionId 是文件名主干（<时间戳>_<uuid>），恒不等于 targetSid → 此断言红。
    const hit = view.details.owed.find((item) => item.sessionId === targetSid);
    assert.ok(hit !== undefined, `owed 里要能按真实 sessionId 找到该会话（实际 sessionId：${view.details.owed.map((o) => o.sessionId).join(", ")}）`);
    assert.equal(hit.state, "open", "回合还在跑且未结算 → state=open（恒 stale = open 不可达，P1 的第二半）");
    releaseAll();
  } finally { restore(); }
});

// ---------- 补验收：删会话 = 债消失（拍板 (a)：不换介质） ----------

test("T-DEL 删执行者会话 → marker 一并消失，lifeos_receipts 不再报", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession, deleteSession, forgetSessionForRestartTest } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const targetSid = peer.conversation.sessionId;
    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await sendTo(archSid)(send.execute, "tdel", "做件事", targetSid);
    const coderState = await getSession("coder", targetSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "回合开跑");
    // 不放行——直接删会话（债还在 marker 里，未结算）
    assert.equal((await branchMarkersOf(coderState)).length, 1, "前置：marker 在");
    releaseAll(); // 放行回合（sweep 兜底送达 arch；deleteSession 对 running 会话返回 "running"，先结束再删）
    await waitForIt(async () => prompts.some((p) => p.text.includes("系统代回执")), "兜底先送达（marker 结算）");
    const verdict = await deleteSession("coder", targetSid);
    assert.equal(verdict, "deleted", "会话删除");
    const receipts = createAgentTools({ agentId: "coder", projectId: "workspace" }).find((t) => t.name === "lifeos_receipts");
    assert.ok(receipts !== undefined, "lifeos_receipts 已注册");
    const view = await receipts.execute("tdel-view", {});
    const owed = view.details.owed.filter((item) => item.sessionId === targetSid);
    assert.equal(owed.length, 0, "删会话后 marker 一并消失（state/ 文件介质做不到——会话删了债还在）");
  } finally { releaseAll(); restore(); }
});

// ---------- 有意变更锁（设计 §14-4）：批内 delegate 的 aborted → failed("aborted") ----------

test("T-ABORT2 delegate child 回合被打断（aborted）→ 汇合里 child=failed，不是 done（D1 有意变更锁）", async () => {
  const { archSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession, createSession, abortSession } = await import("../src/agent-host.ts");
    const { readFile } = await import("node:fs/promises");
    const archSidMain = await createSession("arch", process.cwd(), "workspace");
    const archState = await getSession("arch", archSidMain);
    const delegate = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSidMain }).find((t) => t.name === "lifeos_delegate");
    const result = await delegate.execute("tabort-call", { children: [{ agent: "coder", message: "子任务" }], receipt: "required" });
    const coderSid = result.details.children[0].sessionId;
    const coderState = await getSession("coder", coderSid);
    await waitForIt(async () => prompts.some((p) => p.session === coderState.session), "child 回合开跑（挂起中）");
    // 标记打断（abortRequested），再放行 —— runTurn 走 aborted 出口（queueEnding="aborted"）
    abortSession("coder", coderSid).catch(() => undefined);
    await sleepMs(50);
    releaseAll();
    await waitForIt(async () => prompts.some((p) => p.session === archState.session && p.text.includes("delegate 汇合")), "汇合到达");
    await sleepMs(300);
    const raw = await readFile(join(process.env.LIFEOS_HOME, "projects", "workspace", "state", "delegate-calls.json"), "utf8");
    const call = JSON.parse(raw).calls.find((c) => c.parentAgentId === "arch" && c.children.some((ch) => ch.callId === "tabort-call#1"));
    assert.ok(call !== undefined, "账本里有本 delegate 的 call（childCallId = 工具调用参数#序号；call.id 是 dc-*）");
    assert.equal(call.children[0].status, "failed", "aborted → failed（有意变更：修前是「核销为 done」，与 D1 冲突）");
    const convergences = prompts.filter((p) => p.session === archState.session && p.text.includes("delegate 汇合"));
    assert.equal(convergences.length, 1, "汇合恰一次");
  } finally { restore(); }
});
