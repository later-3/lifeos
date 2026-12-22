// 0006b · 小组分片索引：`state/groups/by-agent/<agentId>.json` + `lifeos_group_list` / `lifeos_group_rebuild`。
//
// 被钉的行为（01-background §1–§4）：
// - L1 写 group.json 时**所有成员**的分片都更新（不只发起方）；
// - L2 list 读自己的分片（删索引就空，说明不是扫目录）；
// - L3 性能：测出数字写进 05-收尾（本文件只记录，不拍阀值）；
// - L4 rebuild 三条判据：扫描数 / 每成员条目数 / list 集合相等；
// - L5 分片损坏 → list 跳过并 warn，不崩；
// - L6 两个 task 并发改同一成员 → 不丢更新（锁键 = 被写分片的 agentId，多成员字典序）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { createTask } from "../src/tasks.ts";
import { rebuildGroupIndex } from "../src/group-index.ts";

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-group-index-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
}

async function addAgent(home, id, name = id) {
  const dir = join(home, "agents", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "agent.json"), JSON.stringify({ schemaVersion: 1, id, name }) + "\n");
  await mkdir(join(dir, "projects", "workspace"), { recursive: true });
  return id;
}

const shard = (home, agentId) => join(home, "state", "groups", "by-agent", `${agentId}.json`);
const readShardEntries = async (home, agentId) =>
  JSON.parse(await readFile(shard(home, agentId), "utf8").catch(() => "[]"));

const byName = (tools, name) => {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`工具不存在：${name}`);
  return tool;
};
const ctxOf = (agentId = "lifeosagent", projectId = "workspace") => ({ agentId, projectId });
const taskIdOf = async (docPath) => /ID: (\d{4})/.exec(await readFile(join(docPath, "task.md"), "utf8"))[1];
const createTaskVia = async (tools, title) => {
  const created = await byName(tools, "lifeos_task_create").execute("c", { title, type: "general", category: "G" });
  return created.details.docPath;
};

// L1：create 加人 → **两方**分片都更新（不只是发起方）。
// 活性（M7）：只写发起方分片 → 本用例必红（coder 的分片没有这条）。
test("L1 改组后两方分片都更新", async () => {
  const home = await freshHome();
  await addAgent(home, "coder");
  const tools = createAgentTools(ctxOf());
  const docPath = await createTaskVia(tools, "索引 L1");
  const taskId = await taskIdOf(docPath);
  /*
   * reviewer 2026-12-22：断言字段必须是**这个动作会改的**——`taskId`/`role` 在建 Task/自动建组时就已经是这个值，
   * “跳过发起方、只更同伴”的变异会让它们仍然成立（C548）。所以 create 带新 name，断言**两方**分片的 `name` 都变了。
   */
  const name = "改名后的组";
  await byName(tools, "lifeos_group_create").execute("l1", {
    projectId: "workspace", featureId: "f-default", taskId, name,
    members: [{ kind: "agent", id: "lifeosagent", role: "lead" }, { kind: "agent", id: "coder", role: "member" }],
  });
  const own = await readShardEntries(home, "lifeosagent");
  const peer = await readShardEntries(home, "coder");
  const ownEntry = own.find((entry) => entry.taskId === taskId);
  const peerEntry = peer.find((entry) => entry.taskId === taskId);
  assert.equal(ownEntry?.name, name, "发起方分片的 name 也被更新了（旧值是 task 标题）");
  assert.equal(ownEntry?.role, "lead");
  assert.equal(peerEntry?.name, name, "被加入成员的分片同样带新 name（L1 的核心）");
  assert.equal(peerEntry?.role, "member");
});

