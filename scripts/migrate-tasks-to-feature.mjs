#!/usr/bin/env node
// 存量 Task 迁移：`tasks/` → `feature/f-default/tasks/`（协议 §6.5 的第二段落地）。
//
// 为什么存量全归 `f-default`（协议 §6.4）：
//   `f-default` 的成员是**算出来的**（"没登记在任何真实 feature 里的那些"），不是登记的。
//   所以迁移**不写 feature.json.tasks[]、不给 task.md 补 Feature: 行** —— 缺省即 f-default。
//   写了反而变成一份 156 条要维护的数据，且以后每建一个默认 Task 都要追加。
//
// 为什么用 `git worktree repair` 而不是 remove + add（实测的 git 事实）：
//   家目录工作区背后 `<home>/.git/worktrees/<name>/gitdir` 里写的是**绝对路径**，指向
//   `<taskDir>/home/.git`。搬目录后这条路径断了，但工作区里的文件（含未提交改动）完好。
//   `git worktree remove` 会**拒绝脏工作区**（实测 65 个工作区里 30 个有未提交改动），
//   加 `--force` 则丢改动。`repair` 只改元数据里的路径字符串，不碰工作区文件（man git-worktree：
//   "Running repair within the recently-moved worktree will reestablish the connection"）。
//
// 用法：
//   node scripts/migrate-tasks-to-feature.mjs --dry-run      只看要做什么
//   node scripts/migrate-tasks-to-feature.mjs                真跑（先停实例！）
//   node scripts/migrate-tasks-to-feature.mjs --verify       只校验迁移结果
import { execFile } from "node:child_process";
import { cp, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const HOME = process.env.LIFEOS_HOME ?? join(process.env.HOME ?? "", ".lifeos");
const TASKS_DIR_NAME = "tasks";
const DEFAULT_FEATURE = "f-default";
const TASK_DIR_RE = /^\d{4}-/;

const args = new Set(process.argv.slice(2));
const DRY = args.has("--dry-run");
const VERIFY_ONLY = args.has("--verify");

const log = (line = "") => console.log(line);
const log2 = (line = "") => (DRY ? console.log("[dry] " + line) : console.log(line));

async function isDir(path) {
  return (await stat(path).catch(() => undefined))?.isDirectory() === true;
}
async function isFile(path) {
  return (await stat(path).catch(() => undefined))?.isFile() === true;
}
async function subdirs(path) {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

/** skeleton 模板文字（与 project-skeleton.ts 同源：协议目录是唯一事实源）。
 *  家目录还没同步到新版 skeleton 时，用内置的最小文本并在输出里告警——
 *  否则迁移会在“找不到模板”上停住，而模板内容并不是这次迁移的重点。 */
const FALLBACK_SKELETON = {
  feature: "# feature/\n\n需求（协议 §3.7）：一个需求一个子目录，目录名就是 `featureId`（`f-` 开头）。\n\n- 共享层 `projects/<pid>/feature/` 是**权威**；Agent 层是**指针**；\n- `f-default` 是“没有需求归属”的落点（`feature.json` 里 `\"synthetic\": true`）。\n",
  tasks: "# tasks/\n\n任务根：每个 Task 一个目录，目录名 `<NNNN>-<标题>`。\n\n- 本目录属于**某个 feature**（协议 §6.5）；编号在**本 feature 内**连续、四位、不复用；\n- 默认 Task（`0001-default`）在 `f-default/tasks/` 下（协议 §6.1）。\n",
  docs: "# docs/\n\n这个需求（feature）的文档：要做什么、怎么拆、验收口径。\n",
  log: "# log\n\n只追加，不改写历史（协议 §3.8）。\n",
  cases: "# cases/\n\n按日期分文件，只追加（协议 §3.4）。\n",
  knowledge: "# knowledge/\n\n按主题组织的可复用知识（协议 §3.6）。\n",
  tools: "# tools/\n\n一个工具一个子目录，配说明书（协议 §3.5）。\n",
  todo: "# todo/\n\n一句话待办（协议 §3.9）。\n",
  specs: "# specs/\n\n按主题分目录的规范（协议 §3.3）。\n",
  "concept-space": "# 概念空间\n\n只解释词（协议 §3.2）。\n",
  flywheel: "# 飞轮\n\n可复用的经验（协议 §3.1）。\n",
};
const missingSkeletons = new Set();
async function skeleton(name) {
  const path = join(HOME, "interaction-harness", "skeleton", `${name}.md`);
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text !== undefined) return text;
  missingSkeletons.add(name);
  return FALLBACK_SKELETON[name] ?? `# ${name}\n\n（家目录 skeleton 未同步：interaction-harness/skeleton/${name}.md 不存在）\n`;
}
async function writeIfMissing(path, content) {
  await writeFile(path, content, { encoding: "utf8", mode: 0o600, flag: "wx" }).catch(() => {});
}

const FEATURE_ROOT_NOTE = () => skeleton("features");
const TASKS_NOTE = () => skeleton("tasks");
const DOCS_NOTE = () => skeleton("docs");
const LOG_NOTE = () => skeleton("log");
const COMMON = ["concept-space", "flywheel", "specs", "cases", "knowledge", "tools", "todo"];

/**
 * 建 `f-default` 的两层目录（与 `project-skeleton.ts` 的 `ensureDefaultFeature` 同形）。
 * create-only：已存在就什么都不改。
 */
async function ensureDefaultFeature(agentId, projectId) {
  const sharedRoot = join(HOME, "projects", projectId, "features");
  const agentRoot = join(HOME, "agents", agentId, "projects", projectId, "features");

  // 两个顶层目录各自的 AGENTS.md
  for (const root of [sharedRoot, agentRoot]) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeIfMissing(join(root, "AGENTS.md"), await FEATURE_ROOT_NOTE());
  }

  // 共享层（权威）：feature.json + docs/ + log.md + 全套子目录
  const shared = join(sharedRoot, DEFAULT_FEATURE);
  await mkdir(shared, { recursive: true, mode: 0o700 });
  await writeIfMissing(join(shared, "AGENTS.md"), await FEATURE_ROOT_NOTE());
  await writeIfMissing(join(shared, "feature.json"), JSON.stringify({
    schemaVersion: 1, id: DEFAULT_FEATURE, title: "默认", projectId,
    synthetic: true, tasks: [], createdBy: "system", createdAt: new Date().toISOString(),
  }, null, 2) + "\n");
  for (const name of COMMON) {
    const dir = join(shared, name);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeIfMissing(join(dir, "AGENTS.md"), await skeleton(name));
  }
  await writeIfMissing(join(shared, "specs", "index.json"), JSON.stringify({ schemaVersion: 1, specs: [] }, null, 2) + "\n");
  const docs = join(shared, "docs");
  await mkdir(docs, { recursive: true, mode: 0o700 });
  await writeIfMissing(join(docs, "AGENTS.md"), await DOCS_NOTE());
  await writeIfMissing(join(shared, "log.md"), await LOG_NOTE());

  // Agent 层（指针）：feature.json + tasks/
  const agentFeature = join(agentRoot, DEFAULT_FEATURE);
  await mkdir(agentFeature, { recursive: true, mode: 0o700 });
  await writeIfMissing(join(agentFeature, "AGENTS.md"), await FEATURE_ROOT_NOTE());
  await writeIfMissing(join(agentFeature, "feature.json"), JSON.stringify({
    schemaVersion: 1, id: DEFAULT_FEATURE, projectId, sharedPath: shared,
  }, null, 2) + "\n");
  const tasksRoot = join(agentFeature, "tasks");
  await mkdir(tasksRoot, { recursive: true, mode: 0o700 });
  await writeIfMissing(join(tasksRoot, "AGENTS.md"), await TASKS_NOTE());
}

