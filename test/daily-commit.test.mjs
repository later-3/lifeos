// 程序写主区的 daily 分片必须当场提交（2026-12-10 · Task 0061 · f-default · 缺陷 H6）。
//
// 缺陷现场（`01-background.md`）：`mergeWorktree` 用 `git status --porcelain` 判主区干净，
// `??` 也算脏。daily 分片由 `ensureDailyShard` 写进 `task.docPath`；默认 Task 没有家目录工作区时
// （存量形态，也是合并后工作区被删的稳态）docPath 就是主区，于是每写一天分片，下一次合并必报 dirty。
//
// 修法（02-design 选 A）：分片写完当场以系统身份只提交那一条路径，复用 `commitMainPaths`。
//
// 夹具要点：**先在非 git 家目录建默认 Task，再 git init** —— 这样默认 Task 没有家目录工作区，
// 分片落在主区。反过来（先 git init）会建出工作区，分片写工作区，根本复现不了缺陷。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { installHome } from "../src/home.ts";
import { flushLogs } from "../src/logging.ts";
import { HOME_DIR } from "../src/task-worktree.ts";
import { createTask, ensureDailyShard, ensureDefaultTask, localDate } from "../src/tasks.ts";
import { mergeTask } from "../src/task-merge.ts";

const REPO = process.cwd();
const run = promisify(execFile);
const ctx = { agentId: "lifeosagent", projectId: "workspace" };
const SHARD_DATE = "2031-01-02";   // 固定日期：不跟真实"今天"的存量分片撞
const COMMIT_SUBJECT = "chore: 当日分片（自动）";

