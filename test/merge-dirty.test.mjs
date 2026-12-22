// 合并的「不干净就拒」（feature f-b75pwn5nnrer · P1′ · 2026-12-22）。
//
// 缺陷现场（`docs/01-背景与预期.md`）：合并前跑 `git add -A` 存档，把工作区里**所有** untracked
// 一起合进主区——2026-12-21 一次合并把 `.probe.md` 与一份 `projects/` 副本（提交 `43e0a946`）收了进去。
//
// 要证明**行为**（M 组，`docs/03-测试场景.md` §1）：
//   M1 有 untracked 文件 → 被拒并逐条列出，主区无该文件
//   M2 改动都已提交 → 合入；主区只多一个合并提交（**不造存档提交**）
//   M3 已跟踪文件改了没提交 → 被拒并列出
//   M4 主区脏 → `main-dirty`（不是 `worktree-dirty`）
//   M5 新 Task 全 untracked → `worktree-dirty`，**不得**“提交空 → 成功 → 删工作区”；工具回执文案可执行
//   M6 中文路径 → 清单里原样可读（不是八进制转义）
//   M7 工作区脏 **且** `agent.json` 有变更 → 报 `worktree-dirty`（先拒脏，护栏在后）
//   M8 没有可合的东西 → 成功且**不产生空提交**
//   M9 `git status` 解析（纯函数）：状态列、含空格路径、rename 两侧
//   M10 拒绝文案三要素（纯函数）：哪些文件 / 谁处理 / 怎么做（主区段**不给 Agent 侧命令**）
//   M12 跨源预检：一侧不能合 → 另一侧 `held`，两边 main 都不变（O-1）
//   M13 护栏也算预检：`agent.json` 命中 → 另一侧 `held`（不是“先合一个再说”）
//
// M11（活性：把闸门改回 `git add -A` ⇒ M1/M5 必红）是**手动**的一次性验证，记录在 Task 的
// `log.md` 与 MR 里——它不能常驻：那要求测试改产品代码。
//
// 隔离（`specs/code/testing/testing.md` 2.1）：临时家目录 + 临时 git 仓；全局身份指向临时文件，
// 绝不读也不写这台机器真实的 `~/.gitconfig`。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { installHome } from "../src/home.ts";
import { createTask } from "../src/tasks.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { dirtyMessageOf, dirtyPathsOf, mergeTask } from "../src/task-merge.ts";
import { HOME_DIR, REPO_DIR } from "../src/task-worktree.ts";

const run = promisify(execFile);

