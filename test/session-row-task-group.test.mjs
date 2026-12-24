// 0006c4 · SessionRow.task.groupId 后端投影（G1/G2/G3 + 行补丁同形）。
//
// 规则（01-background §1）：值来自该 task 的 group.json（readTaskGroup，事实源；不读索引）；
// 没有/损坏 → 字段不出现（undefined，不是空串/null）；随其他字段经 SessionRow 已有装配路径下发。
//
// G1 有组 → 值等于文件里的（HTTP `/api/agents/:id/rows` 真实入口）；改文件值跟着变（证明读文件不读缓存/副本）。
// G2 无组 → groupId 键不出现（undefined，不是空串/null）——活性：写成空串 → 红。
// G3 group.json 损坏 → 键缺席、同行其它字段正常，别的有组行仍带 groupId。
// G1b setSessionTask 推的 row 补丁 task 带 groupId（无组缺席）——补丁里的 task 是整块替换。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createTask } from "../src/tasks.ts";
import { clearSessionScanCache, sessionRowsOf } from "../src/session-rows.ts";
import { subscribeBus } from "../src/events.ts";
import { createSession, setSessionTask } from "../src/agent-host.ts";
import { startOn } from "./server-harness.mjs";

const AGENT = "lifeosagent";
const ctx = { agentId: AGENT, projectId: "workspace" };

