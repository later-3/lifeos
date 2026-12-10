// 阶段 A：feature 写能力的测试（先红后绿）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = process.cwd();

async function freshHome(withCaps = false) {
  const home = await mkdtemp(join(tmpdir(), "lifeos-feature-"));
  // 最小家目录：interaction-harness/skeleton + 一个 agent + 一个 project 绑定
  for (const dir of ["interaction-harness/skeleton", "agents/lifeosagent", "agents/coder", "projects/lifeos", "agents/lifeosagent/projects/lifeos", "agents/coder/projects/lifeos"]) {
    await mkdir(join(home, dir), { recursive: true });
  }
  await writeFile(join(home, "agents/lifeosagent/agent.json"), JSON.stringify({
    schemaVersion: 1, id: "lifeosagent", name: "Life Agent",
    ...(withCaps ? { capabilities: ["feature-admin", "super-admin"] } : {}),
  }), "utf8");
  await writeFile(join(home, "agents/coder/agent.json"), JSON.stringify({ schemaVersion: 1, id: "coder", name: "coder" }), "utf8");
  await writeFile(join(home, "projects/lifeos/project.json"), JSON.stringify({ schemaVersion: 1, id: "lifeos", name: "lifeos", path: "/tmp/lifeos-proj" }), "utf8");
  // 全量复制协议 skeleton 模板（commonLayer 会读 tasks/specs/... 的 AGENTS.md）
  const { readdir } = await import("node:fs/promises");
  const srcDir = join(REPO, ".lifeos/interaction-harness/skeleton");
  for (const file of await readdir(srcDir)) {
    if (!file.endsWith(".md")) continue;
    const text = await readFile(join(srcDir, file), "utf8");
    await writeFile(join(home, "interaction-harness/skeleton", file), text, "utf8");
  }
  process.env.LIFEOS_HOME = home;
  return home;
}

async function fresh() {
  const mod = await import(`../src/features.ts?f=${Date.now()}`);
  return mod;
}

test("A-1 createFeature：建两层目录与 feature.json，id 是 f- 开头", async () => {
  await freshHome(true);
  const { createFeature } = await fresh();
  const r = await createFeature({ title: "用户工作台", projectId: "lifeos", createdBy: "lifeosagent" });
  assert.ok(!("code" in r), JSON.stringify(r));
  assert.match(r.featureId, /^f-[a-z0-9]{12}$/);
  const shared = JSON.parse(await readFile(join(r.sharedPath, "feature.json"), "utf8"));
  assert.equal(shared.id, r.featureId);
  assert.equal(shared.projectId, "lifeos");
  assert.ok((await readFile(join(r.agentPath, "feature.json"), "utf8")).includes(r.sharedPath), "Agent 层是指针");
  assert.ok(shared.members.includes("lifeosagent"));
});

test("A-5 缺 title / project 不存在 → 失败", async () => {
  await freshHome(true);
  const { createFeature } = await fresh();
  assert.equal((await createFeature({ title: "", projectId: "lifeos", createdBy: "lifeosagent" })).code, "invalid_request");
  const r = await createFeature({ title: "x", projectId: "nope", createdBy: "lifeosagent" });
  assert.equal("code" in r && r.code, "project_not_found");
});

test("A-2 addFeatureMember：幂等，加 coder 后 members 有两个", async () => {
  await freshHome(true);
  const { createFeature, addFeatureMember } = await fresh();
  const f = await createFeature({ title: "T", projectId: "lifeos", createdBy: "lifeosagent" });
  if ("code" in f) assert.fail();
  const first = await addFeatureMember({ projectId: "lifeos", featureId: f.featureId, agentId: "coder" });
  assert.ok(!("code" in first) && first.added === true);
  assert.equal(first.members.length, 2);
  const second = await addFeatureMember({ projectId: "lifeos", featureId: f.featureId, agentId: "coder" });
  assert.ok(!("code" in second) && second.added === false, "重复加成员幂等");
});