async function git(cwd, args, globalPath) {
  // `core.quotePath=false`：中文路径默认输出成八进制转义，按路径内容断言会永远为假。
  return (await run("git", ["-C", cwd, "-c", "core.quotePath=false", ...args], {
    timeout: 60_000,
    env: { ...process.env, GIT_CONFIG_GLOBAL: globalPath, GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout;
}

/** 临时家目录（装出厂模板 + git init/commit）；返回隔离用的全局身份文件。 */
async function installedGitHome() {
  const base = await mkdtemp(join(tmpdir(), "lifeos-merge-dirty-"));
  const home = join(base, "home");
  await installHome(process.cwd(), home);
  const globalPath = join(base, "gitconfig-global");
  await writeFile(globalPath, "[user]\n\tname = real-user\n\temail = real@example.com\n");
  await git(home, ["init", "-q", "-b", "main"], globalPath);
  await writeFile(join(home, ".gitignore"), await readFile(join(process.cwd(), ".lifeos", ".gitignore"), "utf8"));
  await git(home, ["add", "-A"], globalPath);
  await git(home, ["commit", "-q", "-m", "init"], globalPath);
  return { base, home, globalPath };
}

/** 让 LIFEOS_HOME 与 git 身份都指向这次的临时夹具（mergeTask 内部的 git 会继承 process.env）。 */
function useHome(home, globalPath) {
  process.env.LIFEOS_HOME = home;
  process.env.GIT_CONFIG_GLOBAL = globalPath;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
}

async function newTask(home, globalPath, title) {
  useHome(home, globalPath);
  const created = await createTask({ agentId: "lifeosagent", projectId: "workspace" }, { title, type: "general", category: "G" });
  assert.ok(!("code" in created), JSON.stringify(created));
  return created.task;
}

/** 工作区里提交全部改动（用例自己造“干净”这个前置；旧形态靠合并前的存档，随 P1′ 废弃）。 */
async function commitWorktree(worktree, globalPath, message) {
  await git(worktree, ["add", "-A"], globalPath);
  await git(worktree, ["commit", "-q", "-m", message], globalPath);
}

const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;
const homeStepOf = (result) => result.steps.find((step) => step.kind === "home");
const projectStepOf = (result) => result.steps.find((step) => step.kind === "project");
const commitCount = async (repo, globalPath) => Number((await git(repo, ["rev-list", "--count", "HEAD"], globalPath)).trim());

/**
 * 两源 Task：一个真项目仓（有 `path` 且是 git 仓）+ 家目录仓。
 *
 * 项目仓自己的 `.gitignore` 要含 `.lifeos-worktree.json`——工作区标记就写在项目工作区里，
 * 真实项目仓（本仓）就是这么忽略它的；不写就永远“脏”，闸门根本到不了要测的那一步。
 */
async function twoSourceTask(home, globalPath, base) {
  useHome(home, globalPath);
  const projectPath = join(base, "proj");
  await mkdir(projectPath, { recursive: true });
  await writeFile(join(projectPath, "README.md"), "# proj\n");
  await writeFile(join(projectPath, ".gitignore"), ".lifeos-worktree.json\n");
  await git(projectPath, ["init", "-q", "-b", "main"], globalPath);
  await git(projectPath, ["add", "-A"], globalPath);
  await git(projectPath, ["commit", "-q", "-m", "init"], globalPath);

  await mkdir(join(home, "projects", "demo"), { recursive: true });
  await writeFile(join(home, "projects", "demo", "project.json"),
    JSON.stringify({ schemaVersion: 1, id: "demo", name: "demo", path: projectPath }), "utf8");
  await mkdir(join(home, "agents", "lifeosagent", "projects", "demo"), { recursive: true });

  const created = await createTask({ agentId: "lifeosagent", projectId: "demo" },
    { title: "双工作区", type: "general", category: "G" });
  assert.ok(!("code" in created), JSON.stringify(created));
  return { task: created.task, projectPath };
}

test("M1 工作区有 untracked：拒（worktree-dirty），逐条列出，主区无该文件", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "有垃圾");
  const worktree = join(task.path, HOME_DIR);
  await commitWorktree(worktree, globalPath, "Task 文档");
  await writeFile(join(worktree, "x.tmp"), "探针\n");
  const before = await commitCount(home, globalPath);

  const result = await mergeTask(task.path);
  const homeStep = homeStepOf(result);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(homeStep.status, "worktree-dirty", JSON.stringify(homeStep));
  assert.deepEqual(homeStep.dirtyFiles, ["x.tmp"], JSON.stringify(homeStep.dirtyFiles));
  assert.match(homeStep.message, /x\.tmp/);
  assert.equal(await exists(join(home, "x.tmp")), false, "主区不该出现那个垃圾文件");
  assert.equal(await exists(worktree), true, "被拒时工作区必须还在");
  assert.equal(await commitCount(home, globalPath), before, "不得替用户造提交");
});

test("M2 改动都已提交：合入，主区只多一个合并提交（不造存档提交）", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "干净可合");
  const worktree = join(task.path, HOME_DIR);
  await commitWorktree(worktree, globalPath, "Task 文档");
  const before = await commitCount(home, globalPath);

  const result = await mergeTask(task.path);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(homeStepOf(result).status, "merged");
  // 主区新增 = 分支那一个提交 + 一个合并提交；**不得**多一条「合入前存档」
  assert.equal(await commitCount(home, globalPath), before + 2, JSON.stringify(await git(home, ["log", "--format=%s"], globalPath)));
  const subjects = (await git(home, ["log", "--format=%s"], globalPath)).split("\n").filter((line) => line !== "");
  assert.equal(subjects.filter((subject) => /合入前存档/.test(subject)).length, 0, "取消存档后不该再出现自动存档提交");
  assert.ok(subjects[0]?.startsWith("Merge branch"), `最新提交应是合并提交：${subjects[0]}`);
  assert.equal(await exists(join(task.path, "task.md")), true, "文档要真的进主区");
  assert.equal(await exists(worktree), false, "合入后工作区应被删除");
});

