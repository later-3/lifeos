// delegate coordination 纯函数穷举（Task 0054 · P1）。
// backend 2.7：判定抽纯函数可穷举；architecture 2.5：纯函数穷举测试。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allSettledOf, childByCallId, convergenceTextOf, delegateSelfLoopOf,
  failChild, openCallsForParent, openChildrenOf, parseCallsFile, settleChild,
} from "../src/delegate-coordination.ts";

const now = "2026-12-05T12:00:00.000Z";

/** @type {import("../src/delegate-coordination.ts").DelegateChild} */
function child(over = {}) {
  return {
    callId: "tc#1", childAgentId: "coder", childSessionId: "s-c1",
    projectId: "lifeos", featureId: "f-x", taskId: "0001",
    status: "open", dispatchedAt: now,
    ...over,
  };
}

/** @type {import("../src/delegate-coordination.ts").DelegateCall} */
function call(over = {}) {
  return {
    id: "dc-1", parentAgentId: "arch", parentSessionId: "s-p",
    projectId: "lifeos", children: [child()], createdAt: now,
    ...over,
  };
}

// ---------- openChildrenOf / openCallsForParent 五形态穷举 ----------

test("openChildrenOf：只数 open，done/failed 都不算", () => {
  const c = call({ children: [
    child({ callId: "t#1", status: "done" }),
    child({ callId: "t#2", status: "failed", reason: "x" }),
    child({ callId: "t#3" }),
  ] });
  assert.deepEqual(openChildrenOf(c).map((x) => x.callId), ["t#3"]);
});

test("openCallsForParent：0 open（全 done）→ 空（汇合判据归零）", () => {
  const c = call({ children: [
    child({ callId: "t#1", status: "done" }),
    child({ callId: "t#2", status: "done" }),
  ] });
  assert.equal(openCallsForParent([c], "arch", "s-p").length, 0);
});

test("openCallsForParent：全 failed 也归零（失败是终态）", () => {
  const c = call({ children: [
    child({ callId: "t#1", status: "failed", reason: "a" }),
    child({ callId: "t#2", status: "failed", reason: "b" }),
  ] });
  assert.equal(openCallsForParent([c], "arch", "s-p").length, 0);
});

test("openCallsForParent：混合（一 done 一 open）→ 1 条，children 只含 open", () => {
  const c = call({ children: [
    child({ callId: "t#1", status: "done" }),
    child({ callId: "t#2" }),
  ] });
  const verdict = openCallsForParent([c], "arch", "s-p");
  assert.equal(verdict.length, 1);
  assert.deepEqual(verdict[0].children.map((x) => x.callId), ["t#2"]);
});

test("openCallsForParent：多 call 只命中归属对得上的（agent+session 双匹配）", () => {
  const mine = call({ id: "dc-mine", children: [child()] });
  const otherSession = call({ id: "dc-os", parentSessionId: "s-other", children: [child()] });
  const otherAgent = call({ id: "dc-oa", parentAgentId: "coder", children: [child()] });
  const settled = call({ id: "dc-settled", settledAt: now, children: [child({ status: "done" })] });
  const verdict = openCallsForParent([mine, otherSession, otherAgent, settled], "arch", "s-p");
  assert.deepEqual(verdict.map((v) => v.call.id), ["dc-mine"]);
});

// ---------- settleChild / failChild：精确配对 + 幂等 ----------

test("settleChild：按子 callId 精确核销，写 receiptAt+summary、清 reason", () => {
  const c = call({ children: [child({ callId: "t#1" }), child({ callId: "t#2" })] });
  const verdict = settleChild(c, "t#2", "完成了，见 02-design", now);
  assert.equal(verdict.ok, true);
  if (!verdict.ok) return;
  const settled = verdict.call.children.find((x) => x.callId === "t#2");
  assert.equal(settled.status, "done");
  assert.equal(settled.summary, "完成了，见 02-design");
  assert.equal(settled.receiptAt, now);
  assert.equal(verdict.call.children.find((x) => x.callId === "t#1").status, "open");
});

test("settleChild：unknown_child（不兜底——Task 0014 · L4 精确配对）", () => {
  assert.deepEqual(settleChild(call(), "nope", "x", now), { ok: false, reason: "unknown_child" });
});

test("settleChild：重复回执幂等——already_terminal，不覆盖第一次摘要", () => {
  const first = settleChild(call(), "tc#1", "第一次回执", now);
  if (!first.ok) throw new Error("前置失败");
  const again = settleChild(first.call, "tc#1", "第二次回执（迟到/重发）", now);
  assert.deepEqual(again, { ok: false, reason: "already_terminal" });
  assert.equal(first.call.children[0].summary, "第一次回执");
});

