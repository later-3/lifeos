// 失效产物回收（`lifeos_reclaim`）：P4′ 只读盘面采集（`report`）+ P5′ 三 scope 删除。
//
// 判据**写死**，不收通配/正则（feature `f-b75pwn5nnrer` 02 §4）：
//   tmp       只删 `tmp/<purpose>/<YYYYMMDD>/**` 且超龄；无日期段只在报告里列（不自动删）
//   rehearsal 只删 `~/lifeos-rehearsal-*` 且超龄
//   backups   `backup/<purpose>/<YYYYMMDD-HHMMSS>/` 每个 purpose 保留最近 `keep` 份；`latest` 指向的那份拒绝删
//
// **`references` 永不在 scope 枚举里**（R9 契约，`SCOPE_ENUM_CONTRACT` 是编译期断言）：`reference/`
// 是跨项目唯一参考根，实测 126 项里 52 项未登记、含用户学习资料与无 git 文件——删了不可回滚。
//
// 两半共用同一份判定（P2′ 的教训）：report / dry-run / apply 都先算出同一个 plan，apply 只执行
// plan 里的 deletable——不存在"预演说删、执行删别的"。`keep` / `olderThanDays` **没有默认值**，
// apply 时不传就拒（§3.13 禁止自创数字）；只读模式可以不传，此时**明说可删量未计算**，绝不偷偷套一个数。
import { lstat, readdir, readlink, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { formatBytes } from "./snapshot.ts";

/** 三个 scope。**没有 `references`**，也不会有（见 `SCOPE_ENUM_CONTRACT`）。 */
export const RECLAIM_SCOPES = ["tmp", "rehearsal", "backups"] as const;
export type ReclaimScope = (typeof RECLAIM_SCOPES)[number];

/**
 * R9 类型级契约：枚举恰好这三个。往 `RECLAIM_SCOPES` 里加一项（尤其 `references`）而不同步这里，
 * `pnpm typecheck` 直接红——不是注释，是编译期断言。
 */
type ScopeEnumContract =
  ("tmp" | "rehearsal" | "backups") extends ReclaimScope
    ? ReclaimScope extends "tmp" | "rehearsal" | "backups"
      ? true
      : never
    : never;
export const SCOPE_ENUM_CONTRACT: ScopeEnumContract = true;

/** 永久排除（任何 scope 都不碰）：判据的最后一道，命中的候选直接拒删并记原因。 */
export const RECLAIM_NEVER = [
  "agents", "projects", "state", "attachments", "media", "interaction-harness", "config",
] as const;

export const REHEARSAL_PREFIX = "lifeos-rehearsal-";

const DAY_MS = 86_400_000;
const DATE_SEGMENT = /^\d{8}$/;
/** `lifeos_snapshot` 的目录名：实现写 `YYYYMMDD-HHMMSS`，方案文档写过 `YYYYMMDD-HHMM`——两种都认。 */
const SNAPSHOT_SEGMENT = /^(\d{8})-(\d{4}|\d{6})$/;
const TMP_PREFIX = ".tmp-";
const LATEST = "latest";
const LATEST_NEW = "latest.new";
const LOCK = ".lock";
/** 输出里每类清单最多列几行（多出来的只报数）。 */
const MAX_LIST = 20;

// ── 输入校验（纯函数：apply 与只读模式共用同一套；R8/R9 的运行时那一半） ──────────

export type ReclaimMode = "report" | "dry-run" | "apply";

export type ReclaimRequest = {
  report?: unknown;
  apply?: unknown;
  scope?: unknown;
  olderThanDays?: unknown;
  keep?: unknown;
};

export type ReclaimInput = {
  mode: ReclaimMode;
  scopes: readonly ReclaimScope[];
  olderThanDays?: number;
  keep?: number;
};

export type ReclaimVerdict = { ok: true; input: ReclaimInput } | { ok: false; reasons: string[] };

function parseScope(value: unknown): { ok: true; scopes: ReclaimScope[] } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, scopes: [...RECLAIM_SCOPES] };
  const text = typeof value === "string" ? value.trim() : String(value);
  const hit = RECLAIM_SCOPES.find((scope) => scope === text);
  if (hit === undefined) {
    return {
      ok: false,
      message: `scope 只能是 ${RECLAIM_SCOPES.join(" / ")}（收到 ${JSON.stringify(value)}；references 不在回收范围内，它删过用户的学习资料）`,
    };
  }
  return { ok: true, scopes: [hit] };
}

function parseNumber(value: unknown, name: string, integer: boolean): { ok: true; value?: number } | { ok: false; message: string } {
  if (value === undefined) return { ok: true };
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { ok: false, message: `${name} 必须是数字（收到 ${JSON.stringify(value)}）` };
  }
  if (value < 0) return { ok: false, message: `${name} 不能是负数（收到 ${value}）` };
  if (integer && !Number.isInteger(value)) return { ok: false, message: `${name} 必须是整数（收到 ${value}）` };
  return { ok: true, value };
}

