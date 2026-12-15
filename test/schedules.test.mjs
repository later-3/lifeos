// 定时模块数据层（T2）的行为断言。
//
// 覆盖 01-background §6 的 8 条验收：DST 三用例、every 漂移、countPlanned 边界、
// 折叠与推导、原子写 / 坏行跳过、按月分文件、落盘重读一致、Map 单写入口的 agent 隔离。
//
// 这个文件不 import agent-host / session-dispatch / agent-tools ——
// 数据层能独立测就是这么来的：不起服务、不碰模型、不建完整家目录。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let home;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-schedules-"));
  process.env.LIFEOS_HOME = home;
});

after(async () => {
  delete process.env.LIFEOS_HOME;
  await rm(home, { recursive: true, force: true });
});

async function lib() {
  return await import("../src/schedules.ts");
}

const TASK = { projectId: "lifeos", featureId: "f-97foptuixy5f", taskId: "0002" };

/** 一条最小合法定义；覆盖项直接展开（id 由 task+itemId 推出，不手写短 id）。 */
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
    title: "每 10 分钟检查 3000 端口",
    session: { kind: "pinned", sessionId: "sess-1" },
    trigger: { kind: "every", everyMs: 600_000, anchorAt: "2026-12-01T00:00:00.000Z" },
    catchUp: "latest",
    paused: false,
    seq: 0,
    nextRunAt: "2026-12-01T00:10:00.000Z",
    createdBy: { kind: "user" },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function run(seq, state, plannedAt, overrides = {}) {
  return { seq, plannedAt, firedAt: plannedAt, state, ...overrides };
}

function schedulePath(agentId, id) {
  return join(home, "state", "schedules", agentId, `${id}.json`);
}

function runsDirOf(agentId, id) {
  return join(home, "state", "schedules", agentId, "runs", id);
}

// ── §6-1 DST 三用例（写死；docs/09 §R2 预跑测记录） ─────────────────────────

test("T2-1 春拨缺失：美东 2026-03-08 02:30 不存在 → 0 解，跳到 03-09", async () => {
  const { nextAfter, countPlanned } = await lib();
  const trigger = { kind: "calendar", every: "day", at: "02:30", timezone: "America/New_York" };

  // 03-07 02:30 EST = 07:30Z；03-08 的 02:30 被春拨吃掉 → 下一个有效时刻是 03-09 02:30 EDT = 06:30Z
  assert.equal(
    nextAfter(trigger, "2026-03-07T07:30:00.000Z", "2026-03-07T07:30:00.000Z"),
    "2026-03-09T06:30:00.000Z",
    "缺失当天不产出计划时刻，直接跳到下一个有效日",
  );
  // 缺失那天整天 0 个计划时刻（这一条就是 0 解的判据）
  assert.equal(countPlanned(trigger, "2026-03-08T00:00:00.000Z", "2026-03-08T23:59:59.999Z"), 0);
  // 03-07 → 03-09 之间两个计划时刻，缺失那天不占号
  assert.equal(countPlanned(trigger, "2026-03-07T07:30:00.000Z", "2026-03-09T06:30:00.000Z"), 2);
});

test("T2-2 秋回重复：美东 2026-11-01 01:30 两次 → 取第一次 05:30Z，且当天只触发一次", async () => {
  const { nextAfter, lastPlannedAtOrBefore, countPlanned } = await lib();
  const trigger = { kind: "calendar", every: "day", at: "01:30", timezone: "America/New_York" };

  // 原始反解有两个解：05:30Z（EDT）与 06:30Z（EST）。"取第一次"= 05:30Z，不是 06:30Z。
  assert.equal(
    nextAfter(trigger, "2026-10-31T05:30:00.000Z", "2026-10-31T05:30:00.000Z"),
    "2026-11-01T05:30:00.000Z",
    "重复时刻取第一次（EDT 那次）",
  );
  // 02-架构.md:246「重复时刻只第一次触发」：从 05:30Z 再推进，跳过 06:30Z 那次，到 11-02 01:30 EST = 06:30Z
  assert.equal(
    nextAfter(trigger, "2026-11-01T05:30:00.000Z", "2026-11-01T05:30:00.000Z"),
    "2026-11-02T06:30:00.000Z",
    "同一天第二次出现的 01:30 不触发（否则这里会是 11-01T06:30Z）",
  );
  assert.equal(countPlanned(trigger, "2026-11-01T00:00:00.000Z", "2026-11-01T23:59:59.999Z"), 1, "一天一个计划时刻");
  assert.equal(
    lastPlannedAtOrBefore(trigger, "2026-11-01T00:00:00.000Z", "2026-11-01T12:00:00.000Z"),
    "2026-11-01T05:30:00.000Z",
    "≤ now 的最后一个也是第一次那个，不是 06:30Z",
  );
});

