// 0006a · 小组（协议 §3.15）：建 task 自动生成 group.json + lifeos_group_show / create 两个工具。
//
// 被钉的行为（01-background §1/§2/§3/§4）：
// - 建 Task 时自动生成：members **恰 1 条**、owner 就是 lead（规则 4/5）；
// - 幂等：已存在就不覆盖（用户改过的组不能被重建冲掉）；
// - create 只允许 task owner，members 是**全量覆盖**；规则 2–5 与边界 5/6 逐条拒绝；
// - show 任何人可读，损坏文件返回明确错误（不返回半份）。
// 全部走真实入口：`lifeos_task_create` / `lifeos_group_show` / `lifeos_group_create`（quality-norms §1）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { ensureTaskGroup } from "../src/group.ts";

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-group-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
}

/** 第二个 Agent（小组要“加人”就得有真实存在的成员）。 */
async function addAgent(home, id, name = id) {
  const dir = join(home, "agents", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "agent.json"), JSON.stringify({ schemaVersion: 1, id, name }) + "\n");
  return id;
}

const byName = (tools, name) => {
  const tool = tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`工具不存在：${name}`);
  return tool;
};

const ctxOf = (agentId = "lifeosagent", projectId = "workspace") => ({ agentId, projectId });
const groupFile = (docPath) => join(docPath, "group.json");
const exists = async (path) => access(path).then(() => true, () => false);

/** 建一个 Task 并返回它的文档路径（真实入口：lifeos_task_create）。 */
async function createTaskVia(tools, title = "小组测试") {
  const created = await byName(tools, "lifeos_task_create").execute("c1", { title, type: "general", category: "G" });
  return created.details.docPath;
}

// G1：建 task → group.json 存在，members 恰 1 条、role:lead、id = owner。
// 活性（M1）：去掉 materialize 里的 ensureTaskGroup → 本用例必红。
test("G1 建 Task 自动生成 group.json：单成员、owner 是 lead、名字=task 标题", async () => {
  const home = await freshHome();
  const tools = createAgentTools(ctxOf());
  const docPath = await createTaskVia(tools, "自动建组");
  assert.equal(await exists(groupFile(docPath)), true, `group.json 必须跟着 Task 一起建出来：${groupFile(docPath)}`);
  const group = JSON.parse(await readFile(groupFile(docPath), "utf8"));
  assert.equal(group.schemaVersion, 1);
  assert.match(group.groupId, /^grp-[0-9a-z]+-[0-9a-z]{4}$/, "groupId = grp- + base36 时间戳 + 4 位随机");
  assert.equal(group.name, "自动建组", "默认组名 = task 标题");
  assert.deepEqual(group.members, [{ kind: "agent", id: "lifeosagent", role: "lead" }], "members 恰 1 条，owner 就是 lead");
  assert.ok(!Number.isNaN(Date.parse(group.createdAt)), "createdAt 是 ISO 时间");
  assert.ok(home.length > 0);
});

// G2：幂等——已有 group.json（用户改过）不被重建冲掉。
// 活性（M2）：去掉 ensureTaskGroup 里的“已存在则跳过” → 本用例必红（名字/成员被覆盖）。
test("G2 幂等：已存在的 group.json 不被覆盖", async () => {
  const home = await freshHome();
  const tools = createAgentTools(ctxOf());
  await addAgent(home, "coder");
  const docPath = await createTaskVia(tools, "幂等测试");
  // 直接用工具改成双人组（真实入口），再触发一次自动生成
  const taskId = /ID: (\d{4})/.exec(await readFile(join(docPath, "task.md"), "utf8"))[1];
  await byName(tools, "lifeos_group_create").execute("c3", {
    projectId: "workspace", featureId: "f-default", taskId,
    name: "用户改过的组",
    members: [{ kind: "agent", id: "lifeosagent", role: "lead" }, { kind: "agent", id: "coder", role: "member" }],
  });
  const before = await readFile(groupFile(docPath), "utf8");
  const again = await ensureTaskGroup({ taskDocDir: docPath, ownerAgentId: "lifeosagent", name: "重建的新名字" });
  assert.equal(again.created, false, "已存在 → created:false");
  assert.equal(await readFile(groupFile(docPath), "utf8"), before, "文件一字不改（不覆盖用户改过的组）");
});

// G3：owner 调 create 加人 → 文件更新、成员数正确（members = 全量覆盖）。
test("G3 owner 改组：members 全量覆盖，成员数正确", async () => {
  const home = await freshHome();
  await addAgent(home, "coder");
  const tools = createAgentTools(ctxOf());
  const docPath = await createTaskVia(tools, "加人测试");
  const taskId = /ID: (\d{4})/.exec(await readFile(join(docPath, "task.md"), "utf8"))[1];
  const result = await byName(tools, "lifeos_group_create").execute("c4", {
    projectId: "workspace", featureId: "f-default", taskId,
    members: [{ kind: "agent", id: "lifeosagent", role: "lead" }, { kind: "agent", id: "coder", role: "member" }],
  });
  assert.equal(result.details.members.length, 2);
  const group = JSON.parse(await readFile(groupFile(docPath), "utf8"));
  assert.equal(group.members.length, 2, "文件里 2 条（覆盖写）");
  assert.equal(group.members.filter((member) => member.role === "lead").length, 1);
  // 再传一个只含自己的名单 → 全量覆盖回到 1 条（不是增量）
  await byName(tools, "lifeos_group_create").execute("c5", {
    projectId: "workspace", featureId: "f-default", taskId,
    members: [{ kind: "agent", id: "lifeosagent", role: "lead" }],
  });
  assert.equal(JSON.parse(await readFile(groupFile(docPath), "utf8")).members.length, 1, "members 是全量替换，不是增量");
});

