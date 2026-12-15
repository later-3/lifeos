// 定时模块的**数据层 + 计算层**（T2）。设计依据：`docs/14-定时模块设计-v10.md` §2 / §3 / §6。
//
// ## 为什么单独成模块
// 它不 import `agent-host` / `session-dispatch` / `agent-tools` —— tick（T3）与 8 个工具（T4）
// 都消费它，而它可以完全独立单测：不起服务、不碰模型、不建完整家目录（`test/schedules.test.mjs`）。
//
// ## 三件事
// 1. **定义**：`state/schedules/<agentId>/<id>.json`。**进程内 Map 是唯一写入口**：
//    启动读一次盘，之后内存为权威；create/update/delete 与 tick 都改同一个 Map 再落盘，
//    否则新建的调度要重启才生效。key 必须带 `agentId`（两个 Agent 可能有同名 id）。
// 2. **运行记录**：`state/schedules/<agentId>/runs/<id>/YYYY-MM.jsonl`，逐行只追加，不重写已有行。
// 3. **时间计算**：`nextAfter` / `lastPlannedAtOrBefore` / `countPlanned`（`Intl`，不引依赖）。
//
// ## 三条容易在半年后被改错的纪律（测试里都锁住）
// - `every` 从 **`anchorAt`** 推进，不从"现在/完成时刻"推进：后者每次 tick/结算的延迟都会累积
//   （实测：10 次后偏差可达 6600 分钟）。测试用"计划 + 7 分钟"推进，改成 now+间隔会立刻红。
// - `nextAfter` 返回**严格 > now**；`lastPlannedAtOrBefore` 返回 **≤ now 的最大者**。两者不是同一个函数，
//   混用会让 catchUp 少补/多补一个计划时刻。
// - 时间字段落盘一律 `toISOString()`，**比较一律 `Date.parse`**（`+08:00` 与 `Z` 做字符串比较会得出相反结论）。
//
// ## DST 语义（docs/09 §R2 已实测三组用例）
// 墙上时刻 → UTC 的解有 0 / 1 / 2 个。春拨缺失 = 0 解 → 跳过到下一个有效日；
// 秋回重复 = 2 解 → **只第一次触发**（`docs/02-架构.md:246`），即同一本地日期只产出一个计划时刻。
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "./atomic-file.ts";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";
import { isSafeSegment } from "./safe-segment.ts";

export type Weekday = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";

export type ScheduleTask = { projectId: string; featureId: string; taskId: string };

export type ScheduleTrigger =
  | { kind: "once"; at: string }
  | { kind: "every"; everyMs: number; anchorAt: string }
  | { kind: "calendar"; every: "day" | "week"; on?: Weekday[]; at: string; timezone: string };

export type ScheduleSession =
  | { kind: "pinned"; sessionId: string }
  | { kind: "new"; projectId?: string };

export type ScheduleCreatedBy =
  | { kind: "user" }
  | { kind: "agent"; agentId: string; sessionId: string }
  | { kind: "schedule"; scheduleId: string; seq: number };

/** 一个调度定义（落盘形状；**不要自己加字段**，§2 是唯一来源）。 */
export type Schedule = {
  schemaVersion: 1;
  /** `<projectId>--<featureId>--<taskId>--<itemId>`。Task ID 只在 {agent, project, feature} 内唯一，
   *  短格式 `0007--S1` 会让两个 feature 的 0007 覆盖同一个文件。 */
  id: string;
  /** appendRun / writeSchedule / settle 都靠它定位目录。 */
  agentId: string;
  task: ScheduleTask;
  /** Task 的 schedules.md 里的编号（S1/S2…）。 */
  itemId: string;
  /** 从 `## S1 <标题>` 抓下来（唤醒文案首行与 new 会话名用）。 */
  title?: string;
  session: ScheduleSession;
  trigger: ScheduleTrigger;
  catchUp: "none" | "latest";
  paused: boolean;
  /** 计划时刻序号，单调递增（missed / coalesced 也占号）。 */
  seq: number;
  /** 一律 `toISOString()`；比较用 `Date.parse`。 */
  nextRunAt: string | null;
  createdBy: ScheduleCreatedBy;
  createdAt: string;
  updatedAt: string;
};

export const RUN_STATES = [
  "dispatched",
  "completed",
  "failed",
  "aborted",
  "failed_launch",
  "missed",
  "coalesced",
  "cancelled",
  "config_changed",
] as const;

export type RunState = (typeof RUN_STATES)[number];

/** 计"跑过几次"的终态集合：cancelled / config_changed / coalesced / missed 不算一次真跑。 */
const FIRE_TERMINAL: ReadonlySet<RunState> = new Set(["completed", "failed", "aborted", "failed_launch"]);

export type DueReason = "timer" | "startup" | "manual";