test("A-3 addFeatureTask：登记 task + 写 task.md 的 Feature 行，幂等", async () => {
  const home = await freshHome(true);
  const { createFeature, addFeatureTask } = await fresh();
  const f = await createFeature({ title: "T", projectId: "lifeos", createdBy: "lifeosagent" });
  if ("code" in f) assert.fail();
  // 造一条 coder 的 task（在 features/f-default/tasks/ 下，含 task.md）
  const tdir = join(home, "agents/coder/projects/lifeos/features/f-default/tasks/0002-x");
  await mkdir(tdir, { recursive: true });
  await writeFile(join(tdir, "task.md"), "# x\n\nID: 0002\n类型：development\n类别：A\n状态：进行中\n归属：coder/lifeos/0002\n目标：测试\n", "utf8");

  const first = await addFeatureTask({ projectId: "lifeos", featureId: f.featureId, agentId: "coder", taskId: "0002", brief: "做的事" });
  assert.ok(!("code" in first) && first.added === true);
  const md = await readFile(join(tdir, "task.md"), "utf8");
  assert.ok(md.includes(`Feature: ${f.featureId}`), "task.md 写了 Feature 行");
  const manifest = JSON.parse(await readFile(join(f.sharedPath, "feature.json"), "utf8"));
  assert.equal(manifest.tasks.length, 1);
  assert.equal(manifest.tasks[0].brief, "做的事");

  const second = await addFeatureTask({ projectId: "lifeos", featureId: f.featureId, agentId: "coder", taskId: "0002" });
  assert.ok(!("code" in second) && second.added === false, "重复登记幂等");
});

test("A-3b addFeatureTask：task 不存在 → task_not_found", async () => {
  await freshHome(true);
  const { createFeature, addFeatureTask } = await fresh();
  const f = await createFeature({ title: "T", projectId: "lifeos", createdBy: "lifeosagent" });
  if ("code" in f) assert.fail();
  const r = await addFeatureTask({ projectId: "lifeos", featureId: f.featureId, agentId: "coder", taskId: "9999" });
  assert.equal("code" in r && r.code, "task_not_found");
});

test("A-5 能力过滤（Task 0063 临时放开）：普通 Agent 与 feature-admin 都看得到 add_member/add_task", async () => {
  await freshHome(false);
  const { createAgentTools: plainTools } = await import(`../src/agent-tools.ts?p=${Date.now()}`);
  const plain = plainTools({ agentId: "lifeosagent", projectId: "workspace" }).map((t) => t.name);
  assert.ok(plain.includes("lifeos_feature_create"));
  /*
   * 改前：普通 Agent **看不到**这两个工具（只有 feature-admin 才有）。
   * 改后（用户 2026-12-08 拍板临时放开）：都能看到——`architect` 的 agent.json 没有 capabilities，
   * 而架构师牵头需求必须能把 task 登记进 feature。
   * 收紧时机：F2 落定后本条改回两个 `assert.ok(!plain.includes(...))`。
   */
  assert.ok(plain.includes("lifeos_feature_add_member"), "Task 0063 临时放开：普通 Agent 也看得到");
  assert.ok(plain.includes("lifeos_feature_add_task"), "Task 0063 临时放开：普通 Agent 也看得到");

  const home = await freshHome(true);
  void home;
  const { createAgentTools: adminTools } = await import(`../src/agent-tools.ts?a=${Date.now()}`);
  const admin = adminTools({ agentId: "lifeosagent", projectId: "workspace" }).map((t) => t.name);
  assert.ok(admin.includes("lifeos_feature_add_member"));
  assert.ok(admin.includes("lifeos_feature_add_task"));
});

// ---- Task 0031 · P2-④：tasks[] 的取法与幂等判据只有一处实现 ----

