// T7：run-facts 纯函数（协议 P1·1.4）——事件折叠 / 三态语义 / 排队区。
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyRunFacts, applyRunEvent, isRunning, hasUnread, markViewed, applyQueueSnapshot, settleStopped } from "../frontend/src/api/run-facts.ts";

test("T7a snapshot 折叠：snapRunning 是当前在跑集合；不跑的会话不在内", async () => {
  const f = emptyRunFacts();
  const next = applyRunEvent(f, { type: "snapshot", running: [{ sessionId: "A" }, { sessionId: "B" }] }, 0);
  assert.ok(isRunning(next, "A"));
  assert.ok(isRunning(next, "B"));
  assert.ok(!isRunning(next, "C"));
});

test("T7b turn(running)：事件即时点亮运行（不等列表刷新，修'只有结束才刷新'缺口）", async () => {
  const f = emptyRunFacts();
  const next = applyRunEvent(f, { sessionId: "A", type: "turn", turnId: "t1", state: "running" }, 1);
  assert.ok(isRunning(next, "A"), "turn(running) 即视为在跑");
  assert.ok(next.lastTurn.A && next.lastTurn.A.turnId === "t1");
});

test("T7c turn(done)：非焦点会话 → 标完成未读；焦点会话 → 不标", async () => {
  const f = applyRunEvent(emptyRunFacts(), { sessionId: "A", type: "turn", turnId: "t1", state: "running" }, 1);
  const doneBg = applyRunEvent(f, { sessionId: "A", type: "turn", turnId: "t1", state: "done" }, 2, undefined);  // 焦点是别的会话
  assert.ok(hasUnread(doneBg, "A"));
  assert.ok(!isRunning(doneBg, "A"), "终态即不在跑");

  const doneFocus = applyRunEvent(f, { sessionId: "A", type: "turn", turnId: "t1", state: "done" }, 2, "A");
  assert.ok(!hasUnread(doneFocus, "A"), "自己看着它完成不该标未读");
});

test("T7d markViewed：成为焦点即清未读（无时间窗）", async () => {
  let f = applyRunEvent(emptyRunFacts(), { sessionId: "A", type: "turn", turnId: "t1", state: "running" }, 1);
  f = applyRunEvent(f, { sessionId: "A", type: "turn", turnId: "t1", state: "done" }, 2);
  assert.ok(hasUnread(f, "A"));
  const viewed = markViewed(f, "A");
  assert.ok(!hasUnread(viewed, "A"));
  // 再来一次 markViewed 是幂等的（immutable，不复制也可）
  assert.ok(markViewed(viewed, "A") === viewed, "未读时幂等：无变化返回原对象");
});

test("T7e 排队区只认服务端快照：整体替换；回合收尾**不清**（E 阶段语义）", async () => {
  let f = emptyRunFacts();
  f = applyRunEvent(f, { sessionId: "A", type: "turn", turnId: "t0", state: "running" }, 1);
  const one = { id: "q-1", text: "排队一条", from: { kind: "user" }, createdAt: "2026-11-30T00:00:00.000Z" };
  const two = { id: "q-2", text: "来自 architect", from: { kind: "agent", agentId: "architect" }, createdAt: "2026-11-30T00:00:01.000Z" };
  f = applyQueueSnapshot(f, "A", [one, two]);
  assert.equal((f.queue.A ?? []).length, 2, "整体替换成两条");

  /*
   * 关键：回合收尾**不清队列**（旧断言写的是"清了"）。
   * 现在下一条会被服务端自动发出去，队列里可能还剩几条 —— 前端凭"这一轮结束了"清一次，
   * 用户会看到队列先消失再出现（E-7 的现场）。
   */
  f = applyRunEvent(f, { sessionId: "A", type: "turn", turnId: "t1", state: "done" }, 3);
  assert.equal((f.queue.A ?? []).length, 2, "回合收尾后队列仍在（等服务端 queue_changed 说新的内容）");

  f = applyQueueSnapshot(f, "A", [two]);
  assert.equal((f.queue.A ?? []).length, 1, "服务端说只剩一条 → 就只剩一条");
  f = applyQueueSnapshot(f, "A", []);
  assert.ok(!f.queue.A, "空快照清掉该会话的槽（不留恒空 key）");
  assert.ok(applyQueueSnapshot(f, "A", []) === f, "已经空了再发空快照：幂等返回原对象");
});

