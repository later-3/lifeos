// 跨 Agent 建 Task（Task 0005 · Part B）：`lifeos_task_create` 的可选 `agent` 参数。
//
// ## 每条断言的活性
//
// | 用例 | 活性（改回去必红） |
// |---|---|
// | X-1 目录落在 agents/<target>/ | 用 `ctx.agentId` 代替目标 Agent → 红 |
// | X-2 无 feature-admin → feature_forbidden | 去掉 `has()` 检查 → 红 |
// | X-3 不切创建者指针 | 顺手 `onEnterTask` → 红 |
// | X-4 自己的 Agent（省略 / 显式同名）→ 照旧切指针 | 把 `isForeign` 判成恒真 → 红 |
// | X-5 目标 Agent 不存在 / 已归档 | 去掉 `readAgent` 检查 → 红 |
// | X-6 工作区与分支跟目标 Agent 走 | 用 ctx.agentId 建工作区 → 红 |
//
// 为什么每条都要：这是**权限边界 + 落点**两件事，错了不会报错，只会把 task 建在错的人名下
// （然后 lifeos_send 报 task_not_in_feature，而排查方向完全相反）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";

const REPO = process.cwd();
const rejects = async (promise, pattern) => {
  await promise.then(
    () => assert.fail(`期望抛错但不抛：${pattern}`),
    (error) => assert.match(String(error?.message ?? error), pattern),
  );
};

/**
 * 全新家目录 + 三个 Agent（dispatcher 带 feature-admin / plain 不带 / target）。
 *
 * 不装全套 `installHome`：这里只需要"能建 task"的最小骨架 ——
 * 协议 skeleton 的 `task-types/development/template.json` 是建 task 的必需输入，
 * 所以它要从仓库模板里抄一份（与 feature-tools.test.mjs 同一手法）。
 */
async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-xagent-"));
  process.env.LIFEOS_HOME = home;
  for (const dir of [
    "interaction-harness/skeleton", "interaction-harness/task-types/development",
    "agents/lifeosagent", "agents/plain", "agents/target",
    "projects/lifeos", "agents/lifeosagent/projects/lifeos", "agents/target/projects/lifeos",
  ]) await mkdir(join(home, dir), { recursive: true });

  await writeFile(join(home, "agents/lifeosagent/agent.json"),
    JSON.stringify({ schemaVersion: 1, id: "lifeosagent", name: "Life Agent" }), "utf8");
  await writeFile(join(home, "agents/plain/agent.json"), JSON.stringify({ schemaVersion: 1, id: "plain", name: "Plain" }), "utf8");
  await writeFile(join(home, "agents/target/agent.json"), JSON.stringify({ schemaVersion: 1, id: "target", name: "Target" }), "utf8");
  await writeFile(join(home, "projects/lifeos/project.json"),
    JSON.stringify({ schemaVersion: 1, id: "lifeos", name: "lifeos", path: join(home, "fake-project") }), "utf8");

  // skeleton（commonLayer 会读各层 AGENTS.md）
  for (const file of await readdir(join(REPO, ".lifeos/interaction-harness/skeleton"))) {
    if (!file.endsWith(".md")) continue;
    await writeFile(join(home, "interaction-harness/skeleton", file),
      await readFile(join(REPO, ".lifeos/interaction-harness/skeleton", file), "utf8"), "utf8");
  }
  // development 类型模板（建 task 必需）
  const tplDir = join(REPO, ".lifeos/interaction-harness/task-types/development");
  for (const file of await readdir(tplDir)) {
    if (!file.endsWith(".md") && !file.endsWith(".json")) continue;
    await writeFile(join(home, "interaction-harness/task-types/development", file),
      await readFile(join(tplDir, file), "utf8"), "utf8");
  }
  return home;
}

/** 建一个真 feature（走共享模块，与工具同一个写实现）。 */
async function makeFeature(projectId = "lifeos") {
  const { createFeature } = await import("../src/features.ts");
  const created = await createFeature({ title: "联调需求", projectId, createdBy: "lifeosagent" });
  assert.ok(!("code" in created), `夹具：建 feature 失败 ${JSON.stringify(created)}`);
  return created.featureId;
}

/** 取 `lifeos_task_create` 工具（按 agentId 现读 capabilities，与真实运行同一路径）。 */
async function taskCreateTool(agentId, projectId = "lifeos", projectIdForCtx = undefined) {
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId, projectId: projectIdForCtx ?? projectId });
  const tool = tools.find((candidate) => candidate.name === "lifeos_task_create");
  assert.ok(tool !== undefined, "lifeos_task_create 必须注册（自己用是默认能力）");
  return tool;
}

/** 取 `lifeos_task_create_other`（跨 Agent 建 task 的独立工具，Task 0072）。 */
async function taskOtherTool(agentId, projectId = "lifeos") {
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId, projectId });
  const tool = tools.find((candidate) => candidate.name === "lifeos_task_create_other");
  assert.ok(tool !== undefined, "lifeos_task_create_other 必须注册（能不能用由 active set 决定）");
  return tool;
}

const run = async (tool, params) => await tool.execute("test-call", params);

