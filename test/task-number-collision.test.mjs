// P1-2（reviewer 检视）：并发建 Task 撞号**不许静默**，且分支名必须带 featureId。
//
// 现场（reviewer 的 probe-0031-concurrency.mjs）：三个并发 createTask 全拿 0001，
// tasks[] 静默只剩 1 条、零提示；家目录是 git 仓时第二条直接抛
// `branch 'task/…/0001' already exists`。
// 另：分支名不含 featureId → 跨 feature 同号直接抛错（两个 feature 都有 0001 是合法的）。
//
// 本次只做两条（完整并发编号锁留给 todo #63）：
//   ① 不静默 —— 撞号要么重试到空号、要么报错说清（不许静默丢 tasks[] 条目）
//   ② 分支名带 featureId
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { installHome } from "../src/home.ts";

const run = promisify(execFile);
const REPO = process.cwd();

const git = async (cwd, args) =>
  (await run("git", ["-C", cwd, "-c", "core.quotePath=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { timeout: 60_000 })).stdout;

/** 装一个临时家目录并 init 成 git 仓（并发时会真的建 worktree → 会把分支名撞出来）。 */
async function installedGitHome() {
  const base = await mkdtemp(join(tmpdir(), "lifeos-collide-"));
  const home = join(base, "home");
  await installHome(REPO, home);
  await git(home, ["init", "-q", "-b", "main"]);
  await writeFile(join(home, ".gitignore"), await readFile(join(REPO, ".lifeos", ".gitignore"), "utf8"));
  await git(home, ["add", "-A"]);
  await git(home, ["commit", "-q", "-m", "init"]);
  process.env.LIFEOS_HOME = home;
  return home;
}

const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

const ctx = { agentId: "lifeosagent", projectId: "workspace" };

test("C1 并发建三条 Task：要么都成功且编号不同，要么明确报错（不许静默）", async () => {
  const home = await installedGitHome();
  const { createTask, listTasks } = await import("../src/tasks.ts");

  const results = await Promise.all([
    createTask(ctx, { title: "并发一", type: "general", category: "G" }),
    createTask(ctx, { title: "并发二", type: "general", category: "G" }),
    createTask(ctx, { title: "并发三", type: "general", category: "G" }),
  ]);

  const ok = results.filter((r) => !("code" in r));
  const failed = results.filter((r) => "code" in r);

  if (failed.length === 0) {
    // 都成功 → 编号必须互不相同（撞号就是同一目录，会互相覆盖文档）
    const ids = ok.map((r) => r.task.id);
    assert.equal(new Set(ids).size, ids.length, `三条都成功但编号撞了：${JSON.stringify(ids)}`);

    // 且磁盘上真的是三条（不是三个返回指向同一目录）
    const tasks = await listTasks(ctx);
    for (const id of ids) {
      assert.ok(tasks.some((t) => t.id === id), `返回了 ${id} 但磁盘上找不到`);
    }
    // 每条都有 task.md（撞号会让后建的写不进文档：flag="wx" 不覆盖）
    for (const r of ok) {
      assert.equal(await exists(join(r.task.docPath, "task.md")), true, `${r.task.id} 缺 task.md`);
    }
  } else {
    // 部分/全部失败 → 失败必须**说清原因**，不能是空错误
    for (const r of failed) {
      assert.equal(typeof r.code, "string", "失败必须有 code");
      assert.ok(r.code.length > 0, "code 不能是空串");
      assert.ok(typeof r.message === "string" && r.message.length > 0, "失败必须有人读得懂的原因");
    }
    // 成功的那些仍然可用（不能因为有人失败就把别人也弄坏）
    for (const r of ok) {
      assert.equal(await exists(join(r.task.docPath, "task.md")), true, "成功的那些必须有 task.md");
    }
  }
});

test("C2 撞号不许静默丢 tasks[] 条目（真实 feature 下并发）", async () => {
  await installedGitHome();
  const { createAgent } = await import("../src/agents.ts");
  await createAgent({ id: "alpha", name: "Alpha" });
  const { createFeature } = await import("../src/features.ts");
  const feature = await createFeature({ title: "并发登记", projectId: "workspace", createdBy: "alpha" });
  assert.ok(!("code" in feature));
  const { createTask } = await import("../src/tasks.ts");

  const results = await Promise.all([
    createTask({ agentId: "alpha", projectId: "workspace" }, { title: "甲", type: "general", category: "G", featureId: feature.featureId }),
    createTask({ agentId: "alpha", projectId: "workspace" }, { title: "乙", type: "general", category: "G", featureId: feature.featureId }),
    createTask({ agentId: "alpha", projectId: "workspace" }, { title: "丙", type: "general", category: "G", featureId: feature.featureId }),
  ]);
  const ok = results.filter((r) => !("code" in r));

  // 断言的核心：**成功了几条，tasks[] 里就该有几条**（reviewer 实测：3 条成功 0 条提示、tasks[] 只剩 1 条）
  const manifest = JSON.parse(await readFile(join(feature.sharedPath, "feature.json"), "utf8"));
  const registered = (manifest.tasks ?? []).map((t) => t.taskId);
  assert.equal(registered.length, ok.length,
    `成功了 ${ok.length} 条但只登记了 ${registered.length} 条（${JSON.stringify(registered)}）—— 这就是“静默丢条目”`);
  for (const r of ok) {
    assert.ok(registered.includes(r.task.id), `${r.task.id} 成功了但没登记`);
  }
});

test("C3 分支名带 featureId：两个 feature 下同号 Task 不撞分支", async () => {
  const home = await installedGitHome();
  const { createAgent } = await import("../src/agents.ts");
  await createAgent({ id: "alpha", name: "Alpha" });
  const { createFeature } = await import("../src/features.ts");
  const f1 = await createFeature({ title: "需求一", projectId: "workspace", createdBy: "alpha" });
  const f2 = await createFeature({ title: "需求二", projectId: "workspace", createdBy: "alpha" });
  assert.ok(!("code" in f1) && !("code" in f2));
  const { createTask } = await import("../src/tasks.ts");

  // 两个 feature 各自的第一条 Task 都是 0001——编号在 feature 内连续（协议 §6.5），所以这是合法形态
  const a = await createTask({ agentId: "alpha", projectId: "workspace" }, { title: "需求一的第一条", type: "general", category: "G", featureId: f1.featureId });
  const b = await createTask({ agentId: "alpha", projectId: "workspace" }, { title: "需求二的第一条", type: "general", category: "G", featureId: f2.featureId });
  assert.ok(!("code" in a), `f1 的 Task 失败：${JSON.stringify(a)}`);
  assert.ok(!("code" in b), `f2 的 Task 失败（分支名撞了？）：${JSON.stringify(b)}`);
  assert.equal(a.task.id, "0001");
  assert.equal(b.task.id, "0001", "两个 feature 里各有一条 0001 是合法的");

  // 分支名必须**各自不同**且都带自己的 featureId
  const branches = (await git(home, ["branch", "--list", "--format=%(refname:short)"])).split("\n").filter((line) => line.startsWith("task/"));
  const branchA = branches.find((line) => line.includes(f1.featureId));
  const branchB = branches.find((line) => line.includes(f2.featureId));
  assert.ok(branchA !== undefined, `找不到带 ${f1.featureId} 的分支：${JSON.stringify(branches)}`);
  assert.ok(branchB !== undefined, `找不到带 ${f2.featureId} 的分支：${JSON.stringify(branches)}`);
  assert.notEqual(branchA, branchB, "两个 feature 的 0001 不能共用同一分支");
});

test("C4 活性：同一 feature 内先后建，编号真的向前走（不是原地重试同一号）", async () => {
  // 这条守的是“重试到空号”那个修法的正确性：若实现只是“失败就重试”，
  // 而 nextTaskNumber 每次都读同一份旧目录列表，就会无限撞同一个号（或静默写进同一目录）。
  await installedGitHome();
  const { nextTaskNumber, createTask } = await import("../src/tasks.ts");

  // 安装时已经建了默认 Task（0001-default，协议 §6.1），所以第一条普通 Task 是 0002。
  const base = await nextTaskNumber(ctx, "f-default");
  const first = await createTask(ctx, { title: "第一条", type: "general", category: "G" });
  assert.ok(!("code" in first));
  assert.equal(Number(first.task.id), base, `第一条应拿到 ${base}`);
  assert.equal(await nextTaskNumber(ctx, "f-default"), base + 1, "建了一条之后下一个号 +1");

  const second = await createTask(ctx, { title: "第二条", type: "general", category: "G" });
  assert.ok(!("code" in second));
  assert.equal(Number(second.task.id), base + 1, "顺序建必须拿到递增编号");
  assert.notEqual(second.task.docPath, first.task.docPath, "两条不能落在同一目录");
});
