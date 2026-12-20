// 定时任务执行器（T4）的行为断言。
//
// 覆盖 01-background §5 的 12 条验收里**可自动断言**的部分（其余靠真机走查，见 05-收尾 的反查表）：
//   #1  once 到点 → 出现一轮 + completed；            #3  忙 → 入队 → 结束后下发 → completed
//   #4  跨 3 点 → 1 真跑 + 2 coalesced；             #5  旧进程 dispatched → failed_launch("进程中断")
//   #6  跨 3 个日任务 → missed(3)（none）/ 补一次（latest）
//   #7  连续 aborted 8 次 → 不暂停；                  #9  createSession 的 scope 落在被调度 Task
//   #15 队列里 2 用户 + 1 定时 → 定时单独成轮；        #16 回合抛异常 → failed + 退避
//   #17 关服务跨 3 日任务 → 连跑 2 tick 恰 1 条 missed；#19 合盖（lastTickAt 很旧）→ none 记 missed 不补跑
//   #23 冻结 → 不记账不推进
//
// 打桩：会话类用例把 `session.prompt` 换成记录器/挂起器、`session.model` 置空（testing.md 2.25 三杆），
// 不调真模型；调度数据用 `schedules.ts` 的真实落盘（临时家目录）。
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { flushLogs } from "../src/logging.ts";
import { startOn } from "./server-harness.mjs";
import { rmTree } from "./helpers/rm-tree.mjs";

const TASK = { projectId: "workspace", featureId: "f-default", taskId: "0001" };

let home;
let server;

beforeEach(() => {
  delete process.env.LIFEOS_SCHEDULE_RUNNER;
});

afterEach(async () => {
  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  if (server !== undefined) {
    await new Promise((resolve) => server.close(resolve));
    server = undefined;
  }
  if (home !== undefined) {
    await flushLogs().catch(() => undefined); // C515：后台日志链收完再删
    await rmTree(home);
    home = undefined;
  }
  delete process.env.LIFEOS_HOME;
});

async function freshHome(prefix) {
  home = await mkdtemp(join(tmpdir(), prefix));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  // 生产里每个 agentId 都有 agent.json（新判据 agentUnavailableOf 会读它）；纯账本用例也造一份，
  // 否则所有 deliver 都会先命中 agent_not_found，测不到原本想测的分支。
  const { writeAgent } = await import("../src/agents.ts");
  await mkdir(join(home, "agents", "agentA"), { recursive: true });
  await writeAgent({ id: "agentA", name: "Agent A" });
  return home;
}

const lib = async () => await import("../src/schedules.ts");