/** 扫出所有 `agents/<a>/projects/<p>/tasks/<NNNN-*>`（旧位置）。 */
async function legacyTaskGroups() {
  const out = [];
  for (const agentId of await subdirs(join(HOME, "agents"))) {
    for (const projectId of await subdirs(join(HOME, "agents", agentId, "projects"))) {
      const base = join(HOME, "agents", agentId, "projects", projectId, TASKS_DIR_NAME);
      if (!await isDir(base)) continue;
      const names = (await subdirs(base)).filter((n) => TASK_DIR_RE.test(n));
      const stray = (await subdirs(base)).filter((n) => !TASK_DIR_RE.test(n));
      if (names.length > 0) out.push({ agentId, projectId, base, names, stray });
    }
  }
  return out;
}

/** Task 目录里所有工作区（含历史 `evidence/worktree`）。 */
async function worktreesOf(taskDir) {
  const out = [];
  for (const kind of ["home", "repo", "worktree"]) {
    const path = kind === "worktree" ? join(taskDir, "evidence", "worktree") : join(taskDir, kind);
    if (await isFile(join(path, ".git"))) out.push(path);
  }
  return out;
}

async function gitOrNull(cwd, gitArgs) {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...gitArgs], { maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim();
  } catch { return undefined; }
}