test("T7f snapshot 与 turn 的仲裁：turn(done) 之后快照再说在跑 → 仍以快照为准（兜底语义）", async () => {
  let f = applyRunEvent(emptyRunFacts(), { sessionId: "A", type: "turn", turnId: "t1", state: "running" }, 1);
  f = applyRunEvent(f, { sessionId: "A", type: "turn", turnId: "t1", state: "done" }, 2);
  f = applyRunEvent(f, { type: "snapshot", running: [{ sessionId: "A" }] }, 3);
  assert.ok(isRunning(f, "A"), "快照仲裁优先于本地 turn 记忆（断线重连兜底）");
});

test("T7g settleStopped：服务端明确不在跑 → 清残留运行点，不影响别的会话", async () => {
  let f = emptyRunFacts();
  f = applyRunEvent(f, { sessionId: "A", type: "turn", turnId: "t1", state: "running" }, 1);
  f = applyRunEvent(f, { sessionId: "B", type: "turn", turnId: "t2", state: "running" }, 1);
  const next = settleStopped(f, "A", 2);
  assert.equal(isRunning(next, "A"), false);
  assert.equal(isRunning(next, "B"), true, "别的会话的运行点不得被清");
  assert.equal(settleStopped(next, "A", 3), next, "已经不在跑的会话不产生新对象");
});

// T56：快照是服务端真相（任务 0007）——跨 Agent 的运行集合整体替换；快照里没有的残留"运行中"必须清掉（断线期间已结束的回合）。
import { applyRunningFacts, applySnapshotFacts } from "../frontend/src/api/run-facts.ts";
test("T56 快照整体替换：运行集合与未读来自服务端；断线期间已结束的残留运行点被清掉", async () => {
  let f = applyRunEvent(emptyRunFacts(), { sessionId: "old", type: "turn", turnId: "t0", state: "running" }, 1);
  f = applyRunEvent(f, { sessionId: "other", type: "turn", turnId: "t9", state: "done" }, 2);   // 本地留下的未读
  const next = applySnapshotFacts(f, {
    running: [{ sessionId: "A1" }, { sessionId: "B2" }],
    unread: [{ sessionId: "C3" }],
  }, 10);
  assert.ok(isRunning(next, "A1") && isRunning(next, "B2"), "跨 Agent 的运行中会话都在");
  assert.equal(isRunning(next, "old"), false, "断线期间已结束的残留运行点被清");
  assert.equal(hasUnread(next, "C3"), true, "服务端未读生效");
  assert.equal(hasUnread(next, "other"), false, "快照是真相：本地未读不保留");
});

// T62b：运行事实携带会话归属（agentId / projectId），状态映射要用它做向上聚合（任务 0008）
test("T62b 快照与 turn 事件都把会话归属写入 meta；后来的事件可以补全 projectId", async () => {
  let f = applySnapshotFacts(emptyRunFacts(), {
    running: [{ sessionId: "S1", agentId: "a", projectId: "p1" }],
    unread: [{ sessionId: "S2", agentId: "b", projectId: "p9" }],
  }, 0);
  assert.deepEqual(f.meta.S1, { agentId: "a", projectId: "p1" });
  assert.deepEqual(f.meta.S2, { agentId: "b", projectId: "p9" });
  f = applyRunEvent(f, { sessionId: "S3", agentId: "a", projectId: "p2", type: "turn", turnId: "t", state: "running" }, 1);
  assert.deepEqual(f.meta.S3, { agentId: "a", projectId: "p2" });
});

test("applyRunningFacts：服务端说不在跑 → 清掉残留的运行事实（漏掉 done 时靠它对账）", () => {
  const facts = {
    ...emptyRunFacts(),
    snapRunning: ["s1"],
    lastTurn: { s1: { turnId: "t1", state: "running", at: 1 } },
    unread: { s2: true },
    meta: {},
  };
  const next = applyRunningFacts(facts, [], 999);
  assert.deepEqual(next.snapRunning, [], "运行集合以服务端为准");
  assert.equal(next.lastTurn.s1.state, "done", "残留的 running 账本要收尾");
  assert.deepEqual(next.unread, { s2: true }, "未读不归它管，必须原样保留");
});

test("applyRunningFacts：服务端说在跑 → 补上并写归属", () => {
  const next = applyRunningFacts({ ...emptyRunFacts() }, [{ sessionId: "s9", agentId: "a1", projectId: "p1" }], 5);
  assert.deepEqual(next.snapRunning, ["s9"]);
  assert.equal(next.meta.s9?.agentId, "a1");
});

