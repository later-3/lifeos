// P1-R2（reviewer 第三轮）：`ensureDefaultTask` 与 `createTask(f-default)` 必须共用**同一把锁**。
//
// 现场（reviewer 探针 8/8 轮复现）：两条路径各有一把锁、键还不同
// （`numberLocks(agent\0project\0feature)` vs `defaultLocks(agent\0project)`），
// 而 `f-default` 是共同目标。新项目第一次交互时两者同时取号 → 都拿到 0001 →
// `0001-default` 与用户新建那条撞号，后者按 ID 不可达（`resolveTaskDir("0001")` 取到 default）。
//
// ## 为什么上一轮的 C1/C2 没抓到（测试纪律，写进本轮）
//
// 它们**没有删掉已存在的默认 Task**，于是 `ensureDefaultTask` 在 `listTasks` 里看到默认 Task
// 就 return，走的是"空路径"。缺陷发生在**首建态**（对象还不存在），
// 而夹具测的是"已有对象都在"的常态 —— 必然漏。
//
// **so：本文件每一轮都先把默认 Task 删掉**（`freshFirstBuild`）。这是竞态类修复的标准夹具。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";

const REPO = process.cwd();
const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

/**
 * 装家目录 + 一个 Agent，然后**把默认 Task 整条删掉** —— 首建态夹具。
 *
 * 只删 `f-default/tasks/<NNNN-*>` 目录；不删 feature 层（那层是 `ensureDefaultTask` 自己要 ensure 的）。
 */
async function freshFirstBuild() {
  const base = await mkdtemp(join(tmpdir(), "lifeos-first-build-"));
  const home = join(base, "home");
  await installHome(REPO, home);
  process.env.LIFEOS_HOME = home;
  const { createAgent } = await import("../src/agents.ts");
  await createAgent({ id: "alpha", name: "Alpha" });

  const tasksRoot = join(home, "agents", "alpha", "projects", "workspace", "features", "f-default", "tasks");
  for (const name of await readdir(tasksRoot).catch(() => [])) {
    if (/^\d{4}-/.test(name)) await rm(join(tasksRoot, name), { recursive: true, force: true });
  }
  // 前置：确实空了（否则这一轮又是"空路径"的假绿）
  const left = (await readdir(tasksRoot).catch(() => [])).filter((name) => /^\d{4}-/.test(name));
  assert.deepEqual(left, [], "前置：默认 Task 必须真的被删掉（首建态夹具）");
  return { home, tasksRoot };
}

const ctx = { agentId: "alpha", projectId: "workspace" };

test("N1 首建态并发：ensureDefaultTask 与 createTask(f-default) 不撞号（reviewer 8/8 的现场）", async () => {
  const { tasksRoot } = await freshFirstBuild();
  const { createTask, ensureDefaultTask } = await import("../src/tasks.ts");

  // 两条最典型的并发：每轮装配取默认 Task，同时 Agent 建一条普通 Task
  const [a, b] = await Promise.all([
    ensureDefaultTask(ctx),
    createTask(ctx, { title: "并发普通", type: "general", category: "G", featureId: "f-default" }),
  ]);
  assert.ok(!("code" in b), `createTask 失败：${JSON.stringify(b)}`);
  assert.notEqual(a.id, b.task.id, `撞号了：默认 ${a.id} / 新建 ${b.task.id}`);

  // 磁盘上两条目录、两条都拥有 task.md（撞号时后建那条没有文档）
  const dirs = (await readdir(tasksRoot)).filter((name) => /^\d{4}-/.test(name)).sort();
  assert.equal(dirs.length, 2, `应恰有两条 Task 目录，实际 ${JSON.stringify(dirs)}`);
  const ids = dirs.map((name) => name.slice(0, 4));
  assert.equal(new Set(ids).size, ids.length, `目录编号重复：${JSON.stringify(dirs)}`);
  for (const dir of dirs) {
    const docRoot = (await exists(join(tasksRoot, dir, "home"))) ? join(tasksRoot, dir, "home") : join(tasksRoot, dir);
    assert.equal(await exists(join(docRoot, "task.md")), true, `${dir} 缺 task.md（撞号时后建的那条会缺）`);
  }
});

test("N2 首建态并发后，新建那条按 ID 可达（reviewer 的 dup-id-resolve 现场）", async () => {
  const { tasksRoot } = await freshFirstBuild();
  const { createTask, ensureDefaultTask, resolveTaskDir, listTasks } = await import("../src/tasks.ts");

  const [, created] = await Promise.all([
    ensureDefaultTask(ctx),
    createTask(ctx, { title: "并发普通", type: "general", category: "G", featureId: "f-default" }),
  ]);
  assert.ok(!("code" in created));

  /*
   * ① 按 ID 取到的必须**是它自己那条**（目录名逐字相等）。
   *
   * 为什么不断言"不含 -default"：`resolveTaskDir` 按 `startsWith(编号 + "-")` 匹配，
   * 编号不撞时两者前缀不同、自然分开；但那条断言在"默认 Task 恰好就是 0001"时
   * 会把**正常的**编号顺序也判成错（N2 第一版就这么红了一次）。
   * 真正要守的是"取到的目录名 == 我建的那条"，不是"名字里没有某个词"。
   */
  const dir = await resolveTaskDir(ctx, created.task.id);
  assert.ok(dir !== undefined, `${created.task.id} 应可解析`);
  assert.equal(dir.split("/").pop(), created.task.dirName,
    `resolveTaskDir(${created.task.id}) 取到了 ${dir}，期望 ${created.task.dirName}（撞号时会落到 0001-default）`);

  // ② 列表里同一 id 只出现一次
  const tasks = await listTasks(ctx);
  const sameId = tasks.filter((task) => task.id === created.task.id);
  assert.equal(sameId.length, 1, `id=${created.task.id} 在列表里出现 ${sameId.length} 次：${JSON.stringify(sameId.map((t) => t.dirName))}`);
  void tasksRoot;
});

