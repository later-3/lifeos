// P1-1（reviewer 检视）：跨 Agent 建 Task 时，**Agent 层的 feature.json 指针**必须一起建。
//
// 现场（reviewer 实测）：createTask 只 `mkdir features/<fid>/tasks/`，Agent 层指针只由
// createFeature / addFeatureMember 写。于是共享层 members:["alpha"]、tasks:["beta/0001"]，
// 而 `agents/beta/…/features/<fid>/` 只有 tasks/ 没有 feature.json。
// 真实家目录 `pnpm home:check` 已报 3 条「feature 缺少 feature.json」
// （agents/{e2e-tester,frontend-developer,reviewer}/projects/lifeos/feature/f-5x5c34tk4m3g/）
// —— 存量缺口被推到常规路径。
//
// 断言口径（testing 2.15 / 2.26）：先确认"目录真的建出来了、tasks/ 有内容"，
// 再断言指针文件存在且内容指向共享层；否则空集上的断言恒真。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";

const REPO = process.cwd();

/** 装临时家目录 + 两个 Agent + 一个真实 feature（features 由 alpha 建）。 */
async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-feat-pointer-"));
  await installHome(REPO, home);
  process.env.LIFEOS_HOME = home;
  const { createAgent } = await import("../src/agents.ts");
  await createAgent({ id: "alpha", name: "Alpha" });
  await createAgent({ id: "beta", name: "Beta" });
  const { createFeature } = await import("../src/features.ts");
  const feature = await createFeature({ title: "跨 Agent 需求", projectId: "workspace", createdBy: "alpha" });
  assert.ok(!("code" in feature), `前置：feature 建失败 ${JSON.stringify(feature)}`);
  return { home, featureId: feature.featureId, sharedPath: feature.sharedPath };
}

const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

test("G1 跨 Agent 建 Task → 该 Agent 的 feature 目录有指针 feature.json（指向共享层）", async () => {
  const { home, featureId, sharedPath } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  // beta 在 alpha 建的 feature 下建 Task（跨 Agent，不走 createFeature/addFeatureMember）
  const created = await createTask({ agentId: "beta", projectId: "workspace" }, {
    title: "beta 的任务", type: "general", category: "G", featureId,
  });
  assert.ok(!("code" in created), `createTask 失败：${JSON.stringify(created)}`);

  // ① 目录与任务真的建出来了（断言前提）
  const agentFeatureDir = join(home, "agents", "beta", "projects", "workspace", "features", featureId);
  assert.equal(await exists(join(agentFeatureDir, "tasks", created.task.dirName)), true, "Task 目录应存在");

  // ② Agent 层指针存在，且内容是指针形状（id / projectId / sharedPath）
  const pointerFile = join(agentFeatureDir, "feature.json");
  assert.equal(await exists(pointerFile), true,
    `Agent 层必须有 feature.json 指针（home:check 会报「feature 缺少 feature.json」）：${agentFeatureDir}`);
  const pointer = JSON.parse(await readFile(pointerFile, "utf8"));
  assert.equal(pointer.id, featureId);
  assert.equal(pointer.projectId, "workspace");
  assert.equal(pointer.sharedPath, sharedPath, "指针指向共享层目录");
  // 指针**不能**存副本（协议 §5.3：存副本必然漂）
  assert.equal(pointer.tasks, undefined, "Agent 层是指针，不存 tasks[] 副本");
  assert.equal(pointer.members, undefined, "Agent 层是指针，不存 members[] 副本");
});

test("G2 共享层 feature.json 不被 Agent 层写入污染（权威仍只有一份）", async () => {
  const { featureId, sharedPath } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  await createTask({ agentId: "beta", projectId: "workspace" }, {
    title: "beta 二号", type: "general", category: "G", featureId,
  });
  const shared = JSON.parse(await readFile(join(sharedPath, "feature.json"), "utf8"));
  assert.equal(shared.tasks.length, 1, "共享层登记了这条 Task");
  assert.equal(shared.tasks[0].agentId, "beta");
  // members 不因建 Task 而自动扩张：加成员是显式动作（addFeatureMember）
  assert.deepEqual(shared.members, ["alpha"], "建 Task 不改 members（成员由 add_member 显式拉入）");
});

