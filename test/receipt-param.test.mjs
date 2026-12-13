// 工具-120（Task 0031 · f-bhbk56tf7gmx）：派活必填 receipt 参数 + 注入接收方（先红后绿）。
//
// 背景：四次漏回执（C190/C428/C429 + reviewer）根因都是「靠记性」——「要不要回执」原来只是
// 派活正文里的一句文本约定。本 Task 把它升级成工具参数：调用方必填、系统必然转达。
//
// 场景：
//   R-1  send 派活缺 receipt → invalid_request（文案含「回执」与「显式」）
//   R-2  delegate 缺 receipt → invalid_request
//   R-3  send receipt="required" → 接收方本轮 origin.expectsReceipt="required"；注入文案含「要求回执」+ back 调用
//   R-4  send receipt="none" → 注入文案含「不要求回执」+「OR 判定」；不含「必须 lifeos_send」
//   R-5  delegate receipt="none" → child origin.expectsReceipt="none"（参数广播到每条 child）
//   R-6  speakerSection：老 origin（无字段）按 none 渲染，仍写「不要求回执」（不区分「没说」和「没要求」）
//   R-7  speakerSection：回执轮（receipt:true）不渲染「本条派活」段（回归：回执不是派活）
//   R-8  parseOrigin 往返：required/none 保留；坏值丢弃（不猜）
//   R-9  user/guest 轮不渲染「本条派活」段
//   R-10 back 调用不带 receipt → 不报 receipt 错误（回执本身就是回执，不问「要不要回执」）
//
// 命名纪律：TurnOrigin.receipt 已存在且含义是「这一轮是回执」（isDeliveryTurnOf 判定用），
// 新字段必须叫 expectsReceipt——两者并存、注释互指（任务书命名冲突条款）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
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

async function fullHome2() {
  const { createAgent } = await import("../src/agents.ts");
  const { createSession } = await import("../src/agent-host.ts");
  const home = await mkdtemp(join(tmpdir(), "lifeos-receipt-"));
  const installed = await installHome(process.cwd(), home);
  if (installed.status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "coder", name: "coder" });
  await createSession("arch", process.cwd(), "workspace");
  await createSession("coder", process.cwd(), "workspace");
  return home;
}

async function patchPrompt() {
  const { AgentSession } = await import("@earendil-works/pi-coding-agent");
  const originalPrompt = AgentSession.prototype.prompt;
  const originalModel = Object.getOwnPropertyDescriptor(AgentSession.prototype, "model");
  const prompts = [];
  AgentSession.prototype.prompt = async function (text) {
    prompts.push({ session: this, text: typeof text === "string" ? text : JSON.stringify(text) });
    this.sessionManager?.appendMessage?.({ role: "user", content: [{ type: "text", text: typeof text === "string" ? text : "(payload)" }], timestamp: Date.now() });
  };
  Object.defineProperty(AgentSession.prototype, "model", {
    get() { return undefined; },
    configurable: true,
  });
  return {
    prompts,
    restore: () => {
      AgentSession.prototype.prompt = originalPrompt;
      Object.defineProperty(AgentSession.prototype, "model", originalModel);
    },
  };
}

const originsOfState = (state) => state.session.sessionManager.getBranch()
  .filter((entry) => entry?.type === "custom" && entry.customType === "lifeos_turn_origin")
  .map((entry) => entry.data);

// ---------- 工具参数（缺参报错 / 参数广播） ----------

test("R-1 send 派活缺 receipt → invalid_request，文案含「回执」与「显式」", async () => {
  await fullHome2();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const send = createAgentTools({ agentId: "arch", projectId: "workspace" }).find((t) => t.name === "lifeos_send");
  assert.ok(send !== undefined, "前置：send 要存在");
  await assert.rejects(
    send.execute("r1", { agent: "coder", message: "x", session: { kind: "new" }, projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" } }),
    (error) => {
      assert.match(error.message, /invalid_request/);
      assert.match(error.message, /回执/, "文案要告诉模型缺的是「要不要回执」");
      assert.match(error.message, /显式/, "根因是「靠记性」——文案必须要求显式声明");
      return true;
    },
    "缺 receipt 必须报错（不再允许「没说」被当成「没要求」）",
  );
});

test("R-2 delegate 缺 receipt → invalid_request", async () => {
  await fullHome2();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const delegate = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: "arch-sess" }).find((t) => t.name === "lifeos_delegate");
  await assert.rejects(
    delegate.execute("r2", { children: [{ agent: "coder", message: "x" }] }),
    (error) => {
      assert.match(error.message, /invalid_request/);
      assert.match(error.message, /回执/);
      return true;
    },
    "delegate 顶层也要必填 receipt",
  );
});

