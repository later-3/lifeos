// Task 0010：项目归属 A（后端）——owner 字段闭环、迁移、人的项目派生、cwd 回落、human 不建 daily Task。
//
// 判据与验收来自 01-background（docs/05 §7.3 P0 + docs/06 派生规则）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { registerGlobalProject, listGlobalProjects, ownerOf, readGlobalProject, parseProjectOwner } from "../src/project-registry.ts";
import { backfillProjectOwner } from "../src/migrations/project-owner.ts";
import { agentKindOf, createAgent, ensureOwnerEntity, readAgent } from "../src/agents.ts";
import { listAgentProjects, cwdOfProject } from "../src/projects.ts";
import { createSession } from "../src/agent-host.ts";
import { existsSync } from "node:fs";

let home;
let savedHome;
let savedLifeos;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-owner-0010-"));
  await installHome(process.cwd(), home);
  savedHome = process.env.HOME;
  savedLifeos = process.env.LIFEOS_HOME;
  process.env.LIFEOS_HOME = home;
});

after(async () => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedLifeos === undefined) delete process.env.LIFEOS_HOME; else process.env.LIFEOS_HOME = savedLifeos;
  await rm(home, { recursive: true, force: true });
});

const jsonOf = async (path) => JSON.parse(await readFile(path, "utf8"));

test("0010 往返：registerGlobalProject 写 owner → 读 → 再读（三次都带 owner）", async () => {
  const dir = join(home, "code", "alpha");
  await mkdir(dir, { recursive: true });
  const owner = { kind: "user", id: (await ensureOwnerEntity()).id };
  const project = await registerGlobalProject(dir, undefined, owner);
  assert.equal(project.owner?.kind, "user", "写入时就要带 owner");
  assert.ok(project.owner?.id, "owner.id 不能为空");

  const onDisk = await jsonOf(join(home, "projects", project.id, "project.json"));
  assert.deepEqual(onDisk.owner, project.owner, "project.json 里必须是同一份 owner");

  const first = await readGlobalProject(project.id);
  const second = await readGlobalProject(project.id);
  assert.deepEqual(first?.owner, project.owner);
  assert.deepEqual(second?.owner, project.owner, "再读也必须还在（parse 不能丢字段）");
});

test("0010 缺省规则唯一实现：老 project.json 没有 owner → ownerOf 给本机主人", async () => {
  const legacy = { schemaVersion: 1, id: "project-legacy", name: "legacy", path: join(home, "code", "legacy") };
  await mkdir(join(home, "projects", legacy.id), { recursive: true });
  await writeFile(join(home, "projects", legacy.id, "project.json"), JSON.stringify(legacy));
  const read = await readGlobalProject(legacy.id);
  assert.equal(read?.owner, undefined, "读侧 parse 不编造 owner");
  const owner = ownerOf(read ?? {});
  assert.equal(owner.kind, "user");
  assert.ok(owner.id.length > 0);
});

test("0010 parseProjectOwner：坏形状一律当缺省（不静默编 id）", () => {
  for (const bad of [undefined, null, "user", [], { kind: "user" }, { kind: "guest", id: "x" }, { kind: "user", id: "  " }]) {
    assert.equal(parseProjectOwner(bad), undefined, JSON.stringify(bad));
  }
  assert.deepEqual(parseProjectOwner({ kind: "agent", id: " coder " }), { kind: "agent", id: "coder" });
});

test("0010 迁移幂等：先补缺的，第二次跑 0 行（已有 owner 不覆盖）", async () => {
  // 造两个项目：一个没有 owner（legacy 目录），一个有 agent owner（不该被改）
  const legacyId = "project-migrate-a";
  await mkdir(join(home, "projects", legacyId), { recursive: true });
  await writeFile(join(home, "projects", legacyId, "project.json"), JSON.stringify({ schemaVersion: 1, id: legacyId, name: "A" }));
  const keptId = "project-migrate-b";
  await mkdir(join(home, "projects", keptId), { recursive: true });
  await writeFile(join(home, "projects", keptId, "project.json"), JSON.stringify({
    schemaVersion: 1, id: keptId, name: "B", owner: { kind: "agent", id: "coder" },
  }));

  const first = await backfillProjectOwner(home);
  assert.ok(first.updated >= 1, `第一次应补到 ${legacyId}（实际 updated=${first.updated}）`);
  assert.ok(first.kept >= 1, "已有 owner 的项目计入 kept");
  const after1 = await jsonOf(join(home, "projects", legacyId, "project.json"));
  assert.equal(after1.owner?.kind, "user");

  const second = await backfillProjectOwner(home);
  assert.equal(second.updated, 0, "第二次必须 0 行（幂等）");
  const kept = await jsonOf(join(home, "projects", keptId, "project.json"));
  assert.deepEqual(kept.owner, { kind: "agent", id: "coder" }, "已有 owner 不得被覆盖");
});