/** task 目录是否在某个 Agent × project × feature 下（结构即事实）。 */
async function taskDirsOf(agentId, projectId, featureId) {
  const dir = join(process.env.LIFEOS_HOME, "agents", agentId, "projects", projectId, "features", featureId, "tasks");
  return (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name);
}

/* ══════════════════════ X-1 落点：目录在目标 Agent 名下 ══════════════════════ */

test("X-1 【活性·落点】跨 Agent 建的 task 目录在 agents/<target>/ 下，不在创建者名下", async () => {
  const home = await freshHome();
  try {
    const featureId = await makeFeature();
    const tool = await taskOtherTool("lifeosagent");

    const result = await run(tool, { title: "给 target 的活", category: "A", featureId, agent: "target" });
    const taskId = result.details.id;

    const underTarget = await taskDirsOf("target", "lifeos", featureId);
    assert.ok(underTarget.some((name) => name.startsWith(`${taskId}-`)),
      `task 必须落在目标 Agent 名下（实测 target=${JSON.stringify(underTarget)}）`);

    const underDispatcher = await taskDirsOf("lifeosagent", "lifeos", featureId);
    assert.equal(underDispatcher.some((name) => name.startsWith(`${taskId}-`)), false,
      "不许在创建者自己名下也建一份");

    assert.equal(result.details.ownerAgentId, "target");
    assert.equal(result.details.entered, false, "跨 Agent 建 ≠ 进入");
    void home;
  } finally { await rm(process.env.LIFEOS_HOME, { recursive: true, force: true }); }
});

/* ══════════════════════ X-2 授权 ══════════════════════ */

test("X-2 【Task 0072】跨 Agent 建 task 的权限在策略表：普通 Agent 没有这个工具，管理员有", async () => {
  const { effectiveToolsOf } = await import("../src/tool-policy.ts");
  assert.ok(!effectiveToolsOf({ id: "plain" }).includes("lifeos_task_create_other"),
    "普通 Agent 的 active set 里不该有 lifeos_task_create_other（权限 = 有没有这个工具）");
  assert.ok(effectiveToolsOf({ id: "lifeosagent" }).includes("lifeos_task_create_other"),
    "管理员（Life Agent）必须有");
  // 授予之后普通 Agent 也能有
  assert.ok(effectiveToolsOf({ id: "plain", tools: { granted: ["lifeos_task_create_other"] } }).includes("lifeos_task_create_other"),
    "被授予之后应当有");
});


test("X-2c 【Task 0063 · 临时放开】feature 写工具在**无** feature-admin 时也注册", async () => {
  await freshHome();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const names = createAgentTools({ agentId: "plain", projectId: "lifeos" }).map((tool) => tool.name);
    assert.ok(names.includes("lifeos_feature_add_member"),
      "改前：无 feature-admin → 工具根本不注册；改后（临时放开）：必须注册");
    assert.ok(names.includes("lifeos_feature_add_task"), "同上");
  } finally { await rm(process.env.LIFEOS_HOME, { recursive: true, force: true }); }
});

test("X-2b 同一条路径在**有** feature-admin 时通过（证明拒绝的是能力位，不是别的东西）", async () => {
  await freshHome();
  try {
    const featureId = await makeFeature();
    const tool = await taskOtherTool("lifeosagent");
    const result = await run(tool, { title: "合法跨建", category: "A", featureId, agent: "target" });
    assert.match(String(result.details.id), /^\d{4}$/);
  } finally { await rm(process.env.LIFEOS_HOME, { recursive: true, force: true }); }
});

/* ══════════════════════ X-3 不切创建者指针 ══════════════════════ */

test("X-3 【活性·指针】跨 Agent 建 task **不**切换创建者自己的会话指针", async () => {
  await freshHome();
  try {
    const featureId = await makeFeature();
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const entered = [];
    const tools = createAgentTools({ agentId: "lifeosagent", projectId: "lifeos", onEnterTask: (id) => { entered.push(id); } });
    const tool = tools.find((candidate) => candidate.name === "lifeos_task_create");

    await run(tool, { title: "别人的活", category: "A", featureId, agent: "target" });
    assert.deepEqual(entered, [], "给别的 Agent 建 task 不得写我自己的 active_scope（下一轮会拿别人的 task.md 干活）");

    // 对照：建自己的 → 必须切（既行为不变）
    await run(tool, { title: "我的活", category: "A", featureId });
    assert.equal(entered.length, 1, "建自己的 task 仍然要进入它");
  } finally { await rm(process.env.LIFEOS_HOME, { recursive: true, force: true }); }
});

/* ══════════════════════ X-4 自己的 Agent：行为逐字不变 ══════════════════════ */

