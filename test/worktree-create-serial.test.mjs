// 建工作区的串行化 + 身份写入的失败可见性（Task 0004 · 任务书 P3 §5 的 WT-01 至 WT-05）。
//
// 要证明的**行为**（不是实现）：
//   WT-01 仓未开 worktreeConfig 且 `.git/config.lock` 残留 → 身份写入失败，原因含 git 的原话
//   WT-02 仓已开 worktreeConfig 且锁残留 → 已开就不写，身份写入成功（读不需要锁）
//   WT-03 `withRepoLock`：同键串行、不同键重叠（正向对照）
//   WT-04 同一个 Agent 8 路并发 createTask × 3 轮 → 每个工作区身份都对
//   WT-05 失败会写一行 `工作区身份写入失败` 到运行日志，带 agentId 与原因
//
// 隔离（specs/code/testing/testing.md 2.1）：临时家目录 + 临时全局 gitconfig，绝不碰 ~/.lifeos。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { installHome } from "../src/home.ts";
import { flushLogs } from "../src/logging.ts";
import { createFeature } from "../src/features.ts";
import { createTask } from "../src/tasks.ts";
import { applyWorktreeIdentity, readWorktreeIdentity } from "../src/worktree-identity.ts";

// `withRepoLock` 只在 WT-03 用：动态取，避免实现还没导出时整个文件 import 失败
// 连 WT-01 / WT-02 的红都看不到（先红后绿要的是每条用例各自的红）。
let withRepoLock;

const run = promisify(execFile);

/** 一份临时的“用户全局身份”，隔离掉本机真实的 ~/.gitconfig。 */
async function tempGlobal(base) {
  const path = join(base, "gitconfig-global");
  await writeFile(path, "[user]\n\tname = real-user\n\temail = real@example.com\n");
  return path;
}

async function git(cwd, args, globalPath) {
  return (await run("git", ["-C", cwd, "-c", "core.quotePath=false", ...args], {
    timeout: 120_000,
    env: { ...process.env, GIT_CONFIG_GLOBAL: globalPath, GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout;
}

/** 临时家目录 + 临时全局 gitconfig；`LIFEOS_HOME` 指过去（src 里的 git 也继承全局隔离）。 */
async function isolatedBase(prefix) {
  const base = await mkdtemp(join(tmpdir(), prefix));
  const globalPath = await tempGlobal(base);
  process.env.GIT_CONFIG_GLOBAL = globalPath;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  return { base, globalPath };
}

/** 一个装在临时目录里的家目录仓（协议前提：家目录是 git 仓才有工作区）。 */
async function installedGitHome(base, globalPath) {
  const home = join(base, "home");
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  await git(home, ["init", "-q", "-b", "main"], globalPath);
  await writeFile(join(home, ".gitignore"), await readFile(join(process.cwd(), ".lifeos", ".gitignore"), "utf8"));
  await git(home, ["add", "-A"], globalPath);
  await git(home, ["commit", "-q", "-m", "init"], globalPath);
  return home;
}

/** 一个只有 README 的项目仓。 */
async function projectRepo(base, globalPath) {
  const repo = join(base, "proj");
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, "README.md"), "# proj\n");
  await git(repo, ["init", "-q", "-b", "main"], globalPath);
  await git(repo, ["add", "-A"], globalPath);
  await git(repo, ["commit", "-q", "-m", "init"], globalPath);
  return repo;
}

const lockOf = (repo) => join(repo, ".git", "config.lock");

// ── WT-01：未开扩展 + 锁 → 必须失败，且原因里要有 git 的原话 ───────────────────
//
// 活性：把 `failureDetail` 改回只取 `error.message` 的第一行 → reason 里不再有
// `could not lock config file`，本用例立刻红。
test("WT-01：.git/config.lock 残留、仓未开扩展 → ok:false，reason 含 git 原话", async () => {
  const { base, globalPath } = await isolatedBase("lifeos-serial-wt01-");
  const repo = await projectRepo(base, globalPath);
  const worktree = join(base, "wt-01");
  await git(repo, ["worktree", "add", "-q", worktree, "-b", "wt01", "main"], globalPath);
  // 前置：确实没开扩展（否则测的不是这一支）
  const extension = await run("git", ["-C", repo, "config", "--get", "extensions.worktreeConfig"], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: globalPath }, timeout: 30_000,
  }).then((r) => r.stdout.trim(), () => "");
  assert.equal(extension, "", "夹具要求：仓在调用前未开 extensions.worktreeConfig");

  await writeFile(lockOf(repo), "");
  const result = await applyWorktreeIdentity({ worktree, agentId: "coder" });
  await rm(lockOf(repo), { force: true });

  assert.equal(result.ok, false, "锁被占着时不能假装成功");
  assert.match(result.reason, /could not lock config file/, `原因必须带 git 的 stderr，实际：${result.reason}`);
  // 回执里的行动提示不变（协议 §3.7：失败必须把下一步说清）
  assert.match(result.reason, /-c user\.name=coder/);
  assert.match(result.reason, /-c user\.email=coder@lifeos\.local/);
});

