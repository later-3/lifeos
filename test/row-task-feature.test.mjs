// RowTask.featureTitle（Task 0009）：行对象带 feature 的人读名称，补丁也必须带。
//
// 用户拍板（2026-12-08）：行上不再显示裸 id（`f-5x5c34tk4m3g`），显示人读名字
// （「多Agent群聊协作」）；`f-default` 显示「默认」而不是隐藏。
//
// 本文件的断言分成三组：
// 1. 行对象：标题从共享层 `feature.json` 来；同 feature 多行只读一次；读不到就**缺席**（不编名字）；
// 2. 归属：标题按会话**最终** featureId 取（active_scope 覆盖 Task 目录时，名字跟着指针走）；
// 3. 补丁：`setSessionTask` 推的 `task` 补丁必须带 `featureTitle` ——
//    漏了它，切完 Task 行上的 feature 名会回退成裸 id，直到下一次刷新（0005 · P1-1 踩过同一个坑）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createFeature } from "../src/features.ts";
import { createTask } from "../src/tasks.ts";
import { clearSessionScanCache, sessionRowsOf } from "../src/session-rows.ts";
import { createFeatureTitleReader, readFeatureTitle } from "../src/feature.ts";
import { subscribeBus } from "../src/events.ts";
import { createSession, setSessionTask } from "../src/agent-host.ts";

/** 全新临时家目录（顺序纪律：先 installHome、再设 env，见 scenario-one-chain 的注释）。 */
async function freshHome() {
  clearSessionScanCache();
  const home = await mkdtemp(join(tmpdir(), "lifeos-row-feature-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
}

/** 造一个会话文件（只放断言需要的条目：session 头 + active_scope）。 */
async function writeSession(home, id, entries) {
  const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
  await mkdir(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-08T00:00:00.000Z", cwd: "/tmp" }),
    ...entries.map((entry) => JSON.stringify(entry)),
  ];
  await writeFile(join(dir, `2026-12-08T00-00-00-000Z_${id}.jsonl`), lines.join("\n") + "\n", "utf8");
  return id;
}

const scopeEntry = (taskId, featureId) => ({
  type: "custom", timestamp: "2026-12-08T00:00:01.000Z", customType: "lifeos_active_scope",
  data: { projectId: "workspace", featureId, taskId },
});

const ctx = { agentId: "lifeosagent", projectId: "workspace" };

test("T29 行对象带 featureTitle：名字来自共享层 feature.json，同 feature 多行各拿同一份", async () => {
  const home = await freshHome();
  const feature = await createFeature({ title: "多Agent群聊协作", projectId: "workspace", createdBy: "lifeosagent" });
  assert.ok(!("code" in feature), JSON.stringify(feature));

  const first = await createTask(ctx, { title: "一号活", type: "general", category: "G", featureId: feature.featureId });
  const second = await createTask(ctx, { title: "二号活", type: "general", category: "G", featureId: feature.featureId });
  assert.ok(!("code" in first) && !("code" in second));

  await writeSession(home, "sess-feature-1", [scopeEntry(first.task.id, feature.featureId)]);
  await writeSession(home, "sess-feature-2", [scopeEntry(second.task.id, feature.featureId)]);

  const rows = await sessionRowsOf("lifeosagent", "workspace");
  for (const sessionId of ["sess-feature-1", "sess-feature-2"]) {
    const row = rows.find((item) => item.sessionId === sessionId);
    assert.ok(row, `${sessionId} 应出现在列表里`);
    assert.equal(row.task?.featureId, feature.featureId);
    assert.equal(row.task?.featureTitle, "多Agent群聊协作", "行上拿到的是人读名字，不是裸 id");
  }
});

test("T29b 读不到 feature.json → featureTitle 缺席（前端回落 id，不编名字）", async () => {
  const home = await freshHome();
  const ghost = "f-ghost00000000";
  const taskDir = join(home, "agents", "lifeosagent", "projects", "workspace", "features", ghost, "tasks", "0001-没manifest的活");
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, "task.md"), [
    "# 没 manifest 的活", "", "ID: 0001", "类型：general", "类别：G", "状态：进行中",
    `归属：lifeosagent/workspace/${ghost}/0001`, `Feature: ${ghost}`, "参与者：—", "目标：测试用", "",
  ].join("\n"), "utf8");
  await writeSession(home, "sess-ghost", [scopeEntry("0001", ghost)]);

  const rows = await sessionRowsOf("lifeosagent", "workspace");
  const row = rows.find((item) => item.sessionId === "sess-ghost");
  assert.ok(row?.task, "Task 仍在（目录就是归属）");
  assert.equal(row.task.featureId, ghost);
  assert.equal(Object.hasOwn(row.task, "featureTitle"), false, "读不到名字时字段缺席，而不是空串/假名字");
  assert.equal(await readFeatureTitle("workspace", ghost), undefined);
});

