#!/usr/bin/env node
/**
 * 家目录清理（**默认 dry-run**，`--apply` 才真的删）。
 *
 *   node scripts/home-clean.mjs                    # 只看计划：列出将删的 repo 工作区
 *   node scripts/home-clean.mjs --include-dirty    # 连脏 repo 也算进来（删除前逐个存档）
 *   node scripts/home-clean.mjs --apply            # 执行
 *   node scripts/home-clean.mjs --apply --include-dirty
 *   node scripts/home-clean.mjs --archive <dir>    # 存档目录（默认 <home>/tmp/home-clean-archive/<时间戳>）
 *   node scripts/home-clean.mjs --home <dir>       # 测试用
 *
 * 它**只删 `<taskDir>/repo`**（项目仓工作区），永远不碰 `home/`（Task 文档真身）。
 *
 * 判据来自 `home-audit.mjs --json`（唯一口径，不在这里重写第二份）：
 *   - 默认删：分支已合并 + 工作区干净 + 冷却期外
 *   - `--include-dirty`：再加"脏 repo"这一类，且**先存档再删**（patch + 未跟踪文件 tar + status 快照）
 *   - 冷却期内的、home 工作区、reference/tmp：一律不动
 *
 * 删除方式：`git -C <仓主区> worktree remove --force <path>` + `git worktree prune`
 * （与 `src/task-worktree.ts` 的 removeWorktree 同一做法：分支与历史保留，可 `worktree add` 重建）
 */
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const args = process.argv.slice(2);
const optValue = (name) => {
  const hit = args.find((a) => a.startsWith(`${name}=`));
  if (hit !== undefined) return hit.slice(name.length + 1);
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const HOME = optValue("--home") ?? process.env.LIFEOS_HOME?.trim() ?? join(homedir(), ".lifeos");
const APPLY = args.includes("--apply");
const INCLUDE_DIRTY = args.includes("--include-dirty");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const ARCHIVE_DIR = optValue("--archive") ?? join(HOME, "tmp", "home-clean-archive", STAMP);
const ONLY = optValue("--only");
const AUDIT_FILE = optValue("--audit-file");

const fmt = (bytes) => {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}G`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)}M`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)}K`;
  return `${bytes}B`;
};
const run = (cmd, cmdArgs, opts = {}) =>
  execFileSync(cmd, cmdArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024, ...opts });

if (!existsSync(HOME)) {
  console.error(`家目录不存在：${HOME}`);
  process.exit(2);
}

// ── 1 取口径：直接复用 audit 的 --json，不写第二份判据 ────────────────────
let report;
if (AUDIT_FILE !== undefined) {
  report = JSON.parse(readFileSync(AUDIT_FILE, "utf8"));
} else {
  process.stderr.write("跑 home-audit --json 取口径（约 3 分钟）…\n");
  const auditRaw = spawnSync(process.execPath, [join(import.meta.dirname, "home-audit.mjs"), "--json", "--home", HOME], {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (auditRaw.status !== 0) {
    console.error("home-audit 失败：\n" + String(auditRaw.stderr ?? ""));
    process.exit(3);
  }
  report = JSON.parse(auditRaw.stdout);
  mkdirSync(join(HOME, "tmp", "home-clean-archive"), { recursive: true });
  writeFileSync(join(HOME, "tmp", "home-clean-archive", "audit-latest.json"), auditRaw.stdout);
}

if (args.includes("--save-audit")) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(0);
}

// ── 2 选目标 ────────────────────────────────────────────────────────────
const cwd = process.cwd();
const isAncestorOfCwd = (p) => cwd === p || cwd.startsWith(`${resolve(p)}/`);

const targets = [];
for (const item of report.reclaimable) {
  targets.push({ ...item, kind: "clean" });
}
if (INCLUDE_DIRTY) {
  for (const item of report.needsDecision.dirtyRepo) {
    targets.push({ ...item, kind: "dirty" });
  }
}

const skipped = [];
const selected = [];
for (const t of targets) {
  if (t.repoPath === undefined) {
    skipped.push({ ...t, why: "缺少 repoPath（audit 版本旧）" });
    continue;
  }
  if (ONLY !== undefined && !`${t.agent}/${t.id}`.includes(ONLY)) continue;
  if (isAncestorOfCwd(t.repoPath)) {
    skipped.push({ ...t, why: "当前进程所在的工作区" });
    continue;
  }
  selected.push(t);
}
selected.sort((a, b) => b.bytes - a.bytes);

// ── 3 工作区 → 仓主区（删 worktree 必须从这个仓执行）─────────────────────
function repoMainOf(worktreePath) {
  const match = worktreePath.match(/\/agents\/([^/]+)\/projects\/([^/]+)\//);
  if (match === null) return undefined;
  const projectId = match[2];
  const projectJson = join(HOME, "projects", projectId, "project.json");
  if (!existsSync(projectJson)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(projectJson, "utf8"));
    return parsed.path ?? undefined;
  } catch {
    return undefined;
  }
}

// ── 4 存档（只对脏工作区）───────────────────────────────────────────────
const safeName = (s) => s.replace(/[^\w.-]+/g, "_").slice(0, 120);

function archive(worktree) {
  mkdirSync(ARCHIVE_DIR, { recursive: true });
  const base = join(ARCHIVE_DIR, `${safeName(worktree.agent)}-${safeName(worktree.id)}`);
  const repo = worktree.repoPath;
  let saved = [];
  // 4.1 tracked 改动（含已暂存）：直接写文件，不经过内存缓冲（大仓会撑爆）
  const patchPath = `${base}.patch`;
  const fd = openSync(patchPath, "w");
  try {
    execFileSync("git", ["-C", repo, "diff", "HEAD", "--binary"], { stdio: ["ignore", fd, "pipe"], maxBuffer: 1024 * 1024 * 1024 });
    saved.push(patchPath);
  } catch {
    // diff 失败也要保住 status 快照，由上层决定是否继续
  } finally {
    closeSync(fd);
  }
  // 4.2 未跟踪文件
  const untracked = execFileSync("git", ["-C", repo, "ls-files", "--others", "--exclude-standard", "-z"], {
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (untracked.length > 0) {
    const tarPath = `${base}.untracked.tgz`;
    const tar = spawnSync("tar", ["-czf", tarPath, "--null", "-T", "-"], { cwd: repo, input: untracked, encoding: "buffer" });
    if (tar.status === 0) saved.push(tarPath);
  }
  // 4.3 状态快照（人读）
  const statusPath = `${base}.status.txt`;
  const status = execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const head = execFileSync("git", ["-C", repo, "log", "-1", "--oneline"], { encoding: "utf8" }).trim();
  writeFileSync(statusPath, `# ${worktree.agent}/${worktree.id}\n# HEAD: ${head}\n# 归档: ${new Date().toISOString()}\n\n${status}`);
  saved.push(statusPath);
  return saved;
}