test("A-6 tasks[] 解析不复制：features.ts 不得再自己 Array.isArray(rawTasks)，判据走 feature.ts", async () => {
  // 上两轮各提过一次的同一件事：两条写路径各自声明匿名结构与各自的 Array.isArray。
  // 这条守结构（行为断言在 A-3/A-3b 与 task-feature-registration 里）。
  const { readFile } = await import("node:fs/promises");
  const features = await readFile(new URL("../src/features.ts", import.meta.url), "utf8");
  const code = features.split("\n").filter((line) => {
    const t = line.trim();
    return !t.startsWith("*") && !t.startsWith("//") && !t.startsWith("/*");
  }).join("\n");
  assert.equal(code.includes("Array.isArray(rawTasks)"), false,
    "features.ts 不得再自己解析 tasks[]（用 feature.ts 的 tasksOf）");
  assert.ok(code.includes("tasksOf("), "必须用共享的 tasksOf");
  assert.ok(code.includes("sameFeatureTask("), "幂等判据必须用共享的 sameFeatureTask");

  const feature = await readFile(new URL("../src/feature.ts", import.meta.url), "utf8");
  assert.ok(feature.includes("export function tasksOf"), "tasksOf 必须在 feature.ts 里（一处实现）");
  assert.ok(feature.includes("export function withTask"), "withTask 必须在 feature.ts 里");
});

test("A-7 withTask 不丢字段：addedAt 与 brief 都要原样带回（reviewer P2-①）", async () => {
  // 现场：类型里声明了 addedAt?: string，但 withTask 的 map 与新条目都只搬 brief →
  // 每追加一条 Task，**所有老条目的 addedAt 都静默消失**（生产数据 0 条只说明还没人依赖，不代表可以丢）。
  const { tasksOf, withTask } = await import("../src/feature.ts");
  const manifest = {
    schemaVersion: 1, id: "f-x", title: "T", projectId: "workspace",
    tasks: [
      { agentId: "a", projectId: "workspace", taskId: "0001", brief: "老条目", addedAt: "2026-12-01T00:00:00.000Z" },
    ],
  };
  const next = withTask(manifest, {
    agentId: "a", projectId: "workspace", taskId: "0002", addedAt: "2026-12-07T00:00:00.000Z",
  });
  const tasks = tasksOf(next);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].addedAt, "2026-12-01T00:00:00.000Z", "老条目的 addedAt 必须保留");
  assert.equal(tasks[0].brief, "老条目", "老条目的 brief 也必须保留");
  assert.equal(tasks[1].addedAt, "2026-12-07T00:00:00.000Z", "新条目自己的 addedAt 要写进去");
  // 入参不被修改（纯函数）
  assert.equal(manifest.tasks.length, 1, "withTask 不得改入参");
});

/* ═════════ G 组：feature 三工具的同源遗留（Task 0006） ═════════
 *
 * 判据只有一条：**持有该工具**（管理员，或 `agent.json.tools.granted` 里被授予），
 * 实现只走 `effectiveToolsOf`（`tool-policy.ts`）。三处调用点各自判「自己这件工具在不在我的有效集里」。
 *
 * 活性对照（改回去必红）：
 * | 用例 | 改回 `isToolAdmin` 时 |
 * |---|---|
 * | G-1 add_task：被授予的非管理员能登记别人的 task | 红 |
 * | G-3 add_member：被授予的非管理员能拉成员 | 红 |
 * | G-5 feature_create：被授予的非管理员能跨 project 建 | 红 |
 * | G-7 创建者宽限（只有 feature_create 授权时也能拉成员） | 删掉 `createdBy` 分支 → 红 |
 * | G-0 结构：agent-tools.ts 不再调用 isToolAdmin | 恢复调用 → 红 |
 */

/** 造一个非管理员 Agent（带 `projects/lifeos`：`createFeature` 按它判 project 是否存在）。 */
async function putAgent(home, id) {
  await mkdir(join(home, "agents", id, "projects", "lifeos"), { recursive: true });
  await writeFile(join(home, `agents/${id}/agent.json`), JSON.stringify({ schemaVersion: 1, id, name: id }), "utf8");
}

/** 真实授权落点：`agent.json.tools.granted`（`lifeos_agent_grant` 写的就是这里）。 */
async function grantTools(home, id, tools) {
  const file = join(home, `agents/${id}/agent.json`);
  const record = { ...JSON.parse(await readFile(file, "utf8")), tools: { granted: tools } };
  await writeFile(file, JSON.stringify(record), "utf8");
}