test("R-10 back 不带 receipt → 不报 receipt 错误（回执本身就是回执）", async () => {
  await fullHome2();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const send = createAgentTools({ agentId: "coder", projectId: "workspace", sessionId: "coder-sess" }).find((t) => t.name === "lifeos_send");
  // coder 没被派活 → 报的是 no_dispatch_origin（back 的既有校验），不是 receipt 缺失
  await assert.rejects(
    send.execute("r10", { message: "完成", session: { kind: "back" } }),
    (error) => {
      assert.doesNotMatch(error.message, /receipt|要不要回执/, "back 不校验 receipt");
      assert.match(error.message, /invalid_request|not_found|origin/i, "报的是 back 自己的既有错误");
      return true;
    },
  );
});

test("R-3 send receipt='required' → 接收方 origin.expectsReceipt 落盘；注入文案含「要求回执」", async () => {
  const home = await fullHome2();
  const { prompts, restore } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { createSession, getSession } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const archSid = await createSession("arch", process.cwd(), "workspace");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    assert.equal(peer.ok, true);
    const coderSid = peer.conversation.sessionId;
    const coderState = await getSession("coder", coderSid);

    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await send.execute("r3", {
      agent: "coder", message: "查接口", session: { kind: "id", sessionId: coderSid },
      projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
      receipt: "required",
    });
    await waitForIt(async () => originsOfState(coderState).length >= 1, "coder 会话 origin 落盘");
    const origin = originsOfState(coderState).at(-1);
    assert.equal(origin?.expectsReceipt, "required", "参数随 origin 落盘（排队路径经 parseOrigin 恢复后仍在）");
    assert.equal(origin?.receipt, undefined, "命名纪律：不占用既有的 receipt 字段（那一轮是回执 的标记）");

    const { speakerSection, parseOrigin } = await import("../src/turn-origin.ts");
    const section = speakerSection(parseOrigin(origin));
    assert.match(section, /要求回执/);
    assert.match(section, /receipt="required"/);
    assert.match(section, /lifeos_send\(\{session:\{kind:"back"\}\}\)/, "文案带可复制的回执调用");
  } finally {
    restore();
  }
});

test("R-4 send receipt='none' → 注入文案含「不要求回执」+「OR 判定」，不含「必须 lifeos_send」", async () => {
  const home = await fullHome2();
  const { prompts, restore } = await patchPrompt();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { createSession, getSession } = await import("../src/agent-host.ts");
    const { peerConversation } = await import("../src/peer.ts");
    const archSid = await createSession("arch", process.cwd(), "workspace");
    const peer = await peerConversation("arch", "coder", "workspace", process.cwd(), { newSession: true });
    const coderSid = peer.conversation.sessionId;
    const coderState = await getSession("coder", coderSid);

    const send = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_send");
    await send.execute("r4", {
      agent: "coder", message: "顺手查一下", session: { kind: "id", sessionId: coderSid },
      projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
      receipt: "none",
    });
    await waitForIt(async () => originsOfState(coderState).length >= 1, "coder 会话 origin 落盘");
    const origin = originsOfState(coderState).at(-1);
    assert.equal(origin?.expectsReceipt, "none");

    const { speakerSection, parseOrigin } = await import("../src/turn-origin.ts");
    const section = speakerSection(parseOrigin(origin));
    assert.match(section, /不要求回执/, "「没要求」必须明说——不写接收方分不清「没要求」和「没说」");
    assert.match(section, /receipt="none"/);
    assert.match(section, /OR 判定/, "正文另行要求回执仍以正文为准");
    assert.match(section, /正文/, "OR 判定要点名「以正文为准」");
    assert.doesNotMatch(section, /必须\s*lifeos_send/, "none 文案不得出现强制措辞");
  } finally {
    restore();
  }
});

test("R-5 delegate receipt='none' → child origin.expectsReceipt='none'（广播到每条 child）", async () => {
  const home = await fullHome2();
  const { prompts, restore } = await patchPrompt();
  try {
    const { createAgent } = await import("../src/agents.ts");
    await createAgent({ id: "reviewer", name: "reviewer" });
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { createSession, getSession } = await import("../src/agent-host.ts");
    await createSession("reviewer", process.cwd(), "workspace");
    const archSid = await createSession("arch", process.cwd(), "workspace");

    const delegate = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSid }).find((t) => t.name === "lifeos_delegate");
    const result = await delegate.execute("r5", {
      children: [
        { agent: "coder", message: "任务一" },
        { agent: "reviewer", message: "任务二" },
      ],
      receipt: "none",
    });
    const sids = result.details.children.filter((c) => c.status === "open").map((c) => c.sessionId);
    assert.equal(sids.length, 2, "前置：两条 child 都已投递");
    for (const sid of sids) {
      const state = await getSession(result.details.children.find((c) => c.sessionId === sid).agent, sid);
      await waitForIt(async () => originsOfState(state).length >= 1, `child ${sid} origin 落盘`);
      const origin = originsOfState(state).at(-1);
      assert.equal(origin?.expectsReceipt, "none", `child ${sid} 的 origin 要带上调用级 receipt 参数`);
    }
  } finally {
    restore();
  }
});

