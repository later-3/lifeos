// Task 0017：home:sync 的同步范围必须覆盖"装配/骨架会读、但改动在仓库里"的项目层单文件。
//
// 反例（本单的 bug）：`concept-space.md` 不在范围 → 仓库里新增的词装不进 `~/.lifeos`，所有 Agent 读不到。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYNC_PROJECT_FILES, planHomeSync } from "../src/home-sync.ts";

test("0017 白名单：项目层单文件恰好是三份（concept-space / flywheel / AGENTS）", () => {
  assert.deepEqual([...SYNC_PROJECT_FILES], ["AGENTS.md", "concept-space.md", "flywheel.md"]);
});

test("0017 dry-run 计划里出现 concept-space.md 的覆盖项", async () => {
  const root = await mkdtemp(join(tmpdir(), "lifeos-sync-scope-"));
  const template = join(root, ".lifeos");
  const home = join(root, "home");
  await mkdir(join(template, "projects", "lifeos"), { recursive: true });
  await writeFile(join(template, "projects", "lifeos", "concept-space.md"), "# concept\n\n- project\n- owner\n- participants\n");
  await writeFile(join(template, "projects", "lifeos", "flywheel.md"), "# flywheel\n");
  await mkdir(home, { recursive: true });

  const plan = await planHomeSync(template, home);
  const paths = plan.entries.map((entry) => entry.path);
  assert.ok(paths.includes("projects/lifeos/concept-space.md"), `计划里必须有 concept-space.md（实际 ${paths.join(",")}）`);
  assert.ok(paths.includes("projects/lifeos/flywheel.md"));
});