test("T2-3 无 DST：上海 2026-06-01 09:00 → 1 解（01:00Z）", async () => {
  const { nextAfter, countPlanned } = await lib();
  const trigger = { kind: "calendar", every: "day", at: "09:00", timezone: "Asia/Shanghai" };

  assert.equal(nextAfter(trigger, "2026-05-31T16:00:00.000Z", "2026-05-31T16:00:00.000Z"), "2026-06-01T01:00:00.000Z");
  assert.equal(countPlanned(trigger, "2026-06-01T00:00:00.000Z", "2026-06-01T23:59:59.999Z"), 1);
});

test("T2-4 周触发：week + on 按本地星期过滤（跨周取正确那天）", async () => {
  const { nextAfter } = await lib();
  // 2026-12-01 是周二；每周一/三/五 09:00（上海）→ 下一个是 12-02（周三）01:00Z
  const trigger = { kind: "calendar", every: "week", on: ["mon", "wed", "fri"], at: "09:00", timezone: "Asia/Shanghai" };
  assert.equal(nextAfter(trigger, "2026-12-01T01:00:00.000Z", "2026-12-01T01:00:00.000Z"), "2026-12-02T01:00:00.000Z");
  // 从周五推进 → 下周一
  assert.equal(nextAfter(trigger, "2026-12-04T01:00:00.000Z", "2026-12-04T01:00:00.000Z"), "2026-12-07T01:00:00.000Z");
});

// ── §6-2 every 漂移不变式 ─────────────────────────────────────────────────

test("T2-5 every 从 anchorAt 推进：10 次（每次晚 7 分钟推进）后误差为 0", async () => {
  const { nextAfter } = await lib();
  const anchor = "2026-12-01T00:00:00.000Z";
  const everyMs = 10 * 60_000;
  const trigger = { kind: "every", everyMs, anchorAt: anchor };

  let planned = anchor;
  for (let i = 0; i < 10; i++) {
    // 真实链路里 now 不是计划时刻本身（tick 每 60s 扫一次、结算还有延迟）。
    // 用"计划 + 7 分钟"推进：锚点实现误差 0；"完成时刻/now + 间隔"的实现会累积 70 分钟。
    const now = new Date(Date.parse(planned) + 7 * 60_000).toISOString();
    const next = nextAfter(trigger, planned, now);
    assert.notEqual(next, null);
    assert.ok(Date.parse(next) > Date.parse(now), "nextAfter 严格 > now");
    planned = next;
  }
  assert.equal(Date.parse(planned) - Date.parse(anchor), 10 * everyMs, "10 次后误差必须为 0");
});

// ── §6-3 countPlanned 边界 ────────────────────────────────────────────────

test("T2-6 countPlanned 含首尾：from===to → 1；跨 3 个周期 → 4", async () => {
  const { countPlanned } = await lib();
  const trigger = { kind: "every", everyMs: 600_000, anchorAt: "2026-12-01T00:00:00.000Z" };

  assert.equal(countPlanned(trigger, "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"), 1);
  assert.equal(countPlanned(trigger, "2026-12-01T00:00:00.000Z", "2026-12-01T00:30:00.000Z"), 4);
  assert.equal(countPlanned(trigger, "2026-12-01T00:05:00.000Z", "2026-12-01T00:25:00.000Z"), 2, "只数区间内的 10/20 分");
  assert.equal(countPlanned(trigger, "2026-12-01T00:01:00.000Z", "2026-12-01T00:09:00.000Z"), 0);
  assert.equal(countPlanned(trigger, "2026-12-01T00:10:00.000Z", "2026-12-01T00:00:00.000Z"), 0, "to < from");

  const once = { kind: "once", at: "2026-12-01T00:10:00.000Z" };
  assert.equal(countPlanned(once, "2026-12-01T00:00:00.000Z", "2026-12-01T00:20:00.000Z"), 1);
  assert.equal(countPlanned(once, "2026-12-01T00:11:00.000Z", "2026-12-01T00:20:00.000Z"), 0);
});