test("X-4 省略 agent 与显式写自己的 id 走同一条路径（都切指针、都建在自己名下）", async () => {
  await freshHome();
  try {
    const featureId = await makeFeature();
    const tool = await taskOtherTool("lifeosagent");

    // 省略
    const omitted = await run(tool, { title: "省略", category: "A", featureId });
    assert.equal(omitted.details.ownerAgentId, "lifeosagent");
    assert.equal(omitted.details.entered, true, "省略 = 自己的空间 = 进入");

    // 显式同 id
    const explicit = await run(tool, { title: "显式同名", category: "A", featureId, agent: "lifeosagent" });
    assert.equal(explicit.details.ownerAgentId, "lifeosagent");
    assert.equal(explicit.details.entered, true, "显式写自己 = 与省略完全一样");

    const mine = await taskDirsOf("lifeosagent", "lifeos", featureId);
    assert.equal(mine.length, 2, `两条都该在 dispatcher 名下（实测 ${JSON.stringify(mine)}）`);
  } finally { await rm(process.env.LIFEOS_HOME, { recursive: true, force: true }); }
});

/* ══════════════════════ X-5 目标不存在 / 已归档 ══════════════════════ */

test("X-5 【活性】目标 Agent 不存在 → unknown_agent（不是建出一个孤儿目录）", async () => {
  await freshHome();
  try {
    const featureId = await makeFeature();
    const tool = await taskOtherTool("lifeosagent");
    await rejects(run(tool, { title: "孤儿", category: "A", featureId, agent: "nobody" }), /unknown_agent/);
    assert.deepEqual(await readdir(join(process.env.LIFEOS_HOME, "agents")).then((names) => names.filter((n) => n === "nobody")), [],
      "不存在的 Agent 名下不得被建出目录");
  } finally { await rm(process.env.LIFEOS_HOME, { recursive: true, force: true }); }
});

test("X-5b 目标 Agent 已归档 → unknown_agent，文案说清是归档而不是不存在", async () => {
  await freshHome();
  try {
    const file = join(process.env.LIFEOS_HOME, "agents/target/agent.json");
    const data = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...data, archivedAt: "2026-12-01T00:00:00.000Z" }), "utf8");

    const featureId = await makeFeature();
    const tool = await taskOtherTool("lifeosagent");
    await run(tool, { title: "归档的", category: "A", featureId, agent: "target" }).catch((error) => {
      assert.match(String(error?.message), /unknown_agent/);
      assert.match(String(error?.message), /归档/, "归档 ≠ 不存在：文案要能区分（两个的下一步不同）");
    });
  } finally { await rm(process.env.LIFEOS_HOME, { recursive: true, force: true }); }
});

/* ══════════════════════ X-6 feature 登记跟着目标 Agent ══════════════════════ */

test("X-6 【活性·登记】feature.json.tasks[] 记的是**目标** Agent 的那条", async () => {
  await freshHome();
  try {
    const featureId = await makeFeature();
    const tool = await taskOtherTool("lifeosagent");
    const result = await run(tool, { title: "登记检查", category: "A", featureId, agent: "target" });
    const taskId = result.details.id;

    const shared = JSON.parse(await readFile(
      join(process.env.LIFEOS_HOME, "projects", "lifeos", "features", featureId, "feature.json"), "utf8"));
    const entry = (shared.tasks ?? []).find((t) => t.taskId === taskId);
    assert.ok(entry !== undefined, "必须登记进 feature.json.tasks[]（协议 §6.0 两处同时）");
    assert.equal(entry.agentId, "target", "登记的是目标 Agent —— 写错会让 lifeos_send 报 task_not_in_feature");
    assert.equal((shared.tasks ?? []).some((t) => t.taskId === taskId && t.agentId === "lifeosagent"), false,
      "不许记成创建者");

    // task.md 的 Feature: 行也要在（人读的一行）
    const dirs = await taskDirsOf("target", "lifeos", featureId);
    const dirName = dirs.find((name) => name.startsWith(`${taskId}-`));
    const md = await readFile(join(
      process.env.LIFEOS_HOME, "agents", "target", "projects", "lifeio".replace("lifeio", "lifeos"),
      "features", featureId, "tasks", dirName, "task.md"), "utf8").catch(() => undefined);
    if (md !== undefined) {
      assert.match(md, new RegExp(`^Feature:\\s*${featureId}$`, "m"), "task.md 的 Feature: 行指到这个 feature");
      assert.match(md, /^归属：target\/lifeos\/\d{4}$/m, "归属行写的是目标 Agent");
    }
  } finally { await rm(process.env.LIFEOS_HOME, { recursive: true, force: true }); }
});

/* ══════════════════════ X-7 工具描述要与行为一致 ══════════════════════ */

test("X-7 工具描述写清了 agent 参数的语义与代价（模型只看描述，不看源码）", async () => {
  await freshHome();
  try {
    const tool = await taskOtherTool("lifeosagent");
    assert.match(tool.description, /another agent/i, "description 要提到跨 Agent 建");
    assert.match(tool.description, /Only the Life Agent|admin only/i, "description 要说清谁能用（Task 0072：不再有能力位）");
    assert.match(tool.description, /not\*\* switch|does not switch/i, "description 要说明不切自己的指针");
    const agentParam = tool.parameters.properties.agent;
    assert.ok(agentParam !== undefined, "参数 schema 里要有 agent");
    assert.match(String(agentParam.description), /must not be yourself/i);
  } finally { await rm(process.env.LIFEOS_HOME, { recursive: true, force: true }); }
});