test("G3 f-default **不建** Agent 层指针副本（reviewer P2-③：上一版这条活性不成立）", async () => {
  const { home } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  const created = await createTask({ agentId: "beta", projectId: "workspace" }, {
    title: "默认归属", type: "general", category: "G",
  });
  assert.ok(!("code" in created));
  assert.equal(created.task.featureId, "f-default", "前置：没传 featureId 就归 f-default");

  /*
   * 上一版这里是 `if (await exists(pointerFile)) { … }` —— 文件存在才断言形状。
   *
   * reviewer 实测：把 `if (featureId !== DEFAULT_FEATURE_ID)` 改成 `if (true)`
   * （故意让 f-default 也建指针）→ **4 条全绿**，因为那条只会说"存在的话形状对"，
   * 从不断言"不该有副本"。它是恒真断言，守不住标题写的事（testing 2.15 的老病）。
   *
   * 正确的口径：这条用例守的**不是**"指针存在"，而是**"建 Task 这一路不碰 f-default 的两层目录"**。
   * 所以断言分两半：
   *   ① `createTask` 自己**不创建**这条指针（用"先删掉再建"来证：删掉后建完仍然没有）；
   *   ② 共享层 f-default.tasks[] 保持为空（协议 §6.4：成员是算出来的，不登记）。
   * 注意不能直接断言"文件不存在"——`installHome` 装出来的家目录本来就有它（那不算 createTask 写的）。
   */
  const pointerFile = join(home, "agents", "beta", "projects", "workspace", "features", "f-default", "feature.json");
  const { rm } = await import("node:fs/promises");
  // ① 先删掉（本用例的前提：只剩 createTask 会不会把它建回来）
  await rm(pointerFile, { force: true });
  assert.equal(await exists(pointerFile), false, "前置：指针已删除，接下来的断言才是在测 createTask");

  const second = await createTask({ agentId: "beta", projectId: "workspace" }, {
    title: "删之后再建", type: "general", category: "G",
  });
  assert.ok(!("code" in second));
  assert.equal(await exists(pointerFile), false,
    "createTask 建 f-default 的 Task 时**不该**建指针（它由 ensureDefaultTask 负责；建了就是重复写）");

  // ② 共享层 f-default.tasks[] 必须为空（协议 §6.4：可算的规则不固化成数据）
  const sharedFile = join(home, "projects", "workspace", "features", "f-default", "feature.json");
  assert.ok(await exists(sharedFile), "前置：共享层 f-default 的 feature.json 必须存在（否则下面这条是空断言）");
  const shared = JSON.parse(await readFile(sharedFile, "utf8"));
  assert.deepEqual(shared.tasks ?? [], [],
    `f-default.tasks[] 必须为空（实际 ${JSON.stringify(shared.tasks)}）—— 它的成员是算出来的，不是登记的`);
});

test("G4 活性：不建 Agent 层指针 → home:check 那类「缺少 feature.json」必须能被检出", async () => {
  // 这条不测 createTask，测的是"为什么必须有 G1"：手造一个只有 tasks/ 的 Agent 层目录，
  // 用 check-home 的判据（同一条规则）确认它确实是缺陷形态。
  const { home, featureId } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");
  const created = await createTask({ agentId: "beta", projectId: "workspace" }, {
    title: "用来对照", type: "general", category: "G", featureId,
  });
  assert.ok(!("code" in created));

  // 删掉指针，模拟修前的形态
  const { rm } = await import("node:fs/promises");
  const pointerFile = join(home, "agents", "beta", "projects", "workspace", "features", featureId, "feature.json");
  await rm(pointerFile, { force: true });
  assert.equal(await exists(pointerFile), false, "前置：指针已被删除");

  // check-home 对"Agent 层 feature 目录缺 feature.json"的判据（home-check.ts:281）：
  // 这里直接断言该文件的存在性是 home:check 报错的那个条件，不做整仓扫描（那是另一个门禁）。
  const { readdir } = await import("node:fs/promises");
  const featureRoot = join(home, "agents", "beta", "projects", "workspace", "features");
  const fids = (await readdir(featureRoot)).filter((name) => name.startsWith("f-"));
  const missing = [];
  for (const fid of fids) {
    if (!await exists(join(featureRoot, fid, "feature.json"))) missing.push(fid);
  }
  assert.ok(missing.includes(featureId), "缺指针的 feature 必须出现在缺失清单里（否则 home:check 静默放过）");
});
