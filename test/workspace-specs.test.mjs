// 2026-10-22 协议 §16：workspace 双层、规范分层、默认 Task、模板四层覆盖。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { installHome } from "../src/home.ts";
import { buildPromptParts } from "../src/assembly.ts";
import { createSession, getSession, deleteSession } from "../src/agent-host.ts";
import { activeScopeOf } from "../src/session-scope.ts";
import { createTask, ensureDailyShard, ensureDefaultTask, listTasks, localDate } from "../src/tasks.ts";
import { registerProject } from "../src/projects.ts";
import { ensureSharedWorkspace, readGlobalProject } from "../src/project-registry.ts";

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-specs-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
}

async function writeSpec(root, id, body = "# 本地规范\n\n- 必须这样做\n") {
  await mkdir(join(root, id), { recursive: true });
  await writeFile(join(root, id, "AGENTS.md"), body);
  await writeFile(join(root, "index.json"), JSON.stringify({ schemaVersion: 1, specs: [{ id, path: `${id}/AGENTS.md` }] }) + "\n");
}

test("规范分层：共享 workspace 常驻；项目/Agent/Task 层只加载可见的正文", async () => {
  const home = await freshHome();
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.match(parts.harnessSection, /多 Agent 协作规范/, "共享 workspace 的协作规范必须进 prompt");
  assert.ok(parts.sources.includes(join(home, "projects", "workspace", "specs", "agent-collaboration", "agent-collaboration.md")));

  const a = await mkdtemp(join(tmpdir(), "lifeos-spec-a-"));
  const b = await mkdtemp(join(tmpdir(), "lifeos-spec-b-"));
  const pa = await registerProject("lifeosagent", a);
  const pb = await registerProject("lifeosagent", b);
  assert.ok(!("code" in pa) && !("code" in pb));
  await writeSpec(join(home, "projects", pa.project.id, "specs"), "project-a", "# 项目 A 规范\n");
  await writeSpec(join(home, "agents", "lifeosagent", "projects", "workspace", "specs"), "agent-wide", "# Agent 跨项目规范\n");

  const partsA = await buildPromptParts("lifeosagent", pa.project.id);
  assert.match(partsA.harnessSection, /项目 A 规范/, "当前项目共享 specs 要加载");
  /*
   * 2026-12-23 · Task 0008（architect 拍板）：Agent 默认 workspace 的 specs 是**跨项目**层。
   * 协议 §4.4 明写「Agent 跨项目的经验也放在这里」——写在协议指定位置的规范，装配必须读。
   * 旧断言（“不跨项目注入”）编码的是 §4.3 层清单与 §4.4 之间的旧读法；按拍板改为注入。
   */
  assert.match(partsA.harnessSection, /Agent 跨项目规范/, "Agent 默认 workspace 的规范要跨项目注入（§4.4）");
  assert.match(partsA.harnessSection, /规范 · Agent 默认 workspace · agent-wide/, "注入时标出层名（可追溯来源）");

  const partsB = await buildPromptParts("lifeosagent", pb.project.id);
  assert.doesNotMatch(partsB.harnessSection, /项目 A 规范/, "不能跨项目注入 A 的规范");
  const partsWs = await buildPromptParts("lifeosagent", "workspace");
  assert.match(partsWs.harnessSection, /Agent 跨项目规范/, "Agent 默认 workspace 的规范在 workspace 项目里加载");
});

/*
 * Task 0008 的三条用例（S1 活性 / S2 不重复 / S3 不存在也不报错）。
 * 关键事实：`agents/<id>/projects/workspace/specs` 在 `pid === "workspace"` 时与
 * 「Agent × 项目 workspace」**指向同一目录**——同一份正文只能出现一次（协议 §4.3「同一份正文只加载一次」）。
 */
const countOf = (haystack, needle) => haystack.split(needle).length - 1;

async function freshProject(agentId) {
  const dir = await mkdtemp(join(tmpdir(), "lifeos-spec-0008-"));
  const registered = await registerProject(agentId, dir);
  assert.ok(!("code" in registered), `注册项目失败：${JSON.stringify(registered)}`);
  return registered.project.id;
}