/**
 * 校验一次调用。三条硬规则：
 * 1. `report` 与 `apply` 互斥（一个只读、一个不可逆，混在一起没有语义）；
 * 2. `apply` 必须指定 scope（不让人一句话删三个 scope）；
 * 3. `apply` 的 `olderThanDays` / `keep` 缺了就拒——**没有默认值**（§3.13）。
 *    只读模式可以不传：那不是"用默认值"，输出会明说"可删量未计算"。
 */
export function validateReclaimRequest(request: ReclaimRequest): ReclaimVerdict {
  const reasons: string[] = [];
  const report = request.report === true;
  const apply = request.apply === true;
  const mode: ReclaimMode = report ? "report" : apply ? "apply" : "dry-run";
  if (report && apply) reasons.push("report 与 apply 互斥：report 只读采集，要删就传 scope + apply:true（容不得既看又删）");

  const scopeVerdict = parseScope(request.scope);
  if (!scopeVerdict.ok) reasons.push(scopeVerdict.message);
  const scopes = scopeVerdict.ok ? scopeVerdict.scopes : [];
  if (apply && scopeVerdict.ok && request.scope === undefined) {
    reasons.push(`apply 必须指定 scope（${RECLAIM_SCOPES.join(" / ")}）：一次只删一个 scope`);
  }

  const older = parseNumber(request.olderThanDays, "olderThanDays", false);
  if (!older.ok) reasons.push(older.message);
  const keep = parseNumber(request.keep, "keep", true);
  if (!keep.ok) reasons.push(keep.message);

  if (apply) {
    const ageScope = scopes.find((scope) => scope === "tmp" || scope === "rehearsal");
    if (ageScope !== undefined && older.ok && older.value === undefined) {
      reasons.push(`scope=${ageScope} 的 apply 缺 olderThanDays：它没有默认值——给一个明确的数才删（§3.13）`);
    }
    if (scopes.includes("backups") && keep.ok && keep.value === undefined) {
      reasons.push("scope=backups 的 apply 缺 keep：保留份数没有默认值——给一个明确的数才删（§3.13）");
    }
  }

  if (reasons.length > 0) return { ok: false, reasons };
  const input: ReclaimInput = { mode, scopes };
  if (older.ok && older.value !== undefined) input.olderThanDays = older.value;
  if (keep.ok && keep.value !== undefined) input.keep = keep.value;
  return { ok: true, input };
}

// ── 扫描结果的形状 ────────────────────────────────────────────────────────

export type ReclaimEntry = {
  scope: ReclaimScope;
  /** 绝对路径（删除的唯一事实；apply 前由 `expectedPathOf` 重建比对）。 */
  path: string;
  /** 给人看的路径：家目录内相对；家目录外 `~/…`。 */
  display: string;
  /** 目录名本身（tmp 的日期段 / backup 的快照名 / rehearsal 的目录名）。 */
  name: string;
  bytes: number;
  files: number;
  dirs: number;
  symlinks: number;
  /** 树里最迟的 mtime（文件与目录都算写入；符号链接不跟随）。 */
  newestWrite: string;
  ageDays: number;
  purpose?: string;
  stamp?: string;
};

export type ReclaimSkip = { display: string; reason: string };
export type ReclaimNonConforming = { display: string; reason: string };
export type ReclaimLeftover = {
  display: string;
  kind: "tmp-dir" | "latest.new" | "lock" | "dangling-latest";
  note: string;
};

export type ReclaimScopeReport = {
  scope: ReclaimScope;
  /** 这一 scope 的判据（人话；输出里一起给，让人知道自己看的是什么口径）。 */
  rule: string;
  roots: string[];
  missing: boolean;
  candidateCount: number;
  candidateBytes: number;
  /** 可删集；缺阈值时为空且 `computed:false`（**没有**偷偷套默认值）。 */
  deletable: ReclaimEntry[];
  deletableBytes: number;
  computed: boolean;
  skipped: ReclaimSkip[];
  nonconforming: ReclaimNonConforming[];
  leftovers: ReclaimLeftover[];
};

export type ReclaimPlan = {
  home: string;
  mode: ReclaimMode;
  scopes: ReclaimScopeReport[];
  deletable: ReclaimEntry[];
  deletableBytes: number;
};

export type ReclaimResult = {
  ok: boolean;
  status: "reported" | "planned" | "deleted" | "partial" | "rejected" | "failed";
  mode: ReclaimMode;
  message: string;
  scopes: ReclaimScopeReport[];
  deletable: ReclaimEntry[];
  deletableBytes: number;
  deleted: ReclaimEntry[];
  failed: { display: string; reason: string }[];
  /** apply 时才发现"不该删了"的项（如 latest 在 plan 之后被改指）——跳过、不算失败，但要说出来。 */
  skippedAtApply: { display: string; reason: string }[];
  reasons?: string[];
};

// ── 文件系统小工具（不跟随符号链接） ──────────────────────────────────────

async function statOrUndefined(path: string) {
  return lstat(path).catch(() => undefined);
}

/** `lstat` 口径的目录判定：符号链接指向目录也返回 false（不跟随）。 */
async function isRealDir(path: string): Promise<boolean> {
  const info = await statOrUndefined(path);
  return info?.isDirectory() === true;
}