test("M3 已跟踪文件改了没提交：拒，并列出那一条", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "改了没提交");
  const worktree = join(task.path, HOME_DIR);
  await commitWorktree(worktree, globalPath, "Task 文档");
  // 改工作区里**已跟踪**的 task.md（不是主区那份：文档的真身在工作区）
  await writeFile(join(task.docPath, "task.md"), "# 手改一行\n");

  const result = await mergeTask(task.path);
  const homeStep = homeStepOf(result);
  assert.equal(homeStep.status, "worktree-dirty", JSON.stringify(homeStep));
  const relTaskDir = task.docPath.slice(worktree.length + 1);
  assert.deepEqual(homeStep.dirtyFiles, [`${relTaskDir}/task.md`], JSON.stringify(homeStep.dirtyFiles));
});

test("M4 主区脏：报 main-dirty（不是 worktree-dirty），工作区不删", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "主区脏");
  await commitWorktree(join(task.path, HOME_DIR), globalPath, "Task 文档");
  await writeFile(join(home, "main-dirty.txt"), "未提交\n");

  const result = await mergeTask(task.path);
  const homeStep = homeStepOf(result);
  assert.equal(homeStep.status, "main-dirty", JSON.stringify(homeStep));
  assert.notEqual(homeStep.status, "worktree-dirty");
  assert.deepEqual(homeStep.dirtyFiles, ["main-dirty.txt"], JSON.stringify(homeStep.dirtyFiles));
  assert.match(homeStep.message, /主区/);
  assert.equal(await exists(join(task.path, HOME_DIR)), true, "被拒时工作区必须还在");
});

test("M5 新 Task 全 untracked：拒并列出全部文件；工具回执给出可执行文案", async () => {
  // 最常见的形态，也是**最危险**的那条：旧实现里 add -u 会“提交空 → merge 成功 → 删工作区”。
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "全未跟踪");
  const worktree = join(task.path, HOME_DIR);
  const before = await commitCount(home, globalPath);

  const result = await mergeTask(task.path);
  const homeStep = homeStepOf(result);
  assert.equal(homeStep.status, "worktree-dirty", JSON.stringify(homeStep));
  // 全部文件都在清单里（不是折叠成一行 `?? <dir>/`）
  assert.ok(homeStep.dirtyFiles.length >= 5, `新 Task 的文件必须逐条列出：${JSON.stringify(homeStep.dirtyFiles)}`);
  assert.ok(homeStep.dirtyFiles.every((file) => file.startsWith("agents/lifeosagent/projects/workspace/features/f-default/tasks/")),
    JSON.stringify(homeStep.dirtyFiles));
  assert.ok(homeStep.dirtyFiles.some((file) => file.endsWith("/task.md")), JSON.stringify(homeStep.dirtyFiles));
  // 三条后置事实：工作区在、主区无文档、主区无新提交
  assert.equal(await exists(worktree), true, "绝不能“成功 → 删工作区”（文档就没了）");
  assert.equal(await exists(join(task.path, "task.md")), false, "主区不该出现文档");
  assert.equal(await commitCount(home, globalPath), before, "不得替用户造提交");

  // Agent 看到的是工具回执：必须能照着做（谁、在哪个目录、add 什么、怎么署名）
  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" })
    .find((candidate) => candidate.name === "lifeos_merge");
  assert.ok(tool !== undefined, "lifeos_merge 必须注册");
  const receipt = await tool.execute("m5", { taskId: task.id });
  const text = receipt.content[0].text;
  assert.match(text, /worktree-dirty/);
  assert.match(text, /请 lifeosagent 在自己的工作区/, text);
  assert.match(text, /git add -- /, text);
  assert.match(text, /task\.md/, "回执里要看得到具体文件名");
});

test("M6 中文路径：清单里原样可读（不是八进制转义）", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "中文任务-合并闸门");
  const worktree = join(task.path, HOME_DIR);
  await commitWorktree(worktree, globalPath, "Task 文档");
  await writeFile(join(worktree, "探针 文件.md"), "中文路径\n");

  const result = await mergeTask(task.path);
  const homeStep = homeStepOf(result);
  assert.equal(homeStep.status, "worktree-dirty", JSON.stringify(homeStep));
  assert.deepEqual(homeStep.dirtyFiles, ["探针 文件.md"], JSON.stringify(homeStep.dirtyFiles));
  assert.match(homeStep.message, /探针 文件\.md/, "文案里必须是中文原名（含空格时加引号，能直接粘进 shell）");
  assert.match(homeStep.message, /"探针 文件\.md"/);
});