/** 造一条别人的 task（与 A-3 同形状：`features/f-default/tasks/<NNNN>-x/task.md`）。 */
async function putTask(home, agentId, taskId) {
  const dir = join(home, `agents/${agentId}/projects/lifeos/features/f-default/tasks/${taskId}-x`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "task.md"),
    `# x\n\nID: ${taskId}\n类型：development\n类别：A\n状态：进行中\n归属：${agentId}/lifeos/${taskId}\n目标：测试\n`, "utf8");
}

/** 取工具（注册 ≠ 可用；执行期的权限闸才是被测对象）。 */
async function toolOf(agentId, name, projectId = "lifeos") {
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId, projectId }).find((candidate) => candidate.name === name);
  assert.ok(tool !== undefined, `${name} 必须注册`);
  return tool;
}

const run = async (tool, params) => await tool.execute("test-call", params);

/** 跑一个必须失败的调用，返回错误文本（供文案检查）。 */
async function rejects(promise) {
  return await promise.then(
    () => assert.fail("期望抛错但不抛"),
    (error) => String(error?.message ?? error),
  );
}

/** 建一条真 feature（与工具同一个写实现）。 */
async function makeFeature() {
  const { createFeature } = await fresh();
  const created = await createFeature({ title: "T", projectId: "lifeos", createdBy: "lifeosagent" });
  if ("code" in created) assert.fail(`夹具：建 feature 失败 ${JSON.stringify(created)}`);
  return created;
}

test("G-0 【结构】agent-tools.ts 的权限判据只剩 effectiveToolsOf，不再各自调用 isToolAdmin", async () => {
  const source = await readFile(new URL("../src/agent-tools.ts", import.meta.url), "utf8");
  // 只去掉整行注释（行注释 / 块注释的行）；注释里提到 isToolAdmin 是历史说明，不算判据。
  const code = source.split("\n").filter((line) => {
    const t = line.trim();
    return !t.startsWith("*") && !t.startsWith("//") && !t.startsWith("/*");
  }).join("\n");
  assert.equal(code.includes("isToolAdmin("), false,
    "工具体不得再硬编码 isToolAdmin：持有判据应走 holdsTool → effectiveToolsOf（一个判据一处实现）");
  assert.ok(code.includes("effectiveToolsOf("), "持有判据必须走 tool-policy 的 effectiveToolsOf");
});

test("G-1 【活性·授权后可用】被授予 lifeos_feature_add_task 的非管理员，能把别人的 task 登记进 feature", async () => {
  const home = await freshHome();
  await putAgent(home, "reviewer");
  await putTask(home, "reviewer", "0002");
  await grantTools(home, "coder", ["lifeos_feature_add_task"]);
  const f = await makeFeature();

  const result = await run(await toolOf("coder", "lifeos_feature_add_task"), {
    featureId: f.featureId, agentId: "reviewer", taskId: "0002",
  });
  assert.match(String(result.content[0].text), /Registered task 0002 \(reviewer\)/);
  const manifest = JSON.parse(await readFile(join(f.sharedPath, "feature.json"), "utf8"));
  assert.equal((manifest.tasks ?? []).find((t) => t.taskId === "0002")?.agentId, "reviewer",
    "登记进 feature.json.tasks[]，且记的是 task 的 owner（否则 lifeos_send 报 task_not_in_feature）");
});

test("G-2 没被授予 → 仍 feature_forbidden；文案不提 feature-admin / capabilities，并指路 lifeos_agent_grant", async () => {
  const home = await freshHome();
  await putAgent(home, "reviewer");
  await putTask(home, "reviewer", "0002");
  const f = await makeFeature();

  const message = await rejects(run(await toolOf("coder", "lifeos_feature_add_task"), {
    featureId: f.featureId, agentId: "reviewer", taskId: "0002",
  }));
  assert.match(message, /feature_forbidden/);
  assert.doesNotMatch(message, /feature-admin|capabilities/, "过时文案会把人引向 Task 0072 已删的字段");
  assert.match(message, /lifeos_agent_grant/, "文案要可行动：说清怎么拿到权限");
  assert.match(message, /lifeos_feature_add_task/, "并说清授哪个工具");
});

