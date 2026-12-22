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
  assert.match(parts.customPrompt, /## 你参与的小组[^\n]*\n\n- /, "段与列表都在");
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

// A8（reviewer 2026-12-22 缺陷 1 的守门人）：分片是全项目全局的——条目 projectId ≠ 装配参数时**仍要出现**。
// 活性：改回用会话 projectId → 本用例必红（实测过：3 条只出 2 行、不报错）。
test("A8 跨项目：装配参数 workspace，条目属于 lifeos → 仍出现（用 entry.projectId 还原路径）", async () => {
  const home = await freshHome();
  const dir = join(home, "agents", "lifeosagent", "projects", "lifeos", "features", "f-default", "tasks", "0005-x");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "task.md"), "# t\n\nID: 0005\n");
  await mkdir(join(home, "state", "groups", "by-agent"), { recursive: true });
  await writeFile(shardPath(home), JSON.stringify([{ ...entryOf(4), groupId: "grp-life-abcd", projectId: "lifeos", taskId: "0005" }]));
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.match(parts.customPrompt, /- grp-life-abcd @ agents\/lifeosagent\/projects\/lifeos\/features\/f-default\/tasks\/0005-x\/group\.json/,
    "别的项目的组也要出现在 workspace 会话里");
});

// A9（reviewer 2026-12-22）：真实形状——文档在**工作区**里（taskDir 下多一层 home/ 嵌套）。
// 直建目录的夹具一直没覆盖它；这里只多一层嵌套，断言路径与增量公式在真实形状下同样成立。
test("A9 真实形状：文档在工作区嵌套目录下，路径与 delta 公式都成立", async () => {
  const home = await freshHome();
  const rel = join("agents", "lifeosagent", "projects", "workspace", "features", "f-default", "tasks", "0002-x");
  const taskDir = join(home, rel);
  const docDir = join(taskDir, "home", rel);
  await mkdir(docDir, { recursive: true });
  await writeFile(join(docDir, "task.md"), "# t\n\nID: 0002\n");
  const before = (await buildPromptParts("lifeosagent", "workspace")).customPrompt;
  await mkdir(join(home, "state", "groups", "by-agent"), { recursive: true });
  await writeFile(shardPath(home), JSON.stringify([{ ...entryOf(0), groupId: "grp-real-abcd", taskId: "0002" }]));
  const prompt = (await buildPromptParts("lifeosagent", "workspace")).customPrompt;
  const line = prompt.split("\n").find((row) => row.startsWith("- grp-real-abcd @"));
  assert.ok(line !== undefined, "真实形状也要出指针行");
  assert.match(line, /tasks\/0002-x\/home\/agents\/lifeosagent\/projects\/workspace\/features\/f-default\/tasks\/0002-x\/group\.json$/,
    "路径落在工作区文档根（taskDocRootOf 读侧能穿透）");
  const expected = (`## 你参与的小组（路径相对 \`~/.lifeos\`）\n\n${line}\n\n`).length;
  assert.equal(prompt.length - before.length, expected, "真实形状下增量公式仍逐字符成立");
});

// A7：分片损坏 → 不崩、按无组处理。
test("A7 分片损坏：按无组处理，不抛", async () => {
  const home = await freshHome();
  await mkdir(join(home, "state", "groups", "by-agent"), { recursive: true });
  await writeFile(shardPath(home), "{ 坏分片");
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.doesNotMatch(parts.customPrompt, /## 你参与的小组/);
});

// 体积：不设绝对值阈值（architect 2026-12-22 撤销“<300”——那是没有依据的拍数，协议 §3.13）。
// 守的是**结构性**判据：增量 = 段标题 + N × 行长度，没有隐性放大。
test("S2 体积：3 个组的增量就是 3 行（线性，不设绝对值阈值）", async () => {
  const home = await freshHome();
  const before = (await buildPromptParts("lifeosagent", "workspace")).customPrompt.length;
  await seed(home, 3);
  const prompt = (await buildPromptParts("lifeosagent", "workspace")).customPrompt;
  const delta = prompt.length - before;
  const all = prompt.split("\n");
  const at = all.findIndex((row) => row.startsWith("## 你参与的小组"));
  const lines = [];
  for (let i = at + 1; i < all.length; i += 1) {
    if (all[i].startsWith("- ")) lines.push(all[i]);
    else if (lines.length > 0) break;
  }
  // 锯齿公式：delta = 段标题 + 空行 + 各行 + 1 个段间空行（"\n\n"）
  const expected = `## 你参与的小组（路径相对 \`~/.lifeos\`）\n\n${lines.join("\n")}\n\n`.length;
  console.log(`S2 实测：3 个组 preamble 增量 = ${delta} 字符（每行 ≈ ${Math.round((delta - 36) / 3)}）`);
  assert.equal(lines.length, 3, "3 个组 = 3 行（没有隐性放大）");
  assert.equal(delta, expected, "增量公式：标题 + 3 行 + 段间空行（每行变长也要对）");
});