async function subdirNames(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

type TreeStat = { bytes: number; files: number; dirs: number; symlinks: number; others: number; newestMs: number };

/**
 * 目录树的体积与"最迟写入"。`lstat`，不跟随符号链接（只记链接本身的大小与 mtime）。
 * 目录的 mtime 也算写入（增删子项会改它）——年龄判据因此偏保守，宁可晚删。
 */
async function treeStat(root: string): Promise<TreeStat> {
  const stat: TreeStat = { bytes: 0, files: 0, dirs: 0, symlinks: 0, others: 0, newestMs: 0 };
  const walk = async (path: string): Promise<void> => {
    const info = await statOrUndefined(path);
    if (info === undefined) return;
    stat.newestMs = Math.max(stat.newestMs, info.mtimeMs);
    if (info.isSymbolicLink()) {
      stat.symlinks += 1;
      return;
    }
    if (info.isDirectory()) {
      stat.dirs += 1;
      const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) await walk(join(path, entry.name));
      return;
    }
    if (info.isFile()) {
      stat.files += 1;
      stat.bytes += info.size;
      return;
    }
    stat.others += 1;
  };
  await walk(root);
  return stat;
}

function displayPath(home: string, abs: string): string {
  const rel = relative(home, abs);
  if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  const userHome = homedir();
  if (abs === userHome) return "~";
  if (abs.startsWith(`${userHome}${sep}`)) return `~/${abs.slice(userHome.length + 1)}`;
  return abs;
}

function ageDaysOf(now: Date, newestMs: number): number {
  return Math.max(0, (now.getTime() - newestMs) / DAY_MS);
}

function formatAge(days: number): string {
  if (days >= 1) return `${days >= 10 ? Math.round(days) : days.toFixed(1)} 天`;
  if (days * 24 >= 1) return `${Math.round(days * 24)} 小时`;
  return "不到 1 小时";
}

function toEntry(scope: ReclaimScope, home: string, path: string, name: string, stat: TreeStat, now: Date, extra: { purpose?: string; stamp?: string }): ReclaimEntry {
  return {
    scope, path, display: displayPath(home, path), name,
    bytes: stat.bytes, files: stat.files, dirs: stat.dirs, symlinks: stat.symlinks + stat.others,
    newestWrite: new Date(stat.newestMs).toISOString(), ageDays: ageDaysOf(now, stat.newestMs),
    ...(extra.purpose !== undefined ? { purpose: extra.purpose } : {}),
    ...(extra.stamp !== undefined ? { stamp: extra.stamp } : {}),
  };
}

function emptyScope(scope: ReclaimScope, rule: string): ReclaimScopeReport {
  return {
    scope, rule, roots: [], missing: false,
    candidateCount: 0, candidateBytes: 0,
    deletable: [], deletableBytes: 0, computed: false,
    skipped: [], nonconforming: [], leftovers: [],
  };
}

// ── 三个 scope 的扫描（判据写死；无通配） ────────────────────────────────

/** `YYYYMMDD` → 合法日历日（不是合法日期就是"不符合命名约定"，不进删除清单）。 */
export function parseDateSegment(name: string): Date | undefined {
  if (!DATE_SEGMENT.test(name)) return undefined;
  const year = Number(name.slice(0, 4));
  const month = Number(name.slice(4, 6));
  const day = Number(name.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return date;
}

/** `YYYYMMDD-HHMM` / `YYYYMMDD-HHMMSS` → 合法时间戳（`lifeos_snapshot` 的目录名）。 */
export function parseSnapshotSegment(name: string): Date | undefined {
  const match = SNAPSHOT_SEGMENT.exec(name);
  if (match === null) return undefined;
  const date = parseDateSegment(match[1] ?? "");
  if (date === undefined) return undefined;
  const time = match[2] ?? "";
  const hour = Number(time.slice(0, 2));
  const minute = Number(time.slice(2, 4));
  const second = time.length === 6 ? Number(time.slice(4, 6)) : 0;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  date.setUTCHours(hour, minute, second, 0);
  return date;
}

/** `tmp/<purpose>/<YYYYMMDD>/**`：只有"合法日期段目录"进删除清单，其余一律进报告。 */
async function scanTmp(home: string, olderThanDays: number | undefined, now: Date): Promise<ReclaimScopeReport> {
  const report = emptyScope("tmp", "tmp/<purpose>/<YYYYMMDD>/**，超龄才删；无日期段不自动删");
  const root = join(home, "tmp");
  if (!await isRealDir(root)) {
    report.missing = true;
    return report;
  }
  report.roots.push(displayPath(home, root));
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const purposeEntry of entries.sort(byName)) {
    const purposePath = join(root, purposeEntry.name);
    const display = displayPath(home, purposePath);
    const info = await statOrUndefined(purposePath);
    if (info === undefined) {
      report.nonconforming.push({ display, reason: "枚举后消失（读不到 lstat）" });
      continue;
    }
    if (info.isSymbolicLink()) {
      report.nonconforming.push({ display, reason: "符号链接（不跟随；不会自动删）" });
      continue;
    }
    if (!info.isDirectory()) {
      report.nonconforming.push({ display, reason: "tmp 根下不是目录（约定 tmp/<purpose>/<YYYYMMDD>/）" });
      continue;
    }
    const children = await readdir(purposePath, { withFileTypes: true }).catch(() => []);
    for (const child of children.sort(byName)) {
      const childPath = join(purposePath, child.name);
      const childDisplay = displayPath(home, childPath);
      const childInfo = await statOrUndefined(childPath);
      if (childInfo === undefined) continue;
      if (childInfo.isSymbolicLink()) {
        report.nonconforming.push({ display: childDisplay, reason: "符号链接（不跟随；不会自动删）" });
        continue;
      }
      if (!childInfo.isDirectory()) {
        report.nonconforming.push({ display: childDisplay, reason: "不是目录（约定 <purpose>/<YYYYMMDD>/）" });
        continue;
      }
      if (parseDateSegment(child.name) === undefined) {
        report.nonconforming.push({ display: childDisplay, reason: "不是合法的 YYYYMMDD 日期段（不会自动删）" });
        continue;
      }
      const stat = await treeStat(childPath);
      const entry = toEntry("tmp", home, childPath, child.name, stat, now, { purpose: purposeEntry.name, stamp: child.name });
      report.candidateCount += 1;
      report.candidateBytes += stat.bytes;
      if (olderThanDays === undefined) continue;
      if (entry.ageDays > olderThanDays) {
        report.deletable.push(entry);
      } else {
        report.skipped.push({ display: childDisplay, reason: `未超龄：最迟写入 ${formatAge(entry.ageDays)}前 ≤ ${olderThanDays} 天` });
      }
    }
  }
  report.computed = olderThanDays !== undefined;
  report.deletableBytes = report.deletable.reduce((sum, entry) => sum + entry.bytes, 0);
  return report;
}