async function git(cwd, args) {
  // `core.quotePath=false`：中文/特殊字符路径默认是八进制转义，按路径内容断言会永远为假。
  const { stdout } = await run("git", ["-C", cwd, "-c", "core.quotePath=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { timeout: 60_000 });
  return stdout;
}

const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

/**
 * 家目录是 git 仓，但默认 Task **没有家目录工作区** —— 主区形态（缺陷现场）。
 * 顺序不能反：`ensureDefaultTask` 在非 git 家目录里跑，`createHomeWorktree` 会跳过；
 * 之后再 `git init`，主区就带着一份没有工作区的默认 Task。
 */
async function mainOnlyHome() {
  const base = await mkdtemp(join(tmpdir(), "lifeos-daily-commit-"));
  const home = join(base, "home");
  await installHome(REPO, home);
  process.env.LIFEOS_HOME = home;
  // 模板自带 lifeosagent 与它的默认 Task（0001-default），所以这里不是"新建"，而是"取到"。
  const { createAgent } = await import("../src/agents.ts");
  const agent = await createAgent({ name: "Life Agent" });
  assert.equal("code" in agent, false, `前置：默认 Agent 应可用（${JSON.stringify(agent)}）`);
  const task = await ensureDefaultTask(ctx);
  assert.equal(task.id, "0001", "前置：模板里的默认 Task 就是 0001-default");
  assert.equal(await exists(join(task.path, HOME_DIR)), false, "夹具前提：默认 Task 没有家目录工作区");
  assert.equal(task.docPath, task.path, "夹具前提：文档读根就是主区");
  await git(home, ["init", "-q", "-b", "main"]);
  await writeFile(join(home, ".gitignore"), await readFile(join(REPO, ".lifeos", ".gitignore"), "utf8"));
  await git(home, ["add", "-A"]);
  await git(home, ["commit", "-q", "-m", "init"]);
  return { base, home, task };
}

test("DL-1 写 daily 后主区干净，且是一条只含该分片的系统身份提交", async () => {
  const { home } = await mainOnlyHome();
  const before = Number((await git(home, ["rev-list", "--count", "HEAD"])).trim());

  const { file, commitSkipped } = await ensureDailyShard(ctx, SHARD_DATE);

  // ① 先断言被测对象存在（testing 2.26）：分片真的写出来了，才谈"主区是否干净"。
  assert.equal(await readFile(file, "utf8"), `# ${SHARD_DATE}\n\n`, "前置：分片内容就是标题");
  assert.equal(commitSkipped, undefined, `成功路径不该报提交失败：${commitSkipped ?? ""}`);
  assert.equal((await git(home, ["status", "--porcelain"])).trim(), "",
    "写完分片后主区应干净（修前是 `?? agents/…/daily/<日期>.md`）");

  // ② 提交来源可核对：作者是系统身份、消息固定、只含分片这一条路径（不是 -A）。
  assert.equal(Number((await git(home, ["rev-list", "--count", "HEAD"])).trim()), before + 1, "应恰好新增一条提交");
  const author = (await git(home, ["log", "-1", "--format=%an <%ae>"])).trim();
  assert.equal(author, "Life OS <lifeos@localhost>", "分片提交必须用系统存档身份（协议 §3.7）");
  assert.equal((await git(home, ["log", "-1", "--format=%s"])).trim(), COMMIT_SUBJECT);
  const rel = file.slice(home.length + 1);
  assert.equal((await git(home, ["show", "--name-only", "--format=", "HEAD"])).trim(), rel,
    "提交只能包含分片这一条路径");
  assert.match(await git(home, ["log", "-1", "--format=%b"]), new RegExp(`daily: ${ctx.agentId} ${SHARD_DATE}`),
    "提交正文要写明来源（哪一家的哪一天）");
});

test("DL-2′ 写完分片 + 工作区已提交，合并：家目录源合入（修前是 dirty）", async () => {
  const { home } = await mainOnlyHome();
  // 先造一条**有工作区**的待合并 Task，再写分片——顺序反了会被建 Task 的自动存档顺手收掉，
  // 缺陷就复现不出来（现场两次也是"另触发一次自动存档才解开"）。
  const probe = await createTask(ctx, { title: "合并探针", type: "general", category: "G" });
  assert.ok(!("code" in probe), `前置：合并探针应建出来：${JSON.stringify(probe)}`);
  assert.equal(await exists(join(probe.task.docPath, "task.md")), true, "前置：探针文档在工作区里");
  const worktree = join(probe.task.path, HOME_DIR);
  await writeFile(join(worktree, "projects", "workspace", "flywheel.md"), "# 飞轮\n\nMARK-MERGE\n");
  // 旧形态随 P1′ 废弃，由 DL-2′ 覆盖：旧用例不提交、靠合并前的自动存档把这条改动提交掉。
  // 现在合并要求工作区干净（含 untracked），所以提交这一步必须显式做。
  await git(worktree, ["add", "-A"]);
  await git(worktree, ["commit", "-q", "-m", "探针改动"]);

  const { file } = await ensureDailyShard(ctx, SHARD_DATE);
  assert.equal(await exists(file), true, "前置：分片应写出来");

  const result = await mergeTask(probe.task.path);
  const homeStep = result.steps.find((step) => step.kind === "home");
  assert.ok(homeStep !== undefined, `mergeTask 必须给出家目录源的结果：${JSON.stringify(result)}`);
  assert.equal(homeStep.status, "merged",
    `写完分片后合并应能合入（修前是 dirty）—— 家目录源：${JSON.stringify(homeStep)}`);
  assert.equal((await git(home, ["status", "--porcelain"])).trim(), "", "合并后主区也应干净");
  // 探针的改动真的进了主区（不是“合了个空”）
  assert.match(await readFile(join(home, "projects", "workspace", "flywheel.md"), "utf8"), /MARK-MERGE/);
});

test("DL-3 主区还有别的脏文件时写分片：只提交分片，别人的改动原样留着", async () => {
  const { home } = await mainOnlyHome();
  // 已跟踪文件的改动 = "别人的未提交内容"（模拟用户/其它程序的手改）。
  await writeFile(join(home, "projects", "workspace", "flywheel.md"), "# 飞轮\n\n用户手改 MARK-OTHER\n");

  const { file } = await ensureDailyShard(ctx, SHARD_DATE);
  assert.equal(await exists(file), true, "前置：分片应写出来");

  // 不能对整体 trim：porcelain 的 ` M`（未暂存）前面那个空格是信息的一部分，trim 后会被当成 `M `。
  const status = (await git(home, ["status", "--porcelain"])).replace(/\n+$/, "").split("\n");
  assert.deepEqual(status, [" M projects/workspace/flywheel.md"],
    "只应收起分片；别的脏文件必须原样留在工作区（不能 add -A 替别人提交）");
  assert.equal((await git(home, ["show", "--name-only", "--format=", "HEAD"])).trim(), file.slice(home.length + 1),
    "最后一次提交只含分片");
  // 别人那处改动还在，供其主人自行提交/检视
  assert.match(await readFile(join(home, "projects", "workspace", "flywheel.md"), "utf8"), /MARK-OTHER/);
});

test("DL-4 提交失败不阻断：分片仍写成功，原因可见（不抛、有日志）", async () => {
  const { home } = await mainOnlyHome();
  // 真实的 git 失败路径：index.lock 被占用时 `git add` 直接报错。
  // 比"给目录设只读"稳（只读在 root/不同 umask 下不一定失败，且会影响文件本身写入）。
  const lock = join(home, ".git", "index.lock");
  await writeFile(lock, "");
  let result;
  try {
    result = await ensureDailyShard(ctx, SHARD_DATE);
  } finally {
    await rm(lock, { force: true });
  }

  assert.equal(await readFile(result.file, "utf8"), `# ${SHARD_DATE}\n\n`, "分片必须仍然写成功（内容优先）");
  assert.ok(typeof result.commitSkipped === "string" && result.commitSkipped !== "",
    "提交失败的原因必须可见（backend 2.9：不静默吞错）");

  await flushLogs();
  const logFile = join(home, "logs", `backend-${localDate()}.jsonl`);
  const rows = (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(rows.some((row) => row.level === "warn" && row.module === "tasks" && /主区提交未完成/.test(row.msg)),
    `失败必须留下 warn 日志，实际：${JSON.stringify(rows)}`);
});

test("DL-5 工作区形态：分片写工作区，主区不动也不产生提交（不误伤）", async () => {
  const base = await mkdtemp(join(tmpdir(), "lifeos-daily-worktree-"));
  const home = join(base, "home");
  await installHome(REPO, home);
  process.env.LIFEOS_HOME = home;
  await git(home, ["init", "-q", "-b", "main"]);
  await writeFile(join(home, ".gitignore"), await readFile(join(REPO, ".lifeos", ".gitignore"), "utf8"));
  await git(home, ["add", "-A"]);
  await git(home, ["commit", "-q", "-m", "init"]);

  // 模板自带的默认 Task 是 installHome 时就有的（那时还不是 git 仓，没有工作区），
  // 所以这里用一个**新 Agent**：它的默认 Task 建在 git init 之后，才会带家目录工作区。
  const { createAgent } = await import("../src/agents.ts");
  const agent = await createAgent({ name: "Worktree Probe" });
  assert.equal("code" in agent, false, `前置：探针 Agent 应建出来（${JSON.stringify(agent)}）`);
  const probeCtx = { agentId: agent.id, projectId: "workspace" };
  const task = await ensureDefaultTask(probeCtx);
  assert.equal(await exists(join(task.path, HOME_DIR)), true, "夹具前提：默认 Task 有家目录工作区");
  assert.notEqual(task.docPath, task.path, "夹具前提：文档读根在工作区");
  const before = (await git(home, ["rev-list", "--count", "HEAD"])).trim();

  const { file, commitSkipped } = await ensureDailyShard(probeCtx, SHARD_DATE);
  assert.equal(await exists(file), true, "前置：分片应写在 docPath（工作区）里");
  assert.ok(file.startsWith(join(task.path, HOME_DIR)), `分片应落在工作区：${file}`);
  assert.equal(commitSkipped, undefined, "工作区形态不归主区提交管，不该报失败");
  assert.equal((await git(home, ["rev-list", "--count", "HEAD"])).trim(), before, "主区不应因此多出提交");
  assert.equal((await git(home, ["status", "--porcelain"])).trim(), "", "主区保持干净");
});