/** 一行运行记录（JSONL 的一行）。**每行都有 firedAt**，包括 missed 聚合行。 */
export type Run = {
  /** 起始序号（missed 聚合行 = 第一个错过的号）。 */
  seq: number;
  /** 仅 missed 聚合行：最后一个错过的号。 */
  seqTo?: number;
  plannedAt: string;
  firedAt: string;
  state: RunState;
  dueReason?: DueReason;
  turnId?: string;
  endedAt?: string;
  error?: string;
  /** 仅 missed：错过的次数。 */
  count?: number;
  /** 仅 config_changed（改前 / 改后的 trigger 等）。 */
  before?: unknown;
  after?: unknown;
};

const STATE_NOTE = `# state/schedules/

定时模块的运行数据（设计见 \`projects/lifeos/features/f-97foptuixy5f/docs/14-定时模块设计-v10.md\`）。

- 定义：\`schedules/<agentId>/<id>.json\`，一个调度一个文件；
- 运行记录：\`schedules/<agentId>/runs/<id>/YYYY-MM.jsonl\`，逐行追加、按月分文件；
- **进程内 Map 是唯一写入口**：启动读一次盘，之后内存为权威（写定义 = 改 Map + 原子落盘）；
- 时间字段一律 \`toISOString()\`，比较一律 \`Date.parse\`；
- 运行数据，不进版本控制，不手工编辑（程序写）。
`;

/** 日历反解的扫描天数上限：**只是搜索边界，不是产品限制**。
 *  合法的 day/week 触发条件在 8 天内必有一解（周触发最多等 7 天），40 是给 DST/坏数据留的余量。 */
const CALENDAR_SCAN_DAYS = 40;

// ── 路径与键 ────────────────────────────────────────────────────────────────

export function scheduleKeyOf(agentId: string, id: string): string {
  return `${agentId}\0${id}`;
}

/** 长命名空间 id。任何一个片段不能用作路径时返回 undefined（**不猜、不压缩**）。 */
export function scheduleIdOf(task: ScheduleTask, itemId: string): string | undefined {
  if (!isSafeSegment(task.projectId) || !isSafeSegment(task.featureId) || !isSafeSegment(task.taskId)) return undefined;
  if (!isSafeSegment(itemId)) return undefined;
  return `${task.projectId}--${task.featureId}--${task.taskId}--${itemId}`;
}

function schedulesRoot(): string {
  return join(resolveHome(), "state", "schedules");
}

function schedulePathOf(agentId: string, id: string): string | undefined {
  if (!isSafeSegment(agentId) || !isSafeSegment(id)) return undefined;
  return join(schedulesRoot(), agentId, `${id}.json`);
}

function runsDirOf(schedule: Schedule): string | undefined {
  if (!isSafeSegment(schedule.agentId) || !isSafeSegment(schedule.id)) return undefined;
  return join(schedulesRoot(), schedule.agentId, "runs", schedule.id);
}

function runsFileOf(schedule: Schedule, month: string): string | undefined {
  const dir = runsDirOf(schedule);
  if (dir === undefined || !/^\d{4}-\d{2}$/.test(month)) return undefined;
  return join(dir, `${month}.jsonl`);
}

/** 行归属的月份 = `plannedAt` 的月份（`YYYY-MM`）。
 *  为什么按 plannedAt 而不是 firedAt：**结算行（completed/failed）与它的 dispatched 行必须落在同一个文件**，
 *  否则「最近 2 个月」的默认读法会把一条 seq 的两半分开，fold 就取不到最后一行。 */
function monthOfIso(iso: string): string {
  return iso.slice(0, 7);
}

// ── 进程内 Map：唯一写入口 ──────────────────────────────────────────────────

const schedules = new Map<string, Schedule>();
/** 这份内存是从哪个家目录读出来的：`LIFEOS_HOME` 变了（测试/多 home）就重新读。 */
let loadedFrom: string | undefined;
let loading: Promise<Schedule[]> | undefined;

/** 启动读一次盘（也供测试重建缓存）。之后内存为权威：写定义请走 `writeSchedule`。 */
export async function loadSchedules(): Promise<Schedule[]> {
  const root = schedulesRoot();
  const loaded = new Map<string, Schedule>();
  const agentDirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const agentDir of agentDirs) {
    if (!agentDir.isDirectory() || !isSafeSegment(agentDir.name)) continue;
    const dir = join(root, agentDir.name);
    const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const id = file.name.slice(0, -".json".length);
      if (!isSafeSegment(id)) continue;
      const raw = await readFile(join(dir, file.name), "utf8").catch(() => undefined);
      if (raw === undefined) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        void log.warn("schedules", "loadSchedules", "定义文件不是完整 JSON，已跳过", {
          agentId: agentDir.name,
          details: { file: file.name },
        });
        continue;
      }
      const coerced = coerceSchedule(parsed);
      if (!coerced.ok || coerced.schedule.id !== id || coerced.schedule.agentId !== agentDir.name) {
        // 坏文件跳过不整体失败；但**不静默**（backend 2.9）——说清哪个文件、为什么。
        void log.warn("schedules", "loadSchedules", "定义文件无法解析或与文件名不符，已跳过", {
          agentId: agentDir.name,
          details: { file: file.name, reason: coerced.ok ? "id/agentId 与目录不符" : coerced.reason },
        });
        continue;
      }
      loaded.set(scheduleKeyOf(coerced.schedule.agentId, coerced.schedule.id), coerced.schedule);
    }
  }
  schedules.clear();
  for (const [key, value] of loaded) schedules.set(key, value);
  loadedFrom = root;
  return [...schedules.values()];
}