/** `~/lifeos-rehearsal-*`：家目录的兄弟目录，只认前缀；不跟随符号链接。 */
async function scanRehearsal(home: string, olderThanDays: number | undefined, now: Date): Promise<ReclaimScopeReport> {
  const report = emptyScope("rehearsal", "~/lifeos-rehearsal-*，超龄才删");
  const base = dirname(resolve(home));
  if (!await isRealDir(base)) {
    report.missing = true;
    return report;
  }
  report.roots.push(`${displayPath(home, base)}${sep}${REHEARSAL_PREFIX}*`);
  const homeReal = await realpath(home).catch(() => resolve(home));
  const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.filter((candidate) => candidate.name.startsWith(REHEARSAL_PREFIX)).sort(byName)) {
    const path = join(base, entry.name);
    const display = displayPath(home, path);
    const info = await statOrUndefined(path);
    if (info === undefined) continue;
    if (info.isSymbolicLink()) {
      report.nonconforming.push({ display, reason: "符号链接（不跟随；不会自动删）" });
      continue;
    }
    if (!info.isDirectory()) {
      report.nonconforming.push({ display, reason: "同名但不是目录（约定是临时实例目录）" });
      continue;
    }
    // 纵深：候选者不能是家目录本身，也不能是家目录的祖先（挂载/绑定之类的怪形态）。
    const real = await realpath(path).catch(() => path);
    if (real === homeReal || homeReal.startsWith(`${real}${sep}`)) {
      report.nonconforming.push({ display, reason: "解析后是家目录本身或其祖先（拒删）" });
      continue;
    }
    const stat = await treeStat(path);
    const item = toEntry("rehearsal", home, path, entry.name, stat, now, { stamp: entry.name });
    report.candidateCount += 1;
    report.candidateBytes += stat.bytes;
    if (olderThanDays === undefined) continue;
    if (item.ageDays > olderThanDays) report.deletable.push(item);
    else report.skipped.push({ display, reason: `未超龄：最迟写入 ${formatAge(item.ageDays)}前 ≤ ${olderThanDays} 天` });
  }
  report.computed = olderThanDays !== undefined;
  report.deletableBytes = report.deletable.reduce((sum, item) => sum + item.bytes, 0);
  return report;
}