// ── WT-02：已开扩展 + 锁 → 已开就不写仓公共配置，身份仍写成功 ─────────────────
//
// 活性：去掉 `applyWorktreeIdentity` 里的“先读后写”（恢复每次都 `config extensions… true`）→ 本用例红。
test("WT-02：.git/config.lock 残留、仓已开扩展 → ok:true，身份正确", async () => {
  const { base, globalPath } = await isolatedBase("lifeos-serial-wt02-");
  const repo = await projectRepo(base, globalPath);
  await git(repo, ["config", "extensions.worktreeConfig", "true"], globalPath);
  const worktree = join(base, "wt-02");
  await git(repo, ["worktree", "add", "-q", worktree, "-b", "wt02", "main"], globalPath);

  await writeFile(lockOf(repo), "");
  const result = await applyWorktreeIdentity({ worktree, agentId: "coder" });
  const read = await readWorktreeIdentity(worktree);
  await rm(lockOf(repo), { force: true });

  assert.deepEqual(result, { ok: true }, "扩展已开时读不需要锁，不能因为别处的锁而失败");
  assert.equal(read.extension, true);
  assert.equal(read.worktreeName, "coder");
  assert.equal(read.worktreeEmail, "coder@lifeos.local");
});

// ── WT-03：锁函数本身：同键串行；不同键必须能重叠（正向对照）──────────────────
//
// 活性：① 不串行（直接 `return work()`）→「第二个要等第一个」红；
//       ② 键去掉（全仓共用一把锁）→「不同键能重叠」红。
test("WT-03：withRepoLock 同键串行、不同键重叠", async () => {
  // 同键：第二个在第一个 resolve 之后才开始
  ({ withRepoLock } = await import("../src/task-worktree.ts"));
  const order = [];
  let releaseFirst = () => undefined;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const first = withRepoLock("repo-a", async () => {
    order.push("a-start");
    await firstGate;
    order.push("a-end");
  });
  const second = withRepoLock("repo-a", async () => {
    order.push("b-start");
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(order, ["a-start"], "同键的第二个不能在第一个结束前开始");
  releaseFirst();
  await first;
  await second;
  assert.deepEqual(order, ["a-start", "a-end", "b-start"]);

  // 不同键：a 还挂在锁里时，b 已经跑完（正向对照：证明键是按仓分的）
  let releaseHeld = () => undefined;
  const heldGate = new Promise((resolve) => { releaseHeld = resolve; });
  let heldStarted = false;
  const held = withRepoLock("repo-a", async () => {
    heldStarted = true;
    await heldGate;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(heldStarted, true, "第一个任务应已开始");
  const other = withRepoLock("repo-b", async () => "done");
  // 带超时：键被去掉（全仓共用一把）时这里会永远等下去——测试要**变红**，不应挂住。
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), 1000); });
  try {
    assert.equal(await Promise.race([other, deadline]), "done", "不同键必须能重叠，不能被同一个仓的锁排住");
  } finally {
    clearTimeout(timer);
    releaseHeld();
  }
  await held;
  await other;
});

