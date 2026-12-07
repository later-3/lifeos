// P2-1（reviewer 检视）：登记失败必须走 skipped 通道，**不能抛**。
//
// 现场（reviewer 实测）：tasks.ts 的注释承诺“登记失败走 skipped 通道，
// 不把建 Task 说成失败”，但 `writeTextAtomic` 在共享 feature 目录只读时抛 EACCES
// （src/atomic-file.ts:34 的 rename），异常直接穿透 createTask。
// 后果：模型看到“建 Task 失败”会重试 → 造出第二份 Task（文档已经建好了）。
//
// 所以这条用例**必须走真实失败路径**（真的把目录设成只读），不能用 stub——
// 那正是 reviewer 指出“注释与实现不符”的地方（testing 2.15：断言到真实路径）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";

const REPO = process.cwd();

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-reg-fail-"));
  await installHome(REPO, home);
  process.env.LIFEOS_HOME = home;
  const { createAgent } = await import("../src/agents.ts");
  await createAgent({ id: "alpha", name: "Alpha" });
  const { createFeature } = await import("../src/features.ts");
  const feature = await createFeature({ title: "只读测试", projectId: "workspace", createdBy: "alpha" });
  assert.ok(!("code" in feature), `前置：feature 建失败 ${JSON.stringify(feature)}`);
  return { home, featureId: feature.featureId, sharedDir: feature.sharedPath };
}

const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

/** 让共享 feature 目录不可写（模拟只读挂载 / 权限不足），返回还原函数。 */
async function makeReadOnly(dir) {
  const before = (await stat(dir)).mode;
  await chmod(dir, 0o500);
  return async () => { await chmod(dir, before); };
}

test("R1 共享 feature 目录只读 → createTask 仍成功，且 skipped 里说清登记没写上", async () => {
  const { featureId, sharedDir } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  // 先读一份基线，确认后面确实没变
  const before = JSON.parse(await readFile(join(sharedDir, "feature.json"), "utf8"));
  assert.deepEqual(before.tasks ?? [], [], "前置：还没有登记");

  const restore = await makeReadOnly(sharedDir);
  let created;
  try {
    created = await createTask({ agentId: "alpha", projectId: "workspace" }, {
      title: "只读时建的", type: "general", category: "G", featureId,
    });
  } finally {
    await restore();   // 必须在断言前还原，否则后续清理/读取也会失败
  }

  // ① 不能抛：必须正常返回一个 Task（文档与工作区已经建好了）
  assert.ok(created !== undefined, "createTask 不能抛异常");
  assert.ok(!("code" in created), `createTask 不该失败：${JSON.stringify(created)}`);

  // ② Task 真的建出来了（断言前提）
  assert.equal(await exists(join(created.task.docPath, "task.md")), true, "task.md 应存在");

  // ③ skipped 里有一条说清“登记没写上 + 怎么补”，不能静默
  const skipped = created.skipped ?? [];
  assert.ok(
    skipped.some((line) => line.includes("tasks[]") && line.includes("lifeos_feature_add_task")),
    `skipped 必须说清登记失败与补救办法，实际：${JSON.stringify(skipped)}`,
  );

  // ④ 共享层确实没被写（失败是真实的，不是假装失败）
  const after = JSON.parse(await readFile(join(sharedDir, "feature.json"), "utf8"));
  assert.deepEqual(after.tasks ?? [], [], "只读时确实没写上");
});

test("R2 反向对照：目录可写时同一调用不报 skipped（证明 R1 的红来自权限，不是别的原因）", async () => {
  const { featureId } = await freshHome();
  const { createTask } = await import("../src/tasks.ts");

  const created = await createTask({ agentId: "alpha", projectId: "workspace" }, {
    title: "正常时建的", type: "general", category: "G", featureId,
  });
  assert.ok(!("code" in created), `createTask 失败：${JSON.stringify(created)}`);
  const skipped = (created.skipped ?? []).filter((line) => line.includes("tasks[]"));
  assert.deepEqual(skipped, [], `可写时不该有登记失败：${JSON.stringify(skipped)}`);
});
