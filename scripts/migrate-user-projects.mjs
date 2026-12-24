#!/usr/bin/env node
// M2 · 项目层并入（A4 · 05 手册 G3）：给 `agents/<ownerId>/projects/<pid>/` 补齐
// 源侧 `users/<ownerId>/projects/<pid>/` 列出的项目骨架（注入 `ensureAgentProjectLayer`，
// 骨架文字的唯一事实源仍是 `interaction-harness/skeleton/`，本脚本不另写文字）。
//
// 用法（在目标家目录上运行；LIFEOS_HOME 决定读写哪一份）：
//   LIFEOS_HOME=<家目录> node scripts/migrate-user-projects.mjs --dry-run
//   LIFEOS_HOME=<家目录> node scripts/migrate-user-projects.mjs --apply
//   可选 --owner-id=<id>：缺省从 `agents/*/agent.json` 的 `kind:"human"` 反查（必须唯一）。
//
// 规则（05 G3）：
//   - 范围 = 源侧 `users/<ownerId>/projects/` 的子目录（8 个；不含全局多出来的 longagentshare）；
//   - 只做增量：调 `ensureAgentProjectLayer` 建骨架（create-only）；**不写 project.json**；
//   - 模板 `AGENTS.md` 不搬；只搬非模板真实内容（`daily/ knowledge/ todo/ tools/` 下非 AGENTS.md 文件，实测为空）；
//   - 源侧保留（到 M4 才删）；幂等：重复 apply 新建清单为空。
// 输出 JSON（留档用）；退出码：0 成功 / 2 参数或环境错误 / 1 执行失败。
import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, join } from "node:path";

const USAGE = `用法：
  LIFEOS_HOME=<家目录> node scripts/migrate-user-projects.mjs --dry-run | --apply [--owner-id=<id>]

  --dry-run     只列清单（不写任何东西）：范围 pid、缺的目标项目、要建的骨架文件、非模板文件清单。
  --apply       调 ensureAgentProjectLayer 给每个 pid 建骨架（create-only），并输出新建清单（回滚依据）。
  --owner-id=   主人 human 实体的 id；缺省从 agents/*/agent.json 的 kind:"human" 反查（必须唯一）。
  --help        打印本用法。

规则：范围 = 源侧 users/<ownerId>/projects/ 的子目录；模板 AGENTS.md 不搬；不写 project.json；源侧保留。
`;

class UsageError extends Error {}
const fail = (message) => { throw new UsageError(message); };

/** 与 `src/project-skeleton.ts` 的 ensureAgentProjectLayer 产出同形的骨架文件清单（dry-run 预览用；apply 由该函数落盘）。 */
const SKELETON_FILES = [
  "AGENTS.md",
  "concept-space.md",
  "flywheel.md",
  "specs/AGENTS.md",
  "specs/index.json",
  "cases/AGENTS.md",
  "knowledge/AGENTS.md",
  "tools/AGENTS.md",
  "todo/AGENTS.md",
  "task-types/AGENTS.md",
  "memory/AGENTS.md",
  "sessions/AGENTS.md",
];

function parseArgs(argv) {
  let mode;
  let ownerId;
  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "--apply") {
      const next = arg === "--dry-run" ? "dry-run" : "apply";
      if (mode !== undefined && mode !== next) fail("--dry-run 与 --apply 只能给一个");
      mode = next;
      continue;
    }
    if (arg.startsWith("--owner-id=")) {
      ownerId = arg.slice("--owner-id=".length).trim();
      continue;
    }
    fail(`未知参数：${arg}`);
  }
  if (ownerId === "") fail("--owner-id 不能为空");
  if (mode === undefined) fail("需要 --dry-run 或 --apply（二选一）");
  return { mode, ownerId };
}

async function isDir(path) {
  return stat(path).then((info) => info.isDirectory(), () => false);
}

async function isFile(path) {
  return stat(path).then((info) => info.isFile(), () => false);
}

/** 目录下全部文件（相对路径，/ 分隔，sorted；不存在返回 []）。 */
async function walkFiles(root) {
  const out = [];
  const walk = async (dir, prefix) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  if (!(await isDir(root))) return [];
  await walk(root, "");
  return out.sort();
}