async function ensureLoaded(): Promise<void> {
  if (loadedFrom === schedulesRoot()) return;
  if (loading !== undefined) {
    await loading;
    return;
  }
  loading = loadSchedules();
  try {
    await loading;
  } finally {
    loading = undefined;
  }
}

/** 同步取缓存里的那一条（settle / 工具在 Map 已加载时用）。 */
export function cachedSchedule(agentId: string, id: string): Schedule | undefined {
  return schedules.get(scheduleKeyOf(agentId, id));
}

/** 列出内存里的定义（**返回的是 Map 里同一个对象**：tick 就地推进 seq/nextRunAt 后 saveSchedule）。 */
export async function listSchedules(agentId?: string): Promise<Schedule[]> {
  await ensureLoaded();
  const rows = [...schedules.values()].filter((schedule) => agentId === undefined || schedule.agentId === agentId);
  return rows.sort((a, b) => (a.agentId === b.agentId ? a.id.localeCompare(b.id) : a.agentId.localeCompare(b.agentId)));
}

export async function readSchedule(agentId: string, id: string): Promise<Schedule | undefined> {
  await ensureLoaded();
  return schedules.get(scheduleKeyOf(agentId, id));
}

/** 写定义：校验 → 时间归一（就地）→ 更新 Map → 原子落盘。Map 与磁盘永远同一份事实。 */
export async function writeSchedule(schedule: Schedule): Promise<void> {
  const coerced = coerceSchedule(schedule);
  if (!coerced.ok) throw new Error(`invalid_request: ${coerced.reason}`);
  const canonical = coerced.schedule;
  // 就地归一：调用方手里的对象与 Map 里的保持同一份值（时间字段会被改写成 ISO）。
  Object.assign(schedule, canonical);
  const path = schedulePathOf(canonical.agentId, canonical.id);
  if (path === undefined) throw new Error("invalid_request: agentId/id 不能用作路径片段");
  await serial(scheduleKeyOf(canonical.agentId, canonical.id), async () => {
    await ensureLoaded();
    schedules.set(scheduleKeyOf(canonical.agentId, canonical.id), schedule);
    await ensureRuntimeNote();
    await writeTextAtomic(path, JSON.stringify(schedule, null, 2) + "\n");
  });
}

/** 删定义（runs 保留：历史不能被删定义抹掉）。返回是否真的删掉了内存里的那一条。 */
export async function removeSchedule(agentId: string, id: string): Promise<boolean> {
  const key = scheduleKeyOf(agentId, id);
  return await serial(key, async () => {
    await ensureLoaded();
    const existed = schedules.delete(key);
    const path = schedulePathOf(agentId, id);
    if (path !== undefined) await rm(path, { force: true });
    return existed;
  });
}

async function ensureRuntimeNote(): Promise<void> {
  await mkdir(schedulesRoot(), { recursive: true, mode: 0o700 });
  // 目录说明由创建者写一次（backend 2.13；已存在不覆盖）
  await writeFile(join(schedulesRoot(), "AGENTS.md"), STATE_NOTE, { flag: "wx", mode: 0o600 }).catch(() => undefined);
}

/** 确保运行根目录与说明文件存在（runner 写 `.runner.json` 前调；与 `appendRun` / `writeSchedule` 同一份说明）。 */
export async function ensureSchedulesDir(): Promise<void> {
  await ensureRuntimeNote();
}

/** 同一个 key 上的写操作串行化：并发 append 不互相覆盖、并发写定义不撕裂。 */
const locks = new Map<string, Promise<unknown>>();

async function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(work, work);
  locks.set(key, next.catch(() => undefined));
  return await next;
}

// ── 运行记录：逐行追加、按月分文件、跨月读回 ───────────────────────────────