test("G-3 【活性·授权后可用】被授予 lifeos_feature_add_member 的非管理员能拉成员", async () => {
  const home = await freshHome();
  await putAgent(home, "reviewer");
  await grantTools(home, "coder", ["lifeos_feature_add_member"]);
  const f = await makeFeature();

  const result = await run(await toolOf("coder", "lifeos_feature_add_member"), { featureId: f.featureId, agentId: "reviewer" });
  assert.match(String(result.content[0].text), /Added reviewer/);
  const manifest = JSON.parse(await readFile(join(f.sharedPath, "feature.json"), "utf8"));
  assert.ok(manifest.members.includes("reviewer"));
});

test("G-4 没被授予、也不是创建者 → 加成员仍 feature_forbidden；文案不提 feature-admin / capabilities", async () => {
  const home = await freshHome();
  await putAgent(home, "reviewer");
  const f = await makeFeature();

  const message = await rejects(run(await toolOf("coder", "lifeos_feature_add_member"), { featureId: f.featureId, agentId: "reviewer" }));
  assert.match(message, /feature_forbidden/);
  assert.doesNotMatch(message, /feature-admin|capabilities/);
  assert.match(message, /lifeos_agent_grant/);
});

test("G-5 【活性·授权后可用】被授予 lifeos_feature_create 的非管理员能跨 project 建 feature", async () => {
  const home = await freshHome();
  await mkdir(join(home, "projects", "other"), { recursive: true });
  await writeFile(join(home, "projects", "other", "project.json"),
    JSON.stringify({ schemaVersion: 1, id: "other", name: "other", path: join(home, "fake-other") }), "utf8");
  await mkdir(join(home, "agents", "coder", "projects", "other"), { recursive: true });
  await grantTools(home, "coder", ["lifeos_feature_create"]);

  const result = await run(await toolOf("coder", "lifeos_feature_create"), { title: "跨项目需求", projectId: "other" });
  assert.match(String(result.content[0].text), /Created feature f-/);
});

test("G-6 没被授予 → 跨 project 建 feature 仍 feature_forbidden，文案可行动", async () => {
  const home = await freshHome();
  await mkdir(join(home, "projects", "other"), { recursive: true });
  await writeFile(join(home, "projects", "other", "project.json"),
    JSON.stringify({ schemaVersion: 1, id: "other", name: "other", path: join(home, "fake-other") }), "utf8");
  await mkdir(join(home, "agents", "coder", "projects", "other"), { recursive: true });

  const message = await rejects(run(await toolOf("coder", "lifeos_feature_create"), { title: "跨项目需求", projectId: "other" }));
  assert.match(message, /feature_forbidden/);
  assert.doesNotMatch(message, /feature-admin|capabilities/);
  assert.match(message, /lifeos_agent_grant/);
});

test("G-7 【回归·创建者宽限】只被授予 lifeos_feature_create 的创建者，加成员不需要 add_member 授权", async () => {
  const home = await freshHome();
  await putAgent(home, "reviewer");
  await grantTools(home, "coder", ["lifeos_feature_create"]);

  const created = await run(await toolOf("coder", "lifeos_feature_create"), { title: "coder 的需求", projectId: "lifeos" });
  const featureId = created.details.featureId;
  const result = await run(await toolOf("coder", "lifeos_feature_add_member"), { featureId, agentId: "reviewer" });
  assert.match(String(result.content[0].text), /Added reviewer/, "创建者宽限必须保留（Task 0006 明确不改它）");
});

test("G-8 【回归·管理员】lifeosagent 照旧能用三个 feature 写工具", async () => {
  const home = await freshHome();
  await putAgent(home, "reviewer");
  await putTask(home, "reviewer", "0002");

  const created = await run(await toolOf("lifeosagent", "lifeos_feature_create"), { title: "管理员的需求", projectId: "lifeos" });
  const featureId = created.details.featureId;
  const addedMember = await run(await toolOf("lifeosagent", "lifeos_feature_add_member"), { featureId, agentId: "reviewer" });
  assert.match(String(addedMember.content[0].text), /Added reviewer/);
  const addedTask = await run(await toolOf("lifeosagent", "lifeos_feature_add_task"), { featureId, agentId: "reviewer", taskId: "0002" });
  assert.match(String(addedTask.content[0].text), /Registered task 0002/);
});
