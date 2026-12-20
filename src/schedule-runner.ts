// 定时任务执行器（T4）：tick 五段 + 投递 + 结算 + 退避 + 兜底 + 手动触发。
//
// 设计依据：`projects/lifeos/features/f-97foptuixy5f/docs/14-定时模块设计-v10.md` §3 / §4 / §5。
// 数据层与时间计算在 `schedules.ts`（T2），本轮只做"谁在什么时机写哪个状态"。
//
// ## 五段 tick（60s 自排下一次）
//
// ① 冻结闸（服务重启中）：整轮跳过，**不记账不推进**（N11）；
// ② 对账（仅首轮）：旧进程留下的 `dispatched` 行 → `failed_launch("进程中断")`（S8）；
// ③ 到期（统一一处）：正常到期 / 跨多个周期 / 合盖不重启都走 `handleDue`；
// ④ 落 `lastTickAt`（停摆检测的基准，重启读到）；
// ⑤ 兜底：会话空闲且**队首**是定时项 → 主动下发；失败（非竞态）→ 撤项 + 暂停 + 通知（N1/N4）。
//
// ## 三条容易写错的（v10 点名）
//
// - `none` 分支必须 `continue`：否则正常到期也会先记 missed，seq 与计划时刻永久错位；
// - `dueAt` 取**最后一个** ≤ now 的计划时刻（latest 补的是最后那一次，不是第一个错过的）；
// - `coalesced` 判**任意位置**（按 scheduleId），只有兜底看队首。
//
// ## 投递的唯一实现
//
// `deliver` 是"让这一条有结局"的唯一一处（new 型建会话 / 忙入队 / 竞态互转 / terminal）。
// 手动触发（T5 的 `lifeos_schedule_run`）经 `schedule-fire.ts` 回到这里，**不另写一套投递**。
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "./atomic-file.ts";
import { resolveHome } from "./home.ts";
import { readAgent } from "./agents.ts";
import { log } from "./logging.ts";
import { appendNotice } from "./notices.ts";
import { cwdOfProject } from "./projects.ts";
import {
  appendRun,
  backoffMinutes,
  cachedSchedule,
  consecutiveFailuresOf,
  countPlanned,
  ensureSchedulesDir,
  fireCountOf,
  foldRuns,
  lastPlannedAtOrBefore,
  listSchedules,
  nextAfter,
  readRuns,
  readSchedule,
  writeSchedule,
  type DueReason,
  type Run,
  type RunState,
  type Schedule,
} from "./schedules.ts";
import { registerManualScheduleFire, type ManualFireResult, type ManualScheduleFireInput } from "./schedule-fire.ts";
import { setScheduleSettleHooks, type ScheduledOrigin, type ScheduledTurnEnding } from "./schedule-settle.ts";
import { listQueueOwners, readQueue, removeQueued } from "./session-queue.ts";
import { dispatchToSession } from "./session-dispatch.ts";
import { sessionBusyOf, queueSessionInput, resumeQueue, createSession, projectIdOfSession } from "./agent-host.ts";
import { isFrozen } from "./session-runtime.ts";
import { resolveTaskDocDir } from "./tasks.ts";

/** tick 周期。验收写「一个 tick 周期内出现」；nanoclaw 也是 `60_000`（`host-sweep.ts:62`）。 */
const TICK_MS = 60_000;

/** 本进程启动时刻：对账的判据是「dispatched 行的 firedAt 早于它」= 上一个进程留下的。 */
const PROCESS_STARTED_AT = new Date().toISOString();

/** 连续失败到这个数就暂停（v10 §4.2：`fails ≥ 8 → paused + 通知`）。 */
const PAUSE_AFTER_FAILS = 8;

// ── 进程内状态 ──────────────────────────────────────────────────────────────

/** 串行闸：tick 与手动触发**共用**（并发触发串行处理，不会两条投递同时判同一时刻）。 */
let ticking = false;
let tickWaiters: Array<() => void> = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let started = false;
/** 首轮 = 本次进程第一次 tick（对账只跑一次）。 */
let firstTick = true;
/** 上一个 tick 的时刻（停摆检测基准）。启动时从 `.runner.json` 读，读不到 = 进程启动时刻。 */
let lastTickAt = PROCESS_STARTED_AT;

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

/** 串行执行：tick 与手动触发互斥（后到的等前一个做完，不并行判同一批调度）。 */
async function withTickGate<T>(work: () => Promise<T>): Promise<T> {
  while (ticking) {
    await new Promise<void>((resolve) => {
      tickWaiters.push(resolve);
    });
  }
  ticking = true;
  try {
    return await work();
  } finally {
    ticking = false;
    const waiters = tickWaiters;
    tickWaiters = [];
    for (const wake of waiters) wake();
  }
}

// ── runner 状态文件（`state/schedules/.runner.json`） ───────────────────────

function runnerStatePath(): string {
  return join(resolveHome(), "state", "schedules", ".runner.json");
}

async function readRunnerLastTick(): Promise<string | undefined> {
  const raw = await readFile(runnerStatePath(), "utf8").catch(() => undefined);
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as { lastTickAt?: unknown };
    return typeof parsed.lastTickAt === "string" && Number.isFinite(Date.parse(parsed.lastTickAt))
      ? parsed.lastTickAt
      : undefined;
  } catch {
    return undefined;
  }
}

