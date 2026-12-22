// Task 0004：唤醒**投递失败不得静默**（2026-12-22 实测反例的回归锁）。
//
// 反例事实：新进程启动时内存里没有任何会话，`runTurn` 同步准入直接返回
// `{ok:false, reason:"not_found"}`（`agent-host.ts` 的 early return，**不打日志**），
// 而唤醒侧不看返回值，接着 consume pending 并记 `pending-consumed` ——
// 于是 jsonl 上“已唤醒”，用户那边一句消息都没有，且永不重试。
//
// 本文件的三个用例分别锁住：① 投递被拒 → 不消费 + 抬回 wokeAt；② 装载失败 → 不投递；
// ③ 顺序：先装载再投递（`runTurn` 要求会话已在内存）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pendingPath, readPendingRestart, writePendingRestart } from "../src/instance-pending.ts";
import { wakePendingRestart } from "../src/instance-pending-wake.ts";

const LIFE = "lifeosagent";
const NOW = 1_800_000_000_000;

const somePending = () => ({
  task: "0009",
  initiator: { kind: "agent", id: "architect" },
  oldPid: 4242,
  at: NOW - 1_000,
  projectId: "lifeos",
  featureId: "f-x",
  taskId: "0004",
  initiatorSessionId: "s-origin",
});

const fixture = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-pending-0004-"));
  writePendingRestart(home, somePending());
  const calls = { turns: 0, records: [] };
  const base = {
    home,
    now: () => NOW,
    lifeAgentId: LIFE,
    createSession: async () => "s-new",
    sessionExists: async () => true,
    record: (entry) => calls.records.push(entry),
  };
  return { home, calls, base };
};

test("0004 ① 投递被拒（runTurn not_found）→ 不消费 + 抬回 wokeAt 闸 + 记 pending-wake-failed", async () => {
  const { home, calls, base } = await fixture();
  const result = await wakePendingRestart({
    ...base,
    loadSession: async () => ({ ok: true }),
    runTurn: async () => { calls.turns += 1; return { ok: false, reason: "not_found" }; },
  });
  assert.deepEqual(result, { action: "failed", reason: "not_found" });
  assert.equal(calls.turns, 1, "投递确实尝试过一次");
  const left = readPendingRestart(home);
  assert.ok(left !== undefined, "失败时 pending 不得被消费");
  assert.equal(left.wokeAt, undefined, "失败必须抬回幂等闸，否则下一次启动会 skip（永不重试）");
  assert.ok(
    calls.records.some((entry) => entry.step === "pending-wake-failed" && entry.reason === "not_found"),
    "必须留下一行可核的失败记录（含 reason）",
  );
});

test("0004 ② 复用会话但装载失败 → 不进入投递、不消费、记 session_not_loaded", async () => {
  const { home, calls, base } = await fixture();
  const result = await wakePendingRestart({
    ...base,
    loadSession: async () => undefined,
    runTurn: async () => { calls.turns += 1; return { ok: true }; },
  });
  assert.deepEqual(result, { action: "failed", reason: "session_not_loaded" });
  assert.equal(calls.turns, 0, "装载失败不得进入投递（否则必然 not_found）");
  assert.equal(existsSync(pendingPath(home)), true, "pending 还在，下一次启动可重试");
  assert.ok(calls.records.some((entry) => entry.step === "pending-wake-failed" && entry.reason === "session_not_loaded"));
});

test("0004 ③ 顺序：先装载、再投递；成功后照旧消费并记 pending-consumed", async () => {
  const { home, calls, base } = await fixture();
  const order = [];
  const result = await wakePendingRestart({
    ...base,
    loadSession: async () => { order.push("load"); return {}; },
    runTurn: async () => { order.push("run"); calls.turns += 1; return { ok: true }; },
  });
  assert.deepEqual(order, ["load", "run"], "装载必须先于投递");
  assert.equal(result.action, "woke");
  assert.equal(existsSync(pendingPath(home)), false, "成功后消费");
  assert.ok(calls.records.some((entry) => entry.step === "pending-consumed"));
});
