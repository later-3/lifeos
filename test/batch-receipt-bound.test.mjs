// #144 · 批回执止血（0044）——只给要求回执的来源代发 + 正文有界。
//
// 夹具手法照 test/receipt-fallback.test.mjs（fullHome2 + patchPrompt + rebindRealDispatcher）。
//
// 场景 ↔ 活性（testing 2.4：每条断言能指出"删掉哪段实现它会红"）：
//   B1  混批扇出：required 收 1 条、none/老数据/receipt:true 零投递；空 conclusion → 固定句
//       （删 agent-host 扇出前的 expectsReceipt 过滤 → 误发条目起轮/入队 → "恰 1 条"红）
//   B2  乒乓第三跳（#5 验收句）：回执到达轮（receipt:true，真实扇出/兜底 origin 形状）排进
//       执行者队列 → 批轮收尾不再投回发起方（修前 r23 跑此 case 必红：扇出 2 条起 coder 轮）
//   B3  正文有界：5000 字 assistant 文本 → 扇出正文 = 前 200 字 +「……（详见会话 <id>）」+ note
//       （删 boundedReceiptText 截断分支 → 长度断言红）
//
// 为什么 B2 用"真实 origin 形状直接入队"而不是全真两跳：同批扇出的多条正文相同（同 conclusion
// + 同 note），arch 忙时第 2 条会被 0043 入队去重拦掉（key 不含 callId，session-queue.ts），
// 全真链凑不出批轮。真实乒乓里第三跳能发生，恰因每轮 conclusion 是新话——入队正文互不相同。
// B2 摆的 origin 形状 = deliverBatchReceipts / flushPendingReceipts 的落盘形状（receipt:true、
// 无 expectsReceipt——turn-origin 命名纪律：回执轮不谈"要不要回执"）。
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

/** 双 Agent 家目录 + 两条会话（arch = 发起方，coder = 执行者）。 */
async function fullHome2() {
  const { createAgent } = await import("../src/agents.ts");
  const { createSession } = await import("../src/agent-host.ts");
  const home = await mkdtemp(join(tmpdir(), "lifeos-batchbound-"));
  const installed = await installHome(process.cwd(), home);
  if (installed.status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "coder", name: "coder" });
  const archSid = await createSession("arch", process.cwd(), "workspace");
  const coderSid = await createSession("coder", process.cwd(), "workspace");
  return { home, archSid, coderSid };
}

/** 挂起杆 prompt：每轮停在 prompt 里直到 releaseAll（照 receipt-fallback 同款）。 */
async function patchPrompt() {
  const { AgentSession } = await import("@earendil-works/pi-coding-agent");
  const originalPrompt = AgentSession.prototype.prompt;
  const originalModel = Object.getOwnPropertyDescriptor(AgentSession.prototype, "model");
  const prompts = [];
  const pending = [];
  AgentSession.prototype.prompt = async function (text) {
    prompts.push({ session: this, text: typeof text === "string" ? text : JSON.stringify(text) });
    this.sessionManager?.appendMessage?.({ role: "user", content: [{ type: "text", text: typeof text === "string" ? text : "(payload)" }], timestamp: Date.now() });
    await new Promise((resolve) => pending.push(resolve));
  };
  Object.defineProperty(AgentSession.prototype, "model", { get() { return undefined; }, configurable: true });
  return {
    prompts,
    releaseAll: () => { const list = pending.splice(0); for (const resolve of list) resolve(); },
    restore: () => {
      AgentSession.prototype.prompt = originalPrompt;
      Object.defineProperty(AgentSession.prototype, "model", originalModel);
    },
  };
}

/** 把队列下发器换成真注入（批轮测试必须，否则合批不下发）——receipt-fallback 同款。 */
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

const fanoutTexts = (prompts, session) => prompts.filter((p) => p.session === session).map((p) => p.text).filter((t) => t.includes("一并处理"));

/**
 * 批轮构造（照 receipt-fallback setupBatch）：执行者第一轮挂起 → 入队若干条 → release →
 * 收尾合批 → 批轮挂起。入队正文互不相同（0043 去重判"同发起方同正文"，同正文会被拦）。
 * 返回 { turn } 供测试兜 catch。
 */
async function batchTurnOf(agentId, sessionId, state, origins, { prompts, releaseAll }) {
  const { enqueue } = await import("../src/session-queue.ts");
  const { runTurn, reserveTurn } = await import("../src/agent-host.ts");
  const t1 = runTurn(agentId, sessionId, "第一轮（user）", { origin: { kind: "user" }, reserved: reserveTurn(agentId, sessionId) });
  await waitForIt(async () => prompts.some((p) => p.session === state.session), "第一轮开跑");
  for (const [index, origin] of origins.entries()) {
    await enqueue(agentId, sessionId, { text: `队列项 ${index + 1}`, from: origin });
  }
  releaseAll();
  t1.catch(() => undefined);
  await waitForIt(async () => prompts.filter((p) => p.session === state.session).length >= 2, "批轮起跑（挂起）");
  return { turn: t1 };
}