test("S1（Task 0008）：pid≠workspace 时，Agent 默认 workspace 的 specs 进装配", async () => {
  const home = await freshHome();
  const pid = await freshProject("lifeosagent");
  await writeSpec(join(home, "agents", "lifeosagent", "projects", "workspace", "specs"), "agent-wide-0008", "# 跨项目标记 S1\n");

  const parts = await buildPromptParts("lifeosagent", pid);
  assert.match(parts.harnessSection, /跨项目标记 S1/, "Agent 默认 workspace 的规范必须在具体项目里可见");
  assert.ok(
    parts.sources.includes(join(home, "agents", "lifeosagent", "projects", "workspace", "specs", "agent-wide-0008", "AGENTS.md")),
    "sources 里要留下来源路径",
  );
});

test("S2（Task 0008）：pid=workspace 时同一份正文只出现一次（不重复注入）", async () => {
  const home = await freshHome();
  await writeSpec(join(home, "agents", "lifeosagent", "projects", "workspace", "specs"), "agent-wide-0008", "# 跨项目标记 S2\n");

  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.equal(countOf(parts.harnessSection, "跨项目标记 S2"), 1, "pid=workspace 时两个层指向同一目录，正文只能出现一次");
  assert.equal(
    countOf(parts.harnessSection, "规范 · Agent"),
    1,
    "正文标题也只能有一条（重复会让规范出现两遍）",
  );
  /*
   * S2 自己的活性（Task 0008 回改 · reviewer 2026-12-23）：pid=workspace 时只能由「Agent × 项目 workspace」这一层加载，
   * **不得出现「Agent 默认 workspace」这一层的正文标题**。
   * 为什么这条才锁得住：只断言“正文出现一次”是无效的——`seenSpecs` 按路径去重也会让它绿；
   * 去掉 `pid !== "workspace"` 判据时，先到的是新层，标题会变成 `## 规范 · Agent 默认 workspace` → 本条必红。
   * 注：不能直接断言 /Agent 默认 workspace/——协议正文 §3.1 本身就含这个词（protocol.md:72）。
   */
  assert.doesNotMatch(
    parts.harnessSection,
    /## 规范 · Agent 默认 workspace/,
    "pid=workspace 时不得出现新层的正文标题（先到者赢就是它）",
  );
});

test("S3（Task 0008）：Agent 没有默认 workspace 的 specs 目录 → 不报错，装配照常", async () => {
  await freshHome();
  const pid = await freshProject("lifeosagent");

  const parts = await buildPromptParts("lifeosagent", pid);
  assert.match(parts.harnessSection, /以下是用户与该项目的交互 harness/, "装配照常产出");
  assert.doesNotMatch(parts.harnessSection, /Agent 默认 workspace · /, "没有目录就不该有该层的正文标题");
});

test("默认 Task（协议 §6.1）：每 Agent×项目一个；当天分片按需创建；会话引用默认 Task 并注入其说明与状态", async () => {
  const home = await freshHome();
  const ctx = { agentId: "lifeosagent", projectId: "workspace" };
  const first = await ensureDefaultTask(ctx);
  const again = await ensureDefaultTask(ctx);
  assert.equal(again.id, first.id, "默认 Task 只能有一个");
  assert.equal(first.id, "0001");
  assert.equal(first.dirName, "0001-default");
  assert.equal(first.isDefault, true);
  const taskMd = await readFile(join(first.path, "task.md"), "utf8");
  assert.match(taskMd, /^类型：daily$/m);
  assert.doesNotMatch(taskMd, /^日期：/m, "默认 Task 按天分片，不写日期字段");

  const date = localDate();
  const shard = await ensureDailyShard(ctx, date);
  assert.equal(shard.file, join(first.path, "daily", `${date}.md`));
  assert.match(await readFile(shard.file, "utf8"), new RegExp(`# ${date}`));
  assert.ok((await listTasks(ctx)).some((task) => task.id === first.id && task.isDefault === true));

  const sessionId = await createSession("lifeosagent", home, "workspace");
  const state = await getSession("lifeosagent", sessionId, home);
  assert.equal(activeScopeOf(state.session.sessionManager, "workspace").taskId, first.id, "会话指针应引用默认 Task（NNNN；T0 起读指针）");
  const parts = await buildPromptParts("lifeosagent", "workspace", first.id);
  assert.match(parts.harnessSection, /当前 Task · 0001-default\/task\.md/);
  assert.match(parts.harnessSection, /任务类型规则 · daily\/AGENTS\.md/);
  assert.doesNotMatch(parts.harnessSection, /daily-\d{4}-\d{2}-\d{2}/, "不再有按日期建的 Task");
  await deleteSession("lifeosagent", sessionId);
});