async function saveRunnerLastTick(iso: string): Promise<void> {
  await ensureSchedulesDir();
  await mkdir(dirname(runnerStatePath()), { recursive: true, mode: 0o700 });
  await writeTextAtomic(runnerStatePath(), `${JSON.stringify({ schemaVersion: 1, lastTickAt: iso }, null, 2)}\n`);
}

// ── tick ────────────────────────────────────────────────────────────────────

/** 仅测试用：跑一轮 tick（不重排下一轮）。生产路径由 `tick()` 自排。 */
export async function tickOnceForTest(): Promise<void> {
  await withTickGate(() => tickBody());
}

/** 仅测试用：只跑第 ⑤ 段兜底（不重排），用于验证冻结闸与孤儿队列的判定。 */
export async function sweepQueueBackstopForTest(): Promise<void> {
  await sweepQueueBackstop();
}

/** 仅测试用：把 runner 的进程内状态归零（模拟重启；不重排、不卸载手动入口）。 */
export function resetScheduleRunnerForTest(): void {
  firstTick = true;
  lastTickAt = PROCESS_STARTED_AT;
  started = false;
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
}

async function tick(): Promise<void> {
  timer = undefined;
  try {
    await withTickGate(() => tickBody());
  } catch (error) {
    // tick 自身不该抛（每段内部都有 catch）；真抛了就记下来并继续排下一轮——停摆比报错更糟。
    void log.error("schedule", "tick", "tick 异常（下一轮照常排）", {
      details: { message: error instanceof Error ? error.message : String(error) },
    });
  } finally {
    const next = setTimeout(() => {
      void tick();
    }, TICK_MS);
    // 不因一个后台定时器把进程吊着（测试进程尤其如此）。
    next.unref?.();
    timer = next;
  }
}