test("0010 人的项目 = 拥有的全部（派生，不是扫物化目录）+ 活性：删物化目录仍在", async () => {
  // 建一个人实体 + 一个 ai agent
  const owner = await ensureOwnerEntity();            // 生产同一入口：人实体 = owner users 行的实体
  const humanAgent = await readAgent(owner.id);
  assert.ok(humanAgent !== undefined && agentKindOf(humanAgent) === "human", "人实体要能拿到且 kind=human");
  const ai = await createAgent({ name: "Helper" });

  const dir = join(home, "code", "beta");
  await mkdir(dir, { recursive: true });
  const requester = { kind: "user", id: (await ensureOwnerEntity()).id };
  const project = await registerGlobalProject(dir, undefined, requester);

  // 人没有任何物化目录时也能看到全部项目（含刚注册的）
  const humanProjects = await listAgentProjects(humanAgent.id);
  const ids = humanProjects.map((item) => item.id);
  assert.ok(ids.includes(project.id), `人的列表应含 ${project.id}（实际 ${ids.join(",")}）`);
  assert.ok(ids.includes("workspace"), "workspace 永远在");

  // 活性：删掉（本来就不存在的）物化目录后仍然出现
  const materialized = join(home, "agents", humanAgent.id, "projects", project.id);
  await rm(materialized, { recursive: true, force: true });
  const again = await listAgentProjects(humanAgent.id);
  assert.ok(again.some((item) => item.id === project.id), "删掉物化目录后仍出现（证明判据是 owner 而不是扫目录）");

  // ai agent 不变：它的列表来自参与物化（没绑定就没有这个项目）
  const aiProjects = await listAgentProjects(ai.id);
  assert.ok(!aiProjects.some((item) => item.id === project.id), "ai agent 不该因为别人注册就看见");
});

test("0010 cwdOfProject(human, pid) = 全局项目 path（不需要绑定目录）", async () => {
  const humanAgent = await readAgent((await ensureOwnerEntity()).id);
  const dir = join(home, "code", "gamma");
  await mkdir(dir, { recursive: true });
  const owner = { kind: "user", id: (await ensureOwnerEntity()).id };
  const project = await registerGlobalProject(dir, undefined, owner);

  const target = await cwdOfProject(humanAgent.id, project.id);
  assert.equal(target.ok, true, JSON.stringify(target));
  assert.equal(target.ok === true ? target.cwd : undefined, dir, "cwd 回落全局 path");

  const workspace = await cwdOfProject(humanAgent.id, "workspace");
  assert.equal(workspace.ok === true ? workspace.cwd : undefined, home, "workspace = 家目录");
});

test("0010 human 建会话不物化 daily Task（scope 用占位 id）", async () => {
  const humanAgent = await readAgent((await ensureOwnerEntity()).id);
  const sessionId = await createSession(humanAgent.id, home, "workspace");
  assert.ok(sessionId.length > 0, "会话要建出来");

  const defaultTaskDir = join(home, "agents", humanAgent.id, "projects", "workspace", "tasks");
  const tasks = existsSync(defaultTaskDir) ? (await readFile(join(defaultTaskDir, "0001-default", "task.md"), "utf8").catch(() => "")) : "";
  assert.equal(tasks, "", "human 的 workspace 下不该出现 tasks/0001-default/task.md");
});

test("0010 docs/06 规则2：owner 是 Agent → 注册时自动物化它的项目层（创建者即参与者）", async () => {
  const ai = await createAgent({ name: "Maker" });
  const dir = join(home, "code", "delta");
  await mkdir(dir, { recursive: true });
  const project = await registerGlobalProject(dir, undefined, { kind: "agent", id: ai.id });
  assert.deepEqual(project.owner, { kind: "agent", id: ai.id }, "owner 要按传入写");
  const materialized = join(home, "agents", ai.id, "projects", project.id);
  await readFile(join(materialized, "AGENTS.md"), "utf8");   // 抛错 = 没物化
  const listed = await listAgentProjects(ai.id);
  assert.ok(listed.some((item) => item.id === project.id), "参与物化后 ai 的列表就有它（列表=物化，不另起来源）");
});