async function main() {
  log(`LIFEOS_HOME = ${HOME}`);
  log(`模式：${DRY ? "dry-run（不改任何东西）" : VERIFY_ONLY ? "只校验" : "真跑"}`);
  log();

  const groups = await legacyTaskGroups();
  const total = groups.reduce((n, g) => n + g.names.length, 0);

  if (!VERIFY_ONLY) {
    log("=".repeat(78));
    log(`一、要建的 f-default：${groups.length} 个 Agent × Project`);
    log("=".repeat(78));
    for (const group of groups) {
      const shared = join(HOME, "projects", group.projectId, "features", DEFAULT_FEATURE);
      const agentDir = join(HOME, "agents", group.agentId, "projects", group.projectId, "features", DEFAULT_FEATURE);
      const already = (await isFile(join(shared, "feature.json"))) && (await isDir(join(agentDir, TASKS_DIR_NAME)));
      log2(`  ${already ? "已存在" : "要建"}  ${group.agentId}/${group.projectId}  (${group.names.length} 条 Task)`);
      if (group.stray.length > 0) log(`      ⚠ 旧 tasks/ 里还有非 Task 目录（不搬）：${group.stray.join(", ")}`);
    }
    log();

    log("=".repeat(78));
    log(`二、要搬的 Task 目录：${total} 个`);
    log("=".repeat(78));
    const withWt = [];
    for (const group of groups) {
      for (const name of group.names) {
        const from = join(group.base, name);
        const to = join(HOME, "agents", group.agentId, "projects", group.projectId, "features", DEFAULT_FEATURE, TASKS_DIR_NAME, name);
        const wts = await worktreesOf(from);
        log2(`  mv  ${group.agentId}/${group.projectId}/${name}${wts.length > 0 ? `  [工作区 ${wts.length}]` : ""}`);
        if (wts.length > 0) withWt.push({ name, wts, from, to });
      }
    }
    log();
    log(`  其中有工作区、搬完要 repair 的 Task：${withWt.length} 个（共 ${withWt.reduce((n, w) => n + w.wts.length, 0)} 个工作区）`);
    log();

    if (DRY) {
      log("dry-run 结束：什么都没改。去掉 --dry-run 才是真跑。");
      return;
    }

    // ── 真跑 ────────────────────────────────────────────────────────────────
    log("=".repeat(78));
    log("三、开始执行");
    log("=".repeat(78));

    for (const group of groups) {
      await ensureDefaultFeature(group.agentId, group.projectId);
      log(`  ✓ f-default 就位：${group.agentId}/${group.projectId}`);
    }

    const moved = [];
    for (const group of groups) {
      const dest = join(HOME, "agents", group.agentId, "projects", group.projectId, "features", DEFAULT_FEATURE, TASKS_DIR_NAME);
      for (const name of group.names) {
        const from = join(group.base, name);
        const to = join(dest, name);
        if (await isDir(to)) {
          log(`  ⚠ 目标已存在，跳过（人工核）：${to}`);
          continue;
        }
        await rename(from, to);
        moved.push({ from, to });
        log(`  ✓ mv ${group.agentId}/${group.projectId}/${name}`);
      }
      // 旧 tasks/ 只剩非 Task 目录时才留它；空了就删（git 不跟踪空目录，但磁盘上留着会误导）
      const rest = await subdirs(group.base);
      if (rest.length === 0) await run("rmdir", [group.base]).catch(() => {});
      else log(`  ⚠ 旧 tasks/ 未删（还有 ${rest.join(", ")}）`);
    }
    log(`  共搬 ${moved.length} 个目录`);

    log();
    log("=".repeat(78));
    log("四、修工作区元数据（git worktree repair）");
    log("=".repeat(78));
    // 从"搬过去之后的工作区"里跑 repair：man git-worktree 明确这是重连的正确做法，
    // 且只改 `<repo>/.git/worktrees/<name>/gitdir` 里的路径字符串，不碰工作区文件。
    let repaired = 0;
    let failed = [];
    for (const item of withWt) {
      for (const oldWt of item.wts) {
        const rel = oldWt.slice(item.from.length);          // "/home" | "/repo" | "/evidence/worktree"
        const newWt = item.to + rel;
        const ok = await gitOrNull(newWt, ["worktree", "repair"]);
        const status = await gitOrNull(newWt, ["status", "--porcelain"]);
        if (ok !== undefined && status !== undefined) {
          repaired += 1;
        } else {
          // 退路：在主仓里指名修（家目录仓/项目仓各自一条）
          const mainRepo = rel.startsWith("/repo") ? await repoMainOf(newWt) : HOME;
          const fallback = mainRepo === undefined ? undefined : await gitOrNull(mainRepo, ["worktree", "repair", newWt]);
          const status2 = await gitOrNull(newWt, ["status", "--porcelain"]);
          if (status2 !== undefined) { repaired += 1; }
          else failed.push(newWt);
          void fallback;
        }
      }
    }
    log(`  ✓ 修复 ${repaired} 个工作区`);
    if (failed.length > 0) {
      log(`  ✖ 仍然失败 ${failed.length} 个（要人工处理）：`);
      for (const path of failed) log(`      ${path}`);
    }
  }

  // ── 校验 ──────────────────────────────────────────────────────────────────
  log();
  log("=".repeat(78));
  log("五、校验");
  log("=".repeat(78));
  const after = await legacyTaskGroups();
  const leftover = after.reduce((n, g) => n + g.names.length, 0);
  log(`  旧位置 tasks/ 下还剩 Task：${leftover} 个${leftover === 0 ? " ✓" : " ✖"}`);

  let newCount = 0;
  let missingTaskMd = 0;
  let features = 0;
  for (const agentId of await subdirs(join(HOME, "agents"))) {
    for (const projectId of await subdirs(join(HOME, "agents", agentId, "projects"))) {
      const featureRoot = join(HOME, "agents", agentId, "projects", projectId, "features");
      for (const fid of await subdirs(featureRoot)) {
        features += 1;
        const tasksRoot = join(featureRoot, fid, TASKS_DIR_NAME);
        for (const name of (await subdirs(tasksRoot)).filter((n) => TASK_DIR_RE.test(n))) {
          newCount += 1;
          const dir = join(tasksRoot, name);
          // 文档可能只在 home/ 工作区里（读侧穿透），两处都看
          const inMain = await isFile(join(dir, "task.md"));
          const inWt = await isFile(join(dir, "home", "agents", agentId, "projects", projectId, "features", fid, TASKS_DIR_NAME, name, "task.md"));
          if (!inMain && !inWt) missingTaskMd += 1;
        }
      }
    }
  }
  log(`  feature 目录总数：${features}（其中应该有 ${groups.length} 个 f-default）`);
  log(`  新位置 Task 总数：${newCount} 个${newCount === total ? " ✓" : `（迁移前 ${total}）`}`);
  log(`  两处都找不到 task.md 的：${missingTaskMd} 个${missingTaskMd === 0 ? " ✓" : " ✖"}`);
  if (missingSkeletons.size > 0) {
    log();
    log(`  ⚠ 家目录还没同步这几个 skeleton 模板（已用内置文本建目录）：`);
    log(`      ${[...missingSkeletons].join(", ")}`);
    log(`      同步方式：把仓库 .lifeos/interaction-harness/skeleton/ 里的同名文件拷进 ${join(HOME, "interaction-harness", "skeleton")}/`);
  }
  log();
  log("  接下来（由人跑）：");
  log("    pnpm home:check         # 结构校验");
  log("    pnpm test               # 全量测试");
  log("    pnpm build && 重启实例   # 用户实例");
}

/** 项目仓工作区背后那个 git 仓（`.git` 文件里的 `gitdir:` 指向 <repo>/.git/worktrees/<name>）。 */
async function repoMainOf(worktree) {
  const text = await readFile(join(worktree, ".git"), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  const match = /gitdir:\s*(.+)/.exec(text);
  if (match?.[1] === undefined) return undefined;
  const admin = match[1].trim();
  const at = admin.indexOf("/.git/worktrees/");
  return at === -1 ? undefined : admin.slice(0, at);
}

await main();