// ---------- 注入侧（speakerSection 纯函数） ----------

test("R-6 speakerSection：老 origin（无字段）按 none 渲染，仍写「不要求回执」", async () => {
  const { speakerSection } = await import("../src/turn-origin.ts");
  const section = speakerSection({ kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send" });
  assert.match(section, /不要求回执/, "老数据也必须写明「不要求回执」——保持两种情况都写");
  assert.match(section, /OR 判定/);
  assert.doesNotMatch(section, /必须\s*lifeos_send/);
});

test("R-7 speakerSection：回执轮（receipt:true）不渲染「本条派活」段（回执不是派活）", async () => {
  const { speakerSection } = await import("../src/turn-origin.ts");
  const back = speakerSection({
    kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send",
    initiatorSessionId: "s-arch", callId: "c1", receipt: true, initiatorTaskId: "0025",
  });
  assert.doesNotMatch(back, /本条派活/, "回执到达轮再谈「要不要回执」是循环语义");
  assert.match(back, /回执自 task 0025/, "既有任务归属显示不回归");
  const backNoTask = speakerSection({
    kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send",
    initiatorSessionId: "s-arch", callId: "c1", receipt: true,
  });
  assert.doesNotMatch(backNoTask, /本条派活/);
});

test("R-9 speakerSection：user / guest 轮不渲染「本条派活」段", async () => {
  const { speakerSection, USER_ORIGIN } = await import("../src/turn-origin.ts");
  assert.doesNotMatch(speakerSection(USER_ORIGIN), /本条派活/);
  assert.doesNotMatch(
    speakerSection({ kind: "guest", userId: "u1", inviteId: "i1", username: "访客" }),
    /本条派活/,
  );
});

// ---------- 落盘形状（parseOrigin） ----------

test("R-8 parseOrigin 往返：required/none 保留；坏值丢弃（不猜）", async () => {
  const { parseOrigin } = await import("../src/turn-origin.ts");
  const required = parseOrigin({ kind: "agent", agentId: "arch", via: "lifeos_send", expectsReceipt: "required" });
  assert.equal(required?.kind, "agent");
  assert.equal(required?.expectsReceipt, "required");
  const none = parseOrigin({ kind: "agent", agentId: "arch", via: "lifeos_send", expectsReceipt: "none" });
  assert.equal(none?.expectsReceipt, "none");
  // 坏值：不是合法枚举 → 字段被丢（对象上不出现），读侧不猜
  const bad = parseOrigin({ kind: "agent", agentId: "arch", via: "lifeos_send", expectsReceipt: "yes" });
  assert.equal(bad?.expectsReceipt, undefined, "坏值不猜成 required 也不猜成 none");
  // 老数据：无字段 → undefined
  const old = parseOrigin({ kind: "agent", agentId: "arch", via: "lifeos_send" });
  assert.equal(old?.expectsReceipt, undefined);
  // batch 内层 origin 也要能带上（队列合并轮逐条 parseOrigin）
  const batch = parseOrigin({
    kind: "batch",
    origins: [{ kind: "agent", agentId: "arch", via: "lifeos_send", expectsReceipt: "none" }],
  });
  assert.equal(batch?.kind, "batch");
  assert.equal(batch?.origins[0]?.expectsReceipt, "none");
});

// ---------- 回归：isDeliveryTurnOf 四形态不受 expectsReceipt 影响 ----------

test("R-11 回归：expectsReceipt 不影响 isDeliveryTurnOf 的四形态判定", async () => {
  const { isDeliveryTurnOf } = await import("../src/receipt-route.ts");
  // ① 派活给我（带/不带 expectsReceipt 都算交付）
  assert.equal(isDeliveryTurnOf({ kind: "agent", agentId: "arch", initiatorSessionId: "s", callId: "c", expectsReceipt: "required" }), true);
  assert.equal(isDeliveryTurnOf({ kind: "agent", agentId: "arch", initiatorSessionId: "s", callId: "c" }), true);
  // ② 汇合通知（无 callId）
  assert.equal(isDeliveryTurnOf({ kind: "agent", agentId: "arch", via: "lifeos_delegate", expectsReceipt: "none" }), false);
  // ③ 收到别人的回执
  assert.equal(isDeliveryTurnOf({ kind: "agent", agentId: "arch", callId: "c", receipt: true }), false);
  // ④ 用户
  assert.equal(isDeliveryTurnOf({ kind: "user" }), false);
});
