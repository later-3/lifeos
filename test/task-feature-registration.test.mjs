// todo #17：createTask({featureId}) 必须同时登记 feature.json.tasks[]（协议 §6.0「两处同时」）。
//
// 缺陷现场（todo #17 原文）：createTask 只建目录与 task.md，随后 lifeos_send 的
// validateScope 因 task_not_in_feature 拒绝派发。f-default 是 synthetic（成员算出来的，
// 协议 §6.4），validateScope 直接放行 —— 所以这条缺陷在"所有 Task 都归 f-default"期间不可见。
//
// 断言原则（testing 2.15 / 2.26）：先断言"被测对象真的存在"（Task 目录、feature.json），
// 再断言行为；否则空集上的"全都符合"恒真。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";

const REPO = process.cwd();

/** 装临时家目录，并造一个真实 feature（非 f-default）+ 一个 agent。 */
async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-feat-reg-"));
  await installHome(REPO, home);
  process.env.LIFEOS_HOME = home;
  const { createAgent } = await import("../src/agents.ts");
  await createAgent({ id: "lifeosagent", name: "Life Agent" });
  const { createFeature } = await import("../src/features.ts");
  const feature = await createFeature({ title: "登记测试", projectId: "workspace", createdBy: "lifeosagent" });
  assert.ok(!("code" in feature), `前置：feature 建失败 ${JSON.stringify(feature)}`);
  return { home, featureId: feature.featureId, sharedPath: feature.sharedPath };
}

const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

const ctx = { agentId: "lifeosagent", projectId: "workspace" };

test("F1 createTask({featureId}) → 共享 feature.json.tasks[] 有条目（先红）", async () => {
  const { featureId, sharedPath } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  const created = await createTask(ctx, { title: "登记的第一条", type: "general", category: "G", featureId });
  assert.ok(!("code" in created), `createTask 失败：${JSON.stringify(created)}`);

  // ① 被测对象存在：目录 + task.md + feature.json
  assert.equal(await exists(join(created.task.path)), true, "Task 目录应存在");
  assert.equal(await exists(join(created.task.docPath, "task.md")), true, "task.md 应存在");
  const file = join(sharedPath, "feature.json");
  assert.equal(await exists(file), true, "共享 feature.json 应存在（这是断言的前提，不是结论）");

  // ② 行为：tasks[] 里有这条登记
  const manifest = JSON.parse(await readFile(file, "utf8"));
  const entries = Array.isArray(manifest.tasks) ? manifest.tasks : [];
  assert.equal(entries.length, 1, `feature.json.tasks[] 应恰有一条，实际 ${JSON.stringify(entries)}`);
  assert.deepEqual(
    { agentId: entries[0].agentId, projectId: entries[0].projectId, taskId: entries[0].taskId },
    { agentId: "lifeosagent", projectId: "workspace", taskId: created.task.id },
    "登记三元组必须是建出来的那条 Task",
  );
});

test("F2 登记后 validateScope 通过（修前 task_not_in_feature）—— 这就是派发被拒的根因", async () => {
  const { featureId } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");
  const { validateScope } = await import("../src/session-scope.ts");

  const created = await createTask(ctx, { title: "可派发的", type: "general", category: "G", featureId });
  assert.ok(!("code" in created));

  const verdict = await validateScope(
    { projectId: "workspace", featureId, taskId: created.task.id },
    "lifeosagent",
  );
  assert.deepEqual(verdict, { ok: true }, `建完就该能派发，实际 ${JSON.stringify(verdict)}`);
});

test("F3 f-default 不登记（协议 §6.4：成员是算出来的，不是登记的）", async () => {
  const { home } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  const created = await createTask(ctx, { title: "默认归属", type: "general", category: "G" });
  assert.ok(!("code" in created));
  assert.equal(created.task.featureId, "f-default", "前置：没传 featureId 就归 f-default");

  /*
   * 上一版这条包在 `if (await exists(file))` 里（reviewer P2-③ 上轮与这轮各提过一次）：
   * 文件不存在就整条跳过 → 恒真断言。它守不住"不该登记"这件事。
   *
   * 现在的口径：
   *   ① 共享层文件**必须存在**（`ensureDefaultTask`/建 Task 会 ensure 它）——
   *      不存在就说明前置没成立，必须先红（testing 2.26：先断言被测对象存在）；
   *   ② 存在时 `tasks[]` **必须为空**。
   * 两步都用 assert（不是 if），所以任何一步不成立都变红。
   */
  const file = join(home, "projects", "workspace", "features", "f-default", "feature.json");
  assert.ok(await exists(file), `前置：共享层 f-default 的 feature.json 必须存在（${file}）`);
  const manifest = JSON.parse(await readFile(file, "utf8"));
  assert.ok(Array.isArray(manifest.tasks) || manifest.tasks === undefined,
    `tasks 字段形状异常：${JSON.stringify(manifest.tasks)}`);
  assert.deepEqual(manifest.tasks ?? [], [],
    `f-default.tasks[] 必须为空（实际 ${JSON.stringify(manifest.tasks)}）—— 它的成员是算出来的，不是登记的`);
  // 而且那条 Task 确实建出来了（证明上面"没登记"不是因为它压根没建成功）
  assert.ok(await exists(join(created.task.docPath, "task.md")), "前置：Task 本身必须建出来了");
});

