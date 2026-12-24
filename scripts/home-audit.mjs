#!/usr/bin/env node
/**
 * 家目录审计（**只读**）：说清 ~/.lifeos 的空间花在哪、哪些可安全回收。
 *
 *   node scripts/home-audit.mjs                # 人读（总览 + 分项 + 三行判据 + 清单）
 *   node scripts/home-audit.mjs --json         # 机器读（给 Agent / 巡检报告用）
 *   node scripts/home-audit.mjs --top 40       # 清单最多列几行（默认 20）
 *   node scripts/home-audit.mjs --no-git       # 跳过 git 判定（快，但没有"可回收"结论）
 *   node scripts/home-audit.mjs --home <dir>   # 指定家目录（默认 LIFEOS_HOME 或 ~/.lifeos）
 *
 * 判据（判据本身是契约，改它就等于改契约，要同步仓库模板
 * `.lifeos/projects/lifeos/knowledge/architecture/home-audit.md`；来源：Task 0015 02-design.md）：
 *   可回收 = 工作区的分支已合并进 main **且** 工作区干净 **且** 24h 内无写入
 *   需拍板 = 脏工作区 / 无 origin 的 reference 克隆 / 超 30 天的 tmp
 *           （tmp/<purpose>/<YYYYMMDD>/ 日期布局按**日期子目录** mtime 判，不用 purpose 自身 mtime）
 *   必须留 = home/ 工作区（Task 文档真身）、运行态、git 历史
 *
 * 安全边界：本脚本**不删任何东西**，也不写任何文件（--json 只打到 stdout）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";

const COOLING_MS = 24 * 60 * 60 * 1000; // 冷却期：24h 内被写过的工作区不判可回收
const STALE_TMP_MS = 30 * 24 * 60 * 60 * 1000;

// ── 参数 ────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const argv = new Set(args.filter((a) => a.startsWith("--")));
const optValue = (name) => {
  const hit = args.find((a) => a.startsWith(`${name}=`));
  if (hit !== undefined) return hit.slice(name.length + 1);
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const HOME = optValue("--home") ?? process.env.LIFEOS_HOME?.trim() ?? join(homedir(), ".lifeos");
const TOP = Number(optValue("--top") ?? 20);
const AS_JSON = argv.has("--json");
const SKIP_GIT = argv.has("--no-git");

if (!existsSync(HOME)) {
  console.error(`家目录不存在：${HOME}`);
  process.exit(2);
}

// ── 工具 ────────────────────────────────────────────────────────────────
/** `YYYYMMDD` → 合法日历日（与 `src/reclaim.ts` 的 parseDateSegment 同口径：20260230 不算日期段）。 */
const DATE_SEGMENT = /^\d{8}$/;
const isDateSegment = (name) => {
  if (!DATE_SEGMENT.test(name)) return false;
  const year = Number(name.slice(0, 4));
  const month = Number(name.slice(4, 6));
  const day = Number(name.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};
const kbToBytes = (kb) => kb * 1024;
const fmt = (bytes) => {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}G`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)}M`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)}K`;
  return `${bytes}B`;
};
const sh = (cmd, cmdArgs, opts = {}) =>
  execFileSync(cmd, cmdArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024, ...opts });

/** 扫描整个家目录一次（`du -sk` 走一遍，输出每个目录的占用）。符号链接不跟随。
 * 一次调用而不是逐目录调用：既快（只走一遍 91G），又让硬链接的去重口径一致。 */
function scanDu(root) {
  const index = new Map();
  let text = "";
  try {
    // `-d 11`：repo/node_modules 在深度 10、repo/frontend/node_modules 在深度 11，再深对我们没用；
    // 限制深度同时把输出量压下来（全量输出在 91G 上会撑爆 maxBuffer）。
    text = sh("du", ["-k", "-d", "11", root]);
  } catch (error) {
    text = String(error.stdout ?? "");
  }
  for (const line of text.split("\n")) {
    const m = line.match(/^(\d+)\t(.+)$/);
    if (m === null) continue;
    index.set(m[2], kbToBytes(Number(m[1])));
  }
  return index;
}

function gitOk(cwd) {
  try {
    sh("git", ["rev-parse", "--git-dir"], { cwd });
    return true;
  } catch {
    return false;
  }
}

/** 目录树里最近一次写入时刻（下潜 depth 层；node_modules / .git 不跟随——它们不表示「有人在用」）。 */
const SKIP_WALK = new Set(["node_modules", ".git"]);
function latestMtime(root, depth) {
  let latest = 0;
  const walk = (dir, left) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_WALK.has(entry.name)) continue;
      const p = join(dir, entry.name);
      try {
        latest = Math.max(latest, statSync(p).mtimeMs);
      } catch {
        continue;
      }
      if (left > 0 && entry.isDirectory() && !entry.isSymbolicLink()) walk(p, left - 1);
    }
  };
  walk(root, depth);
  return latest;
}

/** 工作区状态：merged / dirty / lastWrite。非 git 目录返回 undefined。 */
function worktreeState(path) {
  if (!gitOk(path)) return undefined;
  let merged = false;
  try {
    sh("git", ["merge-base", "--is-ancestor", "HEAD", "main"], { cwd: path });
    merged = true;
  } catch {
    merged = false;
  }
  let dirtyCount = 0;
  try {
    const porcelain = sh("git", ["status", "--porcelain"], { cwd: path });
    dirtyCount = porcelain.split("\n").filter((l) => l.trim() !== "").length;
  } catch {
    dirtyCount = -1; // 判定失败按"脏"处理（宁可不删）
  }
  return { merged, dirty: dirtyCount !== 0, dirtyCount, lastWrite: latestMtime(path, 3) };
}

/** 依赖形态：real = 真实目录（可回收）；link = 软链（复用主区）；none = 没装。 */
function depShape(repoDir) {
  const shapes = [];
  for (const rel of ["node_modules", join("frontend", "node_modules")]) {
    const p = join(repoDir, rel);
    let st;
    try {
      st = lstatSync(p, { throwIfNoEntry: false });
    } catch {
      st = undefined;
    }
    if (st === undefined) continue;
    shapes.push({ rel, kind: st.isSymbolicLink() ? "link" : st.isDirectory() ? "real" : "other" });
  }
  return shapes;
}

// ── 收集 Task 目录（兼容两种布局：features/*/tasks 与旧的 projects/*/tasks）──
function taskDirs() {
  const found = [];
  const agentsRoot = join(HOME, "agents");
  if (!existsSync(agentsRoot)) return found;
  for (const agent of readdirSync(agentsRoot, { withFileTypes: true })) {
    if (!agent.isDirectory()) continue;
    const projectsRoot = join(agentsRoot, agent.name, "projects");
    if (!existsSync(projectsRoot)) continue;
    for (const project of readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const base = join(projectsRoot, project.name);
      const containers = [join(base, "tasks")];
      const featuresRoot = join(base, "features");
      if (existsSync(featuresRoot)) {
        for (const feature of readdirSync(featuresRoot, { withFileTypes: true })) {
          if (feature.isDirectory()) containers.push(join(featuresRoot, feature.name, "tasks"));
        }
      }
      for (const container of containers) {
        if (!existsSync(container)) continue;
        for (const task of readdirSync(container, { withFileTypes: true })) {
          if (!task.isDirectory() || !/^\d{4}/.test(task.name)) continue;
          found.push({ id: task.name, path: join(container, task.name), agent: agent.name, project: project.name });
        }
      }
    }
  }
  return found;
}

if (!AS_JSON) process.stderr.write(`扫 ${HOME} …（首次可能需要一两分钟）\n`);

const worktrees = [];
for (const t of taskDirs()) {
  const repo = join(t.path, "repo");
  const home = join(t.path, "home");
  const hasRepo = existsSync(repo);
  const hasHome = existsSync(home);
  if (!hasRepo && !hasHome) continue;
  worktrees.push({ ...t, repo, home, hasRepo, hasHome });
}

// 尺寸：整个家目录扫一遍，按目录取数（一次 du，见 scanDu 注释）
const duIndex = scanDu(HOME);
const sizeOf = (p) => duIndex.get(p) ?? 0;

const rows = worktrees.map((w) => {
  const repoBytes = w.hasRepo ? sizeOf(w.repo) : 0;
  const homeBytes = w.hasHome ? sizeOf(w.home) : 0;
  const deps = w.hasRepo ? depShape(w.repo) : [];
  const depReal = deps.filter((d) => d.kind === "real");
  let repoState;
  let homeState;
  if (!SKIP_GIT) {
    if (w.hasRepo) repoState = worktreeState(w.repo);
    if (w.hasHome) homeState = worktreeState(w.home);
  }
  const lastWrite = Math.max(repoState?.lastWrite ?? 0, homeState?.lastWrite ?? 0, latestMtime(w.path, 1));
  const cooling = Date.now() - lastWrite < COOLING_MS;
  const repoMerged = repoState?.merged === true;
  const repoDirty = repoState?.dirty ?? false;
  const homeMerged = homeState?.merged === true;
  const homeDirty = homeState?.dirty ?? false;
  // 可回收**只看 repo**：代码与依赖是工件；home/ 是 Task 文档真身，永远保留（只报“未提交”）
  const reclaimable = !SKIP_GIT && w.hasRepo && repoMerged && !repoDirty && !cooling;
  return {
    id: w.id,
    path: w.path,
    agent: w.agent,
    repoBytes,
    homeBytes,
    totalBytes: repoBytes + homeBytes,
    hasRepo: w.hasRepo,
    hasHome: w.hasHome,
    repoMerged,
    repoDirty,
    repoDirtyCount: repoState?.dirtyCount ?? 0,
    homeMerged,
    homeDirty,
    homeDirtyCount: homeState?.dirtyCount ?? 0,
    cooling,
    depReal: depReal.length > 0,
    depRealPaths: depReal.map((d) => join(w.repo, d.rel)),
    reclaimable,
  };
});

// ── 分项体积 ────────────────────────────────────────────────────────────
const total = sizeOf(HOME);
const repoBytesAll = rows.reduce((s, r) => s + r.repoBytes, 0);
const homeBytesAll = rows.reduce((s, r) => s + r.homeBytes, 0);
const depsRealBytes = rows.reduce((s, r) => s + r.depRealPaths.reduce((inner, p) => inner + sizeOf(p), 0), 0);
const worktreeSourceBytes = Math.max(0, repoBytesAll - depsRealBytes);

const referenceRoot = join(HOME, "reference");
const referenceItems = [];
if (existsSync(referenceRoot)) {
  for (const entry of readdirSync(referenceRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const p = join(referenceRoot, entry.name);
    let origin;
    try {
      origin = sh("git", ["remote", "get-url", "origin"], { cwd: p }).trim();
    } catch {
      origin = undefined;
    }
    referenceItems.push({ name: entry.name, path: p, bytes: sizeOf(p), origin });
  }
}
referenceItems.sort((a, b) => b.bytes - a.bytes);
const referenceBytes = referenceItems.reduce((s, r) => s + r.bytes, 0);
const referenceOrphan = referenceItems.filter((r) => r.origin === undefined);

const tmpRoot = join(HOME, "tmp");
const tmpItems = [];
const tmpChildren = [];
const tmpNow = Date.now();
if (existsSync(tmpRoot)) {
  for (const entry of readdirSync(tmpRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const p = join(tmpRoot, entry.name);
    // 日期布局 tmp/<purpose>/<YYYYMMDD>/（lifeos_reclaim 的 tmp scope 口径）：老化单元 = 日期子目录，
    // 每个日期子目录用自己的 mtime 判 stale；不再拿 purpose 自身 mtime 把整棵 tests 绑成一个寿命。
    const dateChildren = [];
    let entries = [];
    try {
      entries = readdirSync(p, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const child of entries) {
      if (!child.isDirectory() || !isDateSegment(child.name)) continue;
      const cp = join(p, child.name);
      let childMtime = 0;
      try {
        childMtime = statSync(cp).mtimeMs;
      } catch {
        continue; // 枚举后消失：不把幽灵列进子项
      }
      const row = {
        name: `${entry.name}/${child.name}`,
        purpose: entry.name,
        stamp: child.name,
        path: cp,
        bytes: sizeOf(cp),
        stale: tmpNow - childMtime > STALE_TMP_MS,
      };
      dateChildren.push(row);
      tmpChildren.push(row);
    }
    const dated = dateChildren.length > 0;
    let mtime = 0;
    try {
      mtime = statSync(p).mtimeMs;
    } catch {
      mtime = 0;
    }
    tmpItems.push({
      name: entry.name,
      path: p,
      bytes: sizeOf(p),
      stale: dated ? dateChildren.some((c) => c.stale) : tmpNow - mtime > STALE_TMP_MS,
      dated,
    });
  }
}
tmpItems.sort((a, b) => b.bytes - a.bytes);
tmpChildren.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
const tmpBytes = tmpItems.reduce((s, t) => s + t.bytes, 0);
// stale 老化单元：日期布局 = 每个超龄日期子目录；非日期布局 = purpose 自身（不重复计字节）。
const tmpStale = [
  ...tmpItems.filter((t) => !t.dated && t.stale),
  ...tmpChildren.filter((c) => c.stale),
].sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));

const sessionsBytes = (() => {
  let sum = 0;
  const agentsRoot = join(HOME, "agents");
  if (!existsSync(agentsRoot)) return 0;
  for (const agent of readdirSync(agentsRoot, { withFileTypes: true })) {
    if (!agent.isDirectory()) continue;
    const projectsRoot = join(agentsRoot, agent.name, "projects");
    if (!existsSync(projectsRoot)) continue;
    for (const project of readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      sum += sizeOf(join(projectsRoot, project.name, "sessions"));
    }
  }
  return sum;
})();

const runtimeNames = ["logs", "state", "attachments", "media", "memory", "cache", "projects", "users", "config", "interaction-harness", "workspaces", "runtime", "migrations", "venv-mlx", "tmp_auto"];
const runtime = runtimeNames
  .filter((n) => existsSync(join(HOME, n)))
  .map((n) => ({ name: n, bytes: sizeOf(join(HOME, n)) }))
  .sort((a, b) => b.bytes - a.bytes);
const runtimeBytes = runtime.reduce((s, r) => s + r.bytes, 0);
const gitBytes = sizeOf(join(HOME, ".git"));
// Task 目录里除 repo/ 与 home/ 之外的东西（evidence/ 过程资料为主）
const evidenceBytes = rows.reduce((s, r) => s + sizeOf(join(r.path, "evidence")), 0);

// ── 汇总 ────────────────────────────────────────────────────────────────
const reclaimable = rows.filter((r) => r.reclaimable).sort((a, b) => b.repoBytes - a.repoBytes);
const reclaimableBytes = reclaimable.reduce((s, r) => s + r.repoBytes, 0);
const dirtyRepoRows = rows.filter((r) => r.repoDirty).sort((a, b) => b.repoDirtyCount - a.repoDirtyCount);
const uncommittedDocRows = rows.filter((r) => r.homeDirty).sort((a, b) => b.homeDirtyCount - a.homeDirtyCount);
const coolingRows = rows.filter((r) => r.cooling && !r.repoDirty);
const realDepRows = rows.filter((r) => r.depReal);
const mergedStillPresent = rows.filter((r) => r.hasRepo && r.repoMerged);

const report = {
  home: HOME,
  generatedAt: new Date().toISOString(),
  totalBytes: total,
  breakdown: {
    depsRealBytes,
    worktreeSourceBytes,
    homeDocsBytes: homeBytesAll,
    sessionsBytes,
    evidenceBytes,
    referenceBytes,
    tmpBytes,
    runtimeBytes,
    gitBytes,
    unaccountedBytes: Math.max(0, total - (repoBytesAll + homeBytesAll + sessionsBytes + evidenceBytes + referenceBytes + tmpBytes + runtimeBytes + gitBytes)),
  },
  counts: {
    tasks: worktrees.length,
    repoWorktrees: rows.filter((r) => r.hasRepo).length,
    homeWorktrees: rows.filter((r) => r.hasHome).length,
    /** 判据 1：repo 分支已合并进 main、但工作区还在 */
    mergedStillPresent: mergedStillPresent.length,
    /** 判据 2：node_modules 是真实目录（不是软链） */
    realDepWorktrees: realDepRows.length,
    /** 判据 3：tmp/ 下超 30 天的老化单元（日期布局按日期子目录计） */
    staleTmp: tmpStale.length,
    dirtyRepoWorktrees: dirtyRepoRows.length,
    /** home 有未提交改动 = Task 文档还没进分支（不是清理对象，是风险） */
    uncommittedDocWorktrees: uncommittedDocRows.length,
    coolingWorktrees: coolingRows.length,
    reclaimableWorktrees: reclaimable.length,
    referenceOrphans: referenceOrphan.length,
  },
  reclaimable: reclaimable.map((r) => ({ id: r.id, path: r.path, repoPath: join(r.path, "repo"), agent: r.agent, bytes: r.repoBytes })),
  needsDecision: {
    dirtyRepo: dirtyRepoRows.map((r) => ({ id: r.id, path: r.path, repoPath: join(r.path, "repo"), agent: r.agent, dirtyCount: r.repoDirtyCount, bytes: r.repoBytes })),
    uncommittedDocs: uncommittedDocRows.map((r) => ({ id: r.id, path: r.path, agent: r.agent, dirtyCount: r.homeDirtyCount, bytes: r.homeBytes })),
    referenceOrphans: referenceOrphan.map((r) => ({ name: r.name, path: r.path, bytes: r.bytes })),
    staleTmp: tmpStale.map((t) => ({ name: t.name, path: t.path, bytes: t.bytes })),
  },
  reference: referenceItems.map((r) => ({ ...r, path: relative(HOME, r.path) })),
  tmp: tmpItems.map((t) => ({ ...t, path: relative(HOME, t.path) })),
  /** 日期布局的老化单元（C3）：tmp/<purpose>/<YYYYMMDD>/ 每个一个；非日期布局为空 */
  tmpChildren: tmpChildren.map((c) => ({ ...c, path: relative(HOME, c.path) })),
  runtime,
  biggestWorktrees: [...rows]
    .sort((a, b) => b.repoBytes - a.repoBytes)
    .slice(0, TOP)
    .map((r) => ({ id: r.id, path: r.path, repoBytes: r.repoBytes, repoMerged: r.repoMerged, repoDirty: r.repoDirty })),
};

// 不用 process.exit：stdout 是管道时，exit 会把未 flush 的输出截断（--json 实测被截在 53KB）
if (AS_JSON) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

// ── 人读输出 ────────────────────────────────────────────────────────────
if (!AS_JSON) {
const line = (s = "") => process.stdout.write(`${s}\n`);
line(`家目录：${HOME}`);
line("");
line("=== 总览 === ");
line(`总量 ${fmt(total)}（扫描 ${worktrees.length} 个 Task 目录）`);
line(`可回收（repo 已合并 + 干净 + 冷却期外） ${fmt(reclaimableBytes)} / ${reclaimable.length} 个 repo 工作区`);
const decideBytes =
  referenceOrphan.reduce((s, r) => s + r.bytes, 0) +
  tmpStale.reduce((s, t) => s + t.bytes, 0) +
  dirtyRepoRows.reduce((s, r) => s + r.repoBytes, 0);
line(`需你拍板 ${fmt(decideBytes)}（脏 repo / 无主克隆 / 超期 tmp）`);
line("");
line("=== 分项 ===");
const rowsOut = [
  ["工作区·实装依赖", report.breakdown.depsRealBytes, `${realDepRows.length} 个工作区`],
  ["工作区·源码", report.breakdown.worktreeSourceBytes, `${report.counts.repoWorktrees} 个 repo/`],
  ["Task 文档（home/）", report.breakdown.homeDocsBytes, `${report.counts.homeWorktrees} 个 home/（必须留）`],
  ["会话（sessions/）", report.breakdown.sessionsBytes, "必须留"],
  ["过程资料（evidence/）", report.breakdown.evidenceBytes, "按需留"],
  ["reference/", report.breakdown.referenceBytes, `${referenceItems.length} 个克隆`],
  ["tmp/", report.breakdown.tmpBytes, `${tmpItems.length} 项${tmpChildren.length > 0 ? `（${tmpChildren.length} 个日期子项）` : ""}`],
  ["运行态", report.breakdown.runtimeBytes, runtime.map((r) => r.name).join(" ")],
  [".git", report.breakdown.gitBytes, "历史，不可回收"],
  ["未归类", report.breakdown.unaccountedBytes, ""],
];
for (const [name, bytes, note] of rowsOut) line(`  ${name.padEnd(18)} ${fmt(bytes).padStart(8)}  ${note}`);
line("");
if (tmpChildren.length > 0) {
  line("=== tmp/ 日期子项（tmp/<purpose>/<YYYYMMDD>/，按日期子目录 mtime 判超 30 天）===");
  for (const c of tmpChildren) line(`  ${fmt(c.bytes).padStart(8)}  ${c.name}  ${c.stale ? "超 30 天" : "未超龄"}`);
  line("");
}
line("=== 三行判据（全 0 即达标）===");
line(`  已合并且仍存在的 repo 工作区   ${report.counts.mergedStillPresent}`);
line(`  node_modules 是真实目录         ${report.counts.realDepWorktrees}`);
line(`  tmp/ 超过 30 天的目录           ${report.counts.staleTmp}`);
line("");
if (reclaimable.length > 0) {
  line(`=== 可回收 top ${Math.min(TOP, reclaimable.length)}（共 ${reclaimable.length} 个）===`);
  for (const r of reclaimable.slice(0, TOP)) line(`  ${fmt(r.repoBytes).padStart(8)}  ${r.agent}/${r.id}`);
  line("");
}
line("=== 需你拍板 ===");
line(`  脏 repo 工作区 ${dirtyRepoRows.length} 个（永不自动删，先存档或丢弃）`);
for (const r of dirtyRepoRows.slice(0, 10)) line(`    ${String(r.repoDirtyCount).padStart(5)} 处改动  ${fmt(r.repoBytes).padStart(8)}  ${r.id}`);
line(`  Task 文档未提交 ${uncommittedDocRows.length} 个 home/（不是清理对象，是风险：合并前得先提交）`);
for (const r of uncommittedDocRows.slice(0, 10)) line(`    ${String(r.homeDirtyCount).padStart(5)} 处改动  ${fmt(r.homeBytes).padStart(8)}  ${r.agent}/${r.id}`);
line(`  无 origin 的 reference ${referenceOrphan.length} 个`);
for (const r of referenceOrphan.slice(0, 10)) line(`    ${fmt(r.bytes).padStart(8)}  ${r.name}`);
line(`  超 30 天的 tmp ${tmpStale.length} 个`);
for (const t of tmpStale.slice(0, 10)) line(`    ${fmt(t.bytes).padStart(8)}  ${t.name}`);
line(`  冷却期内（24h）未判定 ${coolingRows.length} 个`);
line("");
line("清理用 scripts/home-clean.mjs（默认 dry-run）；--json 给 Agent 读。");
}
