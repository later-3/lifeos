// Task 的合并（协议 §3.7：合并只由用户触发）。
//
// 四条纪律各一条断言：干净合入 / 冲突回滚 / 主区脏就拒绝 / 工作区脏就拒绝 / 没有工作区就跳过。
// 最重要的一条是**冲突必须回滚**：留一个 conflict 状态的仓，用户后续每一步都是坑。
//
// 2026-12-22 · P1′：合并前不再「自动存档」（`git add -A`），两侧都必须**完全干净**才合。
// 所以下面每个用例的形状都由它自己造：要合一件事，先在工作区 `git commit`（旧形态靠存档，已废弃）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { installHome } from "../src/home.ts";
import { createTask } from "../src/tasks.ts";
import { mergeTask } from "../src/task-merge.ts";

const run = promisify(execFile);
const git = async (cwd, args) =>
  (await run("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { timeout: 60_000 })).stdout;
const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

async function installedGitHome() {
  const base = await mkdtemp(join(tmpdir(), "lifeos-merge-"));
  const home = join(base, "home");
  await installHome(process.cwd(), home);
  await git(home, ["init", "-q", "-b", "main"]);
  await writeFile(join(home, ".gitignore"), await readFile(join(process.cwd(), ".lifeos", ".gitignore"), "utf8"));
  await git(home, ["add", "-A"]);
  await git(home, ["commit", "-q", "-m", "init"]);
  return { base, home };
}

async function newTask(home, title) {
  process.env.LIFEOS_HOME = home;
  const created = await createTask({ agentId: "lifeosagent", projectId: "workspace" }, { title, category: "G", type: "general" });
  assert.ok(!("code" in created), JSON.stringify(created));
  return created.task;
}

/**
 * 工作区里提交全部改动。
 *
 * 旧形态（随 P1′ 废弃）：这些用例只 `writeFile`、不提交，合并前的「合入前存档」会把改动提交掉。
 * 现在合并要求工作区干净，所以“提交”这一步必须由用例显式做——它也是真实 Agent 要做的那一步。
 */
async function commitWorktree(worktree, message) {
  await git(worktree, ["add", "-A"]);
  await git(worktree, ["commit", "-q", "-m", message]);
}

test("干净合入：文档进主区、家目录工作区被删、仓里无残留登记", async () => {
  const { home } = await installedGitHome();
  const task = await newTask(home, "合入测试");
  const spec = join(task.path, "home", "projects", "workspace", "flywheel.md");
  await writeFile(spec, "# 飞轮（改过的）\n");
  await commitWorktree(join(task.path, "home"), "改飞轮");

  const result = await mergeTask(task.path);
  assert.equal(result.ok, true, JSON.stringify(result));
  const homeStep = result.steps.find((step) => step.kind === "home");
  assert.equal(homeStep.status, "merged");

  // 改动进了主区
  assert.match(await readFile(join(home, "projects", "workspace", "flywheel.md"), "utf8"), /改过的/);
  // Task 的文档也进了主区
  assert.equal(await exists(join(task.path, "task.md")), true, "合并后 Task 文档应在主区出现");
  // 工作区被删
  assert.equal(await exists(join(task.path, "home")), false, "合并后工作区应被删除");
  // 仓干净、无残留 worktree 登记
  assert.equal((await git(home, ["status", "--porcelain"])).trim(), "", "合并后主区应干净");
  assert.doesNotMatch(await git(home, ["worktree", "list"]), /合入测试/);
});

test("冲突：回滚并把冲突文件报出来，主区恢复原样（不留 conflict 状态）", async () => {
  const { home } = await installedGitHome();
  const task = await newTask(home, "冲突测试");
  const rel = join("projects", "workspace", "flywheel.md");

  // 工作区里改并提交（不提交会被脏门挡在 merge 之前，测不到冲突路径）
  await writeFile(join(task.path, "home", rel), "工作区版本\n");
  await commitWorktree(join(task.path, "home"), "工作区改 flywheel");
  // 主区里改同一行并提交（主区必须干净才允许合并）
  await writeFile(join(home, rel), "主区版本\n");
  await git(home, ["add", "-A"]);
  await git(home, ["commit", "-q", "-m", "main 侧改动"]);

  const result = await mergeTask(task.path);
  assert.equal(result.ok, false);
  const homeStep = result.steps.find((step) => step.kind === "home");
  assert.equal(homeStep.status, "conflict");
  assert.ok((homeStep.conflicts ?? []).some((path) => path.endsWith("flywheel.md")), JSON.stringify(homeStep));

  // 回滚：没有 MERGE_HEAD，主区内容仍是主区版本，工作区还在
  assert.equal(await exists(join(home, ".git", "MERGE_HEAD")), false, "冲突后必须 merge --abort");
  assert.match(await readFile(join(home, rel), "utf8"), /主区版本/);
  assert.equal(await exists(join(task.path, "home")), true, "冲突时不该删工作区");
});

test("主区脏：拒绝合并（main-dirty），不新建提交也不动工作区", async () => {
  const { home } = await installedGitHome();
  const task = await newTask(home, "脏主区");
  // 工作区先收干净：否则先命中的是 worktree-dirty（新 Task 的文档本来就未提交），
  // 测不到“主区脏”这一态。这一步同时说明**顺序**（工作区 → 主区）。
  await commitWorktree(join(task.path, "home"), "Task 文档");
  await writeFile(join(home, "dirty.txt"), "未提交\n");

  const result = await mergeTask(task.path);
  assert.equal(result.ok, false);
  const homeStep = result.steps.find((step) => step.kind === "home");
  assert.equal(homeStep.status, "main-dirty", JSON.stringify(homeStep));
  // 两态拆分的意义：报的是**主区**，并带上主区那几个文件（不是一句“dirty”）
  assert.deepEqual(homeStep.dirtyFiles, ["dirty.txt"], JSON.stringify(homeStep));
  assert.match(homeStep.message, /主区/, homeStep.message);
  assert.equal(await exists(join(home, "dirty.txt")), true, "不该动主区的脏文件");
  assert.equal(await exists(join(task.path, "home")), true, "不该删工作区");
});

test("工作区脏：未提交的新 Task 被拒（worktree-dirty），清单逐文件列出、主区不变", async () => {
  // 最常见的形态（M5）：`createTask` 之后文档全在未跟踪状态，直接点“合入”。
  // 旧行为是自动存档把它们提交掉；新行为必须拒绝——而且绝不能“提交空 → 合并成功 → 删工作区”。
  const { home } = await installedGitHome();
  const task = await newTask(home, "未提交就合");
  const worktree = join(task.path, "home");
  const before = (await git(home, ["rev-list", "--count", "HEAD"])).trim();

  const result = await mergeTask(task.path);
  assert.equal(result.ok, false, JSON.stringify(result));
  const homeStep = result.steps.find((step) => step.kind === "home");
  assert.equal(homeStep.status, "worktree-dirty", JSON.stringify(homeStep));
  assert.ok(Array.isArray(homeStep.dirtyFiles) && homeStep.dirtyFiles.length > 1, JSON.stringify(homeStep));
  assert.ok(homeStep.dirtyFiles.some((file) => file.endsWith("task.md")), JSON.stringify(homeStep.dirtyFiles));
  assert.equal(await exists(worktree), true, "被拒时工作区必须还在（删了文档就没了）");
  // 主区里不该出现这条 Task 的目录（`task.path` 是主区路径，工作区在它下面；文档只在工作区里）
  assert.equal(await exists(join(task.path, "task.md")), false, "主区不该出现这条 Task 的文档");
  assert.equal((await git(home, ["rev-list", "--count", "HEAD"])).trim(), before, "不得替用户造提交");
});

test("没有工作区：skipped，ok 仍为 true（不是错误）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-merge-none-"));
  process.env.LIFEOS_HOME = home;
  const taskDir = join(home, "agents", "a", "projects", "p", "features", "f-default", "tasks", "0001-old");
  await writeFile(join(home, "keep.txt"), "x\n");
  await git(home, ["init", "-q", "-b", "main"]).catch(() => undefined);

  const result = await mergeTask(taskDir);
  assert.equal(result.ok, true);
  assert.equal(result.steps.filter((step) => step.status === "skipped").length, 2);
});