/** 追加一行运行记录（不重写已有行）。**调用方必须先记 dispatched 再投递**（T3 的纪律，不是这里的）。 */
export async function appendRun(schedule: Schedule, run: Run): Promise<void> {
  const row = coerceRun(run);
  if (row === undefined) throw new Error("invalid_request: Run 形状不合法（seq≥1 / plannedAt / firedAt / state 九个值之一）");
  const path = runsFileOf(schedule, monthOfIso(row.plannedAt));
  if (path === undefined) throw new Error("invalid_request: agentId/id 不能用作路径片段");
  await serial(scheduleKeyOf(schedule.agentId, schedule.id), async () => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await ensureRuntimeNote();
    await appendFile(path, JSON.stringify(row) + "\n", { encoding: "utf8", flag: "a", mode: 0o600 });
  });
}

/**
 * 读运行记录。
 * - 默认：磁盘上**最近 2 个月份文件**（按文件名 `YYYY-MM` 取最后两个）——不依赖墙上时钟，
 *   "当前月没有记录"时仍能读到上次跑过什么；
 * - `month`：只读那个月；`limit`：取最近 N 行（按追加顺序）。
 * - 返回**追加顺序**（月份升序、行序），不排序、不折叠：排序与折叠是 `foldRuns` 的事。
 * - 坏行逐行跳过（截断 JSON / 缺 firedAt），不整体失败。
 */
export async function readRuns(schedule: Schedule, options: { month?: string; limit?: number } = {}): Promise<Run[]> {
  const dir = runsDirOf(schedule);
  if (dir === undefined) return [];
  if (options.month !== undefined && !/^\d{4}-\d{2}$/.test(options.month)) {
    throw new Error("invalid_request: month 的形状是 YYYY-MM");
  }
  let months: string[];
  if (options.month !== undefined) {
    months = [options.month];
  } else {
    const files = await readdir(dir).catch(() => [] as string[]);
    months = files
      .filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name))
      .map((name) => name.slice(0, 7))
      .sort()
      .slice(-2);
  }
  const rows: Run[] = [];
  for (const month of months.sort()) {
    const raw = await readFile(join(dir, `${month}.jsonl`), "utf8").catch(() => undefined);
    if (raw === undefined) continue;
    let skipped = 0;
    for (const line of raw.split("\n")) {
      if (line.trim() === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        skipped += 1;
        continue;
      }
      const row = coerceRun(parsed);
      if (row === undefined) {
        skipped += 1;
        continue;
      }
      rows.push(row);
    }
    if (skipped > 0) {
      void log.warn("schedules", "readRuns", "运行记录有坏行，已逐行跳过", {
        agentId: schedule.agentId,
        details: { id: schedule.id, month, skipped },
      });
    }
  }
  if (options.limit === undefined) return rows;
  if (!Number.isInteger(options.limit) || options.limit < 0) throw new Error("invalid_request: limit 必须是非负整数");
  return options.limit === 0 ? [] : rows.slice(-options.limit);
}

/** 同 seq 取**最后一行**（settle 补的终态行在 dispatched 之后），按 seq 升序返回。 */
export function foldRuns(runs: readonly Run[]): Run[] {
  const bySeq = new Map<number, Run>();
  for (const run of runs) bySeq.set(run.seq, run);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** 跑过几次 = 终态 ∈ {completed, failed, aborted, failed_launch} 的 **distinct seq** 数。
 *  coalesced / missed / cancelled / config_changed / dispatched 都不算。 */
export function fireCountOf(folded: readonly Run[]): number {
  return new Set(folded.filter((run) => FIRE_TERMINAL.has(run.state)).map((run) => run.seq)).size;
}

/** 从最新终态往前数**连续 failed**（「第 N 次」与退避都用它）。
 *  规则（架构 2026-12-16 确认）：
 *  - `failed` → 计数 +1；
 *  - `completed` / `aborted` → **中断**（这两者是“跑完了”，重置连续失败是合理的）；
 *  - `failed_launch` / `missed` / `coalesced` / `cancelled` / `config_changed` / `dispatched` → **跳过**，
 *    既不 +1 也不重置。为什么 failed_launch 必须跳过（不能当“跑完了”）：它是“没跑起来”，
 *    若它重置退避，一个**每次启动都崩**的任务永远不会被暂停——越坏越不触发保护，正好反了。
 *  入参用 `foldRuns` 的结果；这里再按 seq 排一次序，防止调用方传原始行。 */
export function consecutiveFailuresOf(folded: readonly Run[]): number {
  const rows = [...folded].sort((a, b) => a.seq - b.seq);
  let fails = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const run = rows[index];
    if (run === undefined) continue;
    if (run.state === "completed" || run.state === "aborted") break;
    if (run.state === "failed") fails += 1;
  }
  return fails;
}

/** 失败退避：fails=1→2, 2→4, 3→8, 4→16, 5→32, 6→60, 7→60（分钟）。
 *  借 nanoclaw `recurrence.ts:36` 的曲线；对象不同（它是监控脚本失败），上线后按数据校正。 */
export function backoffMinutes(fails: number): number {
  if (!Number.isFinite(fails) || fails <= 0) return 0;
  return Math.min(2 * 2 ** (fails - 1), 60);
}