/** `backup/<purpose>/<YYYYMMDD-HHMMSS>/`：每个 purpose 保留最近 `keep` 份；`latest` 指向的那份拒绝删。 */
async function scanBackups(home: string, keep: number | undefined, now: Date): Promise<ReclaimScopeReport> {
  const report = emptyScope("backups", "backup/<purpose>/<YYYYMMDD-HHMMSS>/，每个 purpose 保留最近 keep 份；latest 指向的那份拒绝删");
  const root = join(home, "backup");
  if (!await isRealDir(root)) {
    report.missing = true;
    return report;
  }
  report.roots.push(displayPath(home, root));
  const purposes = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const purposeEntry of purposes.sort(byName)) {
    const purposePath = join(root, purposeEntry.name);
    const purposeDisplay = displayPath(home, purposePath);
    const purposeInfo = await statOrUndefined(purposePath);
    if (purposeInfo === undefined) continue;
    if (purposeInfo.isSymbolicLink()) {
      report.nonconforming.push({ display: purposeDisplay, reason: "符号链接（不跟随；不会自动删）" });
      continue;
    }
    if (!purposeInfo.isDirectory()) {
      report.nonconforming.push({ display: purposeDisplay, reason: "backup 根下不是 purpose 目录" });
      continue;
    }

    // latest：相对符号链接，指向同 purpose 下的某一份。形态异常 → 整个 purpose 全部保留（先由人修）。
    let latestTarget: string | undefined;
    let protectWholePurpose: string | undefined;
    const latestPath = join(purposePath, LATEST);
    const latestDisplay = displayPath(home, latestPath);
    const latestInfo = await statOrUndefined(latestPath);
    if (latestInfo !== undefined) {
      if (!latestInfo.isSymbolicLink()) {
        protectWholePurpose = "latest 存在但不是符号链接（旧形态）→ 本 purpose 全部保留，先由人确认修好";
        report.nonconforming.push({ display: latestDisplay, reason: "latest 不是符号链接（旧形态）" });
      } else {
        const raw = await readlink(latestPath).catch(() => undefined);
        const target = raw === undefined ? undefined : resolve(purposePath, raw);
        if (target === undefined || dirname(target) !== purposePath) {
          protectWholePurpose = "latest 指向 purpose 之外 → 本 purpose 全部保留（形态异常）";
          report.nonconforming.push({ display: latestDisplay, reason: `latest 指向 purpose 之外（${raw ?? "读不到"}）` });
        } else if (await statOrUndefined(target) === undefined) {
          latestTarget = target.slice(purposePath.length + 1);
          report.leftovers.push({
            display: latestDisplay,
            kind: "dangling-latest",
            note: `悬空：指向的 ${latestTarget} 不存在（下次快照会重新换链）`,
          });
        } else {
          latestTarget = target.slice(purposePath.length + 1);
        }
      }
    }

    const children = await readdir(purposePath, { withFileTypes: true }).catch(() => []);
    const snapshots: ReclaimEntry[] = [];
    for (const child of children.sort(byName)) {
      const childPath = join(purposePath, child.name);
      const childDisplay = displayPath(home, childPath);
      if (child.name === LATEST) continue;
      if (child.name === LATEST_NEW) {
        report.leftovers.push({ display: childDisplay, kind: "latest.new", note: "换链残留（下一次快照会先清）" });
        continue;
      }
      if (child.name === LOCK) {
        report.leftovers.push({ display: childDisplay, kind: "lock", note: "锁文件：可能有一次快照在跑（看 pid）；不在自动清理范围" });
        continue;
      }
      if (child.name.startsWith(TMP_PREFIX)) {
        report.leftovers.push({ display: childDisplay, kind: "tmp-dir", note: "写快照时的半份目录（下一次快照会先清）" });
        continue;
      }
      const info = await statOrUndefined(childPath);
      if (info === undefined) continue;
      if (info.isSymbolicLink()) {
        report.nonconforming.push({ display: childDisplay, reason: "符号链接（不跟随；不会自动删）" });
        continue;
      }
      if (!info.isDirectory()) {
        report.nonconforming.push({ display: childDisplay, reason: "不是快照目录（约定 <purpose>/<YYYYMMDD-HHMMSS>/）" });
        continue;
      }
      if (parseSnapshotSegment(child.name) === undefined) {
        report.nonconforming.push({ display: childDisplay, reason: "不是合法的 YYYYMMDD-HHMM(SS) 时间戳（不会自动删）" });
        continue;
      }
      const stat = await treeStat(childPath);
      snapshots.push(toEntry("backups", home, childPath, child.name, stat, now, { purpose: purposeEntry.name, stamp: child.name }));
    }

    // 名字就是时间戳 → 倒序即"由新到旧"。保留最近 keep 份，其余进删除清单。
    snapshots.sort((left, right) => (left.name < right.name ? 1 : left.name > right.name ? -1 : 0));
    const keptNames = new Set(snapshots.slice(0, keep ?? 0).map((entry) => entry.name));
    for (const entry of snapshots) {
      report.candidateCount += 1;
      report.candidateBytes += entry.bytes;
      if (keep === undefined) continue;
      if (keptNames.has(entry.name)) continue;
      if (protectWholePurpose !== undefined) {
        report.skipped.push({ display: entry.display, reason: protectWholePurpose });
        continue;
      }
      if (latestTarget === entry.name) {
        report.skipped.push({ display: entry.display, reason: "latest 指向它 → 拒绝删（先把 latest 换指到别份，再重跑）" });
        continue;
      }
      report.deletable.push(entry);
    }
  }
  report.computed = keep !== undefined;
  report.deletableBytes = report.deletable.reduce((sum, entry) => sum + entry.bytes, 0);
  return report;
}

