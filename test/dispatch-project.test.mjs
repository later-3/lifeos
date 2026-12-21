// Task 0012：跨 Agent 派活的项目校验（C525）。
//
// 判据唯一：`dispatchTargetVerdict()`。本文件测它的**四态**，以及两个工具确实调它。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { registerGlobalProject } from "../src/project-registry.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { bindProject, dispatchTargetVerdict, listAgentProjects } from "../src/projects.ts";

let home;
let target;          // 目标 Agent（只参与它被绑定的项目）
let caller;          // 发起方
let sharedProject;   // 双方都参与
let callerOnly;      // 只有发起方参与

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-dispatch-project-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  ensureOwnerUser();
  const a = await createAgent({ name: "dispatch-caller" });
  const b = await createAgent({ name: "dispatch-target" });
  caller = a.id;
  target = b.id;
  const p1 = join(home, "code", "shared");
  const p2 = join(home, "code", "caller-only");
  await mkdir(p1, { recursive: true });
  await mkdir(p2, { recursive: true });
  const owner = { kind: "user", id: ensureOwnerUser().id };
  sharedProject = (await registerGlobalProject(p1, undefined, owner)).id;
  callerOnly = (await registerGlobalProject(p2, undefined, owner)).id;
  // 双方都绑定 shared；只有发起方绑定 callerOnly
  await bindProject(caller, p1);
  await bindProject(target, p1);
  await bindProject(caller, p2);
});

after(async () => {
  // 临时家目录留给系统清理（与其它用例同口径）
});

test("0012 ① 跨 Agent 缺省 projectId → 拒（project_required）", async () => {
  const verdict = await dispatchTargetVerdict(caller, target, undefined);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, "project_required");
  assert.match(verdict.message, /默认值是你的当前项目/);
});

test("0012 ② 跨 Agent 传错项目 → 拒 + 列出它实际参与的项目（agent_not_in_project）", async () => {
  const verdict = await dispatchTargetVerdict(caller, target, callerOnly);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, "agent_not_in_project");
  // 候选清单必须真的来自目标参与的项目（不是调用方自己的）
  const targetProjects = (await listAgentProjects(target)).map((item) => item.id);
  assert.match(verdict.message, /实际参与/);
  assert.ok(targetProjects.length > 0, `夹具前提：目标至少参与一个项目（实际 ${targetProjects.join(",")}）`);
  for (const id of targetProjects) {
    assert.ok(verdict.message.includes(id), `候选清单要列出目标实际参与的项目 ${id}`);
  }
  assert.ok(!targetProjects.includes(callerOnly), "夹具前提：callerOnly 不在目标的参与项目里");
});

test("0012 ③ 传对（对方参与）→ 通过", async () => {
  const verdict = await dispatchTargetVerdict(caller, target, sharedProject);
  assert.deepEqual(verdict, { ok: true, projectId: sharedProject });
});

test("0012 ④ 同 Agent 缺省 → 仍通过（不回归）", async () => {
  const verdict = await dispatchTargetVerdict(caller, caller, undefined);
  assert.equal(verdict.ok, true, "自派活不受影响");
});

test("0012 工具层：lifeos_task_create_other 跨 Agent 缺 projectId → 抛 project_required", async () => {
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId: caller, projectId: callerOnly }).find((t) => t.name === "lifeos_task_create_other");
  assert.ok(tool !== undefined);
  await assert.rejects(
    () => tool.execute("t1", { agent: target, title: "x", category: "A" }),
    /project_required/,
  );
});

test("0012 工具层：lifeos_send 跨 Agent 传错项目 → 抛 agent_not_in_project（附候选）", async () => {
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId: caller, projectId: callerOnly }).find((t) => t.name === "lifeos_send");
  assert.ok(tool !== undefined);
  await assert.rejects(
    () => tool.execute("t2", {
      agent: target, message: "hi", session: { kind: "new" },
      projectId: callerOnly, featureId: "f-default", task: { kind: "one", taskId: "0001" }, receipt: "none",
    }),
    /agent_not_in_project/,
  );
});

// ─────────── Task 0018 · T2：restart 的 pending 坐标来自 ToolContext ───────────

test("0018 T2：restartCoordsOf 从 ctx 带出三坐标（task 非空）", async () => {
  const { restartCoordsOf } = await import("../src/agent-tools.ts");
  const coords = restartCoordsOf({ agentId: "lifeosagent", projectId: "lifeos", featureId: "f-7oehg56ofam8", taskId: "0018", sessionId: "s-1" });
  assert.equal(coords.projectId, "lifeos");
  assert.equal(coords.featureId, "f-7oehg56ofam8");
  assert.equal(coords.taskId, "0018", "taskId 必须非空（T2 的判据）");
  assert.equal(coords.task, "0018");
  assert.equal(coords.initiatorSessionId, "s-1");
});