// ── 时间计算（Intl，不引依赖） ──────────────────────────────────────────────

type LocalDate = { year: number; month: number; day: number };
type WallReading = LocalDate & { hour: number; minute: number };

const WEEKDAYS: readonly Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** 每个时区一个 formatter（构造很贵，反解一次要扫上千个时刻）。非法时区缓存成 undefined。 */
const formatters = new Map<string, Intl.DateTimeFormat | undefined>();

function formatterOf(timeZone: string): Intl.DateTimeFormat | undefined {
  if (formatters.has(timeZone)) return formatters.get(timeZone);
  let formatter: Intl.DateTimeFormat | undefined;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23", // 避免某些 ICU 在午夜给出 "24:00"
    });
  } catch {
    formatter = undefined; // 非法时区：调用方拿 null（不猜默认时区）
  }
  formatters.set(timeZone, formatter);
  return formatter;
}

/** 某一 UTC 时刻在该时区的墙上读数。 */
function readingAt(ms: number, timeZone: string): WallReading | undefined {
  const formatter = formatterOf(timeZone);
  if (formatter === undefined) return undefined;
  let year: number | undefined;
  let month: number | undefined;
  let day: number | undefined;
  let hour: number | undefined;
  let minute: number | undefined;
  for (const part of formatter.formatToParts(ms)) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
  }
  if (year === undefined || month === undefined || day === undefined || hour === undefined || minute === undefined) return undefined;
  return { year, month, day, hour, minute };
}

function localDateOf(ms: number, timeZone: string): LocalDate | undefined {
  const reading = readingAt(ms, timeZone);
  return reading === undefined ? undefined : { year: reading.year, month: reading.month, day: reading.day };
}

function dayNumberOf(date: LocalDate): number {
  return Math.floor(Date.UTC(date.year, date.month - 1, date.day) / 86_400_000);
}

function dateFromDayNumber(day: number): LocalDate {
  const shifted = new Date(day * 86_400_000);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function addDays(date: LocalDate, days: number): LocalDate {
  return dateFromDayNumber(dayNumberOf(date) + days);
}

function weekdayOf(date: LocalDate): Weekday | undefined {
  return WEEKDAYS[new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()];
}

/** "HH:mm" → { hour, minute }；其它形状（"9:00"、缺零、越界）一律不认。 */
function parseAt(value: unknown): { hour: number; minute: number } | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (match === null) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return { hour, minute };
}

/**
 * 墙上时刻 → 该本地日期上**所有**满足"墙上读数相等"的 UTC 时刻（0 / 1 / 2 个解）。
 *
 * 算法（docs/09 §R2 实测过）：把目标墙上读数当成 UTC 得到近似值（真实解在 ±14h 内），
 * 在 ±26h 内**按小时粗扫**找到本地小时相等的窗口，再在窗口内**逐分钟精扫**。
 * 一次反解最坏 ~53 + 2×60 次 `formatToParts`，只在 create / 推进时算一次，不进 tick 热路径。
 */
function wallInstantsOfDate(timeZone: string, date: LocalDate, hour: number, minute: number): number[] {
  if (formatterOf(timeZone) === undefined) return [];
  const approx = Date.UTC(date.year, date.month - 1, date.day, hour, 0);
  if (!Number.isFinite(approx)) return [];
  const found = new Set<number>();
  for (let hourOffset = -26; hourOffset <= 26; hourOffset += 1) {
    const probe = approx + hourOffset * 3_600_000;
    const coarse = readingAt(probe, timeZone);
    if (coarse === undefined) continue;
    if (coarse.year !== date.year || coarse.month !== date.month || coarse.day !== date.day || coarse.hour !== hour) continue;
    // 窗口从一个 UTC 整点开始，分钟精扫覆盖本地分钟的全部 60 种取值（含 +05:30 这类半小时时区）；
    // 不 break：30 分钟制 DST（Lord Howe）的切换可能落在同一个窗口内，会有两个解。
    for (let minuteOffset = 0; minuteOffset < 60; minuteOffset += 1) {
      const instant = probe + minuteOffset * 60_000;
      const reading = readingAt(instant, timeZone);
      if (reading === undefined) continue;
      if (
        reading.year !== date.year ||
        reading.month !== date.month ||
        reading.day !== date.day ||
        reading.hour !== hour ||
        reading.minute !== minute
      ) {
        continue;
      }
      found.add(instant);
    }
  }
  return [...found].sort((a, b) => a - b);
}

function calendarTriggerOf(trigger: ScheduleTrigger): Extract<ScheduleTrigger, { kind: "calendar" }> | undefined {
  return trigger.kind === "calendar" ? trigger : undefined;
}

/** 某个本地日期上的**计划时刻**（0 或 1 个）。
 *  秋回重复时刻有 2 个 UTC 解 → **只取第一次**（`docs/02-架构.md:246`「重复时刻只第一次触发」）。 */
