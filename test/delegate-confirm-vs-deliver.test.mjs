// P1-R3（reviewer 第三轮）：上一轮的 `ownSessionId` 判据在**真实链路里恒真**。
//
// ## 现场（reviewer 3 跳实测，我独立核过代码）
//
// - `child.childSessionId`（`agent-tools.ts:1246` 写进账本）= **子 Agent 干活的那条会话**
// - `ctx.sessionId` = 子 Agent **调 back 时所在的会话**
// - 真实链路里**两者是同一个值** → `not_this_child` 永不触发
//
// 链：architect → arch → coder → 回执 → 汇合 → arch 对汇合通知 back：
// architect 账本里 child(arch) 从 `open` 变 `done`，summary 是
// "收到汇合通知：coder 已完成，我继续处理剩余部分。"——确认语被当成交付。
//
// ## 为什么上一轮 S-1…S-4 全绿
//
// 它们用 `ownSessionId="s-arch-other"` —— **真实链路不存在的组合**。
//
// ## 本轮判据：**本轮 origin 是不是"派活给我"那一轮**
//
// 代码事实（A 级）：
// - `appendTurnOrigin` 在每轮 `runTurn` 开头写一条（`agent-tools.ts` 的 runTurn 调用链）→
//   **会话分支里最后一条 origin 就是本轮 origin**（`lastOriginOf`）。
// - 三种形态各自的 origin 形状：
//   ① 别人**派活给我**：`{kind:"agent", agentId, initiatorSessionId, callId}` —— 有 callId、**无 receipt**
//   ② **汇合通知**：`{kind:"agent", agentId, via:"lifeos_delegate"}` —— **无 callId、无地址**
//   ③ **收到别人的回执**：`{..., callId, receipt:true}` —— 有 callId、**有 receipt**
// - 所以"这一轮 back 是不是交付"= ①的形态。②要报 no_initiator_session（单跳）或投给更早派活方（多跳），
//   ③是"对收到的回执做答复"，同样不是交付。
//
// 判据必须读**本轮 origin**（最后一条），不能往后扫 —— 上一轮 `delegateAnchorOf` 是往后扫的，
// 于是在 ② 那一轮会跳过本轮、找到更早的派活 origin，把确认语当成交付。
//
// ## 测试纪律（reviewer 两轮都栽在这）
//
// ① 夹具用**真实链路的值**（`childSessionId === ctx.sessionId`）
// ② 活性验证改**调用方**，不只改函数体
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const now = "2026-12-07T12:00:00.000Z";
const ctxBase = { agentId: "arch", projectId: "workspace", sessionId: "s-arch" };

/** 真实形态的 delegate call：child.childSessionId === 子 Agent 调 back 时所在的会话。 */
async function callFixture() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-r3-"));
  process.env.LIFEOS_HOME = home;
  const { registerCall, readCalls } = await import("../src/delegate-coordination.ts");
  await registerCall("workspace", {
    id: "dc-r3", parentAgentId: "architect", parentSessionId: "s-architect",
    projectId: "workspace", createdAt: now,
    children: [{
      callId: "dc-r3#1", childAgentId: "arch", childSessionId: "s-arch",   // ← 真实值：与 ctx.sessionId 相同
      projectId: "workspace", featureId: "", taskId: "",
      status: "open", dispatchedAt: now,
    }],
  });
  return { home, readCalls };
}

const child = async (readCalls) => (await readCalls("workspace")).calls[0].children[0];

// ─────────────── 三种形态（本轮 origin 决定一切） ───────────────

test("R3-1 真交付：本轮 origin 是「派活给我」（有 callId、无 receipt）→ 核销", async () => {
  const { readCalls } = await callFixture();
  const { settleDelegateReceiptIfMatched } = await import("../src/agent-tools.ts");

  // arch 的会话：只有 architect 派活那一条（= 本轮 origin）
  const origins = [{ kind: "agent", agentId: "architect", initiatorSessionId: "s-architect", callId: "dc-r3#1" }];
  const result = await settleDelegateReceiptIfMatched(ctxBase, origins, "真的做完了", undefined);

  assert.ok(result !== undefined, "真交付必须核销（这是唯一该核销的形态）");
  const c = await child(readCalls);
  assert.equal(c.status, "done");
  assert.equal(c.summary, "真的做完了");
});

test("R3-2 ②汇合通知：本轮 origin **无 callId**（审阅：这是 reviewer 实测的 3 跳现场）→ **不核销**", async () => {
  const { readCalls } = await callFixture();
  const { settleDelegateReceiptIfMatched } = await import("../src/agent-tools.ts");

  /*
   * arch 会话的真实 origin 流（从旧到新）：
   *   [architect 派活给我（dc-r3#1）] → [coder 的回执到达（receipt:true）] → [**汇合通知**（本轮）]
   * arch 在"汇合通知"这一轮 back —— 一句确认语。
   * 上一轮实现：跳过本轮（无 callId）→ 跳过 receipt → 找到 architect 派活 → **核销**（错）。
   * 现在：本轮 origin 无 callId → 不是交付 → 不核销。
   */
  const origins = [
    { kind: "agent", agentId: "architect", initiatorSessionId: "s-architect", callId: "dc-r3#1" },
    { kind: "agent", agentId: "coder", initiatorSessionId: "s-coder", callId: "dc-1#1", receipt: true },
    { kind: "agent", agentId: "coder", via: "lifeos_delegate" },   // ← 汇合通知 = 本轮 origin
  ];
  const result = await settleDelegateReceiptIfMatched(
    ctxBase, origins, "收到汇合通知：coder 已完成，我继续处理剩余部分。", undefined,
  );

  assert.equal(result, undefined, "汇合通知引发的 back 不是交付，不得核销");
  const c = await child(readCalls);
  assert.equal(c.status, "open", `账本必须仍是 open，实际 ${c.status}（summary=${c.summary ?? "无"}）`);
  assert.equal(c.summary, undefined, "确认语不得写进 summary");
});