test("M7 工作区脏 + agent.json 改过：报 worktree-dirty（先拒脏，护栏在后）", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "又脏又改权限");
  const worktree = join(task.path, HOME_DIR);
  await commitWorktree(worktree, globalPath, "Task 文档");
  // 同时造两件事：untracked 垃圾（脏）+ agent.json 的 tools 变更（护栏）——都**不提交**
  await writeFile(join(worktree, "x.tmp"), "探针\n");
  const agentJson = join(worktree, "agents", "lifeosagent", "agent.json");
  const record = JSON.parse(await readFile(agentJson, "utf8"));
  await writeFile(agentJson, `${JSON.stringify({ ...record, tools: { granted: ["lifeos_merge"] } }, null, 2)}\n`);

  const result = await mergeTask(task.path);
  const homeStep = homeStepOf(result);
  assert.equal(homeStep.status, "worktree-dirty",
    `脏与护栏同时命中时必须先报脏（否则用户按“改权限走 grant”去修，问题还在）—— 实际：${JSON.stringify(homeStep)}`);
  assert.ok(homeStep.dirtyFiles.includes("x.tmp"));
  assert.equal(await exists(worktree), true);
});

test("M8 没有可合的东西：成功，且不产生空提交", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "空工作区");
  const worktree = join(task.path, HOME_DIR);
  await commitWorktree(worktree, globalPath, "Task 文档");
  const branch = (await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"], globalPath)).trim();

  const first = await mergeTask(task.path);
  assert.equal(homeStepOf(first).status, "merged", JSON.stringify(first));
  const afterFirst = await commitCount(home, globalPath);

  // 同一个分支再挂一个工作区（`git_rm`/复检这类场景就是这样复用分支的）：
  // 分支相对 main 没有新提交 → 再合一次必须“Already up to date”，**不造空提交**。
  await git(home, ["worktree", "add", worktree, branch], globalPath);
  const second = await mergeTask(task.path);
  assert.equal(second.steps.find((step) => step.kind === "home").status, "merged", JSON.stringify(second));
  assert.equal(await commitCount(home, globalPath), afterFirst, "无可合内容时不得产生空提交");
  assert.equal(await exists(worktree), false, "合入后工作区应被删除");
});

test("M9 dirtyPathsOf：状态列、含空格路径、rename 两侧都列（-z 机器格式）", () => {
  // `-z` 的项 =「状态两字节 + 空格 + 路径」，项间用 NUL；rename 后面紧跟一个裸字段（改前路径）。
  const porcelainZ = [
    " M src/已跟踪.ts",
    "?? 新 文件.md",
    "R  new/b.md", "old/a.md",   // -z 是 to 先、from 后
    "A  added.md",
  ].join("\0") + "\0";
  assert.deepEqual(dirtyPathsOf(porcelainZ), [
    "src/已跟踪.ts",
    "新 文件.md",
    "old/a.md",
    "new/b.md",
    "added.md",
  ]);
  // 干净输出 → 空数组（闸门放行的唯一判据）
  assert.deepEqual(dirtyPathsOf(""), []);
  assert.deepEqual(dirtyPathsOf("\0"), []);
});

test("M10 拒绝文案三要素：哪些文件 / 谁处理 / 怎么做（主区段不给 Agent 侧命令）", () => {
  const message = dirtyMessageOf("worktree", "/tmp/task/home", ["agents/x/a.md", "中文 目录/b.md"], "coder");
  // ① 哪些文件
  assert.match(message, /未提交的文件（2）/);
  assert.match(message, /agents\/x\/a\.md/);
  // ② 谁该提交：工作区是属主 Agent 的私有上下文，不替它写 → 点名到 agentId
  assert.match(message, /请 coder 在自己的工作区 `git add … && git commit`/);
  assert.match(message, /由它自己提交/, "理由要写成“不该替它写”，不是“技术上写不了”（O-3）");
  // ③ 怎么提交：目录 + 路径（含空格的要能直接粘）+ 署名（协议 §3.7）
  assert.match(message, /cd \/tmp\/task\/home/);
  assert.match(message, /git add -- agents\/x\/a\.md "中文 目录\/b\.md"/);
  assert.match(message, /git -c user\.name=coder -c user\.email=coder@lifeos\.local commit/);

  // 主区段（检视 P2-2 / A 版定稿）：只报事实 + 把缺口明说出来，**不把执行交给用户**、也不给 Agent 命令
  const main = dirtyMessageOf("main", "/tmp/lifeos", ["dirty.txt"], "coder");
  assert.match(main, /未提交的文件（1）/);
  assert.match(main, /dirty\.txt/);
  assert.match(main, /主区/);
  assert.match(main, /用户的合并、系统的自动存档/);
  assert.doesNotMatch(main, /-c user\.name=/, "不得给 Agent 侧的主区提交命令（署名会把用户的改动记成 Agent）");
  assert.doesNotMatch(main, /git add --/, "主区段不给可照抄的提交命令");
  assert.match(main, /系统\*\*没有\*\*让 Agent 在主区提交或还原的通道/, "缺口要显式说出来，不能只说归用户");
  assert.match(main, /已登记 todo/);
  assert.match(main, /主区在 \/tmp\/lifeos/);
  assert.doesNotMatch(main, /请用户[^。]*?(提交|还原)/, "不得把执行交给用户（privileged-actions §4/§7 第 1 问）");

  // 没有 agentId 时不能写出 “undefined”：退成一句人能看懂的话
  const fallback = dirtyMessageOf("worktree", "/tmp/task/home", ["a.md"], undefined);
  assert.match(fallback, /请\s*该 Task 的属主 Agent/);
  assert.doesNotMatch(fallback, /undefined/);
});