// ── 两个函数不是同一个：nextAfter 严格 > now，lastPlannedAtOrBefore 取 ≤ now 的最大者 ──

test("T2-7 nextAfter 与 lastPlannedAtOrBefore 的边界方向（含 once）", async () => {
  const { nextAfter, lastPlannedAtOrBefore } = await lib();
  const trigger = { kind: "every", everyMs: 600_000, anchorAt: "2026-12-01T00:00:00.000Z" };
  const now = "2026-12-01T00:25:00.000Z";
  assert.equal(nextAfter(trigger, "2026-12-01T00:20:00.000Z", now), "2026-12-01T00:30:00.000Z");
  assert.equal(lastPlannedAtOrBefore(trigger, "2026-12-01T00:00:00.000Z", now), "2026-12-01T00:20:00.000Z");

  // now 恰好是计划时刻：nextAfter 必须向后一位（严格 >），lastPlanned 取它自己（≤）
  const exact = "2026-12-01T00:20:00.000Z";
  assert.equal(nextAfter(trigger, exact, exact), "2026-12-01T00:30:00.000Z");
  assert.equal(lastPlannedAtOrBefore(trigger, exact, exact), exact);

  const once = { kind: "once", at: "2026-12-01T00:10:00.000Z" };
  assert.equal(nextAfter(once, "2026-12-01T00:00:00.000Z", "2026-12-01T00:10:00.000Z"), null, "once 过了就 null");
  assert.equal(nextAfter(once, "2026-12-01T00:00:00.000Z", "2026-12-01T00:09:59.999Z"), "2026-12-01T00:10:00.000Z");
  assert.equal(lastPlannedAtOrBefore(once, "2026-12-01T00:00:00.000Z", "2026-12-01T00:10:00.000Z"), "2026-12-01T00:10:00.000Z");
  assert.equal(lastPlannedAtOrBefore(once, "2026-12-01T00:00:00.000Z", "2026-12-01T00:09:59.999Z"), null);
});

// ── §6-4 折叠与推导 ───────────────────────────────────────────────────────

test("T2-8 foldRuns 同 seq 取最后一行；fireCount 不被 coalesced/missed 影响", async () => {
  const { foldRuns, fireCountOf, consecutiveFailuresOf } = await lib();
  const rows = [
    run(1, "dispatched", "2026-12-01T00:00:00.000Z"),
    run(1, "completed", "2026-12-01T00:00:00.000Z", { endedAt: "2026-12-01T00:01:00.000Z", turnId: "t1" }),
    run(2, "dispatched", "2026-12-01T00:10:00.000Z"),
    run(2, "failed", "2026-12-01T00:10:00.000Z", { endedAt: "2026-12-01T00:11:00.000Z" }),
    run(3, "coalesced", "2026-12-01T00:20:00.000Z"),
    run(4, "missed", "2026-12-01T00:30:00.000Z", { seqTo: 5, count: 2 }),
    run(6, "dispatched", "2026-12-01T00:50:00.000Z"),
    run(6, "failed", "2026-12-01T00:50:00.000Z"),
    run(7, "dispatched", "2026-12-01T01:00:00.000Z"),
    run(7, "failed", "2026-12-01T01:00:00.000Z"),
  ];
  const folded = foldRuns(rows);
  assert.deepEqual(folded.map((row) => row.seq), [1, 2, 3, 4, 6, 7], "同 seq 折叠后按 seq 升序");
  assert.equal(folded.find((row) => row.seq === 1).state, "completed", "取最后一行，不是第一行");
  assert.equal(folded.find((row) => row.seq === 4).seqTo, 5, "missed 聚合行保留 seqTo");
  // 终态 = completed / failed / aborted / failed_launch 的 distinct seq；coalesced(3) 与 missed(4) 不算
  assert.equal(fireCountOf(folded), 4);
  // 从最新终态往前数：7、6 连续 failed；missed/coalesced 不是终态 → 跳过；再往前 2 也是 failed → 3
  assert.equal(consecutiveFailuresOf(folded), 3);
  assert.equal(
    consecutiveFailuresOf([
      run(1, "failed", "2026-12-01T00:00:00.000Z"),
      run(2, "coalesced", "2026-12-01T00:10:00.000Z"),
      run(3, "failed", "2026-12-01T00:20:00.000Z"),
    ]),
    2,
    "coalesced 不是终态，既不累计也不中断",
  );
  assert.equal(
    consecutiveFailuresOf([run(1, "failed", "2026-12-01T00:00:00.000Z"), run(2, "aborted", "2026-12-01T00:10:00.000Z")]),
    0,
    "aborted 是“跑完了” → 重置",
  );
  assert.equal(
    consecutiveFailuresOf([
      run(1, "failed", "2026-12-01T00:00:00.000Z"),
      run(2, "failed_launch", "2026-12-01T00:10:00.000Z", { error: "进程中断" }),
    ]),
    1,
    "failed_launch 是“没跑起来” → 跳过（既不 +1 也不重置）",
  );
  assert.equal(
    consecutiveFailuresOf([
      run(1, "failed", "2026-12-01T00:00:00.000Z"),
      run(2, "failed_launch", "2026-12-01T00:10:00.000Z", { error: "进程中断" }),
      run(3, "failed", "2026-12-01T00:20:00.000Z"),
    ]),
    2,
    "failed, failed_launch, failed → 2（架构 2026-12-16 点名用例：不是 1，也不是 3）",
  );
  assert.equal(
    consecutiveFailuresOf([
      run(1, "failed", "2026-12-01T00:00:00.000Z"),
      run(2, "cancelled", "2026-12-01T00:10:00.000Z"),
      run(3, "config_changed", "2026-12-01T00:20:00.000Z"),
      run(4, "failed", "2026-12-01T00:30:00.000Z"),
    ]),
    2,
    "cancelled / config_changed 也都不是“跑完了” → 跳过（不让删队列项 / 改配置重置退避）",
  );
});

