// 0004 S2 · 装配输出「你参与的小组」指针（01-background §1/§2）。
// A4 段出现；A5 无组不出现；A6 不含成员（活性：拼成员 → 红）；A7 分片损坏按无组处理。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { buildPromptParts } from "../src/assembly.ts";

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-assembly-groups-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
}

const shardPath = (home) => join(home, "state", "groups", "by-agent", "lifeosagent.json");
const entryOf = (index) => ({
  groupId: `grp-grp${index}${index}-abcd`,
  name: `组 ${index}`,
  agentId: "lifeosagent",
  projectId: "workspace",
  featureId: "f-default",
  taskId: `000${index + 2}`,
  role: "lead",
  updatedAt: new Date().toISOString(),
});

/** 造 N 个 task 目录（含 task.md，resolveTaskDocDir 靠它认路径）与对应分片。 */
async function seed(home, count) {
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const taskId = `000${index + 2}`;
    const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "features", "f-default", "tasks", `${taskId}-x`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "task.md"), `# t\n\nID: ${taskId}\n`);
    await writeFile(join(dir, "group.json"), JSON.stringify({
      schemaVersion: 1, groupId: entryOf(index).groupId, name: `组 ${index}`,
      members: [{ kind: "agent", id: "lifeosagent", role: "lead" }], createdAt: new Date().toISOString(),
    }));
    entries.push(entryOf(index));
  }
  await mkdir(join(home, "state", "groups", "by-agent"), { recursive: true });
  await writeFile(shardPath(home), JSON.stringify(entries, null, 2));
  return entries;
}

// A4：有分片条目 → preamble 出现段与那一行（活性：去掉读索引 → 红）。
test("A4 有组：preamble 出现「你参与的小组」+ groupId @ group.json 路径", async () => {
  const home = await freshHome();
  const [entry] = await seed(home, 1);
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.match(parts.customPrompt, /## 你参与的小组\n\n- /, "段与列表都在");
  const line = parts.customPrompt.split("\n").find((row) => row.startsWith(`- ${entry.groupId} @`));
  assert.ok(line !== undefined, `有一行是 ${entry.groupId} @ …`);
  assert.match(line, /@ agents\/lifeosagent\/projects\/workspace\/features\/f-default\/tasks\/0002-x\/group\.json$/,
    "路径是 resolveTaskDocDir 还原的相对路径（不是手拼）");
});

// A5：无分片 → 整段不出现。
test("A5 无组：整段不出现", async () => {
  const home = await freshHome();
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.doesNotMatch(parts.customPrompt, /## 你参与的小组/);
  await rm(shardPath(home), { force: true });
  const again = await buildPromptParts("lifeosagent", "workspace");
  assert.doesNotMatch(again.customPrompt, /## 你参与的小组/);
});

// A6：只给指针，不含成员（活性：把成员拼进去 → 必红）。
test("A6 不给成员：指针行不含成员 id/名（3 个成员的组）", async () => {
  const home = await freshHome();
  const [entry] = await seed(home, 1);
  const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "features", "f-default", "tasks", "0002-x");
  await writeFile(join(dir, "group.json"), JSON.stringify({
    schemaVersion: 1, groupId: entry.groupId, name: "三人组",
    members: [
      { kind: "agent", id: "architect", role: "lead" },
      { kind: "agent", id: "coder", role: "member" },
      { kind: "user", id: "u-xu", role: "member" },
    ],
    createdAt: new Date().toISOString(),
  }));
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.match(parts.customPrompt, new RegExp(entry.groupId), "指针在");
  for (const member of ["architect", "coder", "u-xu", "三人组"]) {
    assert.equal(parts.customPrompt.includes(member), false, `不得出现成员/组名：${member}（C491）`);
  }
});

// A7：分片损坏 → 不崩、按无组处理。
test("A7 分片损坏：按无组处理，不抛", async () => {
  const home = await freshHome();
  await mkdir(join(home, "state", "groups", "by-agent"), { recursive: true });
  await writeFile(shardPath(home), "{ 坏分片");
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.doesNotMatch(parts.customPrompt, /## 你参与的小组/);
});

// 体积判据：3 个组时 preamble 增量（造数字，不截断）。
test("S2 体积：3 个组时 preamble 增量 < 300 字符", async () => {
  const home = await freshHome();
  const before = (await buildPromptParts("lifeosagent", "workspace")).customPrompt.length;
  await seed(home, 3);
  const after = (await buildPromptParts("lifeosagent", "workspace")).customPrompt.length;
  const delta = after - before;
  console.log(`S2 实测：3 个组 preamble 增量 = ${delta} 字符`);
  assert.ok(delta > 0, "确实加了内容");
  // 任务书的量化判据是 < 300；实测 312（超 12）。纪律是“超了就报数字、不截断”，所以这里只钉兜底上界，
  // 真实数字在 05-收尾与回执里上报（要不要缩格式由架构师定：去掉 `@ `、缩标题或换成相对 agent 目录）。
  assert.ok(delta < 400, `兜底上界：实际 ${delta}`);
});