// G4：非 owner 调 create → 403 语义的拒绝。
// 活性（M4）：去掉 owner 判据 → 本用例必红（会写成功）。
test("G4 非 owner 调 create → group_forbidden", async () => {
  const home = await freshHome();
  await addAgent(home, "coder");
  const ownerTools = createAgentTools(ctxOf());
  const docPath = await createTaskVia(ownerTools, "越权测试");
  const taskId = /ID: (\d{4})/.exec(await readFile(join(docPath, "task.md"), "utf8"))[1];
  const coderTools = createAgentTools(ctxOf("coder"));
  // 名单本身合法（lead = owner），所以唯一能拦住它的是 owner 判据——变异（去掉判据）会真写成功。
  await assert.rejects(
    () => byName(coderTools, "lifeos_group_create").execute("c6", {
      projectId: "workspace", featureId: "f-default", taskId,
      members: [{ kind: "agent", id: "lifeosagent", role: "lead" }, { kind: "agent", id: "coder", role: "member" }],
    }),
    /group_forbidden: .*task owner = lifeosagent/,
    "非 owner 写 → 拒绝，且文案写出真实 owner",
  );
});

// G5：lead ≠ task owner → 400（协议 §3.15 刚对上的那条）。
// 活性（M5）：去掉规则 4 → 本用例必红。
test("G5 lead 不是 task owner → lead_not_owner", async () => {
  const home = await freshHome();
  await addAgent(home, "coder");
  const tools = createAgentTools(ctxOf());
  const docPath = await createTaskVia(tools, "组长换人测试");
  const taskId = /ID: (\d{4})/.exec(await readFile(join(docPath, "task.md"), "utf8"))[1];
  await assert.rejects(
    () => byName(tools, "lifeos_group_create").execute("c7", {
      projectId: "workspace", featureId: "f-default", taskId,
      members: [{ kind: "agent", id: "coder", role: "lead" }, { kind: "agent", id: "lifeosagent", role: "member" }],
    }),
    /lead_not_owner: .*owner = lifeosagent，lead = coder/,
  );
});

// G6：两个 lead / 零 lead / 用户当 lead / 成员不存在 / 成员重复 → 逐条拒绝。
test("G6 规则 2/3/6 与边界 5/6：两个 lead、用户当组长、成员不存在、重复成员都被拒", async () => {
  const home = await freshHome();
  await addAgent(home, "coder");
  const tools = createAgentTools(ctxOf());
  const docPath = await createTaskVia(tools, "规则测试");
  const taskId = /ID: (\d{4})/.exec(await readFile(join(docPath, "task.md"), "utf8"))[1];
  const run = (members) => byName(tools, "lifeos_group_create").execute("c8", {
    projectId: "workspace", featureId: "f-default", taskId, members,
  });
  await assert.rejects(() => run([
    { kind: "agent", id: "lifeosagent", role: "lead" },
    { kind: "agent", id: "coder", role: "lead" },
  ]), /invalid_members: .*现在 2 条/);
  await assert.rejects(() => run([{ kind: "user", id: "u-xu", role: "lead" }]), /invalid_members: 组长必须是 Agent/);
  await assert.rejects(() => run([
    { kind: "agent", id: "lifeosagent", role: "lead" },
    { kind: "agent", id: "nobody-here", role: "member" },
  ]), /member_not_found: .*agent nobody-here/);
  await assert.rejects(() => run([
    { kind: "agent", id: "lifeosagent", role: "lead" },
    { kind: "agent", id: "lifeosagent", role: "member" },
  ]), /duplicate_member: .*agent lifeosagent/);
});

// G7：show 返回全文（任何人）；损坏文件 → 明确错误，不返回半份。
test("G7 show：任何人可读全文；损坏 → group_invalid", async () => {
  const home = await freshHome();
  await addAgent(home, "coder");
  const ownerTools = createAgentTools(ctxOf());
  const docPath = await createTaskVia(ownerTools, "show 测试");
  const taskId = /ID: (\d{4})/.exec(await readFile(join(docPath, "task.md"), "utf8"))[1];
  // 任何人（coder）都能读
  const shown = await byName(createAgentTools(ctxOf("coder")), "lifeos_group_show").execute("c9", {
    projectId: "workspace", featureId: "f-default", taskId,
  });
  const parsed = JSON.parse(shown.content[0].text);
  assert.equal(parsed.members[0].role, "lead");
  assert.equal(shown.details.path, groupFile(docPath), "details 给出真实文件路径");
  // 损坏：明确错误
  await writeFile(groupFile(docPath), "{ 不是 JSON");
  await assert.rejects(
    () => byName(ownerTools, "lifeos_group_show").execute("c10", { projectId: "workspace", featureId: "f-default", taskId }),
    /group_invalid: group\.json 不是合法 JSON/,
  );
  // 复合坏形状（合法 JSON、缺 members）也拒
  await writeFile(groupFile(docPath), JSON.stringify({ schemaVersion: 1, groupId: "grp-abc-def0", name: "x", createdAt: new Date().toISOString() }));
  await assert.rejects(
    () => byName(ownerTools, "lifeos_group_show").execute("c11", { projectId: "workspace", featureId: "f-default", taskId }),
    /group_invalid: .*members/,
  );
});
