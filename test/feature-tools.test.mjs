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
  for (const dir of ["interaction-harness/skeleton", "agents/lifeosagent", "agents/coder", "projects/lifeos", "agents/lifeosagent/projects/lifeos"]) {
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
