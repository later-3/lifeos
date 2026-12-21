// Task 0013（#210）：重启 pending → 启动唤醒（一次）+ 消费。
//
// 关键口径：**只唤醒一次**（wokeAt 是闸）、陈旧不唤醒、没有 pending 正常启动。
// 全部用注入（不跑模型、不起服务器）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PENDING_TTL_MS, consumePendingRestart, pendingDecision, pendingPath, readPendingRestart, writePendingRestart,
} from "../src/instance-pending.ts";
import { wakePendingRestart } from "../src/instance-pending-wake.ts";

const LIFE = "lifeosagent";

const fixture = async (pending) => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-pending-0013-"));
  if (pending !== undefined) writePendingRestart(home, pending);
  const calls = { sessions: 0, turns: [], records: [] };
  const deps = {
    home,
    now: () => 1_800_000_000_000,
    lifeAgentId: LIFE,
    createSession: async () => { calls.sessions += 1; return "s-wake-1"; },
    runTurn: async (agentId, sessionId, text, input) => { calls.turns.push({ agentId, sessionId, text, input }); },
    record: (entry) => calls.records.push(entry),
  };
  return { home, calls, deps };
};

const somePending = (extra = {}) => ({
  task: "0009", initiator: { kind: "agent", id: "architect" }, oldPid: 4242, at: 1_800_000_000_000 - 1_000, ...extra,
});

test("0013 ① 有 pending → 唤醒一次并消费（第二次启动不再唤醒）", async () => {
  const { home, calls, deps } = await fixture(somePending());
  const first = await wakePendingRestart(deps);
  assert.equal(first.action, "woke");
  assert.equal(calls.sessions, 1);
  assert.equal(calls.turns.length, 1, "唤醒轮只跑一次");
  assert.match(calls.turns[0].text, /系统唤醒/);
  assert.deepEqual(calls.turns[0].input.origin, { kind: "agent", agentId: "architect" }, "回执给发起方");
  assert.equal(existsSync(pendingPath(home)), false, "消费后 pending 被删");
  assert.ok(calls.records.some((entry) => entry.step === "pending-consumed"));

  // 再启动一次（模拟重启两次）：没有 pending → none，不会重复唤醒
  const second = await wakePendingRestart(deps);
  assert.equal(second.action, "none");
  assert.equal(calls.turns.length, 1, "绝不重复唤醒");
});

test("0013 ①b 唤醒中途崩掉也不会重来：先写 wokeAt，再跑唤醒", async () => {
  const { home, calls, deps } = await fixture(somePending());
  // 唤醒轮抛错 → pending 仍标记了 wokeAt（下一个进程只会 skip）
  const failing = { ...deps, runTurn: async () => { throw new Error("模型挂了"); } };
  await assert.rejects(() => wakePendingRestart(failing));
  const left = readPendingRestart(home);
  assert.equal(typeof left?.wokeAt, "number", "wokeAt 必须已落盘（幂等闸）");
  const sessionsBefore = calls.sessions;
  assert.equal((await wakePendingRestart(deps)).action, "skip");
  assert.equal(calls.sessions, sessionsBefore, "第二次不再建唤醒会话");
});

test("0013 ③ 没有 pending（或坏文件）→ 正常启动不受影响", async () => {
  const { home, calls, deps } = await fixture(undefined);
  assert.deepEqual(await wakePendingRestart(deps), { action: "none", reason: "missing" });
  assert.equal(calls.sessions, 0);

  // 坏文件：不抛、当没有
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(join(home, "state"), { recursive: true });
  await writeFile(pendingPath(home), "{ not json");
  assert.deepEqual(await wakePendingRestart(deps), { action: "none", reason: "missing" });
});

test("0013 ④ 陈旧 pending（超过 TTL）→ 不唤醒（标 stale，只记一行）", async () => {
  const { calls, deps } = await fixture(somePending({ at: 1_800_000_000_000 - PENDING_TTL_MS - 1 }));
  const result = await wakePendingRestart(deps);
  assert.deepEqual(result, { action: "skip", reason: "stale" });
  assert.equal(calls.sessions, 0);
  assert.ok(calls.records.some((entry) => entry.step === "pending-skipped" && entry.reason === "stale"));
});

test("0013 pendingDecision 纯函数：四态", () => {
  const now = 1_800_000_000_000;
  assert.deepEqual(pendingDecision(undefined, now), { action: "none", reason: "missing" });
  assert.equal(pendingDecision({ ...somePending(), at: now }, now).action, "wake");
  assert.equal(pendingDecision({ ...somePending(), at: now, wokeAt: now }, now).reason, "already-woken");
  assert.equal(pendingDecision({ ...somePending(), at: now - PENDING_TTL_MS - 1 }, now).reason, "stale");
});

test("0013 写→读→消费：坏 initiator 当没有（不猜）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-pending-bad-"));
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(join(home, "state"), { recursive: true });
  await writeFile(pendingPath(home), JSON.stringify({ schemaVersion: 1, initiator: { kind: "guest", id: "x" }, at: 1 }));
  assert.equal(readPendingRestart(home), undefined);
  consumePendingRestart(home);
  assert.equal(existsSync(pendingPath(home)), false);
});