// ── 5 执行 ──────────────────────────────────────────────────────────────
const planBytes = selected.reduce((s, t) => s + t.bytes, 0);
const dirtyCount = selected.filter((t) => t.kind === "dirty").length;

process.stdout.write(`家目录：${HOME}\n`);
process.stdout.write(`候选 ${selected.length} 个 repo 工作区（其中脏 ${dirtyCount} 个），合计 ${fmt(planBytes)}\n`);
if (skipped.length > 0) process.stdout.write(`跳过 ${skipped.length} 个（当前进程所在工作区）\n`);
if (!INCLUDE_DIRTY && report.needsDecision.dirtyRepo.length > 0) {
  process.stdout.write(`另有 ${report.needsDecision.dirtyRepo.length} 个脏 repo 未纳入（要删加 --include-dirty，删前会先存档）\n`);
}
process.stdout.write("\n");

const results = [];
let freedBytes = 0;
let archivedCount = 0;

for (const [index, t] of selected.entries()) {
  const repoMain = repoMainOf(t.repoPath);
  const label = `${t.agent}/${t.id}`;
  process.stderr.write(`[${index + 1}/${selected.length}] ${label} …\n`);
  if (repoMain === undefined) {
    results.push({ label, ok: false, why: "找不到项目仓主区（project.json 缺 path）" });
    continue;
  }
  if (!APPLY) {
    results.push({ label, ok: true, why: `计划删除（${t.kind === "dirty" ? "先存档" : "干净"}）`, bytes: t.bytes });
    continue;
  }
  let archivedNote = "";
  if (t.kind === "dirty") {
    try {
      const saved = archive(t);
      archivedCount += 1;
      archivedNote = `（已存档 ${saved.length} 个文件 → ${ARCHIVE_DIR}）`;
    } catch (error) {
      results.push({ label, ok: false, why: `存档失败，跳过：${error.message}` });
      continue;
    }
  }
  try {
    // 不用 `git worktree remove --force`：实测它清一个 1G 工作区要 ~3 分钟（186 个 ≈ 9 小时）。
    // `rm -rf` 同量级 6 秒——之后统一 `git worktree prune` 清掉遗留的 admin 登记。
    // 分支与历史不受影响（这里只删目录）。
    rmSync(t.repoPath, { recursive: true, force: true, maxRetries: 1 });
  } catch (error) {
    results.push({ label, ok: false, why: `删除失败：${error.message}` });
    continue;
  }
  if (existsSync(t.repoPath)) {
    results.push({ label, ok: false, why: "删除后目录仍在" });
    continue;
  }
  freedBytes += t.bytes;
  results.push({ label, ok: true, why: `已删除${archivedNote}`, bytes: t.bytes });
}

// prune：同一仓只跑一次
if (APPLY) {
  const mains = new Set(selected.map((t) => repoMainOf(t.repoPath)).filter(Boolean));
  for (const main of mains) {
    try {
      run("git", ["-C", main, "worktree", "prune"]);
    } catch {
      /* prune 失败不影响已删结果 */
    }
  }
}

// ── 6 汇总 ──────────────────────────────────────────────────────────────
const okCount = results.filter((r) => r.ok).length;
const failCount = results.length - okCount;
const top = results.filter((r) => r.ok && r.bytes !== undefined).sort((a, b) => b.bytes - a.bytes).slice(0, 15);

process.stdout.write(APPLY ? "=== 已执行 ===\n" : "=== 计划（未执行，加 --apply 才删）===\n");
for (const r of top) process.stdout.write(`  ${fmt(r.bytes).padStart(8)}  ${r.label}\n`);
if (results.length > top.length) process.stdout.write(`  …还有 ${results.length - top.length} 个\n`);
process.stdout.write("\n");
process.stdout.write(`成功 ${okCount} 个${APPLY ? `，释放 ${fmt(freedBytes)}` : ""}${archivedCount > 0 ? `，存档 ${archivedCount} 个脏工作区 → ${ARCHIVE_DIR}` : ""}\n`);
if (failCount > 0) {
  process.stdout.write(`失败/跳过 ${failCount} 个：\n`);
  for (const r of results.filter((x) => !x.ok).slice(0, 30)) process.stdout.write(`  ${r.label}：${r.why}\n`);
}
if (!APPLY) process.stdout.write("\n确认无误后：node scripts/home-clean.mjs --apply" + (INCLUDE_DIRTY ? " --include-dirty" : "") + "\n");
