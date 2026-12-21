// Task 0015：家目录同步工具（模板 → 家目录）的正向/防呆用例。
//
// 复用 `planHomeSync/applyHomeSync`（pnpm home:sync 的同一实现），四态：
// dry-run 不改盘 / apply 落地 / 越界源被拒 / 非模板源被拒；非 Life Agent 的闸由工具层（restartAllowed）保证。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runHomeInstall } from "../src/home-install-tool.ts";

/** 造一个最小"仓库模板" + 一个空家目录。 */
const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lifeos-home-install-"));
  const template = join(root, "repo");
  const home = join(root, "home");
  await mkdir(join(template, ".lifeos", "projects", "lifeos", "specs"), { recursive: true });
  await writeFile(join(template, ".lifeos", "projects", "lifeos", "specs", "index.json"), '{"schemaVersion":1,"specs":[]}\n');
  await mkdir(home, { recursive: true });
  return { root, template, home };
};

test("0015 ① dry-run：给出计划但不改盘", async () => {
  const { template, home } = await fixture();
  const result = await runHomeInstall({ templateRoot: template, home, apply: false });
  assert.equal(result.ok, true);
  assert.equal(result.ok === true ? result.applied : undefined, false);
  assert.ok(result.ok === true && result.plan.entries.length > 0, "计划里要有条目");
  assert.equal(existsSync(join(home, "projects")), false, "dry-run 不得写任何东西");
});

test("0015 ② apply：模板内容落到家目录", async () => {
  const { template, home } = await fixture();
  const result = await runHomeInstall({ templateRoot: template, home, apply: true });
  assert.equal(result.ok, true);
  assert.ok(result.ok === true && result.written.length > 0);
  const target = join(home, "projects", "lifeos", "specs", "index.json");
  assert.ok(existsSync(target), `apply 后文件要存在：${target}`);
  assert.match(await readFile(target, "utf8"), /schemaVersion/);
});

test("0015 ③ 越界：目标与模板重叠 → 拒（path_escape）", async () => {
  const { template } = await fixture();
  const same = await runHomeInstall({ templateRoot: template, home: template, apply: false });
  assert.equal(same.ok, false);
  assert.equal(same.ok === false ? same.code : undefined, "path_escape");
});

test("0015 ④ 非模板源 → 拒（not_template）：只允许 模板 → 家目录", async () => {
  const { root, home } = await fixture();
  const notTemplate = join(root, "not-a-repo");
  await mkdir(notTemplate, { recursive: true });
  const result = await runHomeInstall({ templateRoot: notTemplate, home, apply: false });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false ? result.code : undefined, "not_template");
});

test("0015 ④ 非 Life Agent 被拒（执行层硬校验；admin 档之外的第二道闸）", async () => {
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId: "coder", projectId: "workspace" }).find((t) => t.name === "lifeos_home_install");
  assert.ok(tool !== undefined, "工具要注册（能不能用由策略表 + 执行层决定）");
  await assert.rejects(() => tool.execute("t1", { apply: false }), /forbidden_not_life_agent/);
});

test("0015 Life Agent dry-run 可调（返回计划，不落盘）", async () => {
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" }).find((t) => t.name === "lifeos_home_install");
  assert.ok(tool !== undefined);
  const result = await tool.execute("t2", { apply: false });
  assert.equal(result.details.applied, false);
  assert.ok(Array.isArray(result.details.entries));
});
