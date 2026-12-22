// 合并护栏：`agent.json` 的 `tools` 变了就不合（Task 0003 · 后端 `src/task-merge.ts`）。
//
// 要证明的**行为**（不是实现）：
//   MG-01 工作区里加的 `tools.granted` **提交之后**仍然 blocked —— 主区不变、工作区不删
//         （旧形态是“只写不提交、靠合并前存档把它变成提交”，随 P1′ 取消存档而废弃；由 MG-01′ 覆盖）
//   MG-02 只改 `description` 照常合并（误伤）
//   MG-03 `tools` 的集合没变、只改缩进与键顺序，照常合并（误伤）
//   MG-04 把文件还原成与 main 一致后再合，照常合并
//   MG-05 模板路径 `.lifeos/agents/*/agent.json` 的 `denied` 变了要命中
//   MG-06 新增带 tools / 新增不带 tools / 删除带 tools 的 `agent.json` → 1 / 0 / 1 条
//   MG-07 工具入口 `lifeos_merge` 与 MG-08 HTTP 入口 `POST /api/tasks/merge` 都走同一道护栏
//
// 隔离：临时家目录 + 临时 git 仓；全局身份用 `GIT_CONFIG_GLOBAL` 指到临时文件，
// 绝不读也不写这台机器真实的 `~/.gitconfig`（`specs/code/testing/testing.md` 2.1）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { installHome } from "../src/home.ts";
import { createTask } from "../src/tasks.ts";
import { agentToolsChangesOf, mergeTask } from "../src/task-merge.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { startOn } from "./server-harness.mjs";

const run = promisify(execFile);