function calendarInstantsOnDate(trigger: Extract<ScheduleTrigger, { kind: "calendar" }>, date: LocalDate): number[] {
  const on = trigger.on;
  if (trigger.every === "week" && (on === undefined || on.length === 0)) return [];
  if (on !== undefined && on.length > 0) {
    const weekday = weekdayOf(date);
    if (weekday === undefined || !on.includes(weekday)) return [];
  }
  const at = parseAt(trigger.at);
  if (at === undefined) return [];
  const instants = wallInstantsOfDate(trigger.timezone, date, at.hour, at.minute);
  const first = instants[0];
  return first === undefined ? [] : [first];
}

/**
 * 下一个计划时刻：**严格 > now**（同时不早于 `from`——正常调用里 `from` 是上一个计划时刻且 ≤ now）。
 * `once` 已经过了 → null。
 */
export function nextAfter(trigger: ScheduleTrigger, from: string, now: string): string | null {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) return null;
  const fromMs = Date.parse(from);
  const lower = Number.isFinite(fromMs) ? Math.max(nowMs, fromMs) : nowMs;

  if (trigger.kind === "once") {
    const at = Date.parse(trigger.at);
    if (!Number.isFinite(at)) return null;
    return at > lower ? new Date(at).toISOString() : null;
  }
  if (trigger.kind === "every") {
    const anchor = Date.parse(trigger.anchorAt);
    if (!Number.isFinite(anchor) || !Number.isInteger(trigger.everyMs) || trigger.everyMs <= 0) return null;
    // **从 anchorAt 推进**（不是 now/完成时刻）：除法直接算第几格，不累积误差。
    if (lower < anchor) return new Date(anchor).toISOString();
    const steps = Math.floor((lower - anchor) / trigger.everyMs) + 1;
    return new Date(anchor + steps * trigger.everyMs).toISOString();
  }
  const calendar = calendarTriggerOf(trigger);
  if (calendar === undefined) return null;
  let date = localDateOf(lower, calendar.timezone);
  if (date === undefined) return null;
  for (let index = 0; index <= CALENDAR_SCAN_DAYS; index += 1) {
    for (const instant of calendarInstantsOnDate(calendar, date)) {
      if (instant > lower) return new Date(instant).toISOString();
    }
    date = addDays(date, 1);
  }
  return null;
}

/** 最后一个 **≤ now** 的计划时刻（且不早于 `from`）；没有 → null。
 *  tick 用它取 `dueAt`：`latest` 补的是**最后**那一次，不是第一个错过的。 */
export function lastPlannedAtOrBefore(trigger: ScheduleTrigger, from: string, now: string): string | null {
  const nowMs = Date.parse(now);
  const fromMs = Date.parse(from);
  if (!Number.isFinite(nowMs) || !Number.isFinite(fromMs) || fromMs > nowMs) return null;

  if (trigger.kind === "once") {
    const at = Date.parse(trigger.at);
    if (!Number.isFinite(at)) return null;
    return at >= fromMs && at <= nowMs ? new Date(at).toISOString() : null;
  }
  if (trigger.kind === "every") {
    const anchor = Date.parse(trigger.anchorAt);
    if (!Number.isFinite(anchor) || !Number.isInteger(trigger.everyMs) || trigger.everyMs <= 0) return null;
    if (nowMs < anchor) return null;
    const steps = Math.floor((nowMs - anchor) / trigger.everyMs);
    const instant = anchor + steps * trigger.everyMs;
    return instant >= fromMs ? new Date(instant).toISOString() : null;
  }
  const calendar = calendarTriggerOf(trigger);
  if (calendar === undefined) return null;
  let date = localDateOf(nowMs, calendar.timezone);
  const lowerDate = localDateOf(fromMs, calendar.timezone);
  if (date === undefined || lowerDate === undefined) return null;
  const lowerDay = dayNumberOf(lowerDate);
  for (let index = 0; index <= CALENDAR_SCAN_DAYS && dayNumberOf(date) >= lowerDay; index += 1) {
    const candidates = calendarInstantsOnDate(calendar, date).filter((instant) => instant >= fromMs && instant <= nowMs);
    if (candidates.length > 0) return new Date(Math.max(...candidates)).toISOString();
    date = addDays(date, -1);
  }
  return null;
}

/** `[from, to]` 内计划时刻的个数（**含首尾**）。tick 用它算"跨过了几个周期"：
 *  `countPlanned(nextRunAt, dueAt)` 在正常到期时是 1，跨 3 个周期是 4。 */