const originReq = (archSid, callId) => ({ kind: "agent", agentId: "arch", name: "arch", via: "lifeos_send", initiatorSessionId: archSid, callId, expectsReceipt: "required" });
const originNone = (archSid, callId) => ({ kind: "agent", agentId: "arch", name: "arch", via: "lifeos_send", initiatorSessionId: archSid, callId, expectsReceipt: "none" });
const originOld = (archSid, callId) => ({ kind: "agent", agentId: "arch", name: "arch", via: "lifeos_send", initiatorSessionId: archSid, callId });
const originRcpt = (fromAgentId, sessionId, callId) => ({ kind: "agent", agentId: fromAgentId, name: fromAgentId, via: "lifeos_send", initiatorSessionId: sessionId, callId, receipt: true });

// ---------- B1 混批扇出：只给 required 代发（验收 #1 #2 #3 + 空句固定句） ----------

test("B1 批轮混四类来源 → 扇出恰 1 条（required）；none/老数据/receipt:true 零投递；空 conclusion → 固定句", async () => {
  const { archSid, coderSid } = await fullHome2();
  const mount = await patchPrompt();
  await rebindRealDispatcher();
  try {
    const { getSession } = await import("../src/agent-host.ts");
    const archState = await getSession("arch", archSid);
    const coderState = await getSession("coder", coderSid);
    await batchTurnOf("coder", coderSid, coderState, [
      originReq(archSid, "call-req"),
      originNone(archSid, "call-none"),
      originOld(archSid, "call-old"),
      originRcpt("arch", archSid, "call-rcpt"),
    ], mount);
    // 批轮无 assistant 文本 → conclusion 空 → 固定句「本轮已结束」+ note（batchSize=4 → "另外 3 条"）
    mount.releaseAll();
    await waitForIt(async () => fanoutTexts(mount.prompts, archState.session).length >= 1, "required 的扇出到达（arch 轮起）");
    const fanout = fanoutTexts(mount.prompts, archState.session);
    assert.equal(fanout.length, 1, "扇出恰 1 条：none/老数据/receipt:true 一律不发（删 expectsReceipt 过滤 → 误发起轮/入队 → 红）");
    assert.equal(fanout[0], "本轮已结束（与另外 3 条排队消息一并处理）", "空 conclusion → 固定句 + 批量 note");
    // 放行 arch 的扇出轮 → 等观察窗 → arch 不再有新投递（误发条目若存在会在这里起轮/下发）
    mount.releaseAll();
    await sleepMs(400);
    assert.equal(fanoutTexts(mount.prompts, archState.session).length, 1, "观察窗后仍恰 1 条（其余三类来源没有产生第二轮投递）");
  } finally { mount.restore(); }
});

// ---------- B2 乒乓第三跳（#5 验收句）：回执到达轮不再扇出 ----------

test("B2 回执到达轮（receipt:true）排进执行者队列 → 批轮收尾零投递（A 不再自动回 B，第三跳不发生）", async () => {
  const { archSid, coderSid } = await fullHome2();
  const mount = await patchPrompt();
  await rebindRealDispatcher();
  try {
    const { getSession } = await import("../src/agent-host.ts");
    const archState = await getSession("arch", archSid);
    const coderState = await getSession("coder", coderSid);
    // 第 2 跳的落队形状：coder 的两条"回复/回执"排进 arch 队列（真实乒乓里每轮正文是新话）
    await batchTurnOf("arch", archSid, archState, [
      originRcpt("coder", coderSid, "call-r1"),
      originRcpt("coder", coderSid, "call-r2"),
    ], mount);
    mount.releaseAll(); // arch 批轮收尾：修前扇出 2 条回 coder（第三跳）；修后 0 条
    await sleepMs(500);
    assert.equal(mount.prompts.some((p) => p.session === coderState.session), false, "B 收到 A 的派活并回复后，A 不再自动回 B：coder 侧零新轮（修前这里扇出 2 条起轮 → 红）");
    assert.equal(fanoutTexts(mount.prompts, archState.session).length, 0, "arch 批轮收尾无任何代发");
  } finally { mount.restore(); }
});

// ---------- B3 正文有界（验收 #4）：5000 字 → 200 字 + 后缀 ----------

test("B3 批轮 assistant 文本 5000 字 → 扇出正文 = 前 200 字 +「……（详见会话 <id>）」+ note", async () => {
  const { archSid, coderSid } = await fullHome2();
  const mount = await patchPrompt();
  await rebindRealDispatcher();
  try {
    const { getSession } = await import("../src/agent-host.ts");
    const archState = await getSession("arch", archSid);
    const coderState = await getSession("coder", coderSid);
    await batchTurnOf("coder", coderSid, coderState, [
      originReq(archSid, "call-req"),
      originNone(archSid, "call-none"),
    ], mount);
    // 批轮挂起期间注入超长 assistant 文本（真实链路：模型本轮的回复正文）
    coderState.session.sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text: "a".repeat(5000) }], timestamp: Date.now() });
    mount.releaseAll();
    await waitForIt(async () => fanoutTexts(mount.prompts, archState.session).length >= 1, "扇出到达");
    const suffix = `……（详见会话 ${coderSid}）`;
    const note = "（与另外 1 条排队消息一并处理）";
    const body = fanoutTexts(mount.prompts, archState.session)[0];
    assert.ok(body.startsWith("a".repeat(200)), "正文以前 200 字开头（删 boundedReceiptText 截断分支 → 5000 字全量 → 红）");
    assert.ok(body.includes(suffix), "截断处带「……（详见会话 <id>）」指针");
    assert.equal(body.length, 200 + suffix.length + note.length, `总长恰 200 + 后缀 + note（实际 ${body.length}）`);
  } finally { mount.restore(); }
});