// L2：list 读的是**自己的分片**（删掉分片 → 空；rebuild → 回来），字段齐。
test("L2 list 读自己的分片；删掉分片即空，rebuild 后回来", async () => {
  const home = await freshHome();
  const tools = createAgentTools(ctxOf());
  const docPath = await createTaskVia(tools, "索引 L2");
  const taskId = await taskIdOf(docPath);
  const list = async () => JSON.parse((await byName(tools, "lifeos_group_list").execute("l2", {})).content[0].text);
  const before = await list();
  assert.equal(before.length, 1, "建 Task 时自动建组并进了索引");
  for (const key of ["groupId", "name", "agentId", "projectId", "featureId", "taskId", "role"]) {
    assert.equal(typeof before[0][key], "string", `字段 ${key} 在`);
  }
  assert.equal(before[0].taskId, taskId);
  await rm(shard(home, "lifeosagent"));
  const missing = await byName(tools, "lifeos_group_list").execute("l2m", {});
  assert.deepEqual(JSON.parse(missing.content[0].text), [], "删掉分片 → list 为空（证明它读分片，不是扫目录）");
  assert.equal(missing.details.shardExists, false, "分片不存在要说出来（不是静默 []）");
  assert.match(missing.content[1].text, /分片还没建/);
  await byName(tools, "lifeos_group_rebuild").execute("l2r", {});
  assert.equal((await list()).length, 1, "rebuild 之后回来");
});

// L3：性能实测（不拍阀值）。输出写进 log/05；断言只防“完全不可用”的兜底上界。
test("L3 性能实测：100 条分片 × 200 次 list", async () => {
  const home = await freshHome();
  const entries = Array.from({ length: 100 }, (_, index) => ({
    groupId: `grp-test${String(index).padStart(4, "0")}-abcd`,
    name: `组 ${index}`, agentId: "lifeosagent", projectId: "workspace", featureId: "f-default",
    taskId: String(index).padStart(4, "0"), role: "lead", updatedAt: new Date().toISOString(),
  }));
  await mkdir(join(home, "state", "groups", "by-agent"), { recursive: true });
  await writeFile(shard(home, "lifeosagent"), JSON.stringify(entries, null, 2));
  const tools = createAgentTools(ctxOf());
  const list = byName(tools, "lifeos_group_list");
  const started = performance.now();
  for (let index = 0; index < 200; index += 1) await list.execute("l3", {});
  const elapsed = performance.now() - started;
  assert.equal(JSON.parse((await list.execute("l3", {})).content[0].text).length, 100, "100 条读全");
  // 只为兜住“不可用”；真实数字写进 05-收尾（协议 §3.13：没有实测不加限制）。
  assert.ok(elapsed < 5000, `200 次 list 用时 ${elapsed.toFixed(0)}ms`);
  console.log(`L3 实测：100 条分片 × 200 次 list = ${elapsed.toFixed(1)}ms（单次 ${(elapsed / 200).toFixed(2)}ms）`);

  // rebuild 的真实规模：60 个 task × group.json（直接造目录与文件，不跑建 Task 的整条链路）。
  const home2 = await freshHome();
  for (let index = 0; index < 60; index += 1) {
    const dir = join(home2, "agents", "lifeosagent", "projects", "workspace", "features", "f-default", "tasks", `${String(index + 1).padStart(4, "0")}-t`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "group.json"), JSON.stringify({
      schemaVersion: 1, groupId: `grp-${index.toString(36)}-abcd`, name: `组 ${index}`,
      members: [{ kind: "agent", id: "lifeosagent", role: "lead" }], createdAt: new Date().toISOString(),
    }));
  }
  const rebuildStart = performance.now();
  const rebuilt = await rebuildGroupIndex({});
  const rebuildMs = performance.now() - rebuildStart;
  assert.equal(rebuilt.scanned, 60);
  console.log(`L3 实测：rebuild 60 组 = ${rebuildMs.toFixed(1)}ms（scanned ${rebuilt.scanned} / entries ${rebuilt.entries} / written ${rebuilt.written}）`);
});

