// 建 Task 之后主区必须干净（2026-12-09 · Task 0005 · f-zczrijefjxbh）。
//
// 缺陷现场（`01-background.md` 三次复现）：`createTask` 的顺序是
// 「先自动存档主区 → 再建目录与工作区 → 最后登记 `feature.json.tasks[]`」，
// 登记发生在存档之后，于是共享层 `feature.json` 的写入没人收 —— 每建一条 Task，
// 主区就多一个未提交文件；紧接着 `lifeos_merge` 的家目录源必报 `dirty`。
//
// 断言原则（testing 2.15 / 2.26）：先断言"被测对象真的存在"（Task、登记条目），
// 再断言"主区干净"——否则"没写成功"会被当成"写干净了"。
//
// 隔离（testing 2.1）：全部用临时家目录 + 临时 git 仓，绝不碰 `~/.lifeos`。
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { installHome } from "../src/home.ts";
import { HOME_DIR } from "../src/task-worktree.ts";

const REPO = process.cwd();
const run = promisify(execFile);

async function git(cwd, args) {
  // `core.quotePath=false`：中文路径在输出里默认是八进制转义，任何按路径内容的断言都会永远为假。
  return (await run("git", ["-C", cwd, "-c", "core.quotePath=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { timeout: 60_000 })).stdout;
}

const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

/** 装一个临时家目录并把它 init 成 git 仓（协议前提：家目录是 git 仓才有工作区）。 */
async function installedGitHome() {
  const base = await mkdtemp(join(tmpdir(), "lifeos-main-clean-"));
  const home = join(base, "home");
  await installHome(REPO, home);
  await git(home, ["init", "-q", "-b", "main"]);
  await writeFile(join(home, ".gitignore"), await readFile(join(REPO, ".lifeos", ".gitignore"), "utf8"));
  await git(home, ["add", "-A"]);
  await git(home, ["commit", "-q", "-m", "init"]);
  return { base, home };
}

/**
 * 临时家目录 + 一个 Agent + 三个真实 feature（完成标准 1 需要「连建三条 Task」）。
 * 注意：`createFeature` 自己会写脏主区（这是它应有的行为），第一次建 Task 的存档步骤会收掉。
 */
async function freshHome() {
  const { home } = await installedGitHome();
  process.env.LIFEOS_HOME = home;
  const { createAgent } = await import("../src/agents.ts");
  await createAgent({ id: "lifeosagent", name: "Life Agent" });
  const { createFeature } = await import("../src/features.ts");
  const features = [];
  for (const title of ["干净一", "干净二", "干净三"]) {
    features.push(await createFeature({ title, projectId: "workspace", createdBy: "lifeosagent" }));
  }
  assert.ok(features.every((feature) => !("code" in feature)), `前置：feature 建失败 ${JSON.stringify(features)}`);
  return { home, featureIds: features.map((feature) => feature.featureId) };
}

const ctx = { agentId: "lifeosagent", projectId: "workspace" };
const COMMIT_SUBJECT = "chore: 建 Task 后登记（自动）";

test("MC-01 连建三条 Task（不同 feature）后主区为空，且有三次系统身份的登记提交", async () => {
  const { home, featureIds } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  const created = [];
  for (const [index, featureId] of featureIds.entries()) {
    const result = await createTask(ctx, { title: `第${index + 1}条`, type: "general", category: "G", featureId });
    assert.ok(!("code" in result), `第 ${index + 1} 条建失败：${JSON.stringify(result)}`);
    created.push(result);
  }

  /*
   * ① 先断言被测对象存在（testing 2.26）：每条登记都写进了它自己的共享 feature.json、文档都建在工作区里。
   * 不做这一步的话，「主区为空」可能只是因为压根没写——空集上的断言恒真。
   */
  for (const [index, entry] of created.entries()) {
    const featureId = featureIds[index];
    const file = join(home, "projects", "workspace", "features", featureId, "feature.json");
    assert.equal(await exists(file), true, `前置：共享 feature.json 应存在（${file}）`);
    const manifest = JSON.parse(await readFile(file, "utf8"));
    const ids = (Array.isArray(manifest.tasks) ? manifest.tasks : []).map((entry) => entry.taskId);
    assert.deepEqual(ids, [entry.task.id], `前置：登记条目必须是建出来的那条（实际 ${JSON.stringify(ids)}）`);
    assert.equal(await exists(join(entry.task.docPath, "task.md")), true, "前置：task.md 应建在工作区里");
  }

  // ② 完成标准 1：连建三条之后，主区 git status 为空
  assert.equal((await git(home, ["status", "--porcelain"])).trim(), "",
    "建完三条 Task 后主区应为空（feature.json 的登记必须被当场提交）");

  // ③ 提交来源可核对：消息固定、作者是系统身份（协议 §3.7「提交与署名」）
  const log = await git(home, ["log", "--format=%an <%ae>%x09%s"]);
  const registrations = log.split("\n").filter((line) => line.endsWith(`\t${COMMIT_SUBJECT}`));
  assert.equal(registrations.length, 3, `应有三条「${COMMIT_SUBJECT}」提交，实际：\n${log}`);
  assert.ok(registrations.every((line) => line.startsWith("Life OS <lifeos@localhost>")),
    `登记提交的作者必须是系统身份，实际：${JSON.stringify(registrations)}`);

  // ④ 成功路径不该往 skipped 里塞噪音
  for (const entry of created) {
    const noisy = (entry.skipped ?? []).filter((line) => line.includes("自动提交"));
    assert.deepEqual(noisy, [], `成功时不该有提交失败提示：${JSON.stringify(entry.skipped)}`);
  }
});

test("MC-02′ 建完提交后合并：家目录源合入，合并后主区干净", async () => {
  const { home, featureIds } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");
  const { mergeTask } = await import("../src/task-merge.ts");

  const created = await createTask(ctx, { title: "建完就合", type: "general", category: "G", featureId: featureIds[0] });
  assert.ok(!("code" in created), `createTask 失败：${JSON.stringify(created)}`);
  assert.equal(await exists(join(created.task.docPath, "task.md")), true, "前置：task.md 应存在");

  // 旧形态随 P1′ 废弃，由 MC-02′ 覆盖：旧行为是“建 Task 后立刻合并就能合入”——
  // 那是因为合并前偷偷跑了一次 git add -A 存档。现在合并只认**提交**，
  // 所以提交这一步必须显式做（MC-02″ 守着“不提交就被拒”）。
  const worktree = join(created.task.path, HOME_DIR);
  await git(worktree, ["add", "-A"]);
  await git(worktree, ["commit", "-q", "-m", "Task 文档"]);

  const result = await mergeTask(created.task.path);
  const homeStep = result.steps.find((step) => step.kind === "home");
  assert.ok(homeStep !== undefined, `mergeTask 必须给出家目录源的结果：${JSON.stringify(result)}`);
  assert.equal(homeStep.status, "merged", `提交后应能合入 —— 家目录源：${JSON.stringify(homeStep)}`);
  assert.equal((await git(home, ["status", "--porcelain"])).trim(), "", "合并后主区也应干净");
  // 文档真的进了主区（不是“合了个空还报成功”）
  assert.equal(await exists(join(created.task.path, "task.md")), true, "合并后主区应有 Task 文档");
});

test("MC-02″ 建完不提交就合并：worktree-dirty，主区不出现文档、工作区不删", async () => {
  const { home, featureIds } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");
  const { mergeTask } = await import("../src/task-merge.ts");

  const created = await createTask(ctx, { title: "不提交就合", type: "general", category: "G", featureId: featureIds[0] });
  assert.ok(!("code" in created), `createTask 失败：${JSON.stringify(created)}`);
  const worktree = join(created.task.path, HOME_DIR);
  const before = (await git(home, ["rev-list", "--count", "HEAD"])).trim();

  const result = await mergeTask(created.task.path);
  const homeStep = result.steps.find((step) => step.kind === "home");
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(homeStep.status, "worktree-dirty", `未提交必须被拒 —— 家目录源：${JSON.stringify(homeStep)}`);

  // 清单必须逐文件列出（porcelain 默认把整个未跟踪目录折成一行 `?? <dir>/`，
  // 那样用户拿不到文件名，没法逐条 git add —— 所以闸门用的是 -uall）
  const relTaskDir = created.task.docPath.slice(worktree.length + 1);
  assert.ok(homeStep.dirtyFiles.includes(`${relTaskDir}/task.md`),
    `清单里必须有 task.md（实际：${JSON.stringify(homeStep.dirtyFiles)}）`);
  // 三条后置事实：没合入 / 没删工作区 / 没替用户造提交
  assert.equal(await exists(join(created.task.path, "task.md")), false, "没合入：主区不该出现文档");
  assert.equal(await exists(worktree), true, "被拒时工作区必须还在");
  assert.equal((await git(home, ["rev-list", "--count", "HEAD"])).trim(), before, "不得替用户造提交");
});

test("MC-03 登记失败：不产生登记提交，skipped 说清原因", async () => {
  const { home, featureIds } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");
  const sharedDir = join(home, "projects", "workspace", "features", featureIds[0]);
  assert.equal(await exists(join(sharedDir, "feature.json")), true, "前置：共享 feature.json 应存在");

  // 走真实失败路径：共享 feature 目录设成只读（与 feature-register-failure 同一手法）
  const before = (await stat(sharedDir)).mode;
  await chmod(sharedDir, 0o500);
  let created;
  try {
    created = await createTask(ctx, { title: "登记失败", type: "general", category: "G", featureId: featureIds[0] });
  } finally {
    await chmod(sharedDir, before);   // 断言前必须还原，否则后续读取也会失败
  }

  // ① 建 Task 本身不能被阻断
  assert.ok(created !== undefined && !("code" in created), `createTask 不该失败：${JSON.stringify(created)}`);
  assert.equal(await exists(join(created.task.docPath, "task.md")), true, "前置：Task 本身应建出来");

  // ② 登记真的失败了（不是假失败）
  const manifest = JSON.parse(await readFile(join(sharedDir, "feature.json"), "utf8"));
  assert.deepEqual(manifest.tasks ?? [], [], "只读时确实没写上");

  // ③ 没有登记提交（没有改动可提交时不能造空提交）
  const log = await git(home, ["log", "--format=%s"]);
  assert.ok(!log.split("\n").includes(COMMIT_SUBJECT), `登记失败时不该有「${COMMIT_SUBJECT}」提交：\n${log}`);

  // ④ 原因走 skipped 通道（沿用既有登记失败的那一条，不另造新话术）
  assert.ok((created.skipped ?? []).some((line) => line.includes("tasks[]")),
    `skipped 必须说清登记没写上：${JSON.stringify(created.skipped)}`);

  // ⑤ 主区也不该多出别的脏文件
  assert.equal((await git(home, ["status", "--porcelain"])).trim(), "", "登记失败也不该留下其它脏文件");
});

test("MC-04 f-default 跳过登记：不触发这次提交", async () => {
  const { home } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  const created = await createTask(ctx, { title: "默认归属", type: "general", category: "G" });
  assert.ok(!("code" in created), `createTask 失败：${JSON.stringify(created)}`);
  assert.equal(created.task.featureId, "f-default", "前置：没传 featureId 就归 f-default");
  assert.equal(await exists(join(created.task.docPath, "task.md")), true, "前置：Task 应建出来");

  const log = await git(home, ["log", "--format=%s"]);
  assert.ok(!log.split("\n").includes(COMMIT_SUBJECT), `f-default 不登记，就不该有登记提交：\n${log}`);
  assert.equal((await git(home, ["status", "--porcelain"])).trim(), "", "主区应干净");
});

test("MC-05 commitMainPaths 只提交给定的那一条路径（不是 add -A）", async () => {
  const { home, featureIds } = await freshHome();
  const { commitMainPaths } = await import("../src/task-worktree.ts");

  // 用户在主区另有一条未提交改动：这次提交不得把它卷进来
  await writeFile(join(home, "user-draft.md"), "用户的草稿\n");
  const dir = join("projects", "workspace", "features", featureIds[0]);
  const rel = join(dir, "feature.json");
  // 前置：这条路径此刻确实是脏的（createFeature 刚写过、还没提交）。
  // 注意 porcelain 对**整目录未跟踪**的情况折叠成 `?? <dir>/`，不是逐文件列出。
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(await git(home, ["status", "--porcelain"]), new RegExp(`\\?\\? ${escape(dir)}/`),
    "前置：feature 目录（含 feature.json）应处于未提交状态");

  const outcome = await commitMainPaths(home, [rel], "chore: 只提交一条（测试）");
  assert.deepEqual(outcome, { committed: true }, `应提交成功：${JSON.stringify(outcome)}`);

  // 提交内容恰好只有那一条
  const files = (await git(home, ["show", "--name-only", "--format=", "HEAD"])).trim().split("\n").filter((line) => line !== "");
  assert.deepEqual(files, [rel], `提交里只该有这一条路径，实际：${JSON.stringify(files)}`);

  // 用户的草稿原样留在主区、仍未提交（不替用户提交他的改动）
  const status = await git(home, ["status", "--porcelain"]);
  assert.ok(status.split("\n").includes("?? user-draft.md"), `用户草稿必须仍未提交：${status}`);
  assert.equal(await readFile(join(home, "user-draft.md"), "utf8"), "用户的草稿\n");
  const inCommit = await git(home, ["ls-tree", "-r", "--name-only", "HEAD"]);
  assert.ok(!inCommit.split("\n").includes("user-draft.md"), "用户草稿不该被卷进任何提交");

  // 没有改动时不造空提交（幂等）
  const again = await commitMainPaths(home, [rel], "chore: 只提交一条（测试）");
  assert.deepEqual(again, { committed: false }, `没改动时不该再提交：${JSON.stringify(again)}`);
});