test("M12 跨源预检：一侧脏 → 另一侧也不动（held），两边 main 都不变", async () => {
  // O-1：“项目仓已合入 + 家目录源被拒”会留下半合状态（ok:false 但 main 已变）。
  // 现在两侧先预检，一个源不通过就一个源都不动。
  const { base, home, globalPath } = await installedGitHome();
  const { task, projectPath } = await twoSourceTask(home, globalPath, base);
  const projectWt = join(task.path, REPO_DIR);
  const homeWt = join(task.path, HOME_DIR);
  // 项目仓侧留一个 untracked（脏），家目录侧先提交干净
  await writeFile(join(projectWt, "junk.tmp"), "探针\n");
  await commitWorktree(homeWt, globalPath, "Task 文档");
  const projectBefore = await commitCount(projectPath, globalPath);

  const result = await mergeTask(task.path);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(projectStepOf(result).status, "worktree-dirty", JSON.stringify(projectStepOf(result)));
  const homeStep = homeStepOf(result);
  assert.equal(homeStep.status, "held",
    `家目录侧本身已干净，但项目仓侧不能合 → 本侧也必须不动（实际：${JSON.stringify(homeStep)}）`);
  assert.match(homeStep.message, /项目仓：工作区有未提交的改动/, "held 的文案要用中文说明是哪一侧、什么原因");
  assert.doesNotMatch(homeStep.message, /worktree-dirty/, "不拼英文枚举（那个词对用户没用）");
  assert.match(homeStep.message, /一个源都没动/);
  // 后置事实：项目仓 main 没变；两个工作区都还在；主区没出现这条 Task 的文档
  assert.equal(await commitCount(projectPath, globalPath), projectBefore, "另一侧 main 不该被合入");
  assert.equal(await exists(projectWt), true, "项目仓工作区必须还在");
  assert.equal(await exists(homeWt), true, "家目录工作区也必须还在");
  assert.equal(await exists(join(task.path, "task.md")), false, "主区不该出现这条 Task 的文档");
});

test("M13 护栏也是预检：agent.json 命中 → 另一侧 held（不是先合一个再说）", async () => {
  const { base, home, globalPath } = await installedGitHome();
  const { task, projectPath } = await twoSourceTask(home, globalPath, base);
  const projectWt = join(task.path, REPO_DIR);
  const homeWt = join(task.path, HOME_DIR);
  // 家目录侧：改 agent.json 的 tools 并提交（护栏命中形态）；项目仓侧干净
  const agentJson = join(homeWt, "agents", "lifeosagent", "agent.json");
  const record = JSON.parse(await readFile(agentJson, "utf8"));
  await writeFile(agentJson, `${JSON.stringify({ ...record, tools: { granted: ["lifeos_merge"] } }, null, 2)}\n`);
  await commitWorktree(homeWt, globalPath, "改 tools（用例）");
  const projectBefore = await commitCount(projectPath, globalPath);

  const result = await mergeTask(task.path);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(homeStepOf(result).status, "blocked", JSON.stringify(homeStepOf(result)));
  assert.equal(projectStepOf(result).status, "held",
    `护栏命中也在预检里：另一侧不能先合（实际：${JSON.stringify(projectStepOf(result))}）`);
  assert.equal(await commitCount(projectPath, globalPath), projectBefore, "项目仓 main 不该被合入");
  assert.equal(await exists(projectWt), true, "项目仓工作区必须还在");
  assert.equal(await exists(homeWt), true, "命中护栏时不得删工作区");
});