function def(overrides = {}) {
  const task = overrides.task ?? TASK;
  const itemId = overrides.itemId ?? "S1";
  const agentId = overrides.agentId ?? "agentA";
  return {
    schemaVersion: 1,
    id: `${task.projectId}--${task.featureId}--${task.taskId}--${itemId}`,
    agentId,
    task,
    itemId,
    title: "检查 3000 端口",
    session: { kind: "pinned", sessionId: "sess-missing" },
    // every 60s：anchorAt 就是 nextRunAt，计划时刻 = nextRunAt + n×60s（测时长与真实时区无关）。
    trigger: { kind: "every", everyMs: 60_000, anchorAt: "2026-12-01T00:00:00.000Z" },
    catchUp: "latest",
    paused: false,
    seq: 0,
    nextRunAt: new Date(Date.now() - 1_000).toISOString(),
    createdBy: { kind: "user" },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

async function seed(schedule) {
  const { writeSchedule } = await lib();
  await writeSchedule(schedule);
  return schedule;
}

async function foldedRuns(schedule) {
  const { readRuns, foldRuns } = await lib();
  return foldRuns(await readRuns(schedule));
}

async function waitFor(fn, label, attempts = 400) {
  for (let i = 0; i < attempts; i += 1) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等不到：${label}`);
}

function scheduleOrigin(schedule, seq) {
  return {
    kind: "schedule",
    agentId: schedule.agentId,
    scheduleId: schedule.id,
    itemId: schedule.itemId,
    task: schedule.task,
    seq,
  };
}

/** 起服务 + 建一条会话；返回 agentId/sid/state/prompts/releases。 */
async function setupServer(prefix) {
  await freshHome(prefix);
  const started = await startOn(home);
  server = started.server;
  const base = started.base;
  const agents = await (await fetch(`${base}/api/agents`)).json();
  const agentId = agents.items[0].id;
  const created = await (await fetch(`${base}/api/agents/${agentId}/projects/workspace/sessions`, { method: "POST" })).json();
  const sid = created.sessionId;
  const { getSession } = await import("../src/agent-host.ts");
  const state = await getSession(agentId, sid, home);
  assert.ok(state !== undefined, "会话必须装载进内存");

  const prompts = [];
  const releases = [];
  state.session.prompt = async (text) => {
    prompts.push(text);
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    await new Promise((resolve) => releases.push(resolve));
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
  return { base, agentId, sid, state, prompts, releases };
}

// ─────────────────────────────────────────────────────────────
// #1 端到端：tick → 投递 → 回合完成 → completed
// ─────────────────────────────────────────────────────────────

test("#1 once 到点：出现一轮、wake 文案三段、history=completed（start 同时注册手动入口）", async () => {
  const { agentId, sid, prompts, releases } = await setupServer("lifeos-runner-once-");
  const schedule = await seed(def({
    agentId,
    session: { kind: "pinned", sessionId: sid },
    trigger: { kind: "once", at: new Date(Date.now() - 2_000).toISOString() },
    catchUp: "none",
    nextRunAt: new Date(Date.now() - 2_000).toISOString(),
  }));

  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  runner.startScheduleRunner();

  await waitFor(async () => prompts.length > 0, "定时唤醒发出");
  assert.match(prompts[0], /^\[S1\] 检查 3000 端口\n/, "首行 = 事项标题（new 型会话命名靠它）");
  assert.match(prompts[0], /第 1 次 · 下发 \d{4}-\d{2}-\d{2} \d{2}:\d{2}（用户）/);
  assert.match(prompts[0], /schedules\.md/);

  // 一轮跑完（prompt 返回）→ finally 结算 completed
  releases.shift()();
  await waitFor(async () => {
    const rows = await foldedRuns(schedule);
    return rows.some((row) => row.state === "completed");
  }, "history=completed");
  const rows = await foldedRuns(schedule);
  const fired = rows.find((row) => row.state === "completed");
  assert.ok(fired !== undefined);
  assert.equal(rows.filter((row) => row.state === "dispatched").length, 0, "不该停在 dispatched");

  // start 注册了手动入口（工具经 schedule-fire 能调通）：once 已结束也能手动再跑一次
  const { fireManualSchedule } = await import("../src/schedule-fire.ts");
  const again = await fireManualSchedule({ agentId, scheduleId: schedule.id });
  assert.equal(again.ok, true);
  assert.ok(Number.isInteger(again.seq), "手动触发返回分配的 seq");
  await waitFor(async () => prompts.length === 2, "手动唤醒发出");
  releases.shift()();
  // 等这一轮也结算完（否则 afterEach 删临时家目录与收尾写通知会撞车）
  await waitFor(async () => {
    const rows = await foldedRuns(schedule);
    return rows.filter((row) => row.state === "completed").length === 2;
  }, "手动轮 completed");
});

// ─────────────────────────────────────────────────────────────
// #3 + #4 忙 → 入队；跨 3 点 → 1 真跑 + 2 coalesced
// ─────────────────────────────────────────────────────────────

test("#3/#4 会话在跑：到点入队；再跨两点各记 coalesced；结束后定时项单独成轮并 completed", async () => {
  const { base, agentId, sid, prompts, releases } = await setupServer("lifeos-runner-busy-");
  const schedule = await seed(def({
    agentId,
    session: { kind: "pinned", sessionId: sid },
    nextRunAt: new Date(Date.now() - 2_000).toISOString(),
  }));

  // 让会话忙：用户发一条消息，prompt 挂起
  const sent = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "用户先说一句" }),
  });
  assert.equal(sent.status, 202);
  await waitFor(async () => prompts.length === 1, "用户轮开跑");

  const runner = await import("../src/schedule-runner.ts");
  const { readQueue } = await import("../src/session-queue.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest();

  await waitFor(async () => (await readQueue(agentId, sid)).items.length === 1, "定时项入队");
  const queued = (await readQueue(agentId, sid)).items[0];
  assert.equal(queued.from.kind, "schedule");
  assert.equal(queued.from.scheduleId, schedule.id);
  assert.match(queued.text, /^\[S1\]/);

  // 再跨两个触发点（每次把 nextRunAt 拨回过去，模拟"忙了 30 分钟跨 3 点"）
  const { writeSchedule } = await lib();
  for (let i = 0; i < 2; i += 1) {
    const fresh = (await lib()).cachedSchedule(agentId, schedule.id);
    fresh.nextRunAt = new Date(Date.now() - 1_000).toISOString();
    await writeSchedule(fresh);
    await runner.tickOnceForTest();
  }
  const coalesced = (await foldedRuns(schedule)).filter((row) => row.state === "coalesced");
  assert.equal(coalesced.length, 2, "两个触发点各记一条 coalesced");

  // 结束用户轮 → 队列下发这一条（单条路径，origin 就是 schedule）
  releases.shift()();
  await waitFor(async () => prompts.length === 2, "定时项被下发");
  assert.match(prompts[1], /^\[S1\]/);
  releases.shift()(); // 结束定时轮
  await waitFor(async () => {
    const rows = await foldedRuns(schedule);
    return rows.some((row) => row.seq === 1 && row.state === "completed");
  }, "定时轮 completed");
  assert.equal((await readQueue(agentId, sid)).items.length, 0, "队列已清空");

  // 恰好一次真跑（fireCount 只数终态 distinct seq）
  const { fireCountOf } = await lib();
  assert.equal(fireCountOf(await foldedRuns(schedule)), 1);
});

// ─────────────────────────────────────────────────────────────
// #16 回合抛异常 → failed + 退避
// ─────────────────────────────────────────────────────────────

test("#16 回合抛异常：history=failed，不是永远 dispatched；失败退避把下一次推后", async () => {
  const { agentId, sid, state } = await setupServer("lifeos-runner-throw-");
  state.session.prompt = async () => {
    throw new Error("model exploded");
  };
  const nextRunAt = new Date(Date.now() - 1_000).toISOString();
  const schedule = await seed(def({
    agentId,
    session: { kind: "pinned", sessionId: sid },
    // anchorAt = 首个计划时刻：下一格是 +1h，退避（2 分钟）才有可见空间。
    trigger: { kind: "every", everyMs: 3_600_000, anchorAt: nextRunAt },
    nextRunAt,
  }));

  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest();

  await waitFor(async () => {
    const rows = await foldedRuns(schedule);
    if (!rows.some((row) => row.state === "failed")) return false;
    const fresh = (await lib()).cachedSchedule(agentId, schedule.id);
    // 结算分两次写盘（先记 failed，再算退避）——等两件都落定再断言。
    return fresh.nextRunAt !== null && Date.parse(fresh.nextRunAt) - Date.now() < 3 * 60_000;
  }, "history=failed 且退避已应用");
  const rows = await foldedRuns(schedule);
  const failed = rows.find((row) => row.state === "failed");
  assert.equal(failed.seq, 1, "按 origin.seq 对位");
  assert.equal(failed.endedAt !== undefined, true, "终态行带 endedAt");
  const fresh = (await lib()).cachedSchedule(agentId, schedule.id);
  const next = Date.parse(fresh.nextRunAt) - Date.now();
  // 原计划下一次是 1 小时后；失败退避 2 分钟 → nextRunAt 被拉近到 ~2 分钟。
  assert.ok(next > 60_000 && next < 3 * 60_000, `退避后的 nextRunAt 应在 1–3 分钟内，实际 ${next}ms`);
});

// ─────────────────────────────────────────────────────────────
// #5 / #6 / #17 / #19（不投递，只验账本）
// ─────────────────────────────────────────────────────────────

test("#5 旧进程留下的 dispatched → failed_launch(进程中断)，不计连续失败", async () => {
  await freshHome("lifeos-runner-reconcile-");
  const schedule = await seed(def({
    trigger: { kind: "every", everyMs: 3_600_000, anchorAt: "2026-12-01T00:00:00.000Z" },
    nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
    seq: 1,
  }));
  const { appendRun, consecutiveFailuresOf } = await lib();
  await appendRun(schedule, {
    seq: 1,
    state: "dispatched",
    plannedAt: "2020-01-01T00:00:00.000Z",
    firedAt: "2020-01-01T00:00:00.000Z",
    dueReason: "timer",
  });

  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest();

  const rows = await foldedRuns(schedule);
  const reconciled = rows.find((row) => row.seq === 1);
  assert.equal(reconciled.state, "failed_launch");
  assert.equal(reconciled.error, "进程中断");
  assert.equal(reconciled.plannedAt, "2020-01-01T00:00:00.000Z", "保留原 plannedAt（折叠覆盖后仍能回答'哪一次'）");
  assert.equal(consecutiveFailuresOf(rows), 0, "failed_launch 不计失败");
  const fresh = (await lib()).cachedSchedule(schedule.agentId, schedule.id);
  assert.equal(fresh.paused, false, "进程中断不暂停");
});

test("P0-对账先看队列：忙入队后重启，不记「进程中断」；同 seq 只有一条终态", async () => {
  const { base, agentId, sid, prompts, releases } = await setupServer("lifeos-runner-reconcile-queue-");
  const schedule = await seed(def({
    agentId,
    session: { kind: "pinned", sessionId: sid },
    nextRunAt: new Date(Date.now() + 3_600_000).toISOString(), // 不到期：只走对账 + 兜底
  }));

  // 忙：用户轮挂起（E1 现场：到点时会话在跑 → 唤醒入队）
  const sent = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "用户先说一句" }),
  });
  assert.equal(sent.status, 202);
  await waitFor(async () => prompts.length === 1, "用户轮开跑");

  // 忙入队那一刻的账：dispatched 行属于**上一个进程**（firedAt 早于本进程启动）+ 队列里同 seq 的未发项
  const plannedAt = new Date(Date.now() - 60_000).toISOString();
  const { appendRun } = await lib();
  await appendRun(schedule, { seq: 1, state: "dispatched", plannedAt, firedAt: "2020-01-01T00:00:00.000Z", dueReason: "timer" });
  const sq = await import("../src/session-queue.ts");
  await sq.enqueue(agentId, sid, { text: "wake", from: scheduleOrigin(schedule, 1) });

  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest();

  // 首轮：对账看见 dispatched，但队列里仍有本 seq 的未发项 → 不记假账（旧实现会记 failed_launch）
  let raw = await (await lib()).readRuns(schedule);
  assert.equal(raw.filter((row) => row.state === "failed_launch").length, 0, "不把入队未起轮记成进程中断");
  assert.equal(raw.filter((row) => row.state === "dispatched").length, 1);

  // 兜底/队列路径把它投出去：释放用户轮 → 队首这条（origin=schedule）被下发 → 跑完
  releases.shift()();
  await waitFor(async () => prompts.length === 2, "定时唤醒被下发");
  releases.shift()();
  await waitFor(async () => {
    const rows = await (await lib()).readRuns(schedule);
    return rows.some((row) => row.seq === 1 && row.state === "completed");
  }, "seq1 completed");

  raw = await (await lib()).readRuns(schedule);
  const terminals = raw.filter((row) => row.state !== "dispatched");
  assert.equal(terminals.length, 1, "同 seq 只有一条终态（fold 前）");
  assert.equal(terminals[0].state, "completed");
  assert.equal(raw.filter((row) => row.state === "failed_launch").length, 0, "全程没有 failed_launch 假账");
});

test("兜底成功路径（N1）：会话空闲 + 队首是定时项 → 下一 tick 主动下发并 completed", async () => {
  const { agentId, sid, prompts, releases } = await setupServer("lifeos-runner-backstop-ok-");
  const schedule = await seed(def({
    agentId,
    session: { kind: "pinned", sessionId: sid },
    nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
  }));
  const plannedAt = new Date(Date.now() - 60_000).toISOString();
  const { appendRun } = await lib();
  await appendRun(schedule, { seq: 1, state: "dispatched", plannedAt, firedAt: plannedAt, dueReason: "timer" });
  const sq = await import("../src/session-queue.ts");
  await sq.enqueue(agentId, sid, { text: "wake", from: scheduleOrigin(schedule, 1) });

  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest(); // 会话空闲 → 兜底 resumeQueue → 起轮

  await waitFor(async () => prompts.length === 1, "兜底把队首投出去");
  assert.equal(prompts[0], "wake", "投出去的就是队列项原文（正文在入队时已由 deliver 组好）");
  releases.shift()();
  await waitFor(async () => (await foldedRuns(schedule)).some((row) => row.seq === 1 && row.state === "completed"), "completed");
  assert.equal((await sq.readQueue(agentId, sid)).items.length, 0);
});

test("#6/#17 catchUp=none 跨 3 个日任务：恰 1 条 missed(3)，连跑 2 tick 不重复、seq 不撞", async () => {
  await freshHome("lifeos-runner-missed-");
  const nextRunAt = new Date(Date.now() - 2 * 24 * 3_600_000 - 3_600_000).toISOString();
  const schedule = await seed(def({
    trigger: { kind: "every", everyMs: 24 * 3_600_000, anchorAt: nextRunAt },
    catchUp: "none",
    nextRunAt,
  }));

  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest();

  const rows = await foldedRuns(schedule);
  const missed = rows.filter((row) => row.state === "missed");
  assert.equal(missed.length, 1, "3 个触发点合成一行");
  assert.equal(missed[0].count, 3);
  assert.equal(missed[0].seq, 1);
  assert.equal(missed[0].seqTo, 3);
  assert.equal(missed[0].plannedAt, nextRunAt, "plannedAt = 第一个错过的时刻");

  const afterFirst = (await lib()).cachedSchedule(schedule.agentId, schedule.id);
  assert.equal(afterFirst.seq, 3, "seq 占 3 个号");
  assert.ok(Date.parse(afterFirst.nextRunAt) > Date.now(), "nextRunAt 已推进到未来");

  // 第二个 tick：没有任何新的到期 → 不新增行（幂等；seq 不撞）
  await runner.tickOnceForTest();
  const rowsAgain = await foldedRuns(schedule);
  assert.equal(rowsAgain.length, rows.length, "第二 tick 不新增运行记录");
  assert.deepEqual(rowsAgain.map((row) => row.seq), [1]);
});

test("#6 latest 跨 3 点：前两点记 missed(2)，最后那一点投递（dueAt=最后一个 ≤ now）", async () => {
  await freshHome("lifeos-runner-latest-");
  const nextRunAt = new Date(Date.now() - 2 * 24 * 3_600_000 - 3_600_000).toISOString();
  const schedule = await seed(def({
    trigger: { kind: "every", everyMs: 24 * 3_600_000, anchorAt: nextRunAt },
    catchUp: "latest",
    nextRunAt,
  }));

  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest();

  const rows = await foldedRuns(schedule);
  const missed = rows.find((row) => row.state === "missed");
  assert.equal(missed.count, 2, "前两个点记 missed");
  // 最后一点走投递：pinned 会话不存在 → session_not_found → failed_launch + paused + 通知（N4）
  const launch = rows.find((row) => row.state === "failed_launch");
  assert.ok(launch !== undefined, "最后那个计划时刻必须被投递（而不是再记 missed）");
  assert.equal(launch.plannedAt, new Date(Date.parse(nextRunAt) + 2 * 24 * 3_600_000).toISOString());
  assert.equal(launch.error, "session_not_found");

  const { readNotices } = await import("../src/notices.ts");
  const fresh = (await lib()).cachedSchedule(schedule.agentId, schedule.id);
  assert.equal(fresh.paused, true, "session_not_found → paused");
  assert.ok((await readNotices(schedule.agentId)).items.length > 0, "paused 必须写用户可见通知（N4）");
});

test("#19 合盖不重启（lastTickAt 很旧）：none 记 missed 且不补跑", async () => {
  await freshHome("lifeos-runner-slept-");
  const schedule = await seed(def({
    trigger: { kind: "every", everyMs: 24 * 3_600_000, anchorAt: "2026-12-01T00:00:00.000Z" },
    catchUp: "none",
    nextRunAt: new Date(Date.now() - 60_000).toISOString(),
  }));
  // 模拟"合盖 3 小时"：上一个 tick 在 3 小时前
  await mkdir(join(home, "state", "schedules"), { recursive: true });
  await writeFile(
    join(home, "state", "schedules", ".runner.json"),
    `${JSON.stringify({ schemaVersion: 1, lastTickAt: new Date(Date.now() - 3 * 3_600_000).toISOString() })}\n`,
  );

  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  runner.startScheduleRunner(); // 启动时读 .runner.json → lastTickAt 很旧 → slept

  await waitFor(async () => (await foldedRuns(schedule)).some((row) => row.state === "missed"), "记 missed");
  await new Promise((resolve) => setTimeout(resolve, 100)); // 给"不该发生"的投递留出窗口
  const rows = await foldedRuns(schedule);
  assert.equal(rows.filter((row) => row.state === "failed_launch").length, 0, "none 不补跑");
  assert.equal(rows.find((row) => row.state === "missed").count, 1);
});

test("#23 冻结：tick 不记账、不推进", async () => {
  await freshHome("lifeos-runner-frozen-");
  const schedule = await seed(def({
    nextRunAt: new Date(Date.now() - 2_000).toISOString(),
  }));
  const { setFrozen } = await import("../src/session-runtime.ts");
  setFrozen(true);
  try {
    const runner = await import("../src/schedule-runner.ts");
    runner.resetScheduleRunnerForTest();
    await runner.tickOnceForTest();
    const rows = await foldedRuns(schedule);
    assert.equal(rows.length, 0, "冻结期不记账");
    const fresh = (await lib()).cachedSchedule(schedule.agentId, schedule.id);
    assert.equal(fresh.nextRunAt, schedule.nextRunAt, "冻结期不推进");
    assert.equal(fresh.seq, 0);
  } finally {
    setFrozen(false);
  }
});

test("跨 project 调度（P1 不支持）：运行期兜底 failed_launch(cross_project) + 暂停 + 通知，不派发", async () => {
  const { agentId, sid, prompts } = await setupServer("lifeos-runner-cross-");
  // pinned：会话在 workspace，调度 task 在别的 project
  const pinned = await seed(def({
    agentId,
    task: { projectId: "other-project", featureId: "f-default", taskId: "0001" },
    session: { kind: "pinned", sessionId: sid },
    nextRunAt: new Date(Date.now() - 1_000).toISOString(),
  }));
  // new：会话将建在别的 project，调度 task 在 workspace
  const fresh = await seed(def({
    agentId,
    itemId: "S9",
    task: TASK,
    session: { kind: "new", projectId: "other-project" },
    nextRunAt: new Date(Date.now() - 1_000).toISOString(),
  }));

  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest();

  for (const schedule of [pinned, fresh]) {
    await waitFor(async () => (await foldedRuns(schedule)).some((row) => row.state === "failed_launch"), `${schedule.itemId} failed_launch`);
    const row = (await foldedRuns(schedule)).find((r) => r.state === "failed_launch");
    assert.match(row.error, /^cross_project:/, "写清是跨 project，而不是别的失败");
    const state = (await lib()).cachedSchedule(agentId, schedule.id);
    assert.equal(state.paused, true, "跨 project 必须暂停（不能每轮报一次）");
  }
  assert.equal(prompts.length, 0, "不静默跑错文档根");
  const { readNotices } = await import("../src/notices.ts");
  const notices = (await readNotices(agentId)).items;
  assert.ok(notices.filter((notice) => notice.text.includes("cross_project")).length >= 2, "两条都写了用户可见通知");
});

test("P1-2 Agent 被归档：到点不投递，failed_launch(agent_archived) + 暂停 + 通知（N4）", async () => {
  const { agentId, sid, prompts } = await setupServer("lifeos-runner-archived-");
  const { readAgent, writeAgent } = await import("../src/agents.ts");
  const record = await readAgent(agentId);
  assert.ok(record !== undefined);
  await writeAgent({ ...record, archivedAt: new Date().toISOString() });

  const schedule = await seed(def({
    agentId,
    task: TASK,
    session: { kind: "pinned", sessionId: sid },
    nextRunAt: new Date(Date.now() - 1_000).toISOString(),
  }));
  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest();

  await waitFor(async () => (await foldedRuns(schedule)).some((row) => row.state === "failed_launch"), "failed_launch");
  const row = (await foldedRuns(schedule)).find((r) => r.state === "failed_launch");
  assert.match(row.error, /^agent_archived:/, "码要能分辨「归档」而不是泛化失败");
  const state = (await lib()).cachedSchedule(agentId, schedule.id);
  assert.equal(state.paused, true, "归档的 Agent 定时必须暂停（不能每 tick 报一次）");
  assert.equal(prompts.length, 0, "归档的 Agent 不该再被唤醒");
  const { readNotices } = await import("../src/notices.ts");
  assert.ok((await readNotices(agentId)).items.some((notice) => notice.text.includes("agent_archived")), "必须写用户可见通知");
});

test("P1-2b Agent 不存在（agent.json 读不到）：同样不投递，failed_launch(agent_not_found) + 暂停", async () => {
  await freshHome("lifeos-runner-noagent-");
  const schedule = await seed(def({
    agentId: "agent-gone",
    session: { kind: "pinned", sessionId: "sess-missing" },
    nextRunAt: new Date(Date.now() - 1_000).toISOString(),
  }));
  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest();
  const row = (await foldedRuns(schedule)).find((r) => r.state === "failed_launch");
  assert.match(row.error, /^agent_not_found:/);
  assert.equal((await lib()).cachedSchedule("agent-gone", schedule.id).paused, true);
});

test("P1-3 孤儿队列（会话已不存在）：1 tick 撤项 + cancelled + paused + 通知；再跑一 tick 不新增", async () => {
  await freshHome("lifeos-runner-orphan-");
  const schedule = await seed(def({
    session: { kind: "pinned", sessionId: "sess-orphan" },
    nextRunAt: new Date(Date.now() + 3_600_000).toISOString(), // 不到期：只走兜底
  }));
  const { appendRun } = await lib();
  const plannedAt = new Date(Date.now() - 3_000).toISOString();
  await appendRun(schedule, { seq: 1, state: "dispatched", plannedAt, firedAt: plannedAt, dueReason: "timer" });

  const sq = await import("../src/session-queue.ts");
  await sq.enqueue("agentA", "sess-orphan", { text: "wake", from: scheduleOrigin(schedule, 1) });

  const runner = await import("../src/schedule-runner.ts");
  runner.resetScheduleRunnerForTest();
  await runner.tickOnceForTest();

  assert.equal((await sq.readQueue("agentA", "sess-orphan")).items.length, 0, "孤儿队列项必须被撤掉");
  const rows = await foldedRuns(schedule);
  const cancelled = rows.filter((row) => row.state === "cancelled");
  assert.equal(cancelled.length, 1, "该 seq 落一行 cancelled");
  assert.equal(cancelled[0].seq, 1);
  assert.equal((await lib()).cachedSchedule("agentA", schedule.id).paused, true, "调度必须暂停（不能每 tick 重试）");

  const { readNotices } = await import("../src/notices.ts");
  const firstNotices = (await readNotices("agentA")).items;
  assert.equal(firstNotices.filter((notice) => notice.text.startsWith("定时唤醒发不出去")).length, 1, "兜底写一条明确的用户可见通知");

  // 第二个 tick：不再新增（旧实现会每 60s 重复一次）
  const rawBefore = await (await lib()).readRuns(schedule);
  await runner.tickOnceForTest();
  const rawAfter = await (await lib()).readRuns(schedule);
  assert.equal(rawAfter.length, rawBefore.length, "运行记录不再增长（failed_launch / cancelled 都不重复写）");
  assert.equal((await readNotices("agentA")).items.length, firstNotices.length, "通知不再增加");
});

// ─────────────────────────────────────────────────────────────
// #7 连续 aborted 8 次不暂停
// ─────────────────────────────────────────────────────────────

test("#7 连续打断 8 次：全部 aborted，不暂停", async () => {
  await freshHome("lifeos-runner-abort-");
  const schedule = await seed(def());
  const { settleScheduleTurn } = await import("../src/schedule-settle.ts");
  await import("../src/schedule-runner.ts"); // 注册 settles

  for (let seq = 1; seq <= 8; seq += 1) {
    await settleScheduleTurn(scheduleOrigin(schedule, seq), "aborted");
  }
  const rows = await foldedRuns(schedule);
  assert.equal(rows.length, 8);
  assert.ok(rows.every((row) => row.state === "aborted"));
  const fresh = (await lib()).cachedSchedule(schedule.agentId, schedule.id);
  assert.equal(fresh.paused, false, "aborted 不计失败");
});

// ─────────────────────────────────────────────────────────────
// #9 createSession 的 scope
// ─────────────────────────────────────────────────────────────

test("#9 createSession(…, scope)：新会话指针落在被调度的 feature/task（不是 f-default 默认 task）", async () => {
  await freshHome("lifeos-runner-scope-");
  const { createSession, getSession } = await import("../src/agent-host.ts");
  const { activeScopeOf } = await import("../src/session-scope.ts");
  const sid = await createSession("agentA", home, "workspace", undefined, { featureId: TASK.featureId, taskId: TASK.taskId });
  const state = await getSession("agentA", sid, home);
  assert.ok(state !== undefined);
  const scope = activeScopeOf(state.session.sessionManager, "workspace");
  assert.equal(scope.featureId, TASK.featureId);
  assert.equal(scope.taskId, TASK.taskId);
});

test("P2-② 冻结时兜底不撤项不暂停（sent===false 不等于会话不可用，N11）", async () => {
  await freshHome("lifeos-runner-freeze-sweep-");
  const schedule = await seed(def({
    session: { kind: "pinned", sessionId: "sess-orphan" },
    nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
  }));
  const { appendRun } = await lib();
  await appendRun(schedule, { seq: 1, state: "dispatched", plannedAt: new Date(Date.now() - 3_000).toISOString(), firedAt: new Date(Date.now() - 3_000).toISOString(), dueReason: "timer" });
  const sq = await import("../src/session-queue.ts");
  await sq.enqueue("agentA", "sess-orphan", { text: "wake", from: scheduleOrigin(schedule, 1) });

  const runner = await import("../src/schedule-runner.ts");
  const { setFrozen } = await import("../src/session-runtime.ts");
  setFrozen(true);
  try {
    await runner.sweepQueueBackstopForTest();
    assert.equal((await sq.readQueue("agentA", "sess-orphan")).items.length, 1, "冻结期不撤项");
    assert.equal((await lib()).cachedSchedule("agentA", schedule.id).paused, false, "冻结期不暂停");
  } finally {
    setFrozen(false);
  }
  // 解冻后同一条兜底照常收口（证明上面的“不动”是冻结闸，而不是判断本身失效）
  await runner.sweepQueueBackstopForTest();
  assert.equal((await sq.readQueue("agentA", "sess-orphan")).items.length, 0, "解冻后照常撤项");
});

test("P2-③ 已入队的唤醒又赶上 Agent 归档：队列下发器拦下（dropped），failed_launch + 暂停 + 通知、不起轮", async () => {
  const { agentId, sid, prompts } = await setupServer("lifeos-runner-queued-archived-");
  const { readAgent, writeAgent } = await import("../src/agents.ts");
  const record = await readAgent(agentId);
  await writeAgent({ ...record, archivedAt: new Date().toISOString() });

  const schedule = await seed(def({
    agentId,
    task: TASK,
    session: { kind: "pinned", sessionId: sid },
    nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
  }));
  const { appendRun } = await lib();
  await appendRun(schedule, { seq: 1, state: "dispatched", plannedAt: new Date(Date.now() - 3_000).toISOString(), firedAt: new Date(Date.now() - 3_000).toISOString(), dueReason: "timer" });

  const sq = await import("../src/session-queue.ts");
  await sq.enqueue(agentId, sid, { text: "wake", from: scheduleOrigin(schedule, 1) });

  const { resumeQueue } = await import("../src/agent-host.ts");
  const result = await resumeQueue(agentId, sid);
  assert.equal(result.ok, true);
  assert.equal(result.sent, false, "没有起轮");

  await waitFor(async () => (await foldedRuns(schedule)).some((row) => row.state === "failed_launch"), "failed_launch 落盘");
  const row = (await foldedRuns(schedule)).find((r) => r.state === "failed_launch");
  assert.equal(row.error, "agent_archived", "队列路径的失败码（详细程度由 resolveSession 决定）");
  assert.equal((await lib()).cachedSchedule(agentId, schedule.id).paused, true, "暂停（后续到点也不再唤醒）");
  assert.equal(prompts.length, 0, "归档的 Agent 不该起轮");
  assert.equal((await sq.readQueue(agentId, sid)).items.length, 0, "这一条被消费掉（不恢复、不重试）");
  const { readNotices } = await import("../src/notices.ts");
  assert.ok((await readNotices(agentId)).items.some((notice) => notice.text.includes("agent_archived")), "写用户可见通知");
});

// ─────────────────────────────────────────────────────────────
// #15 批边界：定时项永不进合成批
// ─────────────────────────────────────────────────────────────

test("#15 队列 2 用户 + 1 定时：先发 2 用户的合成批，定时项单独成轮", async () => {
  await freshHome("lifeos-runner-batch-");
  const qd = await import("../src/queue-dispatch.ts");
  const sq = await import("../src/session-queue.ts");
  const schedule = def({ agentId: "agentA" });
  const calls = [];
  qd.setQueueDispatcher(async (payload) => {
    calls.push(payload);
    return "sent";
  }, () => {});
  try {
    await sq.enqueue("agentA", "sess-q", { text: "u1", from: { kind: "user" } });
    await sq.enqueue("agentA", "sess-q", { text: "u2", from: { kind: "user" } });
    await sq.enqueue("agentA", "sess-q", { text: "wake", from: scheduleOrigin(schedule, 1) });

    const first = await qd.dispatchPendingAfterTurn({ agentId: "agentA", sessionId: "sess-q", ending: "done" });
    assert.equal(first, 2, "只发定时项前面的 2 条");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].from.kind, "batch", "两条用户消息合成一批");
    const left = await sq.readQueue("agentA", "sess-q");
    assert.equal(left.items.length, 1, "定时项留在队列里");
    assert.equal(left.items[0].from.kind, "schedule");

    const second = await qd.dispatchPendingAfterTurn({ agentId: "agentA", sessionId: "sess-q", ending: "done" });
    assert.equal(second, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].from.kind, "schedule", "定时项单独成轮（origin 可结算）");
  } finally {
    qd.setQueueDispatcher(undefined);
  }
});

// ─────────────────────────────────────────────────────────────
// 手动触发（schedule-fire 接缝）
// ─────────────────────────────────────────────────────────────

test("手动触发：未注册 → schedule_runner_not_running；注册后到期推进 / 未到期只多跑一次", async () => {
  await freshHome("lifeos-runner-manual-");
  const fire = await import("../src/schedule-fire.ts");
  const runner = await import("../src/schedule-runner.ts");
  fire.registerManualScheduleFire(undefined);
  const notRegistered = await fire.fireManualSchedule({ agentId: "agentA", scheduleId: "whatever" });
  assert.equal(notRegistered.ok, false);
  assert.equal(notRegistered.code, "schedule_runner_not_running");

  // 未到期：多跑一次、**不推进** nextRunAt
  const future = await seed(def({ nextRunAt: new Date(Date.now() + 3_600_000).toISOString() }));
  const before = future.nextRunAt;
  const first = await runner.fireNowForTest({ agentId: future.agentId, scheduleId: future.id });
  assert.equal(first.ok, false, "pinned 会话不存在 → 投递失败（但 run 已记录）");
  const { readRuns } = await lib();
  const rawManual = (await readRuns(future)).find((row) => row.state === "dispatched" && row.dueReason === "manual");
  assert.ok(rawManual !== undefined, "dispatched 行带 dueReason=manual");
  assert.equal((await foldedRuns(future)).find((row) => row.seq === rawManual.seq).state, "failed_launch");
  const freshFuture = (await lib()).cachedSchedule(future.agentId, future.id);
  assert.equal(freshFuture.nextRunAt, before, "未到期的手动执行不推进 nextRunAt");

  // 到期：按最后一个 ≤ now 的计划时刻执行，并推进（消费掉这个计划时刻）
  // 锚点与 nextRunAt **对齐**：`every` 的计划时刻按锚点网格算，非对齐的 nextRunAt 在跨整分钟时
  // 会取到网格点而不是它自己（测试自身的 flake，2026-12-16 复现过一次）。
  const planned = new Date(Date.now() - 5_000).toISOString();
  const due = await seed(def({
    itemId: "S2",
    trigger: { kind: "every", everyMs: 60_000, anchorAt: planned },
    nextRunAt: planned,
  }));
  const second = await runner.fireNowForTest({ agentId: due.agentId, scheduleId: due.id });
  assert.equal(second.ok, false);
  const rawDue = (await readRuns(due)).find((row) => row.state === "dispatched" && row.dueReason === "manual");
  assert.equal(rawDue.plannedAt, planned, "plannedAt = 计划时刻，不是 now");
  const freshDue = (await lib()).cachedSchedule(due.agentId, due.id);
  assert.ok(Date.parse(freshDue.nextRunAt) > Date.now(), "到期的手动执行会推进 nextRunAt");
});

test("排队中的定时项被删：该 seq 恰好一行 cancelled（removeQueued 是唯一写者；重复删/重复补记不叠加）", async () => {
  await freshHome("lifeos-runner-cancel-");
  const schedule = await seed(def());
  const { appendRun } = await lib();
  const plannedAt = new Date(Date.now() - 3_000).toISOString();
  // 真实链路的顺序：tick 先记 dispatched → 投递时忙 → 入队。这里直接复现这条账。
  await appendRun(schedule, { seq: 1, state: "dispatched", plannedAt, firedAt: plannedAt, dueReason: "timer" });

  const sq = await import("../src/session-queue.ts");
  const item = await sq.enqueue("agentA", "sess-q", { text: "wake", from: scheduleOrigin(schedule, 1) });

  // T5 的 delete/update 撤在途项就是这一步（只调 removeQueued，不再自己补记）
  const removed = await sq.removeQueued("agentA", "sess-q", item.id);
  assert.equal(removed.ok, true);
  await waitFor(async () => (await foldedRuns(schedule)).some((row) => row.state === "cancelled"), "cancelled 落盘");

  const rows = await foldedRuns(schedule);
  const cancelledRows = rows.filter((row) => row.state === "cancelled");
  assert.equal(cancelledRows.length, 1, "只写一行 cancelled");
  assert.equal(cancelledRows[0].seq, 1);
  assert.equal(cancelledRows[0].plannedAt, plannedAt, "保留 dispatched 行的 plannedAt（折叠覆盖后仍能回答'哪一次'）");

  // 再删一次：明确失败，不新增行
  const again = await sq.removeQueued("agentA", "sess-q", item.id);
  assert.equal(again.ok, false);
  assert.equal(again.code, "queue_item_not_found");

  // 防御性重复补记（T5 已不做补记；万一将来加了）→ 幂等，不叠加
  const { settleScheduleCancelled } = await import("../src/schedule-settle.ts");
  await import("../src/schedule-runner.ts");
  await settleScheduleCancelled(scheduleOrigin(schedule, 1), "duplicate");
  const after = await foldedRuns(schedule);
  assert.equal(after.filter((row) => row.state === "cancelled").length, 1, "同一 seq 的 cancelled 不重复");
});

test("#9b new 型首次唤醒建会话并 pin：第二次唤醒复用同一条（不重复建）", async () => {
  await freshHome("lifeos-runner-new-");
  const schedule = await seed(def({
    itemId: "S3",
    session: { kind: "new", projectId: "workspace" },
    nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
  }));
  const runner = await import("../src/schedule-runner.ts");
  const first = await runner.fireNowForTest({ agentId: schedule.agentId, scheduleId: schedule.id });
  const pinned = (await lib()).cachedSchedule(schedule.agentId, schedule.id);
  assert.equal(pinned.session.kind, "pinned", "首次唤醒把 new 型 pin 住");
  const sessionId = pinned.session.sessionId;
  assert.ok(typeof sessionId === "string" && sessionId !== "");

  const second = await runner.fireNowForTest({ agentId: schedule.agentId, scheduleId: schedule.id });
  const again = (await lib()).cachedSchedule(schedule.agentId, schedule.id);
  assert.equal(again.session.kind, "pinned");
  assert.equal(again.session.sessionId, sessionId, "第二次复用同一条会话");
  assert.equal(second.seq, first.seq + 1, "两次手动各占一个 seq（结算不串位）");
});