test("failChild：标 failed + reason；不覆盖已 done 的", () => {
  const c = call({ children: [child({ callId: "t#1" })] });
  const verdict = failChild(c, "t#1", "feature 不存在", now);
  assert.equal(verdict.ok, true);
  if (!verdict.ok) return;
  assert.equal(verdict.call.children[0].status, "failed");
  assert.equal(verdict.call.children[0].reason, "feature 不存在");
  const done = settleChild(call(), "tc#1", "x", now);
  if (!done.ok) throw new Error("前置失败");
  assert.deepEqual(failChild(done.call, "tc#1", "y", now), { ok: false, reason: "already_terminal" });
});

test("allSettledOf：全终态 true；有一个 open 就 false", () => {
  assert.equal(allSettledOf(call({ children: [child({ status: "done" }), child({ status: "failed" })] })), true);
  assert.equal(allSettledOf(call({ children: [child({ status: "done" }), child()] })), false);
});

// ---------- convergenceTextOf：如实汇总 ----------

test("convergenceTextOf：含 call id、每 child 状态行与摘要原文", () => {
  const c = call({ id: "dc-abc", children: [
    child({ callId: "t#1", childAgentId: "coder", childSessionId: "s-1", status: "done", summary: "0052 已合并，全绿" }),
    child({ callId: "t#2", childAgentId: "reviewer", childSessionId: "s-2", taskId: "", status: "failed", reason: "agent 不存在" }),
  ] });
  const text = convergenceTextOf(c);
  assert.match(text, /call dc-abc/);
  assert.match(text, /1\/2 完成，1 失败/);
  assert.match(text, /\[完成\] coder（会话 s-1 · task 0001）：0052 已合并，全绿/);
  assert.match(text, /\[失败\] reviewer：agent 不存在/);
  // 无 scope 的 child 不显示 task 段
  assert.ok(!text.includes("s-2 · task"), "无 taskId 的 child 不应有 task 段");
});

// ---------- delegateSelfLoopOf：1 层环 ----------

test("环：C 名下有 open call 其 child 是 P → P 派 C 判环", () => {
  const ledger = [call({ id: "dc-c2p", parentAgentId: "coder", children: [child({ childAgentId: "arch" })] })];
  assert.equal(delegateSelfLoopOf(ledger, "arch", "coder"), true);
});

test("非环：P 派 C 时 C 没有派 P 的 open call", () => {
  const ledger = [call({ id: "dc-c2x", parentAgentId: "coder", children: [child({ childAgentId: "reviewer" })] })];
  assert.equal(delegateSelfLoopOf(ledger, "arch", "coder"), false);
});

test("非环：C 曾派过 P 但已 settled（汇合完成后再派是合法的新扇出）", () => {
  const ledger = [call({
    id: "dc-old", parentAgentId: "coder", settledAt: now,
    children: [child({ childAgentId: "arch", status: "done" })],
  })];
  assert.equal(delegateSelfLoopOf(ledger, "arch", "coder"), false);
});

test("非环：C 派 P 的 call 里 P 的 child 已终态（只剩其他 open）不算环", () => {
  const ledger = [call({
    id: "dc-mixed", parentAgentId: "coder",
    children: [child({ callId: "a#1", childAgentId: "arch", status: "done" }), child({ callId: "a#2", childAgentId: "reviewer" })],
  })];
  assert.equal(delegateSelfLoopOf(ledger, "arch", "coder"), false);
});

test("空账本：无环", () => {
  assert.equal(delegateSelfLoopOf([], "arch", "coder"), false);
});

// ---------- parseCallsFile：坏数据当空、逐条容忍 ----------

test("parseCallsFile：坏 JSON / 缺 calls / 非 calls 数组 → 空", () => {
  assert.deepEqual(parseCallsFile("not json"), { schemaVersion: 1, calls: [] });
  assert.deepEqual(parseCallsFile("{}"), { schemaVersion: 1, calls: [] });
  assert.deepEqual(parseCallsFile('{"calls": "x"}'), { schemaVersion: 1, calls: [] });
});

test("parseCallsFile：一条坏 call 不作废整份（逐条容忍）", () => {
  const good = call({ children: [child()] });
  const raw = JSON.stringify({ schemaVersion: 1, calls: [good, { id: "bad" }, null] });
  const file = parseCallsFile(raw);
  assert.equal(file.calls.length, 1);
  assert.equal(file.calls[0].id, "dc-1");
});

test("parseCallsFile：缺关键字段的 call/child 丢弃；可选字段保留", () => {
  const raw = JSON.stringify({
    schemaVersion: 1,
    calls: [{
      id: "dc-2", parentAgentId: "arch", parentSessionId: "s-p", projectId: "lifeos", createdAt: now,
      children: [{
        callId: "t#9", childAgentId: "coder", childSessionId: "s-9", projectId: "lifeos",
        featureId: "f-x", taskId: "", status: "done", receiptAt: now, summary: "ok",
      }],
    }],
  });
  const file = parseCallsFile(raw);
  assert.equal(file.calls.length, 1);
  const c = file.calls[0];
  assert.equal(c.children[0].status, "done");
  assert.equal(c.children[0].summary, "ok");
  assert.equal(c.settledAt, undefined);
});