test("T29c 标题按会话最终 featureId 取：active_scope 覆盖 Task 目录时名字跟着指针走", async () => {
  const home = await freshHome();
  const feature = await createFeature({ title: "指针里的需求", projectId: "workspace", createdBy: "lifeosagent" });
  assert.ok(!("code" in feature));
  // Task 目录在 f-default（目录归属），但会话指针说它在真实 feature 里 —— 显示必须跟指针。
  const task = await createTask(ctx, { title: "目录在默认里", type: "general", category: "G" });
  assert.ok(!("code" in task));
  assert.equal(task.task.featureId, "f-default", "前置：Task 目录确实在 f-default");

  await writeSession(home, "sess-scope-feature", [scopeEntry(task.task.id, feature.featureId)]);
  const rows = await sessionRowsOf("lifeosagent", "workspace");
  const row = rows.find((item) => item.sessionId === "sess-scope-feature");
  assert.equal(row?.task?.featureId, feature.featureId);
  assert.equal(row?.task?.featureTitle, "指针里的需求", "标题取的是最终 featureId 那一份，不是目录的 f-default");
});

test("T29d 缓存按 (projectId, featureId)：同一个 feature 只读一次，不同 project 各算一次", async () => {
  let reads = 0;
  const read = createFeatureTitleReader(async (projectId, featureId) => {
    reads += 1;
    return `${projectId}/${featureId}`;
  });
  // 22 条同 feature（用户实测的现状）也只读一次；并发同样共享同一次读。
  const results = await Promise.all(Array.from({ length: 22 }, () => read("lifeos", "f-same")));
  assert.deepEqual(new Set(results), new Set(["lifeos/f-same"]));
  assert.equal(reads, 1, "同 (projectId, featureId) 只读一次");
  await read("lifeos", "f-other");
  await read("workspace", "f-same");
  assert.equal(reads, 3, "不同 feature / 不同 project 各自一次");
});

test("T29e setSessionTask 推的 task 补丁带 featureTitle（缺了就会回退裸 id）", async () => {
  await freshHome();
  const feature = await createFeature({ title: "补丁里的需求", projectId: "workspace", createdBy: "lifeosagent" });
  assert.ok(!("code" in feature));
  /*
   * 建两个：Task 编号在 feature 内连续（协议 §6.5），新建 feature 的第一条也是 0001，
   * 而默认 Task 也是 0001 —— `setSessionTask(taskId)` 只拿编号，会先命中 f-default 那条。
   * 这不是本任务的范围（按编号进入跨 feature 的歧义另记），这里用 0002 避开它，
   * 测的是「切到带 title 的 feature」这条路径本身。
   */
  await createTask(ctx, { title: "占位", type: "general", category: "G", featureId: feature.featureId });
  const task = await createTask(ctx, { title: "切过去", type: "general", category: "G", featureId: feature.featureId });
  assert.ok(!("code" in task));
  assert.equal(task.task.id, "0002", "前置：避开与默认 Task 的编号碰撞");

  const sessionId = await createSession("lifeosagent", process.cwd(), "workspace");
  const rows = [];
  const bus = subscribeBus({
    id: "row-task-feature-test",
    offer: (event) => { if (event.type === "row") rows.push(event); return true; },
    overflowed: () => undefined,
  });
  bus.ready();
  try {
    const switched = await setSessionTask("lifeosagent", sessionId, task.task.id);
    assert.deepEqual(switched, { ok: true, taskId: task.task.id });
    const patch = rows.at(-1);
    assert.ok(patch && patch.type === "row", "切 Task 要推一条 row 补丁");
    assert.equal(patch.patch.task.featureId, feature.featureId);
    assert.equal(patch.patch.task.featureTitle, "补丁里的需求", "补丁必须带人读名字（整块替换会把它冲掉）");

    /*
     * f-default 的前端显示名是常量「默认」：后端不读它的 title、也不造一个（Task 0009 拍板）。
     * 这里直接锁这条约定 —— 它同时是"补丁里 f-default 也应缺席"的依据。
     */
    assert.equal(await readFeatureTitle("workspace", "f-default"), undefined,
      "f-default 不读 title（显示名由前端常量「默认」提供）");
  } finally {
    bus.close();
  }
});