export function countPlanned(trigger: ScheduleTrigger, from: string, to: string): number {
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return 0;

  if (trigger.kind === "once") {
    const at = Date.parse(trigger.at);
    return Number.isFinite(at) && at >= fromMs && at <= toMs ? 1 : 0;
  }
  if (trigger.kind === "every") {
    const anchor = Date.parse(trigger.anchorAt);
    if (!Number.isFinite(anchor) || !Number.isInteger(trigger.everyMs) || trigger.everyMs <= 0) return 0;
    const first = Math.ceil((fromMs - anchor) / trigger.everyMs);
    const last = Math.floor((toMs - anchor) / trigger.everyMs);
    return Math.max(0, last - first + 1);
  }
  const calendar = calendarTriggerOf(trigger);
  if (calendar === undefined) return 0;
  const startDate = localDateOf(fromMs, calendar.timezone);
  const endDate = localDateOf(toMs, calendar.timezone);
  if (startDate === undefined || endDate === undefined) return 0;
  const endDay = dayNumberOf(endDate);
  let count = 0;
  for (let day = dayNumberOf(startDate); day <= endDay; day += 1) {
    for (const instant of calendarInstantsOnDate(calendar, dateFromDayNumber(day))) {
      if (instant >= fromMs && instant <= toMs) count += 1;
    }
  }
  return count;
}

// ── 形状校验：写侧抛 invalid_request，读侧跳过并告警 ─────────────────────────

type Coerced = { ok: true; schedule: Schedule } | { ok: false; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 可解析的时间 → 边界形状 `toISOString()`；否则 undefined。 */
function isoOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function parseWeekday(value: unknown): Weekday | undefined {
  return typeof value === "string" ? WEEKDAYS.find((day) => day === value) : undefined;
}

function coerceTrigger(raw: unknown): ScheduleTrigger | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind === "once") {
    const at = isoOf(raw.at);
    return at === undefined ? undefined : { kind: "once", at };
  }
  if (raw.kind === "every") {
    if (typeof raw.everyMs !== "number" || !Number.isInteger(raw.everyMs) || raw.everyMs <= 0) return undefined;
    const anchorAt = isoOf(raw.anchorAt);
    return anchorAt === undefined ? undefined : { kind: "every", everyMs: raw.everyMs, anchorAt };
  }
  if (raw.kind === "calendar") {
    if (raw.every !== "day" && raw.every !== "week") return undefined;
    if (parseAt(raw.at) === undefined) return undefined;
    if (typeof raw.timezone !== "string" || formatterOf(raw.timezone) === undefined) return undefined;
    let on: Weekday[] | undefined;
    if (raw.on !== undefined) {
      if (!Array.isArray(raw.on)) return undefined;
      const days: Weekday[] = [];
      for (const candidate of raw.on) {
        const day = parseWeekday(candidate);
        if (day === undefined) return undefined;
        days.push(day);
      }
      on = days;
    }
    if (raw.every === "week" && (on === undefined || on.length === 0)) return undefined;
    const at = raw.at as string;
    const timezone = raw.timezone;
    return { kind: "calendar", every: raw.every, ...(on !== undefined ? { on } : {}), at, timezone };
  }
  return undefined;
}

function coerceSession(raw: unknown): ScheduleSession | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind === "pinned") {
    return typeof raw.sessionId === "string" && raw.sessionId !== "" ? { kind: "pinned", sessionId: raw.sessionId } : undefined;
  }
  if (raw.kind === "new") {
    if (raw.projectId !== undefined && (typeof raw.projectId !== "string" || raw.projectId === "")) return undefined;
    return { kind: "new", ...(typeof raw.projectId === "string" ? { projectId: raw.projectId } : {}) };
  }
  return undefined;
}

function coerceCreatedBy(raw: unknown): ScheduleCreatedBy | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.kind === "user") return { kind: "user" };
  if (raw.kind === "agent") {
    if (typeof raw.agentId !== "string" || typeof raw.sessionId !== "string") return undefined;
    return { kind: "agent", agentId: raw.agentId, sessionId: raw.sessionId };
  }
  if (raw.kind === "schedule") {
    if (typeof raw.scheduleId !== "string") return undefined;
    if (typeof raw.seq !== "number" || !Number.isInteger(raw.seq) || raw.seq < 1) return undefined;
    return { kind: "schedule", scheduleId: raw.scheduleId, seq: raw.seq };
  }
  return undefined;
}

