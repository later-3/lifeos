// 阶段 B：会话作用域（一条 active_scope）的测试（先红后绿）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = process.cwd();

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-scope-"));
  for (const d of ["projects/lifeos/features/f-ok", "agents/coder/projects/lifeos/features/f-ok"]) {
    await mkdir(join(home, d), { recursive: true });
  }
  const manifest = {
    schemaVersion: 1, id: "f-ok", title: "OK", projectId: "lifeos",
    tasks: [{ agentId: "coder", projectId: "lifeos", taskId: "0038" }],
    createdBy: "architect", createdAt: "2026-11-29T00:00:00.000Z",
  };
  await writeFile(join(home, "projects/lifeos/features/f-ok/feature.json"), JSON.stringify(manifest), "utf8");
  process.env.LIFEOS_HOME = home;
  return home;
}

const fresh = async () => await import(`../src/session-scope.ts?s=${Date.now()}`);

// 一个最小的 SessionManager 桩：只需要 appendCustomEntry / getBranch。
function managerStub() {
  const entries = [];
  return {
    appendCustomEntry(type, data) { entries.push({ type: "custom", customType: type, data }); },
    getBranch() { return entries; },
    entries,
  };
}

test("B-1 validateScope：task 属于 feature 且 owner 对 → ok", async () => {
  await freshHome();
  const { validateScope } = await fresh();
  const ok = await validateScope({ projectId: "lifeos", featureId: "f-ok", taskId: "0038" }, "coder");
  assert.deepEqual(ok, { ok: true });
});

test("B-2 task 不属于 feature / owner 错 → 拒绝（不写）", async () => {
  await freshHome();
  const { validateScope, setSessionScope } = await fresh();
  const wrongTask = await validateScope({ projectId: "lifeos", featureId: "f-ok", taskId: "0099" }, "coder");
  assert.equal(wrongTask.ok === false && wrongTask.code, "task_not_in_feature");
  const wrongOwner = await validateScope({ projectId: "lifeos", featureId: "f-ok", taskId: "0038" }, "reviewer");
  assert.equal(wrongOwner.ok === false && wrongOwner.code, "task_not_in_feature");
  // 校验失败时 setSessionScope 一条都不写
  const m = managerStub();
  const r = await setSessionScope(m, { projectId: "lifeos", featureId: "f-ok", taskId: "0099" }, "coder");
  assert.equal(r.ok, false);
  assert.equal(m.entries.length, 0, "拒绝时一条都不写（无半成品）");
});

test("B-1 setSessionScope：通过时写一条 active_scope，三元组齐全", async () => {
  await freshHome();
  const { setSessionScope, ACTIVE_SCOPE_ENTRY } = await fresh();
  const m = managerStub();
  const r = await setSessionScope(m, { projectId: "lifeos", featureId: "f-ok", taskId: "0038" }, "coder");
  assert.deepEqual(r, { ok: true });
  assert.equal(m.entries.length, 1);
  assert.equal(m.entries[0].customType, ACTIVE_SCOPE_ENTRY);
  assert.equal(m.entries[0].data.featureId, "f-ok");
  assert.equal(m.entries[0].data.taskId, "0038");
});

test("B-4 存量兼容：老 active_task 读到旧 taskId + f-default，不写盘", async () => {
  await freshHome();
  const { activeScopeOf } = await fresh();
  const m = managerStub();
  m.appendCustomEntry("lifeos_active_task", { taskId: "0017" });
  const scope = activeScopeOf(m, "lifeos");
  assert.equal(scope.taskId, "0017");
  assert.equal(scope.featureId, "f-default");
  assert.equal(scope.source, "legacy");
  assert.equal(m.entries.length, 1, "读不写盘");
});

test("B-4 没有任何指针 → fallback f-default + 空 taskId", async () => {
  await freshHome();
  const { activeScopeOf } = await fresh();
  const scope = activeScopeOf(managerStub(), "lifeos");
  assert.equal(scope.source, "fallback");
  assert.equal(scope.featureId, "f-default");
  assert.equal(scope.taskId, "");
});

test("B-1 整条替换：多次 set 取最后一条（不会出现两个字段各写各的）", async () => {
  await freshHome();
  const { setSessionScope, activeScopeOf } = await fresh();
  const m = managerStub();
  await setSessionScope(m, { projectId: "lifeos", featureId: "f-default", taskId: "0001" }, "coder");
  await setSessionScope(m, { projectId: "lifeos", featureId: "f-ok", taskId: "0038" }, "coder");
  const scope = activeScopeOf(m, "lifeos");
  assert.equal(scope.featureId, "f-ok");
  assert.equal(scope.taskId, "0038");
  assert.equal(scope.source, "scope");
});