test("T2-9 backoffMinutes：2,4,8,16,32,60 封顶", async () => {
  const { backoffMinutes } = await lib();
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 10].map((n) => backoffMinutes(n)), [2, 4, 8, 16, 32, 60, 60, 60]);
  assert.equal(backoffMinutes(0), 0);
});

// ── §6-5 定义读写：原子、坏文件跳过、Map 单写入口 ─────────────────────────

test("T2-10 定义落盘后重读，字段完全一致（含 title）；时间归一成 Z", async () => {
  const { writeSchedule, readSchedule, loadSchedules } = await lib();
  const schedule = def({ agentId: "agentRoundTrip", itemId: "S1", title: "每天 9:00 检查 home:check" });
  await writeSchedule(schedule);

  const onDisk = JSON.parse(await readFile(schedulePath("agentRoundTrip", schedule.id), "utf8"));
  assert.deepEqual(onDisk, schedule, "磁盘上的对象与写入的一致");

  await loadSchedules(); // 从盘重建内存（等价于重启）
  assert.deepEqual(await readSchedule("agentRoundTrip", schedule.id), schedule, "重读后字段完全一致");

  // 时间归一：+08:00 在写边界被归一成 Z（比较一律 Date.parse，但落盘一律 ISO）
  const offset = def({ agentId: "agentRoundTrip", itemId: "S2", nextRunAt: "2026-12-01T08:10:00+08:00" });
  await writeSchedule(offset);
  assert.equal(offset.nextRunAt, "2026-12-01T00:10:00.000Z");
  assert.equal(JSON.parse(await readFile(schedulePath("agentRoundTrip", offset.id), "utf8")).nextRunAt, "2026-12-01T00:10:00.000Z");

  // 目录说明（创建者写，wx）
  assert.match(await readFile(join(home, "state", "schedules", "AGENTS.md"), "utf8"), /state\/schedules/);
});

test("T2-11 Map 是唯一写入口：写定义同时改内存；key 带 agentId，两个 Agent 同名 id 不互相覆盖", async () => {
  const { writeSchedule, readSchedule, removeSchedule, listSchedules, loadSchedules } = await lib();
  const a = def({ agentId: "agentKeyA", itemId: "S1", title: "A 的 S1" });
  const b = def({ agentId: "agentKeyB", itemId: "S1", title: "B 的 S1" });
  await writeSchedule(a);
  await writeSchedule(b);

  assert.equal((await readSchedule("agentKeyA", a.id)).title, "A 的 S1", "同一个 id 在 A 下是 A 的");
  assert.equal((await readSchedule("agentKeyB", b.id)).title, "B 的 S1", "在 B 下是 B 的");
  assert.equal((await listSchedules("agentKeyA")).length, 1);

  // 改内存里的同一个对象再写：落盘跟着变（tick 的推进路径）
  a.seq = 7;
  a.nextRunAt = "2026-12-01T01:10:00.000Z";
  await writeSchedule(a);
  await loadSchedules();
  const reread = await readSchedule("agentKeyA", a.id);
  assert.equal(reread.seq, 7);
  assert.equal(reread.nextRunAt, "2026-12-01T01:10:00.000Z");

  // 删除：定义没了，runs 目录不删（由调用方/runs 自己持有）
  assert.equal(await removeSchedule("agentKeyA", a.id), true);
  assert.equal(await readSchedule("agentKeyA", a.id), undefined);
  assert.equal(await removeSchedule("agentKeyA", a.id), false, "删不存在的返回 false，不抛");
});