async function git(cwd, args, globalPath) {
  return (await run("git", ["-C", cwd, ...args], {
    timeout: 60_000,
    env: { ...process.env, GIT_CONFIG_GLOBAL: globalPath, GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout;
}

/** 临时家目录（装出厂模板 + git init/commit）；返回隔离用的全局身份文件。 */
async function installedGitHome() {
  const base = await mkdtemp(join(tmpdir(), "lifeos-merge-guard-"));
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

const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const AGENT_JSON = join("agents", "lifeosagent", "agent.json");

/**
 * 工作区里**提交全部改动**（含未跟踪文件）。
 *
 * 旧形态（随 P1′ 废弃）：这些用例只 `writeFile`、不提交，靠合并前的「合入前存档」把它变成提交。
 * 现在合并要求工作区**完全干净**（含 untracked），所以形态必须由用例自己造：写完就提交。
 * 这里 `add -A` 是把**本次用例真造出来的**那一两个文件收干净，不是产品行为。
 */
async function commitWorktree(worktree, globalPath, message) {
  await git(worktree, ["add", "-A"], globalPath);
  await git(worktree, ["commit", "-q", "-m", message], globalPath);
}

/** 在家目录工作区里给 `agents/lifeosagent/agent.json` 加上 tools.granted，**并提交**。 */
async function grantInWorktree(worktree, granted, globalPath) {
  const path = join(worktree, AGENT_JSON);
  const record = await readJson(path);
  await writeFile(path, `${JSON.stringify({ ...record, tools: { granted } }, null, 2)}\n`);
  await commitWorktree(worktree, globalPath, "改 tools（用例）");
}

/** 一套空的临时仓（没有 Task 工作区；用来单测「两棵树差异」的判据）。 */
async function scratchRepo(base, globalPath) {
  const repo = join(base, "scratch-repo");
  await mkdir(repo, { recursive: true });
  await git(repo, ["init", "-q", "-b", "main"], globalPath);
  return repo;
}

async function commitFile(repo, globalPath, rel, content, message) {
  const path = join(repo, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  await git(repo, ["add", "-A"], globalPath);
  await git(repo, ["commit", "-q", "-m", message], globalPath);
}

test("MG-01：工作区里加的 tools.granted 被拒合（blocked），主区不变、工作区不删", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "护栏命中");
  const worktree = join(task.path, "home");
  const mainAgentJson = join(home, AGENT_JSON);
  const beforeRaw = await readFile(mainAgentJson, "utf8");

  // 旧形态随 B 废弃，由 MG-01′ 覆盖：提交后再合 —— 护栏看的是两棵树，不是工作区脏不脏。
  await grantInWorktree(worktree, ["lifeos_merge"], globalPath);

  const result = await mergeTask(task.path);
  const homeStep = result.steps.find((step) => step.kind === "home");
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(homeStep.status, "blocked", JSON.stringify(homeStep));
  // message：哪个文件、哪个数组从什么变成什么、下一步怎么办（backend 2.9 错误可见）
  assert.match(homeStep.message, /agents\/lifeosagent\/agent\.json/);
  assert.match(homeStep.message, /granted 从 \[\] 变成 \["lifeos_merge"\]/);
  assert.match(homeStep.message, /lifeos_agent_grant/);
  assert.match(homeStep.message, /还原成与 main 一致/);
  assert.match(homeStep.message, /没有改动任何东西/);

  // 主区那份文件一个字节都没变；工作区还在（用户要能接着改）
  assert.equal(await readFile(mainAgentJson, "utf8"), beforeRaw);
  assert.equal((await readJson(mainAgentJson)).tools, undefined, "主区不得出现 tools");
  assert.equal(await exists(worktree), true, "命中护栏时不得删工作区");
  assert.equal(await exists(join(home, "agents", "lifeosagent", "agent.json")), true);
});

test("MG-02：只改 description 照常合并（不误伤）", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "只改描述");
  const worktree = join(task.path, "home");
  const path = join(worktree, AGENT_JSON);
  const record = await readJson(path);
  await writeFile(path, `${JSON.stringify({ ...record, description: "改过的描述" }, null, 2)}\n`);
  await commitWorktree(worktree, globalPath, "改描述（用例）");

  const result = await mergeTask(task.path);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.steps.find((step) => step.kind === "home").status, "merged");
  assert.equal((await readJson(join(home, AGENT_JSON))).description, "改过的描述");
  assert.equal(await exists(worktree), false, "合并后工作区应被删除");
});

test("MG-03：tools 集合没变、只改缩进与键顺序，照常合并（不误伤）", async () => {
  const { home, globalPath } = await installedGitHome();
  // 主区先给一份带 tools 的 agent.json（这样分支基线就有 tools，比较的是「同样集合、不同格式」）
  const mainPath = join(home, AGENT_JSON);
  const mainRecord = await readJson(mainPath);
  await writeFile(mainPath, `${JSON.stringify({ ...mainRecord, tools: { granted: ["lifeos_bash", "lifeos_merge"], denied: [] } }, null, 2)}\n`);
  await git(home, ["add", "-A"], globalPath);
  await git(home, ["commit", "-q", "-m", "给 agent.json 加 tools"], globalPath);

  const task = await newTask(home, globalPath, "只改格式");
  const worktree = join(task.path, "home");
  const path = join(worktree, AGENT_JSON);
  const record = await readJson(path);
  // 同样的集合：granted 顺序反过来、4 空格缩进、键顺序打乱（原文比较会红，集合比较才绿）
  const reformatted = {
    description: record.description,
    id: record.id,
    name: record.name,
    schemaVersion: record.schemaVersion,
    defaultProjectId: record.defaultProjectId,
    defaultSessionId: record.defaultSessionId,
    tools: { denied: [], granted: [...record.tools.granted].reverse() },
  };
  await writeFile(path, `${JSON.stringify(reformatted, null, 4)}\n`);
  await commitWorktree(worktree, globalPath, "只改格式（用例）");

  const result = await mergeTask(task.path);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.steps.find((step) => step.kind === "home").status, "merged");
  const merged = await readJson(mainPath);
  assert.deepEqual([...merged.tools.granted].sort(), ["lifeos_bash", "lifeos_merge"]);
  assert.deepEqual(merged.tools.denied, []);
  assert.equal(await exists(worktree), false);
});

test("MG-04：把文件还原成与 main 一致后再合，照常合并", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "还原后再合");
  const worktree = join(task.path, "home");
  const path = join(worktree, AGENT_JSON);
  const original = await readFile(path, "utf8");

  // 旧形态随 B 废弃，由 MG-04′ 覆盖：第一次提交后仍被挡；第二次还原并**提交**后才放行。
  await grantInWorktree(worktree, ["lifeos_merge"], globalPath);
  const first = await mergeTask(task.path);
  assert.equal(first.steps.find((step) => step.kind === "home").status, "blocked", "第一次必须被挡住");

  // 用户按 message 的下一步把文件还原并提交（现在合并只认提交：不提交它会先撞 worktree-dirty）
  await writeFile(path, original);
  await commitWorktree(worktree, globalPath, "还原 agent.json（用例）");
  const second = await mergeTask(task.path);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.steps.find((step) => step.kind === "home").status, "merged");
  assert.equal((await readJson(join(home, AGENT_JSON))).tools, undefined, "主区仍没有 tools");
  assert.equal(await exists(worktree), false);
});