async function freshHome() {
  clearSessionScanCache();
  const home = await mkdtemp(join(tmpdir(), "lifeos-row-group-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
}

/** 造一个会话文件（只放断言需要的条目：session 头 + active_scope）。 */
async function writeSession(home, id, entries) {
  const dir = join(home, "agents", AGENT, "projects", "workspace", "sessions");
  await mkdir(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-23T00:00:00.000Z", cwd: "/tmp" }),
    ...entries.map((entry) => JSON.stringify(entry)),
  ];
  await writeFile(join(dir, `2026-12-23T00-00-00-000Z_${id}.jsonl`), lines.join("\n") + "\n", "utf8");
  return id;
}

const scopeEntry = (taskId, featureId = "f-default") => ({
  type: "custom", timestamp: "2026-12-23T00:00:01.000Z", customType: "lifeos_active_scope",
  data: { projectId: "workspace", featureId, taskId },
});
const groupPath = (docPath) => join(docPath, "group.json");

/** 建一个真实 Task（createTask 自动写 group.json）并读回文件里的 groupId。 */
async function makeGroupedTask(title) {
  const created = await createTask(ctx, { title, type: "general", category: "G" });
  assert.ok(!("code" in created), `建 Task 失败：${JSON.stringify(created)}`);
  const task = created.task;
  const group = JSON.parse(await readFile(groupPath(task.docPath), "utf8"));
  return { task, group };
}

test("G1 有 group.json → SessionRow.task.groupId 等于文件值（HTTP /rows 真实入口；改文件跟着变）", async () => {
  const home = await freshHome();
  const { task, group } = await makeGroupedTask("有组的活");
  await writeSession(home, "sess-group-1", [scopeEntry(task.id, task.featureId)]);

  // 真实 HTTP 入口：GET /api/agents/:id/rows 走 rowsOf → sessionRowsWithChildren → sessionRowsOf（唯一装配）。
  const { server, base } = await startOn(home);
  try {
    const res = await fetch(`${base}/api/agents/${AGENT}/rows`);
    assert.equal(res.status, 200, `rows 端点应 200，实际 ${res.status}`);
    const body = await res.json();
    const row = body.items.find((item) => item.sessionId === "sess-group-1");
    assert.ok(row !== undefined, "夹具：会话行应出现在 /rows 里");
    assert.equal(row.task?.groupId, group.groupId, "有组 → 行上 groupId 等于 group.json 里的值");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 值来自 group.json 事实源（不是缓存/索引）：改文件里的 groupId → 下一趟行跟着变。
  await writeFile(groupPath(task.docPath), JSON.stringify({ ...group, groupId: "grp-zzzz-0001" }, null, 2) + "\n", "utf8");
  const rows = await sessionRowsOf(AGENT, "workspace");
  const row2 = rows.find((item) => item.sessionId === "sess-group-1");
  assert.equal(row2?.task?.groupId, "grp-zzzz-0001", "改 group.json 的值 → 行跟着变（事实源 = 文件）");
});

test("G2 无 group.json → 字段缺席（undefined，不是空串/null）；活性：写成空串 → 红", async () => {
  const home = await freshHome();
  const { task } = await makeGroupedTask("无组的活");
  await rm(groupPath(task.docPath)); // 老 Task 形态：没有 group.json
  await writeSession(home, "sess-nogroup", [scopeEntry(task.id, task.featureId)]);

  const rows = await sessionRowsOf(AGENT, "workspace");
  const row = rows.find((item) => item.sessionId === "sess-nogroup");
  assert.ok(row !== undefined && row.task !== null, "夹具：Task 仍在（task.md 存在）");
  assert.equal(row.task.groupId, undefined, "无组 → undefined");
  assert.equal(Object.hasOwn(row.task, "groupId"), false, "字段必须不出现（不是空串、不是 null）");
  assert.equal(JSON.stringify(row.task).includes('"groupId"'), false, "序列化后也不带 groupId 键");
});

test("G3 group.json 损坏 → groupId 缺席、同行其它字段正常；另一条有组行仍带 groupId", async () => {
  const home = await freshHome();
  const good = await makeGroupedTask("正常组");
  const broken = await makeGroupedTask("损坏组");
  await writeFile(groupPath(broken.task.docPath), "{ 这不是 JSON", "utf8");
  await writeSession(home, "sess-broken", [scopeEntry(broken.task.id, broken.task.featureId)]);
  await writeSession(home, "sess-good", [scopeEntry(good.task.id, good.task.featureId)]);

  const rows = await sessionRowsOf(AGENT, "workspace");
  const badRow = rows.find((item) => item.sessionId === "sess-broken");
  assert.ok(badRow !== undefined, "损坏 group.json 不得让整条会话行消失/抛错");
  assert.equal(badRow.task?.id, broken.task.id, "同行 task.id 仍正常");
  assert.equal(badRow.task?.title, "损坏组", "同行 task.title 仍正常");
  assert.equal(typeof badRow.time?.createdAt, "string", "同行 time 仍正常");
  assert.ok(Number.isInteger(badRow.counts?.total), "同行 counts 仍正常");
  assert.equal(Object.hasOwn(badRow.task, "groupId"), false, "损坏 → groupId 缺席（不是空串/null）");

  const goodRow = rows.find((item) => item.sessionId === "sess-good");
  assert.equal(goodRow?.task?.groupId, good.group.groupId, "另一条有组行仍正常带 groupId");
});

test("G1b setSessionTask 的行补丁 task 带 groupId（无组缺席）——整块替换不冲掉字段", async () => {
  await freshHome();
  const grouped = await makeGroupedTask("切过去的组");
  const plain = await makeGroupedTask("无组目标");
  await rm(groupPath(plain.task.docPath));
  assert.notEqual(grouped.task.id, "0001", "夹具：避开默认 Task 0001，按编号切无歧义");

  const sessionId = await createSession(AGENT, process.cwd(), "workspace");
  const patches = [];
  const bus = subscribeBus({
    id: "row-task-group-test",
    offer: (event) => { if (event.type === "row") patches.push(event); return true; },
    overflowed: () => undefined,
  });
  bus.ready();
  try {
    const switched = await setSessionTask(AGENT, sessionId, grouped.task.id);
    assert.deepEqual(switched, { ok: true, taskId: grouped.task.id });
    const patch = patches.at(-1);
    assert.ok(patch && patch.type === "row", "切 Task 要推一条 row 补丁");
    assert.equal(patch.patch.task.groupId, grouped.group.groupId, "补丁的 task 必须带 groupId（整块替换会冲掉它）");

    const switchedPlain = await setSessionTask(AGENT, sessionId, plain.task.id);
    assert.deepEqual(switchedPlain, { ok: true, taskId: plain.task.id });
    const plainPatch = patches.at(-1);
    assert.equal(Object.hasOwn(plainPatch.patch.task, "groupId"), false, "无组目标的补丁不带 groupId 键（不是空串/null）");
  } finally {
    bus.close();
  }
});