test("childByCallId：精确取；取不到 undefined（不兜底）", () => {
  const c = call({ children: [child({ callId: "t#1" })] });
  assert.equal(childByCallId(c, "t#1")?.callId, "t#1");
  assert.equal(childByCallId(c, "t#2"), undefined);
});

// ---- Task 0031 · P2-②：`applyChildVerdict` 的可选归属校验（**函数层**） ----
//
// ⚠️ 读这组用例前必须知道（reviewer 第三轮 P1）：
// 这些用例用 `ownSessionId="s-arch-other"` —— **真实链路不存在的组合**。
// 生产路径上 `child.childSessionId === ctx.sessionId` 恒等，所以这个参数**挡不住确认语**；
// 判据后来换成了"本轮 origin 是否由 delegate 派发写入"（见 `delegate-confirm-vs-deliver.test.mjs` 的 R3 系列，
// 那里用真实会话值、并按三种形态各一条）。
//
// 保留这组用例的理由：`applyChildVerdict` 的 ownSessionId 参数仍是公开 API（可选、有测试），
// 将来谁要按归属校验可以用它。但它们**不代表生产路径的语义** —— 不要再拿它们当"确认 vs 交付"的证据。

/** 写一个临时家目录 + 一条已登记的 call（applyChildVerdict 是落盘的，必须走真实路径）。 */
async function callFixture(childSessionId = "s-arch") {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await mkdtemp(join(tmpdir(), "lifeos-settle-"));
  process.env.LIFEOS_HOME = home;
  const { registerCall, applyChildVerdict } = await import("../src/delegate-coordination.ts");
  await registerCall("workspace", {
    id: "dc-r2", parentAgentId: "architect", parentSessionId: "s-architect",
    projectId: "workspace", createdAt: now,
    children: [{
      callId: "dc-r2#1", childAgentId: "arch", childSessionId,
      projectId: "workspace", featureId: "", taskId: "",
      status: "open", dispatchedAt: now,
    }],
  });
  return { home, applyChildVerdict };
}

test("S-1 本会话就是该 child → 核销成功（正向对照，证明校验没把正常路径挡掉）", async () => {
  const { applyChildVerdict } = await callFixture("s-arch");
  const verdict = await applyChildVerdict("workspace", "architect", "s-architect", "dc-r2#1",
    { status: "done", receiptText: "真的做完了" }, "s-arch");
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.ok === true && verdict.child.status, "done");
  assert.equal(verdict.ok === true && verdict.child.summary, "真的做完了");
});

test("S-2 别的会话 → not_this_child，不核销（reviewer 的「确认 vs 交付」分界）", async () => {
  // 现场：arch 收到汇合通知后 back，锚点往前找到「architect 派 arch」那条 origin。
  // 那一轮跑在 arch 的**另一个会话**里（或根本是别的会话），不是被派活的那条 ——
  // 一句确认语不能把 architect 的 call 结掉。
  const { applyChildVerdict } = await callFixture("s-arch");
  const verdict = await applyChildVerdict("workspace", "architect", "s-architect", "dc-r2#1",
    { status: "done", receiptText: "收到汇合通知：coder 已完成，我继续处理剩余部分。" }, "s-arch-other");
  assert.equal(verdict.ok, false);
  assert.equal(verdict.ok === false && verdict.reason, "not_this_child",
    "必须是 not_this_child（与 call_not_found 分开：账本里有这条 call，只是不归你）");
});

test("S-3 not_this_child 之后账本仍是 open（没有被静默结掉）", async () => {
  const { applyChildVerdict } = await callFixture("s-arch");
  const wrong = await applyChildVerdict("workspace", "architect", "s-architect", "dc-r2#1",
    { status: "done", receiptText: "确认语" }, "s-somewhere-else");
  assert.equal(wrong.ok, false);

  // 再用正确的会话核销 → 应当仍然可行（证明上一步真的没动账本）
  const right = await applyChildVerdict("workspace", "architect", "s-architect", "dc-r2#1",
    { status: "done", receiptText: "真的做完了" }, "s-arch");
  assert.equal(right.ok, true, "错误的确认语不该污染账本");
  assert.equal(right.ok === true && right.child.summary, "真的做完了");
});

test("S-4 不传 ownSessionId → 不校验（老调用零行为变化）", async () => {
  const { applyChildVerdict } = await callFixture("s-arch");
  const verdict = await applyChildVerdict("workspace", "architect", "s-architect", "dc-r2#1",
    { status: "done", receiptText: "老调用" });
  assert.equal(verdict.ok, true, "不传就不校验，与修前一致（不悄悄改变调用方语义）");
});