// L4：删索引 → rebuild → 三条判据（P3）。
test("L4 rebuild：扫描数 / 每成员条目数 / list 集合相等", async () => {
  const home = await freshHome();
  await addAgent(home, "coder");
  const tools = createAgentTools(ctxOf());
  const docA = await createTaskVia(tools, "索引 L4-A");
  const taskA = await taskIdOf(docA);
  await byName(tools, "lifeos_group_create").execute("l4", {
    projectId: "workspace", featureId: "f-default", taskId: taskA,
    members: [{ kind: "agent", id: "lifeosagent", role: "lead" }, { kind: "agent", id: "coder", role: "member" }],
  });
  await createTask({ agentId: "coder", projectId: "workspace" }, { title: "coder 自己的", type: "general", category: "G" });
  const list = async () => JSON.parse((await byName(tools, "lifeos_group_list").execute("l4", {})).content[0].text);
  const listCoder = async () => JSON.parse((await byName(createAgentTools(ctxOf("coder")), "lifeos_group_list").execute("l4", {})).content[0].text);
  const beforeOwn = (await list()).map((entry) => entry.groupId).sort();
  const beforeCoder = (await listCoder()).map((entry) => entry.groupId).sort();
  await rm(join(home, "state", "groups"), { recursive: true, force: true });
  const result = await rebuildGroupIndex({});
  assert.equal(result.scanned, 2, "扫到 2 份 group.json（lifeosagent 一件 + coder 一件）");
  assert.equal(result.entries, 3, "条目数 3（A 组 2 成员 + coder 自己那件 1）");
  assert.deepEqual((await list()).map((entry) => entry.groupId).sort(), beforeOwn, "lifeosagent 的 list 集合相等");
  assert.deepEqual((await listCoder()).map((entry) => entry.groupId).sort(), beforeCoder, "coder 的 list 集合相等");
  // 非 admin 只重建自己那份时，entries 也只算**实际写的**（reviewer 建议 ①）。
  const scoped = await rebuildGroupIndex({ onlyAgentId: "coder" });
  assert.equal(scoped.written, 1);
  assert.equal(scoped.entries, beforeCoder.length, "entries = 实际写入那份的条目数，不是全库总数");
  // 目录名不是 NNNN- 的（垃圾目录）要跳过，不能写出垃圾 taskId（reviewer 建议 ③）。
  const junk = join(home, "agents", "lifeosagent", "projects", "workspace", "features", "f-default", "tasks", "junk-dir");
  await mkdir(junk, { recursive: true });
  await writeFile(join(junk, "group.json"), JSON.stringify({
    schemaVersion: 1, groupId: "grp-junk-abcd", name: "垃圾",
    members: [{ kind: "agent", id: "lifeosagent", role: "lead" }], createdAt: new Date().toISOString(),
  }));
  const afterJunk = await rebuildGroupIndex({});
  assert.equal(afterJunk.scanned, result.scanned, "非 NNNN 目录被跳过（扫描数不变）");
});

// L5：分片损坏 → list 跳过并 warn，不崩。
test("L5 分片损坏：list 返回空 + warning，不抛", async () => {
  const home = await freshHome();
  await mkdir(join(home, "state", "groups", "by-agent"), { recursive: true });
  await writeFile(shard(home, "lifeosagent"), "{ 不是 JSON");
  const tools = createAgentTools(ctxOf());
  const shown = await byName(tools, "lifeos_group_list").execute("l5", {});
  assert.deepEqual(JSON.parse(shown.content[0].text), []);
  assert.match(shown.content[1].text, /⚠ 分片损坏已跳过/);
  assert.match(shown.details.warning, /rebuild/);
});

// L6：两个 task 并发改同一成员 → 不丢更新（锁键 = 被写分片 agentId）。
// 活性（M8）：去掉锁 → 两个 read-modify-write 交错，coder 分片丢一条 → 必红。
test("L6 两个 task 并发改同一成员：不丢更新", async () => {
  const home = await freshHome();
  await addAgent(home, "coder");
  const tools = createAgentTools(ctxOf());
  const docA = await createTaskVia(tools, "并发 A");
  const docB = await createTaskVia(tools, "并发 B");
  const [taskA, taskB] = [await taskIdOf(docA), await taskIdOf(docB)];
  const write = (taskId, callId) => byName(tools, "lifeos_group_create").execute(callId, {
    projectId: "workspace", featureId: "f-default", taskId,
    members: [{ kind: "agent", id: "lifeosagent", role: "lead" }, { kind: "agent", id: "coder", role: "member" }],
  });
  await Promise.all([write(taskA, "l6a"), write(taskB, "l6b")]);
  const peer = await readShardEntries(home, "coder");
  assert.equal(peer.length, 2, `coder 的两条都在（实际 ${peer.length}）`);
  assert.deepEqual(peer.map((entry) => entry.taskId).sort(), [taskA, taskB].sort());
});