async function tickBody(): Promise<void> {
  const now = Date.now();
  const nowIso = isoOf(now);

  // ① 冻结闸：重启中 → 整轮跳过（不记账、不推进）。重启后按 catchUp 自然处理。
  if (isFrozen()) {
    void log.info("schedule", "tick", "服务冻结中，本轮跳过（不记账、不推进）");
    return;
  }

  // ② 对账（仅首轮）：上一个进程留下的 dispatched 行。**扫全部行**，不只看最后一行。
  const all = await listSchedules();
  if (firstTick) {
    firstTick = false;
    await reconcileInterrupted(all, nowIso);
  }

  // ③ 到期（统一一处）。单条抛错不能中断整轮。
  for (const snapshot of all) {
    try {
      /*
       * ★ 取 Map 里的**当前对象**，不用 listSchedules() 的快照（Wave 2 P2-①）：
       * 工具 update 可能已整体替换对象（新对象写回 Map）——这时快照是旧对象，
       * 拿它推进 seq/nextRunAt 会把 update 的字段覆盖回旧值（竞态下静默丢一次修改）。
       * 删除也在这里一并判（迭代期间被工具删掉 → undefined）。
       */
      const schedule = cachedSchedule(snapshot.agentId, snapshot.id);
      if (schedule === undefined) continue;
      if (schedule.paused || schedule.nextRunAt === null) continue;
      if (Date.parse(schedule.nextRunAt) > now) continue;
      await handleDue(schedule, now);
    } catch (error) {
      void log.warn("schedule", "tick", "单条处理失败，跳过（不影响其它调度）", {
        details: { id: snapshot.id, agentId: snapshot.agentId, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  // ④ 停摆检测的基准落盘。失败只 warn：下个 tick 会再写一次，别让一轮写盘失败挡住兜底。
  await saveRunnerLastTick(nowIso).catch((error: unknown) => {
    void log.warn("schedule", "tick", "lastTickAt 落盘失败（下一轮再写）", {
      details: { message: error instanceof Error ? error.message : String(error) },
    });
  });
  lastTickAt = nowIso;

  // ⑤ 兜底：解 abort / 重启后"队列里有定时项但没人发"的卡死（N1）。**扫盘不扫内存**。
  await sweepQueueBackstop();
}

/**
 * 对账：`dispatched` 行若早于本进程启动 → 上一个进程没结算就没了（kill -9 / 崩溃）。
 *
 * 为什么不看"最后一行"：同一调度可能有多条 dispatched（手动触发与定时并存），只有最后一条会遮住前面的。
 * 为什么 `firedAt` 保留：终态行会**折叠覆盖**同一 seq 的 dispatched 行（`foldRuns` 取最后一行），
 * 保留 firedAt 才能继续回答"什么时候下发的"；对账时刻记在 `endedAt`。
 */
async function reconcileInterrupted(all: readonly Schedule[], nowIso: string): Promise<void> {
  for (const schedule of all) {
    try {
      const folded = foldRuns(await readRuns(schedule));
      for (const run of folded) {
        if (run.state !== "dispatched") continue;
        if (!(Date.parse(run.firedAt) < Date.parse(PROCESS_STARTED_AT))) continue;
        /*
         * ★ 先看队列（E1 端到端抓到的 P0 · 2026-12-16 架构裁决）：`dispatched` 有两种含义——
         * (a) 真的起了一轮、进程在中途死了 → 该记 `failed_launch`；
         * (b) **只是入队了、还没起轮** → 进程死了也**没丢活**，重启后兜底会把队列项投出去。
         * 旧写法把 (b) 也记成“进程中断”，同一 seq 于是出现两个终态（dispatched → failed_launch → completed 假账）。
         * 判据：队列里仍有本调度**本 seq** 的未发项 → 不记；否则才记。
         */
        if (await queueHasUnsentFor(schedule, run.seq)) {
          void log.info("schedule", "reconcile", "dispatched 仍有未下发的队列项 → 不记进程中断（兜底会投递）", {
            details: { id: schedule.id, agentId: schedule.agentId, seq: run.seq },
          });
          continue;
        }
        await appendRun(schedule, {
          seq: run.seq,
          plannedAt: run.plannedAt,
          firedAt: run.firedAt,
          state: "failed_launch",
          error: "进程中断",
          endedAt: nowIso,
        });
        void log.info("schedule", "reconcile", "上一次进程留下的 dispatched 记为 failed_launch", {
          details: { id: schedule.id, agentId: schedule.agentId, seq: run.seq },
        });
      }
    } catch (error) {
      void log.warn("schedule", "reconcile", "单个调度的对账失败，跳过", {
        details: { id: schedule.id, agentId: schedule.agentId, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }
}

/** 一条调度到期时该做什么（v10 §3 的 ①② 合流：正常到期 / 跨多个周期 / 合盖不重启都走这里）。 */
async function handleDue(schedule: Schedule, now: number): Promise<void> {
  const nextRunAt = schedule.nextRunAt;
  if (nextRunAt === null) return;
  const nowIso = isoOf(now);

  // 这一轮该处理哪一个计划时刻 = 最后一个 ≤ now 的（latest 补的是最后那一次）。
  const dueAt = lastPlannedAtOrBefore(schedule.trigger, nextRunAt, nowIso) ?? nextRunAt;
  const plannedN = Math.max(1, countPlanned(schedule.trigger, nextRunAt, dueAt));
  const missedBefore = Math.max(0, plannedN - 1);
  // 两个 tick 之间隔了 > 2×TICK ⇒ 进程被挂起过（macOS 合盖不杀进程，N2）。
  const slept = now - Date.parse(lastTickAt) > TICK_MS * 2;

  // ── catchUp=none：一个都不投（**必须 continue**，否则正常到期也会被记成 missed）──
  if (schedule.catchUp === "none" && (missedBefore > 0 || slept)) {
    await appendRun(schedule, {
      seq: schedule.seq + 1,
      seqTo: schedule.seq + plannedN,
      count: plannedN,
      state: "missed",
      plannedAt: nextRunAt,
      firedAt: nowIso,
    });
    schedule.seq += plannedN;
    schedule.nextRunAt = nextAfter(schedule.trigger, dueAt, nowIso);
    await writeSchedule(schedule);
    return;
  }

  // ── catchUp=latest：前面的记 missed，最后一个走投递 ──
  if (missedBefore > 0) {
    await appendRun(schedule, {
      seq: schedule.seq + 1,
      seqTo: schedule.seq + missedBefore,
      count: missedBefore,
      state: "missed",
      plannedAt: nextRunAt,
      firedAt: nowIso,
    });
    schedule.seq += missedBefore;
  }

  // ── 队列里已有本调度的未下发项？（**任意位置**，按 scheduleId；不是"队首"）──
  if (await queueHasUnsentFor(schedule)) {
    schedule.seq += 1;
    await appendRun(schedule, { seq: schedule.seq, state: "coalesced", plannedAt: dueAt, firedAt: nowIso });
    schedule.nextRunAt = nextAfter(schedule.trigger, dueAt, nowIso);
    await writeSchedule(schedule);
    return;
  }

  // ── 先记 dispatched（必须 await）→ **推进并落盘** → 再投递（见 fireDue 头注）──
  await fireDue(schedule, dueAt, "timer", nowIso);
}

/**
 * 队列里是否有本调度**未下发的**项（按 scheduleId 判，不看队首、不看位置）。
 * 传 `seq` 时精确对位（对账用：同一调度可能有别的 seq 的项，不能拿它给这一条免账）。
 */
async function queueHasUnsentFor(schedule: Schedule, seq?: number): Promise<boolean> {
  if (schedule.session.kind !== "pinned") return false; // new 型还没建会话 = 不可能有队列项
  const queue = await readQueue(schedule.agentId, schedule.session.sessionId).catch(() => undefined);
  return queue?.items.some((item) =>
    item.from.kind === "schedule"
    && item.from.scheduleId === schedule.id
    && (seq === undefined || item.from.seq === seq)) ?? false;
}

/**
 * 记 `dispatched` → **推进 nextRunAt 并落盘** → 投递，返回投递结局。
 *
 * 为什么推进在投递**之前**（不是 v10 伪代码的“投递后再推进”）：
 * `dispatchToSession` 不等整轮结束（`runTurn` 是后台跑的），所以这一轮可能在 `handleDue` 还没写完
 * `nextRunAt` 时就已经失败并结算。结算里的退避取 `min(现有 nextRunAt, now+backoff)`——若此时
 * `nextRunAt` 还是旧值（过去），`min` 会选中旧值，退避被下一次写盘覆盖掉。先推进再投递后，
 * 结算看到的已经是一个未来时刻，`min` 才有意义。
 *
 * 崩溃视角也更直白：`nextRunAt` 前进了 + `dispatched` 已落盘 —— 要么结算补终态，要么重启对账记
 * `failed_launch`，不会出现“同一计划时刻被投两次”。
 *
 * `nextAfter` 推进的唯一依据是 `dueAt`（不是 now、不是完成时刻）；`once` 返回 null。
 */
async function fireDue(
  schedule: Schedule,
  plannedAt: string,
  dueReason: DueReason,
  nowIso: string,
  options: { advance?: boolean } = {},
): Promise<DeliverOutcome> {
  schedule.seq += 1;
  const run: Run = {
    seq: schedule.seq,
    state: "dispatched",
    plannedAt,
    firedAt: new Date().toISOString(),
    dueReason,
  };
  await appendRun(schedule, run); // ★ 必须 await：否则崩溃时看不出“有一次没结算”
  // 手动触发一个**未到期**的调度时不推进 `nextRunAt`（“立刻跑一次”不该把明天的 9:00 推走）。
  if (options.advance !== false) schedule.nextRunAt = nextAfter(schedule.trigger, plannedAt, nowIso);
  await writeSchedule(schedule); // 总是写：seq 的递增也必须落盘（重启后不能用旧 seq）
  return await deliver(schedule, run);
}

// ── 投递（唯一实现） ────────────────────────────────────────────────────────

type DeliverOutcome = { kind: "dispatched" } | { kind: "queued" } | { kind: "failed"; reason: string };

/**
 * 让这一条有结局：要么已入队（等队列下发），要么已落 terminal。
 *
 * 两个竞态互转（v10 §4）：
 * - `queueSessionInput` 回 `session_idle` = 刚空出来 → 改直发；
 * - `dispatchToSession` 回 `session_running` = 刚被占 → 当忙处理（入队）。
 */
async function deliver(schedule: Schedule, run: Run): Promise<DeliverOutcome> {
  /*
   * Agent 已归档 / 已不存在（N4，检视 P1-2）：“Agent 被归档”是 v10 点名要暂停的一种失败，
   * 而 `session_not_found` 只盖了“会话被删”。归档的 Agent 定时若照旧投递，会话还能装载、工具还能跑——
   * 等于“删了它但它还在自己醒来”。与 `session_not_found` 同口径：failed_launch + 暂停 + 通知。
   */
  const unavailable = await agentUnavailableOf(schedule);
  if (unavailable !== undefined) {
    await terminal(schedule, run, unavailable.code, unavailable.detail);
    return { kind: "failed", reason: unavailable.code };
  }
  /*
   * 跨 project 调度的运行期兜底（architect 2026-12-16 裁决：P1 不支持，create 侧由 T5 拒；
   * 这里盖“老数据 / 手改定义”）。写守兵的 `projectId` 固定在会话所属 project，
   * 跨 project 时会按错的文档根放行/拒绝——宁可暂停也不能静默跑错根。
   */
  const crossProject = await crossProjectOf(schedule);
  if (crossProject !== undefined) {
    await terminal(schedule, run, "cross_project", crossProject);
    return { kind: "failed", reason: "cross_project" };
  }
  const resolved = await resolveSession(schedule);
  if ("error" in resolved) {
    await terminal(schedule, run, resolved.error);
    return { kind: "failed", reason: resolved.error };
  }
  const { sessionId, created } = resolved;
  const origin: ScheduledOrigin = {
    kind: "schedule",
    agentId: schedule.agentId,
    scheduleId: schedule.id,
    itemId: schedule.itemId,
    task: schedule.task,
    seq: run.seq,
    /*
     * 创建者（Task 0086）：主体归约靠它区分“房主自己排的”与“Agent 自己排的”。
     * `ScheduleCreatedBy` 还有第三种 `{kind:"schedule"}`（历史的调度重排）——那不是创建者身份，
     * **不采纳**（→ turn-actor 走缺省分支，归约到所属 Agent，fail-closed）。
     */
    ...(schedule.createdBy.kind === "user"
      ? { createdBy: { kind: "user" as const } }
      : schedule.createdBy.kind === "agent"
        ? { createdBy: { kind: "agent" as const, agentId: schedule.createdBy.agentId } }
        : {}),
  };
  const text = await wakeText(schedule, run);

  const dispatchDirect = async (): Promise<DeliverOutcome> => {
    const result = await dispatchToSession({
      agentId: schedule.agentId,
      sessionId,
      text,
      origin,
      // new 型首次唤醒：不传这个，会话没有标题（`dispatchToSession` 默认不命名）。
      ...(created ? { nameFromFirstMessage: true } : {}),
    });
    if (result.ok) return { kind: "dispatched" };
    if (result.code === "session_running") {
      const verdict = await queueSessionInput(schedule.agentId, sessionId, text, origin);
      if ("queued" in verdict) return { kind: "queued" };
      const reason = verdict.code === "error" ? verdict.message : verdict.code;
      await terminal(schedule, run, reason);
      return { kind: "failed", reason };
    }
    // backend_draining 已在 tick 开头拦掉（isFrozen）；走到这里只能是罕见竞态 → 按没跑起来算。
    await terminal(schedule, run, result.code);
    return { kind: "failed", reason: result.code };
  };

  if (sessionBusyOf(schedule.agentId, sessionId)) {
    const verdict = await queueSessionInput(schedule.agentId, sessionId, text, origin);
    if ("queued" in verdict) return { kind: "queued" };
    if (verdict.code === "session_idle") return await dispatchDirect(); // ★ 竞态：刚空出来
    const reason = verdict.code === "error" ? verdict.message : verdict.code;
    await terminal(schedule, run, reason);
    return { kind: "failed", reason };
  }
  return await dispatchDirect();
}

/**
 * Agent 不可用（归档 / 不存在）的判据（N4）。返回 `{code, detail}`；可用 → undefined。
 *
 * “不存在”也算：一个连 agent.json 都读不到的 agentId 一定跑不了（与归档同属“这个主体不在了”），
 * 但码分开写，排查时能分清“被归档”与“家目录不完整”。
 */
async function agentUnavailableOf(schedule: Schedule): Promise<{ code: string; detail: string } | undefined> {
  const agent = await readAgent(schedule.agentId).catch(() => undefined);
  if (agent === undefined) {
    return { code: "agent_not_found", detail: `Agent ${schedule.agentId} 不存在（agent.json 读不到）` };
  }
  if (agent.archivedAt !== undefined) {
    return { code: "agent_archived", detail: `Agent ${schedule.agentId} 已归档（${agent.archivedAt}）` };
  }
  return undefined;
}

/**
 * 跨 project 调度的判据（返回可读的差异描述；同 project / 判不出来 → undefined）。
 *
 * 为什么“判不出来”不拦：会话不存在时要让 `dispatchToSession` 报 `session_not_found`
 * （那个终态会暂停 + 通知），在这里拦会把原因说成“跨 project”，指向错方向。
 */
async function crossProjectOf(schedule: Schedule): Promise<string | undefined> {
  if (schedule.session.kind === "new") {
    const target = schedule.session.projectId ?? schedule.task.projectId;
    return target === schedule.task.projectId ? undefined : `会话将建在 project ${target}，调度 task 在 ${schedule.task.projectId}`;
  }
  const projectId = await projectIdOfSession(schedule.agentId, schedule.session.sessionId).catch(() => undefined);
  if (projectId === undefined || projectId === schedule.task.projectId) return undefined;
  return `会话在 project ${projectId}，调度 task 在 ${schedule.task.projectId}`;
}

/** new 型：首次唤醒建会话。**不抛**：失败返回 {error}，由 deliver 落 terminal（否则这条 run 无终态）。 */
async function resolveSession(schedule: Schedule): Promise<{ sessionId: string; created: boolean } | { error: string }> {
  if (schedule.session.kind === "pinned") return { sessionId: schedule.session.sessionId, created: false };
  try {
    const projectId = schedule.session.projectId ?? schedule.task.projectId;
    const cwd = await cwdOfProject(schedule.agentId, projectId);
    if (!cwd.ok) return { error: cwd.message };
    // createSession 会 throw；scope 让新会话的指针直接落在被调度的 Task 上（而不是 f-default）。
    const sessionId = await createSession(schedule.agentId, cwd.cwd, projectId, undefined, {
      featureId: schedule.task.featureId,
      taskId: schedule.task.taskId,
    });
    schedule.session = { kind: "pinned", sessionId };
    await writeSchedule(schedule);
    return { sessionId, created: true };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 记终态；**只有** `session_not_found` / `cross_project` / `agent_archived` / `agent_not_found` 额外 paused
 *（否则每 tick 报一次），且必须写通知（N4）。它们都是“这个实体不在了 / 不能在这里跑”，重试不会变好。
 * `backend_draining` 等罕见竞态：只记终态，**不暂停**（下一轮照常触发）。
 */
const PAUSING_CODES: ReadonlySet<string> = new Set([
  "session_not_found",
  "cross_project",
  "agent_archived",
  "agent_not_found",
]);

async function terminal(schedule: Schedule, run: Run, code: string, detail?: string): Promise<void> {
  const error = detail === undefined ? code : `${code}: ${detail}`;
  await appendRun(schedule, {
    seq: run.seq,
    plannedAt: run.plannedAt,
    firedAt: run.firedAt,
    state: "failed_launch",
    error,
    endedAt: new Date().toISOString(),
  });
  void log.warn("schedule", "deliver", "定时唤醒没有发出去", {
    details: { id: schedule.id, agentId: schedule.agentId, seq: run.seq, code },
  });
  if (PAUSING_CODES.has(code)) {
    if (!schedule.paused) {
      schedule.paused = true;
      await writeSchedule(schedule);
    }
    await appendNotice(schedule.agentId, {
      kind: "turn_error",
      text: `定时任务「${schedule.title ?? schedule.itemId}」已暂停：${error}`,
    });
  }
}

// ── 唤醒文案（v10 §4.1） ────────────────────────────────────────────────────

/**
 * 三个事实：**哪个事项（S1 + 标题）**、**第几次**、**文档在哪**。不描述任务内容。
 *
 * 首行必须是**人可读的标题**：`new` 型会话靠 `nameSessionFromFirstMessage` 按首行命名。
 */
async function wakeText(schedule: Schedule, run: Run): Promise<string> {
  const folded = foldRuns(await readRuns(schedule).catch(() => [] as Run[]));
  const fireNo = fireCountOf(folded) + 1;
  const previous = [...folded].reverse().find((row) => row.seq < run.seq);
  const creator = schedule.createdBy.kind === "user"
    ? "用户"
    : schedule.createdBy.kind === "agent"
      ? schedule.createdBy.agentId
      : `定时任务 ${schedule.createdBy.scheduleId}`;
  const meta = [
    `第 ${fireNo} 次`,
    ...(previous !== undefined ? [`上次 ${previous.state}`] : []),
    `下发 ${formatLocal(run.firedAt)}（${creator}）`,
  ].join(" · ");
  const doc = await scheduleDocPathOf(schedule);
  return `[${schedule.itemId}] ${schedule.title ?? schedule.itemId}\n${meta}\n按 task 下的 schedules.md 的 ${schedule.itemId} 执行：${doc}`;
}

/** Task 文档根（穿透工作区）下的 `schedules.md`；找不到就如实写"未找到"，不编路径。 */
async function scheduleDocPathOf(schedule: Schedule): Promise<string> {
  const dir = await resolveTaskDocDir(
    { agentId: schedule.agentId, projectId: schedule.task.projectId },
    schedule.task.taskId,
    schedule.task.featureId,
  ).catch(() => undefined);
  return dir === undefined
    ? `（未找到 Task ${schedule.task.taskId} 的文档目录）`
    : join(dir, "schedules.md");
}

/** 本地 `YYYY-MM-DD HH:mm`（与队列气泡的 `formatQueueTime` 同一风格；解析不出就原样给 ISO）。 */
function formatLocal(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// ── 兜底（N1 / N4） ─────────────────────────────────────────────────────────

/**
 * 扫盘找"队列里有待发项且没人发"的会话：只处理**队首是定时项**的那些（不跳队，N9）。
 *
 * `resumeQueue` 返回**对象**（`{ok,sent}`），不是布尔值——判 `r.ok`。
 * `session_not_found` → 撤项 + 暂停 + 通知；`session_running` → 竞态，下个 tick 再看。
 */
async function sweepQueueBackstop(): Promise<void> {
  // 冻结（重启中）：不记账不推进（N11）。tick 开头判过一次，但扫盘前可能刚开始冻结。
  if (isFrozen()) return;
  const owners = await listQueueOwners().catch(() => []);
  for (const { agentId, sessionId } of owners) {
    try {
      if (sessionBusyOf(agentId, sessionId)) continue;
      const queue = await readQueue(agentId, sessionId).catch(() => undefined);
      const head = queue?.items[0];
      if (head === undefined || head.from.kind !== "schedule") continue;
      const result = await resumeQueue(agentId, sessionId);
      /*
       * `resumeQueue` 的真实返回形状（检视 P1-3）：只有 `{ok:false, code:"session_running"}` 与 `{ok:true, sent}`
       * —— **不会**返回 `!ok` 的 `session_not_found`。下发失败（会话装载不到 / 占位失败）的信号是
       * `sent === false`：`dispatchPendingAfterTurn` 返回 0，队列项已被 `dispatchWithFallback` 放回队首。
       * 旧写法判 `!result.ok` 是**死代码**：孤儿队列每 60s 重试一次，同一 seq 的 failed_launch 无止境累积、
       * 通知中心每 tick 多一条、调度永不暂停。
       */
      if (!result.ok) continue;   // 只有 session_running（竞态）→ 下个 tick 再看
      if (result.sent) continue;  // 真的发出去了
      // sent === false：这一条没发出去。先排除“下发瞬间被占”的竞态，再确认队首仍是它（不撤别人的项）。
      if (sessionBusyOf(agentId, sessionId)) continue;
      /*
       * ★ 冻结闸（Wave 2 P2-②）：`sent===false` 也可能是“下发时后端已开始重启”（reserveTurn 被冻结闸拒）。
       * 那不是会话不可用——撤项 + 暂停会把一次正常重启误诊成孤儿队列（违 N11）。
       */
      if (isFrozen()) continue;
      const current = (await readQueue(agentId, sessionId).catch(() => undefined))?.items[0];
      if (current === undefined || current.id !== head.id) continue;
      // 会话真的不可用：撤项（removeQueued 自己会记 cancelled）+ 暂停 + 一条用户可见通知。
      await removeQueued(agentId, sessionId, head.id).catch(() => undefined);
      await pauseScheduleOf(head.from, "launch_failed");
      await appendNotice(agentId, {
        kind: "turn_error",
        sessionId,
        text: `定时唤醒发不出去（会话不可用）：${head.text.slice(0, 60)}`,
      });
    } catch (error) {
      void log.warn("schedule", "backstop", "兜底下发失败，跳过这个会话", {
        details: { agentId, sessionId, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }
}

/**
 * 暂停并写一条用户可见通知（N4）。队列下发器在“已入队又赶上 Agent 归档”时用它
 * —— 与 `terminal` 的暂停同口径，但对象是“还没起轮的那条”。
 */
async function pauseFor(origin: ScheduledOrigin, code: string): Promise<void> {
  const schedule = await readSchedule(origin.agentId, origin.scheduleId).catch(() => undefined);
  if (schedule === undefined) return;
  if (!schedule.paused) {
    schedule.paused = true;
    await writeSchedule(schedule);
  }
  await appendNotice(schedule.agentId, {
    kind: "turn_error",
    text: `定时任务「${schedule.title ?? schedule.itemId}」已暂停：${code}`,
  });
}

async function pauseScheduleOf(origin: ScheduledOrigin, reason: string): Promise<void> {
  const schedule = await readSchedule(origin.agentId, origin.scheduleId).catch(() => undefined);
  if (schedule === undefined || schedule.paused) return;
  schedule.paused = true;
  await writeSchedule(schedule);
  void log.warn("schedule", "pause", "定时任务已暂停（唤醒发不出去）", {
    details: { id: schedule.id, agentId: schedule.agentId, reason },
  });
}

// ── 结算（注入到 schedule-settle 的四个终态写者） ──────────────────────────

/**
 * 一轮跑完：done→completed / aborted→aborted / error→failed。
 *
 * 入参 `seq` 精确对位（N10：手动 run 与排队项并存时不串位）。
 * 终态行**保留** dispatched 行的 `plannedAt`/`firedAt`（fold 会覆盖同一 seq 的行），
 * 结束时刻记在 `endedAt`——不这样做，"下发时间"会在结算后变成"结算时间"。
 */
async function settleTurn(origin: ScheduledOrigin, ending: ScheduledTurnEnding, turnId?: string): Promise<void> {
  const schedule = await readSchedule(origin.agentId, origin.scheduleId);
  if (schedule === undefined) {
    void log.warn("schedule", "settle", "定义不存在，只告警不建文件", {
      details: { agentId: origin.agentId, id: origin.scheduleId, seq: origin.seq },
    });
    return;
  }
  const state: RunState = ending === "aborted" ? "aborted" : ending === "error" ? "failed" : "completed";
  const base = await baseOfSeq(schedule, origin.seq);
  await appendRun(schedule, {
    seq: origin.seq,
    plannedAt: base.plannedAt,
    firedAt: base.firedAt,
    state,
    endedAt: new Date().toISOString(),
    ...(turnId !== undefined ? { turnId } : {}),
  });
  if (state !== "failed") return; // aborted 不计失败、不触发退避

  const fails = consecutiveFailuresOf(foldRuns(await readRuns(schedule)));
  if (fails >= PAUSE_AFTER_FAILS) {
    if (!schedule.paused) {
      schedule.paused = true;
      await writeSchedule(schedule);
      await appendNotice(schedule.agentId, {
        kind: "turn_error",
        text: `定时任务「${schedule.title ?? schedule.itemId}」连续失败 ${fails} 次，已暂停`,
      });
    }
    return;
  }
  // 退避：nextRunAt = min(现有, now + backoff)；once 的 nextRunAt 已是 null（跑完即结束）则跳过。
  if (schedule.nextRunAt !== null) {
    const backoffAt = isoOf(Date.now() + backoffMinutes(fails) * 60_000);
    if (Date.parse(backoffAt) < Date.parse(schedule.nextRunAt)) {
      schedule.nextRunAt = backoffAt;
      await writeSchedule(schedule);
    }
  }
}

/** 这一轮没起来（队列下发失败 / runTurn 回报 not_found·busy / 兜底撤项时的竞态失败）。 */
async function launchFailed(origin: ScheduledOrigin, reason: string): Promise<void> {
  const schedule = await readSchedule(origin.agentId, origin.scheduleId);
  if (schedule === undefined) {
    void log.warn("schedule", "settle", "定义不存在（launchFailed 只告警）", {
      details: { agentId: origin.agentId, id: origin.scheduleId, seq: origin.seq },
    });
    return;
  }
  const folded = foldRuns(await readRuns(schedule));
  const existing = folded.find((row) => row.seq === origin.seq);
  // 已有别的终态（completed/failed/aborted/cancelled…）→ 不覆盖：迟到的失败不推翻已发生的事实。
  if (existing !== undefined && existing.state !== "dispatched" && existing.state !== "failed_launch") return;
  const now = new Date().toISOString();
  await appendRun(schedule, {
    seq: origin.seq,
    plannedAt: existing?.plannedAt ?? now,
    firedAt: existing?.firedAt ?? now,
    state: "failed_launch",
    error: reason,
    endedAt: now,
  });
}

/** 排队中的定时项被撤销：记 cancelled（`removeQueued` 的单点，用户删 / delete / update 改 session 都走它）。 */
async function cancelled(origin: ScheduledOrigin, reason: string): Promise<void> {
  const schedule = await readSchedule(origin.agentId, origin.scheduleId);
  if (schedule === undefined) return;
  const folded = foldRuns(await readRuns(schedule));
  const existing = folded.find((row) => row.seq === origin.seq);
  /*
   * 幂等：T5 的 delete/update 也会按 seq 补记；先到者落盘，后到者跳过。
   * `failed_launch` 允许被覆盖：撤项发生在一次失败的下发之后（`dispatchWithFallback` 先记了 failed_launch），
   * “取消”是更晚、更终局的结局——否则 folded 会永远停在 failed_launch（检视 P1-3 的孤儿队列场景）。
   */
  if (existing !== undefined && existing.state !== "dispatched" && existing.state !== "failed_launch") return;
  const now = new Date().toISOString();
  await appendRun(schedule, {
    seq: origin.seq,
    plannedAt: existing?.plannedAt ?? now,
    firedAt: existing?.firedAt ?? now,
    state: "cancelled",
    error: reason,
    endedAt: now,
  });
}

/** 同一 seq 的既有行（缺了就回落 now，不编别的）。 */
async function baseOfSeq(schedule: Schedule, seq: number): Promise<{ plannedAt: string; firedAt: string }> {
  const rows = await readRuns(schedule).catch(() => [] as Run[]);
  const existing = foldRuns(rows).find((row) => row.seq === seq);
  const now = new Date().toISOString();
  return existing !== undefined
    ? { plannedAt: existing.plannedAt, firedAt: existing.firedAt }
    : { plannedAt: now, firedAt: now };
}

// ── 手动触发（T5 的 `lifeos_schedule_run` 经 schedule-fire 进这里） ────────

/**
 * 立刻跑一次。**复用 tick 的到期路径**：
 * - 若此刻正好到期：先把前面错过的点按 latest 记 missed（与 tick 同口径），再照常 `fireScheduledRun`
 *   并把 `nextRunAt` 推进到下一个时刻（这一条已经"消费"了那个计划时刻）；
 * - 若没到期（nextRunAt 在未来）：只多发一条（`plannedAt = now`），**不推进** `nextRunAt`——
 *   "立刻跑一次"不该把明天的 9:00 推走。
 *
 * `coalesced` 不判：手动是**显式**意图，即使队列里已有本调度的一条，也照发（用户就是要现在跑）。
 * 与 tick 共用 `ticking` 闸：并发触发串行处理，不会两条投递同时判同一个调度。
 */
async function fireNow(input: ManualScheduleFireInput): Promise<ManualFireResult> {
  return await withTickGate(async (): Promise<ManualFireResult> => {
    /*
     * ★ 闸内重读（Wave 2 P2-①）：等闸期间工具可能 update 过这个调度（对象会被整体替换）——
     * 闸外读到的旧对象会让这次手动执行把旧字段写回。
     */
    const resolved = await resolveManualInput(input);
    if ("error" in resolved) return resolved.error;
    const schedule = resolved.schedule;
    if (isFrozen()) {
      return { ok: false, code: "backend_draining", message: "后端正在重启，稍后再试" };
    }
    const now = Date.now();
    const nowIso = isoOf(now);
    const nextRunAt = schedule.nextRunAt;
    const due = nextRunAt !== null && Date.parse(nextRunAt) <= now;
    const dueAt = due && nextRunAt !== null
      ? lastPlannedAtOrBefore(schedule.trigger, nextRunAt, nowIso) ?? nextRunAt
      : nowIso;

    try {
      if (due && nextRunAt !== null) {
        const plannedN = Math.max(1, countPlanned(schedule.trigger, nextRunAt, dueAt));
        const missedBefore = Math.max(0, plannedN - 1);
        if (missedBefore > 0) {
          await appendRun(schedule, {
            seq: schedule.seq + 1,
            seqTo: schedule.seq + missedBefore,
            count: missedBefore,
            state: "missed",
            plannedAt: nextRunAt,
            firedAt: nowIso,
          });
          schedule.seq += missedBefore;
        }
      }
      const seq = schedule.seq + 1;
      const outcome = await fireDue(schedule, dueAt, "manual", nowIso, { advance: due });
      if (outcome.kind === "failed") {
        return { ok: false, code: "delivery_failed", message: `定时唤醒没发出去（${outcome.reason}）` };
      }
      // 契约（T5 的 schedule-fire）：成功只回 seq（工具回执要它）；投递方式（已起跑/已入队）不再外泄。
      return { ok: true, seq };
    } catch (error) {
      return { ok: false, code: "internal_error", message: error instanceof Error ? error.message : String(error) };
    }
  });
}

async function resolveManualInput(input: ManualScheduleFireInput): Promise<{ schedule: Schedule } | { error: ManualFireResult }> {
  // 契约（T5）：入参是 `{agentId, scheduleId}`——id 本身不含 agentId，不能让 runner 猜人。
  const fresh = await readSchedule(input.agentId, input.scheduleId);
  if (fresh === undefined) {
    return {
      error: {
        ok: false,
        code: "schedule_not_found",
        message: `没有 id 为 ${input.scheduleId} 的定时任务（${input.agentId}）——先 list 确认它还在`,
      },
    };
  }
  return { schedule: fresh };
}

// ── 启动 ────────────────────────────────────────────────────────────────────

/**
 * 启动执行器：注册手动触发入口 → 读上次 `lastTickAt` → 立刻跑一轮（首轮含对账）→ 自排 60s。
 *
 * `LIFEOS_SCHEDULE_RUNNER=off` 时不启动（测试进程不该去 tick 真家目录）。幂等。
 */
export function startScheduleRunner(): void {
  if (process.env.LIFEOS_SCHEDULE_RUNNER === "off") {
    void log.info("schedule", "start", "定时执行器未启动（LIFEOS_SCHEDULE_RUNNER=off）");
    return;
  }
  if (started) return;
  started = true;
  registerManualScheduleFire(fireNow);
  void (async () => {
    const persisted = await readRunnerLastTick().catch(() => undefined);
    if (persisted !== undefined) lastTickAt = persisted;
    await ensureSchedulesDir().catch((error: unknown) => {
      void log.warn("schedule", "start", "定时运行目录说明文件写入失败（不影响执行）", {
        details: { message: error instanceof Error ? error.message : String(error) },
      });
    });
    await tick();
  })();
}

// 终态写者的注入（模块加载即生效：settle 只写已有调度的运行记录，不依赖 runner 是否启动）。
setScheduleSettleHooks({ settleTurn, launchFailed, cancelled, pause: pauseFor });

/** 仅测试用：手动触发的实现本体（不经过 `schedule-fire` 的注册/未注册分支）。 */
export const fireNowForTest = fireNow;