/** 同一份判定（report / dry-run / apply 都走它）。 */
export async function planReclaim(input: { home: string; input: ReclaimInput; now?: Date }): Promise<ReclaimPlan> {
  const now = input.now ?? new Date();
  const scopes: ReclaimScopeReport[] = [];
  for (const scope of input.input.scopes) {
    if (scope === "tmp") scopes.push(await scanTmp(input.home, input.input.olderThanDays, now));
    else if (scope === "rehearsal") scopes.push(await scanRehearsal(input.home, input.input.olderThanDays, now));
    else scopes.push(await scanBackups(input.home, input.input.keep, now));
  }
  const deletable = scopes.flatMap((report) => report.deletable);
  return {
    home: input.home, mode: input.input.mode, scopes, deletable,
    deletableBytes: deletable.reduce((sum, entry) => sum + entry.bytes, 0),
  };
}

// ── 删除（apply）：路径由判据重建后比对，绝不按字符串拼个大概就删 ────────────

function expectedPathOf(home: string, entry: ReclaimEntry): string | undefined {
  if (entry.scope === "rehearsal") return join(dirname(resolve(home)), entry.name);
  if (entry.purpose === undefined) return undefined;
  const root = entry.scope === "tmp" ? join(home, "tmp") : join(home, "backup");
  return join(root, entry.purpose, entry.name);
}

/** 永久排除的最后一道闸：解析后的真实路径落在排除目录（或家目录本身）→ 拒删。 */
async function exclusionHit(home: string, path: string): Promise<string | undefined> {
  const real = await realpath(path).catch(() => resolve(path));
  const homeReal = await realpath(home).catch(() => resolve(home));
  if (real === homeReal) return "解析后是家目录本身（拒删）";
  for (const name of RECLAIM_NEVER) {
    const root = join(home, name);
    const rootReal = await realpath(root).catch(() => root);
    if (real === rootReal || real.startsWith(`${rootReal}${sep}`)) return `落在永久排除目录 ${name}/（拒删）`;
  }
  return undefined;
}

async function deleteEntry(home: string, entry: ReclaimEntry): Promise<{ ok: true } | { ok: false; reason: string; skip: boolean }> {
  const expected = expectedPathOf(home, entry);
  if (expected === undefined || resolve(entry.path) !== resolve(expected)) {
    return { ok: false, reason: "路径与判据重建不一致（拒删）", skip: false };
  }
  const info = await statOrUndefined(entry.path);
  if (info === undefined) return { ok: false, reason: "已不存在（无须删）", skip: false };
  if (info.isSymbolicLink()) return { ok: false, reason: "已变成符号链接（不跟随；拒删）", skip: false };
  if (!info.isDirectory()) return { ok: false, reason: "已不是目录（拒删）", skip: false };
  // plan 与删之间有时间窗：`latest` 可能在中间被改指（P2 复核 D2）。删前再读一次。
  const latestGuard = await latestMovedTo(home, entry);
  if (latestGuard !== undefined) return { ok: false, reason: latestGuard, skip: true };
  const hit = await exclusionHit(home, entry.path);
  if (hit !== undefined) return { ok: false, reason: hit, skip: false };
  try {
    await rm(entry.path, { recursive: true, force: false });
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "error";
    return { ok: false, reason: `${code}：${error instanceof Error ? error.message : String(error)}`, skip: false };
  }
}

/**
 * 删前重读 `backup/<purpose>/latest`：它现在指向这一份 → 跳过（原因可读）；形态变了 → 也跳过。
 * 不存在（链接被删）或指向别份 → undefined（可以删）。只对 backups 生效。
 */
async function latestMovedTo(home: string, entry: ReclaimEntry): Promise<string | undefined> {
  if (entry.scope !== "backups" || entry.purpose === undefined) return undefined;
  const purposePath = join(home, "backup", entry.purpose);
  const latestPath = join(purposePath, LATEST);
  const info = await statOrUndefined(latestPath);
  if (info === undefined) return undefined;
  if (!info.isSymbolicLink()) return "latest 已不是符号链接（plan 之后形态变了）→ 跳过";
  const raw = await readlink(latestPath).catch(() => undefined);
  const target = raw === undefined ? undefined : resolve(purposePath, raw);
  if (target === undefined || dirname(target) !== purposePath) return "latest 指向 purpose 之外（plan 之后变了）→ 跳过";
  const name = target.slice(purposePath.length + 1);
  return name === entry.name ? "latest 指向它（plan 之后被改指）→ 跳过" : undefined;
}

// ── 输出 ────────────────────────────────────────────────────────────────

function thresholdText(scope: ReclaimScope, input: ReclaimInput): string {
  if (scope === "backups") return input.keep === undefined ? "keep 未给" : `keep=${input.keep}`;
  return input.olderThanDays === undefined ? "olderThanDays 未给" : `olderThanDays=${input.olderThanDays}`;
}

function modeTitle(mode: ReclaimMode): string {
  return mode === "report" ? "回收报告（report，只读采集，未动盘）" : mode === "dry-run" ? "回收预演（dry-run，未动盘）" : "回收执行（apply）";
}

