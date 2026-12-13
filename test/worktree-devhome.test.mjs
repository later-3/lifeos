// worktree:devhome 的核心逻辑（优化 #117 · Task 0030）。
//
// 为什么单测：这套编排决定"端口、家目录、种子"从哪里来；幂等错了就是重复 claim / 重复种子
// （同类实测：dev-port 键不唯一时 8/8 轮撞号，共享层案例 C160/C186 一族）。
// 副作用（install/seed/claim）全部从 deps 注入打桩；claim 的幂等语义另有 dev-port.test.mjs 覆盖真实现。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDevhome, planDevhome } from "../scripts/worktree-devhome-core.mjs";
import { claimPorts, listInstances, readRegistry } from "../scripts/dev-ports-core.mjs";

const withBase = (fn) => {
  const base = mkdtempSync(join(tmpdir(), "devhome-"));
  try { return fn(base); } finally { rmSync(base, { recursive: true, force: true }); }
};

/** 造一个带 marker 的 Task 工作区路径（…/features/<fid>/tasks/<NNNN>-标题/repo），返回 plan 依赖的输入。 */
const taskWorkspace = (base, { agent = "coder", project = "lifeos", feature = "f-test", task = "0030" } = {}) => {
  const taskDir = join(base, "agents", agent, "projects", project, "features", feature, "tasks", `${task}-标题`);
  const repoPath = join(taskDir, "repo");
  mkdirSync(repoPath, { recursive: true });
  writeFileSync(join(repoPath, ".lifeos-worktree.json"), JSON.stringify({
    kind: "project", taskId: task, projectId: project, agentId: agent, baseBranch: "main", branch: "dev/x", createdAt: "2026-12-13",
  }));
  return { taskDir, repoPath };
};

test("T7a plan：两种输入形态（Task 目录 / repo）反推出同一套归属，devHome 在 ~/.lifeos-dev 下", () => withBase((base) => {
  const { taskDir, repoPath } = taskWorkspace(base);
  const fromDir = planDevhome({ task: taskDir, devRoot: join(base, "lifeos-dev") });
  const fromRepo = planDevhome({ task: repoPath, devRoot: join(base, "lifeos-dev") });
  assert.deepEqual(fromDir, fromRepo, "两种形态应反推出同一套");
  assert.equal(fromDir.featureId, "f-test");
  assert.equal(fromDir.key, "coder/lifeos/f-test/0030");
  assert.equal(fromDir.devHome.startsWith(join(base, "lifeos-dev")), true, "devHome 必须在 devRoot 下");
  assert.equal(fromDir.devHome.includes("coder-lifeos-f-test-0030"), true, "devHome 名带四段归属（跨 Agent 同号不撞）");
}));

test("T7b plan：没有 marker（不是 Task 工作区）→ 明确报错，不猜", () => withBase((base) => {
  const bare = join(base, "not-a-task");
  mkdirSync(bare, { recursive: true });
  assert.throws(() => planDevhome({ task: bare, devRoot: base }), /找不到工作区标记/);
  // 旧位置（tasks/ 直连、没有 features 段）：marker 在也反推不出 feature，同样不猜。
  const legacy = join(base, "agents", "coder", "projects", "lifeos", "tasks", "0030-x");
  mkdirSync(join(legacy, "repo"), { recursive: true });
  writeFileSync(join(legacy, "repo", ".lifeos-worktree.json"), "{}");
  assert.throws(() => planDevhome({ task: legacy, devRoot: base }), /feature/);
}));

test("T7c ensure：首跑 claim→seed→guest→写凭据；二跑种子跳过、claim 复用同号（幂等）", () => withBase(async (base) => {
  const { taskDir } = taskWorkspace(base);
  const plan = planDevhome({ task: taskDir, devRoot: join(base, "lifeos-dev") });
  const calls = [];
  const deps = {
    claim: async ({ devHome }) => { calls.push("claim"); return { key: plan.key, backend: 43130, web: 5174, devHome }; },
    seedSessions: async () => { calls.push("seedSessions"); },
    seedGuest: async () => { calls.push("seedGuest"); },
  };

  const first = await ensureDevhome(plan, deps);
  assert.deepEqual(calls, ["claim", "seedSessions", "seedGuest"], "首跑顺序：claim 先（池满快失败）→ 种子 → 访客");
  assert.equal(existsSync(plan.seedMarkerPath), true, "凭据应写进 devHome");
  assert.deepEqual(first.steps.claim, "后端 43130 / 前端 5174（coder/lifeos/f-test/0030）");

  const second = await ensureDevhome(plan, deps);
  assert.deepEqual(calls, ["claim", "seedSessions", "seedGuest", "claim"], "二跑只重新 claim（它自己幂等），不再种子");
  assert.equal(second.steps.seed, "已种子（.devhome-seeded.json 在），跳过", "种子幂等");
}));

test("T7d ensure：claim 抛错（端口池满）→ 原样透传，且不种子", () => withBase(async (base) => {
  const { taskDir } = taskWorkspace(base);
  const plan = planDevhome({ task: taskDir, devRoot: join(base, "lifeos-dev") });
  const calls = [];
  await assert.rejects(
    ensureDevhome(plan, {
      claim: async () => { calls.push("claim"); throw new Error("backend 号段 43130-43199 已无空闲端口（端口池满）"); },
      seedSessions: async () => { calls.push("seedSessions"); },
      seedGuest: async () => { calls.push("seedGuest"); },
    }),
    /端口池满/,
    "池满的错要原样透传（不静默换号）",
  );
  assert.deepEqual(calls, ["claim"], "claim 失败就不该往下种子");
}));

test("T7e 集成：真 claimPorts 把 devHome 写进登记，list 可见；跑两次同号（幂等）", () => withBase(async (base) => {
  const { taskDir } = taskWorkspace(base);
  const plan = planDevhome({ task: taskDir, devRoot: join(base, "lifeos-dev") });
  const registryHome = join(base, "registry");
  mkdirSync(registryHome, { recursive: true });
  const probe = async () => true; // 测试里全空闲

  const deps = {
    claim: async ({ devHome }) => claimPorts({ home: registryHome, worktree: plan.repoPath, devHome, probe }),
    seedSessions: async () => undefined,
    seedGuest: async () => undefined,
  };
  const first = await ensureDevhome(plan, deps);
  const rows = await listInstances({ home: registryHome, probe });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].devHome, plan.devHome, "家目录路径应登记进 dev-port");
  assert.equal(rows[0].backend, first.backend);

  const second = await ensureDevhome(plan, deps);
  assert.equal(second.backend, first.backend, "第二次 claim 复用同号");
  const registry = await readRegistry(registryHome);
  assert.equal(Object.keys(registry.instances).length, 1, "登记表不出现第二个键");
}));