/*
 * Task 0029 · 复现（用户 2026-12-04：「打断了对话，消息队列还在，但没有办法手动发送了」）。
 *
 * 场景：页面加载时回合在跑（snapshot 把会话写进 snapRunning）→ 用户打断 →
 * turn(done) 事件到达。turn 终态只更新 lastTurn，**不清 snapRunning**；
 * isRunning = snapRunning.includes ∪ lastTurn.running，两个条件一真即真 →
 * 打断后 isRunning 恒真（直到 30s 对账），QueueBar 一直显示「本轮结束后自动发出」
 * 且**不渲染「继续发送」按钮**（queue-panel.tsx 只在 !running 时出按钮）——
 * 而打断的队列永远不会自动发（queue-dispatch 打断结局=保留）。用户等一个不会来的自动发送。
 */
test("T0029 打断收敛：turn 终态必须把该会话从 snapRunning 摘掉（否则打断后按钮缺失）", () => {
  // 页面加载时会话 A 在跑（快照写入 snapRunning）
  let f = applyRunEvent(emptyRunFacts(), { type: "snapshot", running: [{ sessionId: "A" }] }, 0);
  assert.equal(isRunning(f, "A"), true);
  // 用户打断 → 服务端发 turn(done)（agent-host.ts 打断走 done 分支，done 事件带 aborted）
  f = applyRunEvent(f, { sessionId: "A", type: "turn", turnId: "t1", state: "done" }, 1);
  assert.equal(isRunning(f, "A"), false, "turn 终态后 isRunning 必须收敛 —— 否则打断后 QueueBar 永远不出「继续发送」按钮");
  // 别的会话不受牵连：B 还在快照里就还在跑
  let g = applyRunEvent(emptyRunFacts(), { type: "snapshot", running: [{ sessionId: "A" }, { sessionId: "B" }] }, 0);
  g = applyRunEvent(g, { sessionId: "A", type: "turn", turnId: "t1", state: "done" }, 1);
  assert.equal(isRunning(g, "B"), true, "终态只摘它自己的会话");
  // 同一条断言对 error 终态也成立（异常结束同样要能手动续发）
  let h = applyRunEvent(emptyRunFacts(), { type: "snapshot", running: [{ sessionId: "C" }] }, 0);
  h = applyRunEvent(h, { sessionId: "C", type: "turn", turnId: "t2", state: "error" }, 1);
  assert.equal(isRunning(h, "C"), false, "error 终态同样收敛");
});

/* ── Task 0002 · P3：runningAgentsOf（成员条状态点的数据源，D6）── */
import { runningAgentsOf } from "../frontend/src/api/run-facts.ts";

test("RMB-1 派生：快照里在跑的会话按 meta 归属去重成 agentId 集", () => {
  let f = emptyRunFacts();
  f = applyRunningFacts(f, [
    { sessionId: "s1", agentId: "coder" },
    { sessionId: "s2", agentId: "coder" },   // 同一成员第二条在跑 → 去重
    { sessionId: "s3", agentId: "reviewer" },
  ], 0);
  assert.deepEqual(runningAgentsOf(f).sort(), ["coder", "reviewer"]);
});

test("RMB-2 归属未知（meta 缺）的会话不计入：宁可少一个点，不猜", () => {
  let f = emptyRunFacts();
  f = applyRunEvent(f, { type: "snapshot", running: [{ sessionId: "ghost" }] }, 0);  // snapshot 事件只带 sessionId
  assert.deepEqual(runningAgentsOf(f), [], "无归属 → 不计入");
});

test("RMB-3 会话结束（终态把 sid 从 snapRunning 摘掉）→ 成员退出工作集", () => {
  let f = emptyRunFacts();
  f = applyRunningFacts(f, [{ sessionId: "s1", agentId: "coder" }], 0);
  assert.deepEqual(runningAgentsOf(f), ["coder"]);
  const done = applyRunEvent(f, { sessionId: "s1", type: "turn", turnId: "t1", state: "done" }, 1);
  assert.deepEqual(runningAgentsOf(done), [], "终态摘除后不再计入");
});

test("RMB-4 反例锁定：快照整体替换（不在跑的成员被移出）", () => {
  let f = emptyRunFacts();
  f = applyRunningFacts(f, [{ sessionId: "s1", agentId: "coder" }, { sessionId: "s2", agentId: "reviewer" }], 0);
  const after = applyRunningFacts(f, [{ sessionId: "s1", agentId: "coder" }], 1);  // reviewer 的对账结果：不在跑了
  assert.deepEqual(runningAgentsOf(after), ["coder"], "快照仲裁：reviewer 不再在跑");
});