function scopeLines(report: ReclaimScopeReport, input: ReclaimInput): string[] {
  const head = report.missing
    ? `- ${report.scope}｜${report.rule}：根不存在（或读不到，跳过）`
    : `- ${report.scope}｜${report.rule}：`
      + (report.computed
        ? `可删 ${report.deletable.length} 项 / ${formatBytes(report.deletableBytes)}`
        : "可删量未计算（缺阈值，没有默认值）")
      + `（候选 ${report.candidateCount} 项 / ${formatBytes(report.candidateBytes)}；${thresholdText(report.scope, input)}）`;
  const lines = [head];
  if (!report.missing && report.candidateCount === 0 && report.nonconforming.length === 0) {
    lines.push("  （无匹配目录）");
  }
  for (const entry of report.deletable.slice(0, MAX_LIST)) {
    lines.push(`  · ${entry.display} —— ${entry.files} 个文件，${formatBytes(entry.bytes)}，最迟写入 ${formatAge(entry.ageDays)}前`);
  }
  if (report.deletable.length > MAX_LIST) lines.push(`  · ……另有 ${report.deletable.length - MAX_LIST} 项可删`);
  return lines;
}

function listSection(title: string, lines: string[], more: string): string[] {
  if (lines.length === 0) return [];
  const shown = lines.slice(0, MAX_LIST);
  if (lines.length > MAX_LIST) shown.push(`- ……另有 ${lines.length - MAX_LIST} 项`);
  return [title, ...shown, ...(more === "" ? [] : [more])];
}

function planMessage(plan: ReclaimPlan, input: ReclaimInput): string {
  const lines = [modeTitle(plan.mode), `home：${plan.home}`];
  for (const report of plan.scopes) lines.push(...scopeLines(report, input));

  const nonconforming = plan.scopes.flatMap((report) => report.nonconforming);
  lines.push(...listSection("不符合命名约定（任何 scope 都不会自动删）：",
    nonconforming.map((item) => `- ${item.display} —— ${item.reason}`),
    "说明：命名约定是 `tmp/<purpose>/<YYYYMMDD>/`、`backup/<purpose>/<YYYYMMDD-HHMMSS>/`；这些目录要人来决定。"));

  const leftovers = plan.scopes.flatMap((report) => report.leftovers);
  lines.push(...listSection("snapshot 残留（`lifeos_snapshot` 下一次运行会清；本工具只报告）：",
    leftovers.map((item) => `- ${item.display} —— ${item.note}`),
    ""));

  const skipped = plan.scopes.flatMap((report) => report.skipped);
  lines.push(...listSection("跳过（在候选集里但本次不删）：",
    skipped.map((item) => `- ${item.display} —— ${item.reason}`),
    ""));

  // 只有"有候选却没给阈值"的 scope 才值得点名；0 候选的 scope 计不计算都改不了结果。
  const uncomputed = plan.scopes.filter((report) => !report.missing && !report.computed && report.candidateCount > 0);
  // 已算且真算出东西的 scope（0 候选的不往末行堆，否则"已算 rehearsal 0 项"只是噪声）。
  const computedScopes = plan.scopes.filter((report) => !report.missing && report.computed && (report.candidateCount > 0 || report.deletable.length > 0));
  if (uncomputed.length > 0) {
    lines.push(`说明：${uncomputed.map((report) => report.scope).join(" / ")} 未给阈值，那一部分未计算。`
      + "阈值没有默认值（§3.13）；补上再跑一次，`apply` 时才真的删。");
  }
  if (plan.mode !== "apply") {
    // D2（P2 复核）：缺阈值时不能打"合计 0 项 / 0 B"——那与上一行"未计算"自相矛盾。
    // 混合态（P2 复核③）：已算的部分要写出来，缺的单独点名；既不得用 0 冒充，也不得丢掉已算的。
    if (uncomputed.length === 0) {
      lines.push(`合计可删：${plan.deletable.length} 项 / ${formatBytes(plan.deletableBytes)}（未动盘；要删加 apply:true，且必须给 scope 与阈值）`);
    } else if (computedScopes.length === 0) {
      lines.push(`合计可删：未计算（缺阈值，没有默认值：${uncomputed.map((report) => report.scope).join(" / ")}）`);
    } else {
      lines.push(`合计可删：未算全（已算 ${computedScopes.map((report) => `${report.scope} ${report.deletable.length} 项 / ${formatBytes(report.deletableBytes)}`).join("；")}；缺阈值：${uncomputed.map((report) => report.scope).join(" / ")}）`);
    }
  }
  return lines.join("\n");
}

// ── 主入口 ──────────────────────────────────────────────────────────────

export type ReclaimDeps = {
  now?: Date;
  /** 测试注入：判据与删除之间做手脚（造"候选变成了符号链接"这类竞态）。 */
  beforeDelete?: (entry: ReclaimEntry) => Promise<void>;
};

/**
 * 一次调用：校验 → 同一份 plan → （apply）删 plan 里的 deletable。
 * `report` 先做（真实盘面）是 feature 的顺序：可删量≈0 时，判据白写也要能看出来。
 */
