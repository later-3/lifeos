// #66 · 「要不要排队」判据的穷举测试（纯函数，秒级）。
//
// ## 这条测的是什么
//
// `dispatchGateOf(state, queuedItems)` 的三种出口。缺陷形态（修前）：
// 判据只有 `state === "running"`，于是 `idle + 队列非空` 落到 `run-now` ——
// 一条新消息**越过**已经在队里的消息直接起跑，用户看到的顺序与他的发送顺序相反。
//
// ## 活性（去掉修复必须红）
//
// 把 `dispatchGateOf` 改回 `return state === "running" ? "queue" : "run-now"`：
// G-3 立刻红（它断言 idle + 队列非空 必须是 `queue-then-start`）。
// G-1 / G-2 / G-4 仍绿 —— 它们各自守别的事（空队列直接跑 / 在跑就排 / missing 不判），
// 这是正确的：一条用例只守一件事，活性才不会互相遮。
import { test } from "node:test";
import assert from "node:assert/strict";

const { dispatchGateOf } = await import("../src/dispatch-gate.ts");

test("G-1 空闲 + 队列空 → 直接起跑（最常见路径，零行为变化）", () => {
  assert.equal(dispatchGateOf("idle", 0), "run-now");
});

test("G-2 在跑 → 入队（既有行为，不动）", () => {
  assert.equal(dispatchGateOf("running", 0), "queue");
  assert.equal(dispatchGateOf("running", 3), "queue", "队列里已有几条也一样入队");
});

test("G-3 空闲 + 队列非空 → 入队并立刻下发队首（#66 的修复本体，这条修前红）", () => {
  /*
   * 这个组合来自用户的真实现场：
   *   派「立即停止」→ 在跑 → 入队（队列 1 条）
   *   abort → 回合结束，dispatchNextAfterTurn(ending:"aborted") 保留队列（正确设计）
   *   派「已打断确认」→ **idle 但队列还有 1 条**
   * 修前落到 run-now → 插队；修后必须 queue-then-start。
   */
  assert.equal(dispatchGateOf("idle", 1), "queue-then-start");
  assert.equal(dispatchGateOf("idle", 5), "queue-then-start", "队列多长都一样");
});

test("G-4 missing 不在本判据处理（由调用方报 session_not_found）", () => {
  // 这里只锁住"不要因为 missing 就误入队"——真出口在 dispatchPeerTurn 的 missing 分支
  assert.equal(dispatchGateOf("missing", 0), "run-now");
  assert.equal(dispatchGateOf("missing", 2), "run-now");
});

test("G-5 三种出口都在已知集合内（防新增取值时忘了这里）", () => {
  const all = new Set();
  for (const state of ["idle", "running", "missing"]) {
    for (let n = 0; n <= 3; n += 1) all.add(dispatchGateOf(state, n));
  }
  assert.deepEqual([...all].sort(), ["queue", "queue-then-start", "run-now"]);
});