test("模板四层：项目共享 template.json 覆盖协议默认，只选一份", async () => {
  const home = await freshHome();
  const dir = await mkdtemp(join(tmpdir(), "lifeos-task-template-"));
  const registered = await registerProject("lifeosagent", dir);
  assert.ok(!("code" in registered));
  const pid = registered.project.id;
  const templateDir = join(home, "projects", pid, "task-types", "general");
  await mkdir(templateDir, { recursive: true });
  await writeFile(join(templateDir, "template.json"), JSON.stringify({
    schemaVersion: 1,
    type: "general",
    categories: { G: { label: "G 项目自定义", docs: [{ file: "00-custom.md", title: "00 自定义", sections: ["只属于这个项目"] }] } },
  }) + "\n");

  const result = await createTask({ agentId: "lifeosagent", projectId: pid }, { title: "模板覆盖", type: "general", category: "G" });
  assert.ok(!("code" in result));
  assert.deepEqual(result.task.docs, ["00-custom.md"]);
  assert.match(await readFile(join(result.task.path, "task.md"), "utf8"), /类别：G 项目自定义/);
});

test("共享 workspace 是全局特殊项目：无 path，且不会把顶层 projects 当成某个 Agent 的旧数据", async () => {
  const home = await freshHome();
  const workspace = await ensureSharedWorkspace();
  assert.equal(workspace.id, "workspace");
  assert.equal(workspace.path, undefined);
  assert.equal((await readGlobalProject("workspace"))?.path, undefined);
  const manifest = JSON.parse(await readFile(join(home, "projects", "workspace", "project.json"), "utf8"));
  assert.equal(manifest.id, "workspace");
  assert.equal("path" in manifest, false);
});