export async function runReclaim(input: { home: string; request: ReclaimRequest; deps?: ReclaimDeps }): Promise<ReclaimResult> {
  const verdict = validateReclaimRequest(input.request);
  if (!verdict.ok) {
    return {
      ok: false, status: "rejected", mode: input.request.apply === true ? "apply" : "report",
      message: [`回收被拒（未动盘）：`, ...verdict.reasons.map((reason) => `- ${reason}`)].join("\n"),
      scopes: [], deletable: [], deletableBytes: 0, deleted: [], failed: [], skippedAtApply: [], reasons: verdict.reasons,
    };
  }
  const mode = verdict.input.mode;
  const plan = await planReclaim({ home: input.home, input: verdict.input, ...(input.deps?.now !== undefined ? { now: input.deps.now } : {}) });
  if (mode !== "apply") {
    return {
      ok: true, status: mode === "report" ? "reported" : "planned", mode,
      message: planMessage(plan, verdict.input),
      scopes: plan.scopes, deletable: plan.deletable, deletableBytes: plan.deletableBytes, deleted: [], failed: [], skippedAtApply: [],
    };
  }

  const deleted: ReclaimEntry[] = [];
  const failed: { display: string; reason: string }[] = [];
  const skippedAtApply: { display: string; reason: string }[] = [];
  for (const entry of plan.deletable) {
    await input.deps?.beforeDelete?.(entry);
    const outcome = await deleteEntry(input.home, entry);
    if (outcome.ok) deleted.push(entry);
    else if (outcome.skip) skippedAtApply.push({ display: entry.display, reason: outcome.reason });
    else failed.push({ display: entry.display, reason: outcome.reason });
  }
  const deletedBytes = deleted.reduce((sum, entry) => sum + entry.bytes, 0);
  const skipText = skippedAtApply.length > 0 ? `，跳过 ${skippedAtApply.length} 项` : "";
  const lines = [
    failed.length === 0
      ? `回收完成（apply：${verdict.input.scopes.join(" / ")}，${verdict.input.scopes.map((scope) => thresholdText(scope, verdict.input)).join("，")}）：删 ${deleted.length} 项 / ${formatBytes(deletedBytes)}${skipText}`
      : `回收${deleted.length === 0 ? "失败" : "部分完成"}（apply：${verdict.input.scopes.join(" / ")}）：删 ${deleted.length} 项 / ${formatBytes(deletedBytes)}，失败 ${failed.length} 项${skipText}`,
  ];
  for (const entry of deleted.slice(0, MAX_LIST)) lines.push(`- 已删 ${entry.display}（${formatBytes(entry.bytes)}，${entry.files} 个文件）`);
  if (deleted.length > MAX_LIST) lines.push(`- ……另有 ${deleted.length - MAX_LIST} 项已删`);
  for (const item of skippedAtApply.slice(0, MAX_LIST)) lines.push(`- 跳过 ${item.display} —— ${item.reason}`);
  for (const item of failed.slice(0, MAX_LIST)) lines.push(`- 未删 ${item.display} —— ${item.reason}`);
  if (failed.length > MAX_LIST) lines.push(`- ……另有 ${failed.length - MAX_LIST} 项未删`);

  const untouched = plan.scopes.flatMap((report) => report.nonconforming.map((item) => item.display));
  const leftoverNames = plan.scopes.flatMap((report) => report.leftovers.map((item) => item.display));
  if (untouched.length > 0 || leftoverNames.length > 0) {
    lines.push(`不会碰：不符合命名约定 ${untouched.length} 项、snapshot 残留 ${leftoverNames.length} 项（用 report:true 看清单）`);
  }
  const result: ReclaimResult = {
    ok: failed.length === 0,
    status: failed.length === 0 ? "deleted" : deleted.length === 0 ? "failed" : "partial",
    mode, message: lines.join("\n"),
    scopes: plan.scopes, deletable: plan.deletable, deletableBytes: plan.deletableBytes, deleted, failed, skippedAtApply,
  };
  if (failed.length > 0) result.reasons = failed.map((item) => `${item.display}：${item.reason}`);
  return result;
}

/** 审计行（工具外壳调；只记结构化事实，不写路径内容以外的正文）。 */
export function reclaimAuditDetail(result: ReclaimResult, input: ReclaimInput): string {
  return JSON.stringify({
    mode: input.mode,
    scopes: input.scopes,
    ...(input.olderThanDays !== undefined ? { olderThanDays: input.olderThanDays } : {}),
    ...(input.keep !== undefined ? { keep: input.keep } : {}),
    status: result.status,
    deletable: result.deletable.length,
    deletableBytes: result.deletableBytes,
    deleted: result.deleted.length,
    deletedBytes: result.deleted.reduce((sum, entry) => sum + entry.bytes, 0),
    failed: result.failed.length,
    skippedAtApply: result.skippedAtApply.length,
    nonconforming: result.scopes.reduce((sum, report) => sum + report.nonconforming.length, 0),
    leftovers: result.scopes.reduce((sum, report) => sum + report.leftovers.length, 0),
    skipped: result.scopes.reduce((sum, report) => sum + report.skipped.length, 0),
    ...(result.reasons !== undefined ? { reasons: result.reasons.slice(0, 5) } : {}),
  });
}