test("MG-05：模板路径 `.lifeos/agents/*/agent.json` 的 denied 变了要命中", async () => {
  const { base, globalPath } = await installedGitHome();
  const repo = await scratchRepo(base, globalPath);
  const rel = ".lifeos/agents/x/agent.json";
  await commitFile(repo, globalPath, rel, `${JSON.stringify({ id: "x", tools: { granted: ["lifeos_bash"], denied: ["lifeos_memory_search"] } }, null, 2)}\n`, "c1");
  await commitFile(repo, globalPath, rel, `${JSON.stringify({ id: "x", tools: { granted: ["lifeos_bash"], denied: ["lifeos_memory_search", "lifeos_bash"] } }, null, 2)}\n`, "c2");

  const changes = await agentToolsChangesOf(repo, "HEAD~1", "HEAD");
  assert.equal(changes.length, 1, JSON.stringify(changes));
  assert.equal(changes[0].path, rel);
  assert.deepEqual(changes[0].before?.denied, ["lifeos_memory_search"]);
  assert.deepEqual(changes[0].after?.denied, ["lifeos_bash", "lifeos_memory_search"]);
  assert.deepEqual(changes[0].before?.granted, ["lifeos_bash"], "granted 没变也应原样给出");
});

test("MG-06：新增带 tools / 新增不带 tools / 删除带 tools 的 agent.json → 1 / 0 / 1 条", async () => {
  const { base, globalPath } = await installedGitHome();
  const repo = await scratchRepo(base, globalPath);
  await commitFile(repo, globalPath, ".lifeos/agents/x/agent.json", `${JSON.stringify({ id: "x" })}\n`, "c0");
  await commitFile(repo, globalPath, "agents/added-tools/agent.json", `${JSON.stringify({ id: "added-tools", tools: { granted: ["lifeos_bash"] } })}\n`, "c1");
  await commitFile(repo, globalPath, "agents/added-plain/agent.json", `${JSON.stringify({ id: "added-plain" })}\n`, "c2");
  await git(repo, ["rm", "-q", "agents/added-tools/agent.json"], globalPath);
  await git(repo, ["commit", "-q", "-m", "c3"], globalPath);

  const added = await agentToolsChangesOf(repo, "HEAD~3", "HEAD~2");
  assert.equal(added.length, 1, JSON.stringify(added));
  assert.equal(added[0].path, "agents/added-tools/agent.json");
  assert.equal(added[0].before, undefined, "新增没有基线那一版");
  assert.deepEqual(added[0].after?.granted, ["lifeos_bash"]);

  const plain = await agentToolsChangesOf(repo, "HEAD~2", "HEAD~1");
  assert.deepEqual(plain, [], "新增不带 tools 的不算变");

  const removed = await agentToolsChangesOf(repo, "HEAD~1", "HEAD");
  assert.equal(removed.length, 1, JSON.stringify(removed));
  assert.equal(removed[0].path, "agents/added-tools/agent.json");
  assert.equal(removed[0].after, undefined, "删除没有分支那一版");
  assert.deepEqual(removed[0].before?.granted, ["lifeos_bash"]);
});

test("MG-07：工具入口 lifeos_merge 也 blocked（同一个实现）", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "工具入口");
  // 旧形态随 B 废弃，由 MG-07′ 覆盖：提交后仍 blocked。
  await grantInWorktree(join(task.path, "home"), ["lifeos_merge"], globalPath);

  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" })
    .find((candidate) => candidate.name === "lifeos_merge");
  assert.ok(tool !== undefined, "lifeos_merge 必须注册");
  const result = await tool.execute("mg07", { taskId: task.id });
  assert.equal(result.details.ok, false, JSON.stringify(result.details));
  assert.equal(result.details.steps.find((step) => step.kind === "home").status, "blocked");
  assert.match(result.content[0].text, /blocked/);
  assert.match(result.content[0].text, /lifeos_agent_grant/);
  assert.equal((await readJson(join(home, AGENT_JSON))).tools, undefined, "主区不得出现 tools");
});

test("MG-08：HTTP 入口 POST /api/tasks/merge 也 blocked（200 + ok:false）", async () => {
  const { home, globalPath } = await installedGitHome();
  const task = await newTask(home, globalPath, "HTTP 入口");
  // 旧形态随 B 废弃，由 MG-08′ 覆盖：提交后仍 blocked。
  await grantInWorktree(join(task.path, "home"), ["lifeos_merge"], globalPath);

  const { server, base } = await startOn(home);
  try {
    const response = await fetch(`${base}/api/tasks/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskDir: task.path }),
    });
    assert.equal(response.status, 200, "失败也是 200：操作跑了，结果在这里");
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.steps.find((step) => step.kind === "home").status, "blocked");
    assert.match(body.steps.find((step) => step.kind === "home").message, /agents\/lifeosagent\/agent\.json/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal((await readJson(join(home, AGENT_JSON))).tools, undefined, "主区不得出现 tools");
});