/** 目录下全部子目录（相对路径；不含根自身）。 */
async function walkDirs(root) {
  const out = [];
  const walk = async (dir, prefix) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      out.push(rel);
      await walk(join(dir, entry.name), rel);
    }
  };
  if (!(await isDir(root))) return [];
  await walk(root, "");
  return out.sort();
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const { mode, ownerId: explicitOwner } = parseArgs(argv);

  const home = process.env.LIFEOS_HOME?.trim();
  if (home === undefined || home === "") fail("需要 LIFEOS_HOME 指向目标家目录");

  const { findHumanOwnerIds } = await import("../src/migrations/users-id.ts");
  const { ensureAgentProjectLayer } = await import("../src/project-skeleton.ts");

  let ownerId = explicitOwner;
  if (ownerId === undefined) {
    const ids = await findHumanOwnerIds(home);
    if (ids.length !== 1) {
      fail(ids.length === 0
        ? 'agents/*/agent.json 里找不到 kind:"human" 的实体（工作区是否已 sparse 物化 agents/<owner>？）'
        : `agents/ 里有多个 human 实体（${ids.join(", ")}）：不猜，请显式 --owner-id`);
    }
    ownerId = ids[0];
  }

  const sourceRoot = join(home, "users", ownerId, "projects");
  const targetRoot = join(home, "agents", ownerId, "projects");

  const pids = (await readdir(sourceRoot, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
  if (pids.length === 0) fail(`源侧没有项目目录：${sourceRoot}（是否已 sparse 物化 users/<owner>/projects/*？）`);

  // 非模板文件 = 源侧除模板 AGENTS.md 以外的真实内容（05 G3：模板不搬，真实内容才搬；实测为空）。
  const nonTemplate = {};
  for (const pid of pids) {
    const files = await walkFiles(join(sourceRoot, pid));
    const real = files.filter((rel) => rel.split("/").pop() !== "AGENTS.md");
    if (real.length > 0) nonTemplate[pid] = real;
  }

  if (mode === "dry-run") {
    const existingTargets = [];
    const missingTargets = [];
    const skeletonToCreate = {};
    for (const pid of pids) {
      const target = join(targetRoot, pid);
      (await isDir(target) ? existingTargets : missingTargets).push(pid);
      const missing = [];
      for (const rel of SKELETON_FILES) {
        if (!(await isFile(join(target, rel)))) missing.push(rel);
      }
      if (missing.length > 0) skeletonToCreate[pid] = missing;
    }
    console.log(JSON.stringify({
      mode: "dry-run",
      ownerId,
      sourceRoot: `users/${ownerId}/projects`,
      targetRoot: `agents/${ownerId}/projects`,
      pids,
      existingTargets,
      missingTargets,
      skeletonToCreate,
      nonTemplateFiles: Object.entries(nonTemplate).flatMap(([pid, files]) => files.map((rel) => `${pid}/${rel}`)),
      note: "源侧保留；模板 AGENTS.md 不搬；不写 project.json；--dry-run 不写任何文件",
    }, null, 2));
    return 0;
  }

  // --apply：快照 → ensureAgentProjectLayer（8 个 pid）→ 复制非模板文件（create-only）→ 输出新建清单。
  const beforeFiles = new Set(await walkFiles(targetRoot));
  const beforeDirs = new Set(await walkDirs(targetRoot));
  const copied = [];
  for (const pid of pids) {
    const target = join(targetRoot, pid);
    await ensureAgentProjectLayer(target);
    const source = join(sourceRoot, pid);
    for (const rel of nonTemplate[pid] ?? []) {
      const from = join(source, rel);
      const to = join(target, rel);
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      try {
        await copyFile(from, to, fsConstants.COPYFILE_EXCL);
        copied.push(`agents/${ownerId}/projects/${pid}/${rel}`);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
    }
  }
  const afterFiles = await walkFiles(targetRoot);
  const afterDirs = await walkDirs(targetRoot);
  const newFiles = afterFiles.filter((rel) => !beforeFiles.has(rel)).map((rel) => `agents/${ownerId}/projects/${rel}`);
  const newDirs = afterDirs.filter((rel) => !beforeDirs.has(rel)).map((rel) => `agents/${ownerId}/projects/${rel}`);
  console.log(JSON.stringify({
    mode: "apply",
    ownerId,
    pids,
    newDirs,
    newFiles,
    copiedNonTemplateFiles: copied,
    summary: {
      pids: pids.length,
      newProjectDirs: pids.filter((pid) => !beforeDirs.has(pid)).length,
      newDirs: newDirs.length,
      newFiles: newFiles.length,
      copiedNonTemplateFiles: copied.length,
    },
    note: "源侧保留（到 M4 才删）；未写 project.json；幂等：再跑 newFiles=[]",
  }, null, 2));
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`migrate-user-projects: ${error.message}`);
    console.error(USAGE);
    process.exitCode = 2;
  } else {
    console.error(`migrate-user-projects: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