test("T2-12 坏定义文件跳过不整体失败；并发写不撕裂", async () => {
  const { writeSchedule, listSchedules, loadSchedules } = await lib();
  const dir = join(home, "state", "schedules", "agentBroken");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "broken--S1.json"), '{"schemaVersion":1,"id":', "utf8");

  // 文件名与内部 id 不一致（短格式 id 的历史文件）→ 跳过，不认
  const good = def({ agentId: "agentBroken", itemId: "S9" });
  await writeFile(join(dir, "lifeos--f-97foptuixy5f--0002--S8.json"), JSON.stringify(good), "utf8");

  await loadSchedules();
  assert.deepEqual(await listSchedules("agentBroken"), [], "坏文件与 id 不匹配的文件都不进内存");

  // 并发写同一个定义：文件永远是一个完整 JSON（tmp+rename），内容等于最后一次成功写入
  const variants = Array.from({ length: 8 }, (_, i) => def({ agentId: "agentAtomic", itemId: "S1", title: `标题 ${i}` }));
  await Promise.all(variants.map((variant) => writeSchedule(variant)));
  const parsed = JSON.parse(await readFile(schedulePath("agentAtomic", variants[0].id), "utf8"));
  assert.ok(variants.some((variant) => variant.title === parsed.title), "读到的是某个完整版本，不是半截");
  assert.equal(parsed.schemaVersion, 1);
});

test("T2-13 非法定义拒绝（id 命名空间 / itemId 安全段 / once 强制 catchUp:none / week 缺 on）", async () => {
  const { writeSchedule, nextAfter } = await lib();

  await assert.rejects(writeSchedule(def({ id: "0002--S1" })), /invalid_request/, "短 id 必须拒绝");
  await assert.rejects(writeSchedule(def({ itemId: ".." })), /invalid_request/, "itemId 要过 isSafeSegment");
  await assert.rejects(
    writeSchedule(def({ trigger: { kind: "once", at: "2026-12-01T00:10:00.000Z" }, catchUp: "latest" })),
    /invalid_request/,
    "once 强制 catchUp:none",
  );
  await assert.rejects(
    writeSchedule(def({ trigger: { kind: "calendar", every: "week", at: "09:00", timezone: "Asia/Shanghai" } })),
    /invalid_request/,
    "week 缺 on 是非法触发条件",
  );

  // 时间函数对非法触发条件返回 null（不猜、不抛）
  const bad = [
    { kind: "calendar", every: "day", at: "9:00", timezone: "Asia/Shanghai" },
    { kind: "calendar", every: "day", at: "09:00", timezone: "Not/AZone" },
    { kind: "calendar", every: "week", at: "09:00", timezone: "Asia/Shanghai" },
    { kind: "every", everyMs: 0, anchorAt: "2026-12-01T00:00:00.000Z" },
    { kind: "once", at: "not-a-time" },
  ];
  for (const trigger of bad) {
    assert.equal(nextAfter(trigger, "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"), null, JSON.stringify(trigger));
  }
});

// ── §6-6 运行记录：按月分文件、跨月读回、坏行跳过 ─────────────────────────