test("R3-3 ③收到别人回执的那一轮：本轮 origin 有 callId 但 **receipt:true** → 不核销", async () => {
  const { readCalls } = await callFixture();
  const { settleDelegateReceiptIfMatched } = await import("../src/agent-tools.ts");

  // arch 收到 coder 的回执（这一轮被它触发），然后 arch 在这一轮 back —— 是"答复",不是"交付"
  const origins = [
    { kind: "agent", agentId: "architect", initiatorSessionId: "s-architect", callId: "dc-r3#1" },
    { kind: "agent", agentId: "coder", initiatorSessionId: "s-coder", callId: "dc-1#1", receipt: true },  // ← 本轮
  ];
  const result = await settleDelegateReceiptIfMatched(ctxBase, origins, "收到你的回执了", undefined);

  assert.equal(result, undefined, "对收到的回执做答复，不是交付");
  assert.equal((await child(readCalls)).status, "open");
});

test("R3-4 用户自己发消息那一轮（本轮 origin = user）→ 不核销", async () => {
  const { readCalls } = await callFixture();
  const { settleDelegateReceiptIfMatched } = await import("../src/agent-tools.ts");

  const origins = [
    { kind: "agent", agentId: "architect", initiatorSessionId: "s-architect", callId: "dc-r3#1" },
    { kind: "user" },   // ← 用户插话，这一轮是用户发起的
  ];
  const result = await settleDelegateReceiptIfMatched(ctxBase, origins, "用户让我顺手回个执", undefined);
  assert.equal(result, undefined, "用户发起的那一轮不是交付（它没有'我被派活'这个前提）");
  assert.equal((await child(readCalls)).status, "open");
});

test("R3-5 空 origin 流 → 不核销（不是被派活的会话）", async () => {
  const { readCalls } = await callFixture();
  const { settleDelegateReceiptIfMatched } = await import("../src/agent-tools.ts");
  assert.equal(await settleDelegateReceiptIfMatched(ctxBase, [], "x", undefined), undefined);
  assert.equal((await child(readCalls)).status, "open");
});

test("R3-6 重复交付（同一 callId 再来一次）→ 幂等，不覆盖首次摘要", async () => {
  const { readCalls } = await callFixture();
  const { settleDelegateReceiptIfMatched } = await import("../src/agent-tools.ts");
  const dispatch = [{ kind: "agent", agentId: "architect", initiatorSessionId: "s-architect", callId: "dc-r3#1" }];

  const first = await settleDelegateReceiptIfMatched(ctxBase, dispatch, "真的做完了", undefined);
  assert.ok(first !== undefined);
  const second = await settleDelegateReceiptIfMatched(ctxBase, dispatch, "又发一遍", undefined);
  assert.ok(second !== undefined, "重复回执要给出幂等提示（不是 undefined 走普通投递）");
  assert.equal((await child(readCalls)).summary, "真的做完了", "首次摘要不被覆盖");
});

test("R3-7 判据独立可测：只有 receipt 标记能挡住「本轮有 callId 的答复」", async () => {
  /*
   * 为什么必须有这条（本轮活性验证第二次失败暴露的洞）：
   *
   * R3-2/R3-3/R3-4/R3-5 都同时被"前置判据"（非 agent / 缺 callId / 缺地址）挡住了 ——
   * 把 isDeliveryTurnOf 整个去掉，它们**依然全绿**（实测）。也就是说前面几条测的是
   * "前置判据有效"，不是"receipt 判据有效"。
   *
   * 这条构造一个**只有 isDeliveryTurnOf 能挡**的输入：
   *   {kind:"agent", agentId, initiatorSessionId, callId, **receipt:true**}
   * —— 它是 agent、有 callId、有地址，前置判据一律放行，唯一的拦截点就是 receipt 标记。
   * 真实语义对应：arch 收到 coder 的回执（这一轮由回执投递触发），arch 在这一轮 back 答复。
   */
  const { readCalls } = await callFixture();
  const { settleDelegateReceiptIfMatched } = await import("../src/agent-tools.ts");

  const origins = [{
    kind: "agent",
    agentId: "architect",
    initiatorSessionId: "s-architect",
    callId: "dc-r3#1",       // 有 callId → 前置判据放行
    receipt: true,           // ← 唯一的拦截点
  }];
  const result = await settleDelegateReceiptIfMatched(ctxBase, origins, "收到你的回执了，我继续", undefined);
  assert.equal(result, undefined, "receipt:true 的那一轮不是交付 —— 只有 isDeliveryTurnOf 能挡（活性点）");
  const c = await child(readCalls);
  assert.equal(c.status, "open", `账本必须仍是 open，实际 ${c.status}`);
});
