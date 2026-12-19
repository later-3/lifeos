// Task 0081 · 回执路由证据（2026-12-04 用户拍板「peer lane 放宽」的 tool 层落点）。
//
// 场景（拍板原文的形状）：执行者回执到**发起方主会话**——发起方主会话不在任何 peer lane 上，
// 旧判据（S8：显式 sessionId 必须在 lane 里）永远 `session_not_in_lane`，执行者只能
// kind:"new" 新开 → 回执散落在乱七八糟的新会话里（实测 0025 回执开了 01a240f4）。
//
// 放宽后：显式 sessionId 只要求**目标 agent 名下存在该会话**（lifeos_send ⑥ `sessionExists`，
// agent-tools.ts:2008-2011），peer 层不再做 lane 成员检查；lane 归组只约束 kind:"new"。
//
// 断言：lifeos_send(kind:"id", sessionId=发起方主会话) 投递成功（prompt 落在主会话）
// 且**不新建会话**（arch 名下会话数不变）。
// 活性：把 peer.ts 显式分支的放宽撤掉（恢复 lane 检查）→ 本测试红（session_not_in_lane）。
//
// 夹具手法照 test/receipt-fallback.test.mjs（fullHome2 + patchPrompt + rebindRealDispatcher，
// 该仓测试文件的既定惯例：夹具按文件自带）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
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

/** 双 Agent 家目录 + 发起方主会话（arch = 发起方/回执目标，coder = 执行者）。 */
async function fullHome2() {
  const { createAgent } = await import("../src/agents.ts");
  const { createSession } = await import("../src/agent-host.ts");
  const home = await mkdtemp(join(tmpdir(), "lifeos-rr-"));
  const installed = await installHome(process.cwd(), home);
  if (installed.status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "coder", name: "coder" });
  const archSid = await createSession("arch", process.cwd(), "workspace");
  const coderSid = await createSession("coder", process.cwd(), "workspace");
  return { home, archSid, coderSid };
}

/** 挂起杆 prompt（捕获每个会话收到的 prompt；同 receipt-fallback）。 */
async function patchPrompt() {
  const { AgentSession } = await import("@earendil-works/pi-coding-agent");
  const prompts = [];
  const pending = [];
  const originalPrompt = AgentSession.prototype.prompt;
  const originalModel = Object.getOwnPropertyDescriptor(AgentSession.prototype, "model");
  AgentSession.prototype.prompt = async function (text) {
    prompts.push({ session: this, text: typeof text === "string" ? text : JSON.stringify(text) });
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

/** 队列下发器换真注入（reserveTurn + runTurn）——投递必须真落到目标会话。 */
async function rebindRealDispatcher() {
  const host = await import("../src/agent-host.ts");
  const { setQueueDispatcher } = await import("../src/queue-dispatch.ts");
  setQueueDispatcher(
    async (input) => {
      const slot = host.reserveTurn(input.agentId, input.sessionId);
      if (slot === undefined) return "failed";
      void host.runTurn(input.agentId, input.sessionId, input.text, { reserved: slot, origin: input.from }).catch(() => undefined);
      return "sent";
    },
    () => undefined,
  );
}

/** arch 名下（workspace）的会话文件数——「不新建会话」的计数口径。 */
const archSessionCount = async (home) => {
  const dir = join(home, "agents", "arch", "projects", "workspace", "sessions");
  try { return (await readdir(dir)).filter((name) => name.endsWith(".jsonl")).length; } catch { return 0; }
};

test("0081 回执路由：发起方主会话不在 lane 上 → kind:'id' 投递成功且不新建会话", async () => {
  const { home, archSid, coderSid } = await fullHome2();
  const { prompts, restore, releaseAll } = await patchPrompt();
  try {
    await rebindRealDispatcher();
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { getSession } = await import("../src/agent-host.ts");

    // 发起方主会话（archSid）**不在任何 lane 上**：它不是经 peerConversation 建的，
    // 没有 lane marker——正是拍板要保护的场景。
    const archState = await getSession("arch", archSid);
    const before = await archSessionCount(home);

    const send = createAgentTools({ agentId: "coder", projectId: "workspace", sessionId: coderSid })
      .find((t) => t.name === "lifeos_send");
    const execute = send.execute;
    const result = await execute("rr1", {
      agent: "arch", message: "回执：0081 完成（归属+结论+情况+验证）",
      session: { kind: "id", sessionId: archSid },
      projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
      receipt: "none",
    });
    assert.ok(result !== undefined, "execute 正常返回（旧判据这里会 throw session_not_in_lane）");

    // 投递成功：回执文本落在**发起方主会话**
    await waitForIt(async () => prompts.some((p) => p.session === archState.session && p.text.includes("回执：0081 完成")),
      "回执 prompt 落在发起方主会话");

    // 不新建会话：arch 名下会话数不变（放行只是返回指针，不造新会话）
    releaseAll();
    await sleepMs(50);
    const after = await archSessionCount(home);
    assert.equal(after, before, `不新建会话（before=${before} after=${after}）`);
  } finally {
    releaseAll();
    restore();
    await rm(home, { recursive: true, force: true });
  }
});