test("T2-14 runs 按月分文件；跨月读回；month 过滤与 limit", async () => {
  const { appendRun, readRuns } = await lib();
  const schedule = def({ agentId: "agentRuns", itemId: "S1" });
  await appendRun(schedule, run(1, "completed", "2026-11-30T09:00:00.000Z", { endedAt: "2026-11-30T09:01:00.000Z" }));
  await appendRun(schedule, run(2, "completed", "2026-12-01T09:00:00.000Z", { endedAt: "2026-12-01T09:01:00.000Z" }));
  await appendRun(schedule, run(3, "failed", "2026-12-02T09:00:00.000Z", { endedAt: "2026-12-02T09:01:00.000Z" }));

  assert.equal(await readFile(join(runsDirOf("agentRuns", schedule.id), "2026-11.jsonl"), "utf8"), JSON.stringify(run(1, "completed", "2026-11-30T09:00:00.000Z", { endedAt: "2026-11-30T09:01:00.000Z" })) + "\n");

  const all = await readRuns(schedule);
  assert.deepEqual(all.map((row) => row.seq), [1, 2, 3], "默认读最近两个月（磁盘上存在的那两个）");
  assert.deepEqual((await readRuns(schedule, { month: "2026-11" })).map((row) => row.seq), [1]);
  assert.deepEqual((await readRuns(schedule, { month: "2025-01" })), [], "月份没有文件 → 空");
  assert.deepEqual((await readRuns(schedule, { limit: 2 })).map((row) => row.seq), [2, 3], "limit 取最近的 N 行");

  // 行归属的月份看 plannedAt 而不是 firedAt：跨年那一条与它的 dispatched 行必须留在同一个文件，
  // 否则「最近 2 个月」的默认读法会把一条 seq 的两半分开、fold 取不到最后一行。
  await appendRun(schedule, run(4, "completed", "2026-12-31T23:50:00.000Z", { firedAt: "2027-01-01T00:01:00.000Z" }));
  assert.match(await readFile(join(runsDirOf("agentRuns", schedule.id), "2026-12.jsonl"), "utf8"), /"seq":4/);
  await assert.rejects(readFile(join(runsDirOf("agentRuns", schedule.id), "2027-01.jsonl"), "utf8"), /ENOENT/);
});

test("T2-15 runs 坏行跳过；missed 聚合行 seqTo/count 往返；并发追加不撕裂", async () => {
  const { appendRun, readRuns } = await lib();
  const schedule = def({ agentId: "agentTorn", itemId: "S1" });
  const missed = run(1, "missed", "2026-12-01T00:00:00.000Z", { seqTo: 3, count: 3, firedAt: "2026-12-01T03:00:00.000Z" });
  await appendRun(schedule, missed);

  // 坏行：截断 JSON + 形状不全（缺 firedAt）都不该让整次读取失败
  const file = join(runsDirOf("agentTorn", schedule.id), "2026-12.jsonl");
  await writeFile(file, '{"seq":9,"state":"completed"\n', { flag: "a" });
  await writeFile(file, JSON.stringify({ seq: 10, plannedAt: "2026-12-01T00:10:00.000Z", state: "completed" }) + "\n", { flag: "a" });

  const rows = await readRuns(schedule);
  assert.equal(rows.length, 1, "坏行逐行跳过，好行留着");
  assert.deepEqual(rows[0], missed, "seqTo/count/firedAt 完整往返");

  // 并发追加 20 条：每行都是完整 JSON（O_APPEND + 串行化）
  const base = Date.parse("2026-12-03T00:00:00.000Z");
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      appendRun(schedule, run(100 + i, "completed", new Date(base + i * 60_000).toISOString())),
    ),
  );
  const after = await readRuns(schedule);
  assert.equal(after.length, 21, "1 条 missed + 20 条并发追加，一行不丢");
  assert.equal(new Set(after.map((row) => row.seq)).size, 21);
});

test("T2-16 写 runs 时校验状态与时间：非法行拒绝，不落盘", async () => {
  const { appendRun } = await lib();
  const schedule = def({ agentId: "agentReject", itemId: "S1" });
  await assert.rejects(appendRun(schedule, run(1, "done", "2026-12-01T00:00:00.000Z")), /invalid_request/, "state 必须是 9 个值");
  await assert.rejects(appendRun(schedule, run(1, "completed", "not-a-time")), /invalid_request/);
  await assert.rejects(appendRun(schedule, run(0, "completed", "2026-12-01T00:00:00.000Z")), /invalid_request/, "seq 从 1 开始");
});

test("T2-17 空家目录：没有定义也没有 runs，读操作返回空而不是抛", async () => {
  const { listSchedules, readRuns, readSchedule, loadSchedules } = await lib();
  await loadSchedules();
  assert.deepEqual(await listSchedules("agentNobody"), []);
  assert.equal(await readSchedule("agentNobody", "lifeos--f-97foptuixy5f--0002--S1"), undefined);
  assert.deepEqual(await readRuns(def({ agentId: "agentNobody", itemId: "S1" })), []);
});