test("规范不跨项目泄漏：LifeOS 的 code specs 只进 lifeos 项目（0064 后按需=只给索引）；共享 workspace 规范按设计跨项目", async () => {
  const home = await freshHome();
  // Task 0064（63b3d13）把 lifeos 的 code specs 标成 required:false：只进「按需规范索引」一行
  // （路径 + 大小），正文不注入。本用例同时钉住两件事：
  // - 原性质：lifeos 项目层的规范不跨项目泄漏；共享 workspace 的协作规范按设计跨项目；
  // - 0064 的形态：lifeos 项目内有索引行、没有正文。
  // 断言用**真实文件内容**与**绝对路径**，不用标题/正文措辞：规范改写不会误伤，也不会让否定断言假绿。
  const lifeosSpecs = join(home, "projects", "lifeos", "specs");
  const frontendPath = join(lifeosSpecs, "code", "frontend", "code.md");
  const backendPath = join(lifeosSpecs, "code", "backend", "code.md");
  const frontendText = (await readFile(frontendPath, "utf8")).trim();
  const backendText = (await readFile(backendPath, "utf8")).trim();
  const lifeosSourcesOf = (parts) => parts.sources.filter((path) => path.startsWith(lifeosSpecs + sep));

  const other = await buildPromptParts("lifeosagent", "demo-external");
  assert.ok(!other.harnessSection.includes(frontendPath), "code/frontend 的索引行不进其他项目");
  assert.ok(!other.harnessSection.includes(backendPath), "code/backend 的索引行不进其他项目");
  assert.ok(!other.harnessSection.includes(frontendText), "code/frontend 正文不进其他项目");
  assert.ok(!other.harnessSection.includes(backendText), "code/backend 正文不进其他项目");
  assert.deepEqual(lifeosSourcesOf(other), [], "其他项目不读取 lifeos 项目层的规范");
  assert.match(other.harnessSection, /多 Agent 协作规范/, "共享 workspace 的协作规范按设计跨项目");

  const ws = await buildPromptParts("lifeosagent", "workspace");
  assert.ok(!ws.harnessSection.includes(frontendPath), "workspace 会话也不带 lifeos code specs 的索引行");
  assert.ok(!ws.harnessSection.includes(frontendText), "workspace 会话也不带 lifeos code specs 正文");
  assert.deepEqual(lifeosSourcesOf(ws), [], "workspace 会话不读取 lifeos 项目层的规范");

  const lifeos = await buildPromptParts("lifeosagent", "lifeos");
  assert.match(lifeos.harnessSection, /## 按需规范索引/, "required:false 的规范要有一个索引段承载");
  assert.ok(lifeos.harnessSection.includes(frontendPath), "索引行必须能指到 code/frontend 的路径");
  assert.ok(lifeos.harnessSection.includes(backendPath), "索引行必须能指到 code/backend 的路径");
  assert.ok(!lifeos.harnessSection.includes(frontendText), "required:false → code/frontend 正文不注入（Task 0064）");
  assert.ok(!lifeos.harnessSection.includes(backendText), "required:false → code/backend 正文不注入（Task 0064）");
  assert.ok(!lifeos.sources.includes(frontendPath), "正文没被读，sources 里就不该有 code/frontend");
  assert.ok(!lifeos.sources.includes(backendPath), "正文没被读，sources 里就不该有 code/backend");

  // 对照：缺省必读的协作规范正文可见，证明「没有 code specs 正文」是因为 required:false，
  // 不是 lifeos 项目的装配整体没生效。
  const collaboration = join(home, "projects", "workspace", "specs", "agent-collaboration", "agent-collaboration.md");
  assert.ok(lifeos.sources.includes(collaboration), "必读规范要记进 sources");
  assert.match(lifeos.harnessSection, /多 Agent 协作规范/, "必读的正文可见");
});

test("任务入口逐文件点名：lifeos 项目建 Task → task.md 列出五份 code specs + 项目规范/流程；不写不存在的路径", async () => {
  const home = await freshHome();
  // 这个用例只管规范点名，不管工作区。把项目 path 去掉，免得建 Task 时在真实仓库里
  // 开出一个 worktree（`installHome` 会把 `__REPO_ROOT__` 填成真仓库 → 测试污染真实仓库）。
  await writeFile(join(home, "projects", "lifeos", "project.json"), JSON.stringify({ schemaVersion: 1, id: "lifeos", name: "lifeos" }) + "\n");
  const result = await createTask({ agentId: "lifeosagent", projectId: "lifeos" }, { title: "入口点名", category: "B" });
  assert.ok(!("code" in result));
  const file = await readFile(join(result.task.docPath, "task.md"), "utf8");
  const expect = ["specs/code/frontend/code.md", "specs/code/backend/code.md", "specs/code/testing/testing.md", "specs/code/api/api.md", "specs/code/architecture/architecture.md", "specs/development-harness/development-harness.md", "specs/review/review.md", "knowledge/reference-baseline.md"];
  for (const path of expect) assert.match(file, new RegExp(path.replaceAll("/", "\\/")), `入口应点名 ${path}`);
  assert.doesNotMatch(file, /不存在|__TEMPLATE__/, "不应出现占位或幻觉路径");
});

test("S4（Task 0008 回改）：feature 层的正文排在 Agent × 项目之前（协议 §4.3 + 通用→具体）", async () => {
  const home = await freshHome();
  const pid = await freshProject("lifeosagent");
  const fid = "f-order0001";
  await mkdir(join(home, "projects", pid, "features", fid), { recursive: true });
  await writeFile(join(home, "projects", pid, "features", fid, "feature.json"), JSON.stringify({ id: fid, title: "顺序用例" }) + "\n");
  await writeSpec(join(home, "projects", pid, "features", fid, "specs"), "feature-order", "# 需求层规范 S4\n");
  await writeSpec(join(home, "agents", "lifeosagent", "projects", pid, "specs"), "agent-order", "# Agent 项目层规范 S4\n");

  const parts = await buildPromptParts("lifeosagent", pid, undefined, fid);
  const featureAt = parts.harnessSection.indexOf("规范 · feature f-order0001 · feature-order");
  const agentAt = parts.harnessSection.indexOf(`规范 · Agent × 项目 ${pid} · agent-order`);
  assert.ok(featureAt >= 0, "feature 层正文要在装配里");
  assert.ok(agentAt >= 0, "Agent × 项目层正文要在装配里");
  assert.ok(featureAt < agentAt, `feature 必须先于 Agent × 项目（实际 ${featureAt} vs ${agentAt}）——共享先于私有`);
});