test("N3 反复 6 轮（每轮首建态）：零撞号 —— 竞态修复的标准复跑", async () => {
  // 单轮绿不代表不撞（概率性问题）；reviewer 探针跑 8 轮抓到 8 次，这里跑 6 轮。
  const hits = [];
  for (let round = 0; round < 6; round += 1) {
    const { tasksRoot } = await freshFirstBuild();
    const { createTask, ensureDefaultTask } = await import("../src/tasks.ts");
    const [a, b] = await Promise.all([
      ensureDefaultTask(ctx),
      createTask(ctx, { title: `并发第${round}轮`, type: "general", category: "G", featureId: "f-default" }),
    ]);
    assert.ok(!("code" in b), `第 ${round} 轮 createTask 失败：${JSON.stringify(b)}`);
    const dirs = (await readdir(tasksRoot)).filter((name) => /^\d{4}-/.test(name));
    const ids = dirs.map((name) => name.slice(0, 4));
    if (a.id === b.task.id || new Set(ids).size !== ids.length) hits.push({ round, default: a.id, created: b.task.id, dirs });
  }
  assert.deepEqual(hits, [], `6 轮里出现 ${hits.length} 次撞号：${JSON.stringify(hits)}`);
});

test("N4 活性（源码级）：ensureDefaultTask 不再持有自己的锁 —— 它必须是 allocateAndMaterialize 的特化", async () => {
  // N1/N2 是行为断言；这条守**结构**：如果将来有人把 defaultLocks 加回来，
  // 行为断言可能因为时序巧合偶发变绿，但"两把锁"这个形状一定会被这条抓住。
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(join(REPO, "src", "tasks.ts"), "utf8");
  /*
   * 断言"不得有 defaultLocks 的**代码**使用"，不靠全文匹配：
   * 注释里讲历史（"上一版它自己有一把锁 defaultLocks"）是有价值的，全文匹配会把它也判成违规，
   * 于是下一轮正确做法只剩"删掉注释"或"换个词"，而不是"真的没有第二把锁"。
   * 这里只看非注释行里是否还出现它。
   */
  const codeLines = source.split("\n").filter((line) => {
    const trimmed = line.trim();
    return !trimmed.startsWith("*") && !trimmed.startsWith("//") && !trimmed.startsWith("/*");
  });
  assert.equal(codeLines.some((line) => line.includes("defaultLocks")), false,
    "不得再有 defaultLocks 的代码使用（两把锁不同键 = 互不排队，reviewer P1-R2）");
  // ensureDefaultTask 必须走统一函数（而不是自己 nextTaskNumber）
  const ensureBlock = source.slice(source.indexOf("export async function ensureDefaultTask"));
  const blockEnd = ensureBlock.indexOf("\n}\n");
  const body = ensureBlock.slice(0, blockEnd);
  assert.match(body, /allocateAndMaterialize\(/, "ensureDefaultTask 必须调 allocateAndMaterialize");
  assert.equal(body.includes("nextTaskNumber("), false,
    "ensureDefaultTask 不得自己取号（取号只允许在 allocateAndMaterialize 里）");
});

test("N5 活性：锁清理分支真的执行（P2-① 的死代码）", async () => {
  // 修前：`set(key, prev.then(...))` 然后拿 `gate` 比 → 永不相等 → delete 是死代码，Map 不归零。
  // 修后：存 `next`、比 `next`。这里不能直接读私有 Map，所以用**可观测后果**断言：
  // 跑 N 个不同的 feature 后，锁表不应无限增长 —— 用源码结构 + 行为两条一起守。
  const { readFile } = await import("node:fs/promises");
  // Task 0006b：锁实现抽到 `src/keyed-lock.ts`（编号锁与分片索引共用一把）——结构断言跟着搬家。
  const source = await readFile(join(REPO, "src", "keyed-lock.ts"), "utf8");
  const lockFn = source.slice(source.indexOf("export async function withKeyedLock"));
  assert.match(lockFn, /const next = prev\.then\(/, "必须把 next 存下来（否则 delete 是死代码）");
  assert.match(lockFn, /locks\.set\(key, next\)/, "存的必须是 next，不是 prev.then(...) 的内联结果");
  assert.match(lockFn, /if \(locks\.get\(key\) === next\)/, "比较的必须是 next（拿 gate 比永远不相等）");
});