/** 定义形状的**唯一判据**：写（失败抛 invalid_request）与读（失败跳过）共用。 */
function coerceSchedule(raw: unknown): Coerced {
  if (!isRecord(raw)) return { ok: false, reason: "定义不是对象" };
  if (raw.schemaVersion !== 1) return { ok: false, reason: "schemaVersion 必须是 1" };
  if (typeof raw.agentId !== "string" || !isSafeSegment(raw.agentId)) return { ok: false, reason: "agentId 不能用作路径片段" };
  const task = raw.task;
  if (
    !isRecord(task) ||
    typeof task.projectId !== "string" ||
    typeof task.featureId !== "string" ||
    typeof task.taskId !== "string"
  ) {
    return { ok: false, reason: "task 必须是 { projectId, featureId, taskId } 三个字符串" };
  }
  if (typeof raw.itemId !== "string") return { ok: false, reason: "itemId 必须是字符串" };
  const expectedId = scheduleIdOf(
    { projectId: task.projectId, featureId: task.featureId, taskId: task.taskId },
    raw.itemId,
  );
  if (expectedId === undefined) return { ok: false, reason: "task 的三个 id 或 itemId 不能用作路径片段" };
  if (raw.id !== expectedId) return { ok: false, reason: `id 必须是 <projectId>--<featureId>--<taskId>--<itemId>（期望 ${expectedId}）` };
  const trigger = coerceTrigger(raw.trigger);
  if (trigger === undefined) return { ok: false, reason: "trigger 形状不合法（once/every/calendar；calendar 的 week 必须有 on）" };
  if (raw.catchUp !== "none" && raw.catchUp !== "latest") return { ok: false, reason: "catchUp 只能是 none | latest" };
  if (trigger.kind === "once" && raw.catchUp !== "none") return { ok: false, reason: "once 强制 catchUp:none（补跑一条过期提醒比不跑更糟）" };
  if (typeof raw.paused !== "boolean") return { ok: false, reason: "paused 必须是布尔" };
  if (typeof raw.seq !== "number" || !Number.isInteger(raw.seq) || raw.seq < 0) return { ok: false, reason: "seq 必须是非负整数" };
  const nextRunAt = raw.nextRunAt === null ? null : isoOf(raw.nextRunAt);
  if (nextRunAt === undefined) return { ok: false, reason: "nextRunAt 必须是 null 或可解析时间" };
  const session = coerceSession(raw.session);
  if (session === undefined) return { ok: false, reason: "session 形状不合法" };
  const createdBy = coerceCreatedBy(raw.createdBy);
  if (createdBy === undefined) return { ok: false, reason: "createdBy 形状不合法" };
  const createdAt = isoOf(raw.createdAt);
  const updatedAt = isoOf(raw.updatedAt);
  if (createdAt === undefined || updatedAt === undefined) return { ok: false, reason: "createdAt/updatedAt 必须是可解析时间" };
  if (raw.title !== undefined && typeof raw.title !== "string") return { ok: false, reason: "title 必须是字符串" };

  return {
    ok: true,
    schedule: {
      schemaVersion: 1,
      id: expectedId,
      agentId: raw.agentId,
      task: { projectId: task.projectId, featureId: task.featureId, taskId: task.taskId },
      itemId: raw.itemId,
      ...(typeof raw.title === "string" ? { title: raw.title } : {}),
      session,
      trigger,
      catchUp: raw.catchUp,
      paused: raw.paused,
      seq: raw.seq,
      nextRunAt,
      createdBy,
      createdAt,
      updatedAt,
    },
  };
}

/** 一行运行记录的判据（写侧与读侧共用）。坏行返回 undefined（读侧逐行跳过）。 */
function coerceRun(raw: unknown): Run | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.seq !== "number" || !Number.isInteger(raw.seq) || raw.seq < 1) return undefined;
  const plannedAt = isoOf(raw.plannedAt);
  const firedAt = isoOf(raw.firedAt);
  if (plannedAt === undefined || firedAt === undefined) return undefined;
  if (typeof raw.state !== "string" || !(RUN_STATES as readonly string[]).includes(raw.state)) return undefined;

  const run: Run = { seq: raw.seq, plannedAt, firedAt, state: raw.state as RunState };
  if (raw.seqTo !== undefined) {
    if (typeof raw.seqTo !== "number" || !Number.isInteger(raw.seqTo) || raw.seqTo < raw.seq) return undefined;
    run.seqTo = raw.seqTo;
  }
  if (raw.count !== undefined) {
    if (typeof raw.count !== "number" || !Number.isInteger(raw.count) || raw.count < 1) return undefined;
    run.count = raw.count;
  }
  if (raw.dueReason !== undefined) {
    if (raw.dueReason !== "timer" && raw.dueReason !== "startup" && raw.dueReason !== "manual") return undefined;
    run.dueReason = raw.dueReason;
  }
  if (raw.turnId !== undefined) {
    if (typeof raw.turnId !== "string") return undefined;
    run.turnId = raw.turnId;
  }
  if (raw.endedAt !== undefined) {
    const endedAt = isoOf(raw.endedAt);
    if (endedAt === undefined) return undefined;
    run.endedAt = endedAt;
  }
  if (raw.error !== undefined) {
    if (typeof raw.error !== "string") return undefined;
    run.error = raw.error;
  }
  if (raw.before !== undefined) run.before = raw.before;
  if (raw.after !== undefined) run.after = raw.after;
  return run;
}