// ── WT-04：同 Agent 8 路并发 createTask × 3 轮 → 每个工作区身份都对 ─────────────
//
// 为什么用 **8 个不同 feature**：`createTask` 的编号锁按 agent×project×feature 分键，
// 同一个 feature 会被整段串行掉，压不出并发。
//
// 活性：去掉 `withRepoLock` 再跑 → 记录是否出现失败（可能复现不了，如实写；见本 Task 的 log.md）。
// 「没有存档失败」是同一条串行化的正向证据：8 路同时 `git add` 会抢 `.git/index.lock`。
test("WT-04：同 Agent 8 路并发 createTask × 3 轮，每个工作区身份都对", async () => {
  const { base, globalPath } = await isolatedBase("lifeos-serial-wt04-");
  const home = await installedGitHome(base, globalPath);
  const repo = await projectRepo(base, globalPath);
  await mkdir(join(home, "projects", "demo"), { recursive: true });
  await writeFile(join(home, "projects", "demo", "project.json"), JSON.stringify({ id: "demo", name: "demo", path: repo }));
  await mkdir(join(home, "agents", "lifeosagent", "projects", "demo"), { recursive: true });

  const features = [];
  for (let i = 0; i < 8; i += 1) {
    const created = await createFeature({ title: `并发-${i}`, projectId: "demo", createdBy: "lifeosagent" });
    assert.ok(!("code" in created), `createFeature 失败：${JSON.stringify(created)}`);
    features.push(created.featureId);
  }

  for (let round = 0; round < 3; round += 1) {
    const results = await Promise.all(features.map((featureId) => createTask(
      { agentId: "lifeosagent", projectId: "demo" },
      { title: `并发任务-${round}`, type: "general", category: "G", featureId },
    )));
    for (const [i, result] of results.entries()) {
      assert.ok(!("code" in result), `第 ${round} 轮 #${i} 建 Task 失败：${JSON.stringify(result)}`);
      const skipped = result.skipped ?? [];
      assert.equal(skipped.some((line) => line.includes("工作区身份写入失败")), false, `第 ${round} 轮 #${i} 身份不应失败：${JSON.stringify(skipped)}`);
      assert.equal(skipped.some((line) => line.includes("存档未完成")), false, `第 ${round} 轮 #${i} 存档不应失败：${JSON.stringify(skipped)}`);
      for (const dir of ["home", "repo"]) {
        const read = await readWorktreeIdentity(join(result.task.path, dir));
        assert.equal(read.extension, true, `第 ${round} 轮 #${i} ${dir}/ 必须已开 worktreeConfig`);
        assert.equal(read.worktreeName, "lifeosagent", `第 ${round} 轮 #${i} ${dir}/ 的 user.name`);
        assert.equal(read.worktreeEmail, "lifeosagent@lifeos.local", `第 ${round} 轮 #${i} ${dir}/ 的 user.email`);
      }
    }
  }
});

// ── WT-05：失败 → 运行日志有一行（带 agentId 与原因）─────────────────────────
//
// 活性：去掉 `identitySkipOf` 里的 `log.warn` → 本用例红（文件里没有那一行）。
test("WT-05：身份写入失败会进运行日志（带 agentId 与 git 原话）", async () => {
  const { base, globalPath } = await isolatedBase("lifeos-serial-wt05-");
  const home = await installedGitHome(base, globalPath);
  // 用**项目仓**制造失败：家目录那条路上，`git sparse-checkout set` 自己会初始化 worktree config，
  // 锁会先把它拦住（那是另一条失败路径，不是「身份写入失败」）。项目仓不跑 sparse-checkout。
  const repo = await projectRepo(base, globalPath);
  await mkdir(join(home, "projects", "demo"), { recursive: true });
  await writeFile(join(home, "projects", "demo", "project.json"), JSON.stringify({ id: "demo", name: "demo", path: repo }));
  await mkdir(join(home, "agents", "lifeosagent", "projects", "demo"), { recursive: true });

  await writeFile(lockOf(repo), "");
  const created = await createTask({ agentId: "lifeosagent", projectId: "demo" }, { title: "日志", type: "general", category: "G" });
  await rm(lockOf(repo), { force: true });

  assert.ok(!("code" in created), `createTask 失败：${JSON.stringify(created)}`);
  assert.equal((created.skipped ?? []).some((line) => line.includes("工作区身份写入失败")), true, `回执应带原因：${JSON.stringify(created.skipped)}`);

  await flushLogs();
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const file = join(home, "logs", `backend-${today}.jsonl`);
  const rows = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const row = rows.find((line) => line.msg === "工作区身份写入失败");
  assert.ok(row, `日志里应有「工作区身份写入失败」：${JSON.stringify(rows.slice(-3))}`);
  assert.equal(row.level, "warn");
  assert.equal(row.module, "task-worktree");
  assert.equal(row.fn, "identity");
  assert.equal(row.agentId, "lifeosagent");
  assert.equal(row.details.worktree, join(created.task.path, "repo"));
  assert.match(row.details.reason, /could not lock config file/);
});
