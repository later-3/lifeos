// home:sync 的计划与执行（Task 0065）。
// 全部用临时目录，不碰真实家目录。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planHomeSync, applyHomeSync, writeFileAt } from "../src/home-sync.ts";

async function pair() {
  const template = await mkdtemp(join(tmpdir(), "lifeos-sync-t-"));
  const home = await mkdtemp(join(tmpdir(), "lifeos-sync-h-"));
  return { template, home };
}

test("Y1 计划区分 create / overwrite / same", async () => {
  const { template, home } = await pair();
  await writeFileAt(join(template, "interaction-harness/protocol.md"), "新协议\n");
  await writeFileAt(join(template, "projects/lifeos/specs/a.md"), "规范 A 新版\n");
  await writeFileAt(join(template, "projects/lifeos/specs/b.md"), "规范 B\n");
  await writeFileAt(join(home, "projects/lifeos/specs/a.md"), "规范 A 旧版\n");
  await writeFileAt(join(home, "projects/lifeos/specs/b.md"), "规范 B\n");

  const plan = await planHomeSync(template, home);
  const of = (path) => plan.entries.find((entry) => entry.path === path)?.action;
  assert.equal(of("interaction-harness/protocol.md"), "create");
  assert.equal(of("projects/lifeos/specs/a.md"), "overwrite");
  assert.equal(of("projects/lifeos/specs/b.md"), "same");
});

test("Y2 范围之外的文件一个字都不看（agents/ config/ 与 projects 下的活数据）", async () => {
  const { template, home } = await pair();
  await writeFileAt(join(template, "agents/lifeosagent/agent.json"), '{"id":"lifeosagent","name":"模板"}\n');
  await writeFileAt(join(template, "config/payload-limits.json"), "{}\n");
  await writeFileAt(join(template, "projects/lifeos/cases/2026-01-01.md"), "模板案例\n");
  await writeFileAt(join(template, "projects/lifeos/knowledge/x.md"), "模板知识\n");
  await writeFileAt(join(template, "interaction-harness/protocol.md"), "协议\n");

  const plan = await planHomeSync(template, home);
  assert.deepEqual(plan.entries.map((entry) => entry.path), ["interaction-harness/protocol.md"],
    "只有 interaction-harness 与 projects/*/specs 进计划");
  assert.equal(plan.ignoredFiles, 4, "其余 4 个模板文件被计为「不看」");
});

test("Y3 【安全】apply 不删安装副本独有的文件", async () => {
  const { template, home } = await pair();
  await writeFileAt(join(template, "interaction-harness/protocol.md"), "新协议\n");
  await writeFileAt(join(home, "projects/workspace/specs/robot-car-control/AGENTS.md"), "只有我这儿有\n");

  const plan = await planHomeSync(template, home);
  assert.deepEqual(plan.extraInHome, ["projects/workspace/specs/robot-car-control/AGENTS.md"],
    "安装副本独有的文件要被报告出来（不删）");

  await applyHomeSync(template, home, plan);
  const kept = await readFile(join(home, "projects/workspace/specs/robot-car-control/AGENTS.md"), "utf8");
  assert.equal(kept, "只有我这儿有\n", "apply 之后它还在");
});

test("Y4 【活性】apply 真的覆盖内容；dry-run 不写", async () => {
  const { template, home } = await pair();
  await writeFileAt(join(template, "projects/lifeos/specs/a.md"), "新版\n");
  await writeFileAt(join(home, "projects/lifeos/specs/a.md"), "旧版\n");

  const plan = await planHomeSync(template, home);
  // 不调 apply（= dry-run）→ 家目录保持旧内容
  assert.equal(await readFile(join(home, "projects/lifeos/specs/a.md"), "utf8"), "旧版\n", "dry-run 不许写");

  await applyHomeSync(template, home, plan);
  assert.equal(await readFile(join(home, "projects/lifeos/specs/a.md"), "utf8"), "新版\n", "apply 之后是新内容");

  // 再跑一次：全部 same，没有待写项（幂等）
  const again = await planHomeSync(template, home);
  assert.equal(again.entries.filter((entry) => entry.action !== "same").length, 0, "第二次应当全 same");
});

test("Y5 apply 会为新建文件补目录", async () => {
  const { template, home } = await pair();
  await mkdir(join(template, "interaction-harness/task-types/newtype"), { recursive: true });
  await writeFile(join(template, "interaction-harness/task-types/newtype/template.json"), "{}\n", "utf8");
  const plan = await planHomeSync(template, home);
  await applyHomeSync(template, home, plan);
  assert.equal(await readFile(join(home, "interaction-harness/task-types/newtype/template.json"), "utf8"), "{}\n");
});
