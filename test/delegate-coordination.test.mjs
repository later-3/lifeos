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