test("F4 feature 不存在 → feature_not_found，且不留下孤儿 Task 目录", async () => {
  const { home } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  const result = await createTask(ctx, { title: "孤儿", type: "general", category: "G", featureId: "f-nosuchthing" });
  assert.equal("code" in result && result.code, "feature_not_found", `应报 feature_not_found，实际 ${JSON.stringify(result)}`);
  // 不留半成品：Task 目录不该被建出来（home:check 会把它报成"feature 缺少 feature.json"）
  const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "features", "f-nosuchthing");
  assert.equal(await exists(join(dir, "tasks")), false, "feature 不存在时不该建出 tasks/ 目录");
});

test("F5 先后建两条 Task：两条登记都在（追加不是覆盖）", async () => {
  const { featureId, sharedPath } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  const a = await createTask(ctx, { title: "先建的", type: "general", category: "G", featureId });
  const b = await createTask(ctx, { title: "后建的", type: "general", category: "G", featureId });
  assert.ok(!("code" in a) && !("code" in b), `两条都该建成功：${JSON.stringify([a, b])}`);

  const manifest = JSON.parse(await readFile(join(sharedPath, "feature.json"), "utf8"));
  const taskIds = (manifest.tasks ?? []).map((task) => task.taskId).sort();
  assert.deepEqual(taskIds, [a.task.id, b.task.id].sort(), "第二条不能把第一条覆盖掉");
});

/*
 * 并发只测**登记这一步**，不测 createTask 整体：
 * 实测发现 `nextTaskNumber()` 也没有串行化 —— 并发建两条会拿到同一个编号（既有缺陷，
 * 与本次改动无关，已登记 todo）。用它当夹具会把"同一 feature 下两个 0001"写成既定事实，
 * 所以这里直接打登记函数，专测"读改写不丢条目"这一条保证。
 */
test("F5b 并发登记两条：读改写必须串行，两条都在（不许丢条目）", async () => {
  const { featureId, sharedPath } = await freshHome();
  const { appendFeatureTaskEntry } = await import("../src/features.ts");

  const results = await Promise.all([
    appendFeatureTaskEntry({ projectId: "workspace", featureId, agentId: "lifeosagent", taskId: "0001" }),
    appendFeatureTaskEntry({ projectId: "workspace", featureId, agentId: "lifeosagent", taskId: "0002" }),
    appendFeatureTaskEntry({ projectId: "workspace", featureId, agentId: "lifeosagent", taskId: "0003" }),
  ]);
  for (const result of results) assert.ok(!("code" in result), `登记失败：${JSON.stringify(result)}`);

  const manifest = JSON.parse(await readFile(join(sharedPath, "feature.json"), "utf8"));
  const taskIds = (manifest.tasks ?? []).map((task) => task.taskId).sort();
  assert.deepEqual(taskIds, ["0001", "0002", "0003"], "三条并发登记都不能丢（读改写串行）");

  // 幂等：重复登记同一三元组不追加第二条
  await appendFeatureTaskEntry({ projectId: "workspace", featureId, agentId: "lifeosagent", taskId: "0001" });
  const again = JSON.parse(await readFile(join(sharedPath, "feature.json"), "utf8"));
  assert.equal(again.tasks.filter((task) => task.taskId === "0001").length, 1, "同一三元组只该有一条");
});

test("F6 工具 lifeos_task_create 收 featureId：建完能派发（外壳只解析参数）", async () => {
  const { featureId } = await freshHome();
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools(ctx);
  const taskCreate = tools.find((tool) => tool.name === "lifeos_task_create");
  assert.ok(taskCreate !== undefined, "前置：工具要存在");

  const created = await taskCreate.execute("f6", { title: "工具建的", type: "general", category: "G", featureId });
  const taskId = created.details?.id;
  assert.match(String(taskId), /^\d{4}$/, `工具回执要带 id，实际 ${JSON.stringify(created.details)}`);

  const { validateScope } = await import("../src/session-scope.ts");
  const verdict = await validateScope({ projectId: "workspace", featureId, taskId }, "lifeosagent");
  assert.deepEqual(verdict, { ok: true }, "工具建的 Task 同样要能派发");
});
