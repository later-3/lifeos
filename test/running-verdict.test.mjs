/**
 * 「这一轮还在跑吗」的判据（Task 0047）。
 *
 * 用户 2026-12-02 报的现象：点停止后聊天区继续显示生成中，而左侧列表已无呼吸数字。
 * 根因是 `loadMessages` 用缓存里的 `meta.running: true` 把 `busy` 复活，且取回真相后
 * 没有收尾段。这一组用例锁住三条判据与打断的回执语义。
 *
 * 活性（testing.md 2.4）：把 `shouldRestoreRunning` 的 ② 去掉（不看本地终态）→
 * T1/T2 立刻红；把 `abortOutcomeOf` 改回"只要 ok 就算 aborted" → T7 红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const {
  shouldRestoreRunning, shouldSettleStopped, abortOutcomeOf, abortOutcomeText,
} = await import("../frontend/src/api/running-verdict.ts");

// ── T1：本地已有终态事实时，缓存里的 running 不许复活运行态 ────────────────
test("T1 已经收到 done/error 的会话：缓存里 running:true 不得复活生成态", () => {
  for (const knownTurn of ["done", "error"]) {
    assert.equal(shouldRestoreRunning({ cachedRunning: true, knownTurn }), false,
      `knownTurn=${knownTurn} 时缓存是过期的，不得按它恢复 busy`);
  }
});

// ── T2：服务端这一刻的真相压过缓存 ───────────────────────────────────────
test("T2 同一次取数里服务端说不在跑 → 缓存不生效", () => {
  assert.equal(shouldRestoreRunning({ cachedRunning: true, serverRunning: false }), false);
});

// ── T3：两样都没有时不撒谎也不白丢信息（Task 0044 · P2 的收益）─────────────
test("T3 刚打开会话、没有任何终态事实 → 缓存说在跑就摆出来", () => {
  assert.equal(shouldRestoreRunning({ cachedRunning: true }), true);
  assert.equal(shouldRestoreRunning({ cachedRunning: true, knownTurn: "running" }), true);
  assert.equal(shouldRestoreRunning({ cachedRunning: true, serverRunning: true }), true);
});

test("T3b 缓存不在跑 → 永远不恢复（不是只管一种情况）", () => {
  assert.equal(shouldRestoreRunning({ cachedRunning: false }), false);
  assert.equal(shouldRestoreRunning({}), false);
  assert.equal(shouldRestoreRunning({ cachedRunning: undefined, serverRunning: true }), false,
    "缓存里没有这个事实时，不能凭空说在跑（真相由调用方另外处理）");
});

// ── T4：取回真相后的收尾判据 ──────────────────────────────────────────────
test("T4 界面在跑 + 服务端说不在这轮跑了 → 必须收尾", () => {
  assert.equal(shouldSettleStopped({ busy: true, serverRunning: false }), true);
});

test("T4a 响应里没 running 字段 → 没有证据，不收尾（宁可多显示一次也不能误收真在跑的回合）", () => {
  assert.equal(shouldSettleStopped({ busy: true }), false);
});

test("T4b 服务端说在跑 / 本地正在收增量 / 本来就不忙 → 不收尾", () => {
  assert.equal(shouldSettleStopped({ busy: true, serverRunning: true }), false, "服务端说在跑，不能收");
  assert.equal(shouldSettleStopped({ busy: true, serverRunning: false, streaming: true }), false,
    "正在收增量时一次取数结果可能与推流交错，交给 done 事件收尾");
  assert.equal(shouldSettleStopped({ busy: false, serverRunning: false }), false);
});

// ── T5/T6/T7：打断的回执 ──────────────────────────────────────────────────
test("T5 真打断了（aborted:true）→ aborted", () => {
  assert.deepEqual(abortOutcomeOf({ ok: true, status: 200, aborted: true }), { kind: "aborted" });
});

test("T6 会话不存在 → not-found（不与 already-idle 混）", () => {
  assert.deepEqual(abortOutcomeOf({ ok: false, status: 404 }), { kind: "not-found" });
});

test("T7 请求成功但没有可打断的回合（aborted:false）→ already-idle，不是 aborted", () => {
  assert.deepEqual(abortOutcomeOf({ ok: true, status: 200, aborted: false }), { kind: "already-idle" });
  assert.deepEqual(abortOutcomeOf({ ok: true, status: 200 }), { kind: "already-idle" },
    "老后端不回字段时也按「没有可打断的」处理，不能写成成功");
});

test("T8 请求没到 / 失败 → failed，不冒充成功也不冒充「已经结束」", () => {
  assert.deepEqual(abortOutcomeOf(undefined), { kind: "failed" });
  assert.deepEqual(abortOutcomeOf({ ok: false, status: 500 }), { kind: "failed" });
});

test("T9 四种回执的文案互不相同，且只有真的打断才算成功", () => {
  const kinds = ["aborted", "already-idle", "not-found", "failed"];
  const texts = kinds.map((kind) => abortOutcomeText({ kind }).text);
  assert.equal(new Set(texts).size, kinds.length, `文案不得重复：${JSON.stringify(texts)}`);
  const success = kinds.filter((kind) => abortOutcomeText({ kind }).tone === "success");
  assert.deepEqual(success, ["aborted"], "只有真打断才给成功语气");
  assert.match(abortOutcomeText({ kind: "aborted" }).text, /已停止/);
  assert.match(abortOutcomeText({ kind: "already-idle" }).text, /已经结束/);
});
