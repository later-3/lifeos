// Task 0009 P3 UT：编排顺序 / dryRun / preflight 停 / warm-up 失败不停旧 / supervised 夹具 / 权限双闸。
import { test } from "node:test";
import assert from "node:assert/strict";
import { executeRestart, restartAllowed, buildRestartPlan } from "../src/instance-lifecycle.ts";

const OK_REPORT = {
  state: "ok",
  checks: [{ id: "D1", state: "ok", evidence: "e", advice: "a" }, { id: "D2", state: "ok", evidence: "e", advice: "a" },
    { id: "D3", state: "ok", evidence: "e", advice: "a" }, { id: "D4", state: "ok", evidence: "e", advice: "a" },
    { id: "D5", state: "warn", evidence: "e", advice: "a" }, { id: "D6", state: "ok", evidence: "e", advice: "a" },
    { id: "D7", state: "ok", evidence: "e", advice: "a" }],
  summary: "warn only",
};

/** fake io：记录调用序列。 */
function fakeIo(overrides = {}) {
  const calls = [];
  const io = {
    port: 43120,
    now: () => 1000,
    pidOnPort: () => 7918,
    parentCommandOf: () => "zsh -c pnpm start",                 // 默认 bare
    supervisorPidOf: () => 45223,
    runtimeBootId: () => "b-fake",
    runDoctor: () => OK_REPORT,
    exec: async (command, args) => { calls.push(["exec", command, ...args]); return { ok: true, output: "main" }; },
    spawnWarmup: ({ tempPort }) => {
      calls.push(["warmup", tempPort]);
      return { waitExit: async () => {}, stop: () => calls.push(["warmup-stop"]), tail: () => "log-tail" };
    },
    waitForRuntime: async () => { calls.push(["runtime-ok"]); return true; },
    spawnRunner: (args) => { calls.push(["runner", ...args]); return 4242; },
    writeTicket: (ticket) => calls.push(["ticket", ticket]),
    signalSupervisor: (pid) => calls.push(["sighup", pid]),
    setDraining: (v) => calls.push(["drain", v]),
    nodeModulesSymlinked: () => false,
    recordJsonl: (e) => calls.push(["jsonl", e.step]),
    writePendingRestart: (p) => calls.push(["pending", p]),
    ...overrides,
  };
  return { io, calls };
}

const BASE = { source: "main", skipBuild: false, dryRun: false, port: 43120, repoRoot: "/repo" };

test("验收① 编排顺序：bare = preflight→install→build→warm-up→drain→runner（无 merge，source=main）", async () => {
  const { io, calls } = fakeIo();
  const result = await executeRestart(io, BASE);
  assert.equal(result.ok, true);
  assert.equal(result.mode, "bare");
  const kinds = calls.map((c) => (c[0] === "exec" ? `exec:${c[1]}` : c[0]));
  assert.deepEqual(kinds, [
    "exec:pnpm",        // install（source=main 无 merge）
    "jsonl",            // 留痕：install
    "exec:pnpm",        // build
    "jsonl",            // 留痕：build
    "warmup", "runtime-ok", "warmup-stop",
    "jsonl",            // 留痕：warm-up
    "pending",          // Task 0013：杀进程前写回执票据（pending）
    "jsonl",            // 留痕：pending-written
    "drain",
    "jsonl",            // 留痕：drain
    "runner",
  ]);
  // plan 的步骤号严格递增 0→8
  const steps = result.plan.map((s) => s.step);
  assert.deepEqual(steps, [0, 2, 3, 4, 5, 6, 7, 8].filter((s) => s !== 1));
});

test("验收② dryRun：只有 preflight，零副作用（不 exec 不 warmup 不 drain 不 runner）", async () => {
  const { io, calls } = fakeIo();
  const result = await executeRestart(io, { ...BASE, dryRun: true });
  assert.equal(result.ok, true);
  assert.match(result.message, /dryRun/);
  assert.equal(calls.length, 0, `dryRun 不得有副作用，实际：${JSON.stringify(calls)}`);
});

test("验收③ preflight 失败即停：doctor 有 fail → 后续步骤零调用", async () => {
  const { io, calls } = fakeIo({
    runDoctor: () => ({ ...OK_REPORT, state: "fail", checks: OK_REPORT.checks.map((c) => (c.id === "D1" ? { ...c, state: "fail" } : c)) }),
  });
  const result = await executeRestart(io, BASE);
  assert.equal(result.ok, false);
  assert.match(result.message, /preflight 不通过：D1/);
  assert.equal(calls.length, 0);
});

test("验收③ 补：D5/D6 warn 不阻断（在途分支与脏 main 不挡重启）", async () => {
  const { io } = fakeIo();
  const result = await executeRestart(io, BASE);
  assert.equal(result.ok, true);
});

// ── 0014① 自愈：D1「产物比进程新」不再自锁 bare restart（计划里确有 build）──

const STALE_REPORT = () => ({
  state: "fail",
  checks: [{ id: "D1", state: "fail", evidence: "bare：产物比进程新（backend=… frontend=… > 进程 2026-12-25T00:00:00.000Z）——跑的是旧构建", advice: "先 build 再 restart" }],
  summary: "体检 fail（D1）",
});

test("0014① bare && !skipBuild：D1 stale 不再自锁——restart 走通且 build 步骤真跑", async () => {
  const { io, calls } = fakeIo({ runDoctor: STALE_REPORT });
  const result = await executeRestart(io, BASE);   // bare，skipBuild=false → 计划里有 build（step 3）
  assert.equal(result.ok, true, `刚 build 完还没 restart 是正常中间态，不该被 preflight 拦死：${result.message}`);
  assert.ok(calls.some((c) => c[0] === "exec" && c[1] === "pnpm" && c.includes("build")), "build 步骤真跑（本次重启会覆盖旧产物）");
});

test("0014① 活性边界 a：skipBuild=true（计划里无 build）→ D1 stale 照旧阻断", async () => {
  const { io, calls } = fakeIo({ runDoctor: STALE_REPORT });
  const result = await executeRestart(io, { ...BASE, skipBuild: true });
  assert.equal(result.ok, false, "计划里没有 build 时，stale 是真问题（跑的还是旧产物）——不放行");
  assert.match(result.message, /preflight 不通过：D1/);
  assert.equal(calls.length, 0);
});

test("0014① 活性边界 b：其它 fail（D3）在 bare 有 build 时仍阻断", async () => {
  const { io, calls } = fakeIo({
    runDoctor: () => ({
      state: "fail",
      checks: [STALE_REPORT().checks[0], { id: "D3", state: "fail", evidence: "孤儿实例", advice: "清理" }],
      summary: "体检 fail（D1,D3）",
    }),
  });
  const result = await executeRestart(io, BASE);
  assert.equal(result.ok, false, "D1 stale 放行 ≠ 全放：其它 fail 仍拦");
  assert.match(result.message, /preflight 不通过：D3/);
  assert.equal(calls.length, 0);
});

test("验收④ warm-up 失败：不动旧实例（无 runner / 无 drain / 无 ticket / 无 SIGHUP），返回日志尾", async () => {
  const { io, calls } = fakeIo({ waitForRuntime: async () => false });
  const result = await executeRestart(io, BASE);
  assert.equal(result.ok, false);
  assert.match(result.message, /warm-up 失败/);
  assert.match(result.message, /旧实例未动/);
  assert.match(result.message, /log-tail/);
  const forbidden = calls.filter((c) => c[0] === "runner" || c[0] === "drain" || c[0] === "ticket" || c[0] === "sighup");
  assert.deepEqual(forbidden, []);
  assert.ok(calls.some((c) => c[0] === "warmup-stop"), "临时实例要被 kill");
});

test("验收④b merge 冲突：abort + 停（不进 install）", async () => {
  const { io, calls } = fakeIo({
    exec: async (command, args) => {
      calls.push(["exec", command, ...args]);
      if (args[0] === "merge" && args[1] !== "--abort") return { ok: false, output: "CONFLICT" };
      return { ok: true, output: "main" };
    },
  });
  const result = await executeRestart(io, { ...BASE, source: "dev/x" });
  assert.equal(result.ok, false);
  assert.match(result.message, /merge 冲突：已回滚/);
  assert.equal(calls.filter((c) => c[1] === "pnpm").length, 0, "不进 install");
});

test("验收5b supervised 夹具：父进程是 dev-supervisor → 不 kill 不自起，走 票据+SIGHUP+verify runner", async () => {
  const { io, calls } = fakeIo({
    parentCommandOf: () => "node scripts/dev-supervisor.mjs --port=43120",
  });
  const result = await executeRestart(io, { ...BASE, skipBuild: true });
  assert.equal(result.ok, true);
  assert.equal(result.mode, "supervised");
  assert.equal(result.supervisorPid, 45223);
  // 没有 kill（runner 不该是 bare-restart 模式）
  const runnerCall = calls.find((c) => c[0] === "runner");
  assert.ok(runnerCall !== undefined);
  assert.equal(runnerCall[2], "--mode");
  assert.equal(runnerCall[3], "verify-supervised");
  // 顺序：票 → runner → SIGHUP；无 build（supervised）
  const order = calls.map((c) => c[0]);
  assert.ok(order.indexOf("ticket") < order.indexOf("runner"));
  assert.ok(order.indexOf("runner") < order.indexOf("sighup"));
  assert.equal(calls.filter((c) => c[0] === "exec" && c[2] === "build").length, 0, "supervised 不 build");
});

test("权限双闸：admin+lifeosagent → 过；非 life agent（即使 admin）→ forbidden_not_life_agent；非 admin → forbidden_not_admin", () => {
  assert.deepEqual(restartAllowed({ toolAccess: "admin", agentId: "lifeosagent" }), { ok: true });
  const notLife = restartAllowed({ toolAccess: "admin", agentId: "coder" });
  assert.equal(notLife.ok, false);
  assert.match(notLife.reason ?? "", /forbidden_not_life_agent/);
  const notAdmin = restartAllowed({ toolAccess: "all", agentId: "lifeosagent" });
  assert.equal(notAdmin.ok, false);
  assert.match(notAdmin.reason ?? "", /forbidden_not_admin/);
});

test("plan 顺序：supervised 无 build 步；bare 有；source≠main 时 merge 是第 1 步", () => {
  const bare = buildRestartPlan({ mode: "bare", skipBuild: false, source: "dev/x" });
  assert.deepEqual(bare.map((s) => s.step), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(bare[1]?.kind, "merge");
  const supervised = buildRestartPlan({ mode: "supervised", skipBuild: false, source: "main" });
  assert.equal(supervised.some((s) => s.kind === "build"), false);
});

test("真机发现闸：node_modules 是软链（worktree）→ install 跳过并留痕，不装主仓依赖", async () => {
  const { io, calls } = fakeIo({ nodeModulesSymlinked: () => true });
  const result = await executeRestart(io, BASE);
  assert.equal(result.ok, true);
  const execs = calls.filter((c) => c[0] === "exec");
  assert.equal(execs.some((c) => c[1] === "pnpm" && c[2] === "install"), false, "不得跑 pnpm install");
  assert.ok(calls.some((c) => c[0] === "jsonl" && c[1] === "install-skipped"), "要留痕");
});

test("0013：杀进程前写 pending（任务号/发起方/旧 pid/时刻），drain 之前", async () => {
  const { io, calls } = fakeIo();
  const result = await executeRestart(io, { ...BASE, initiator: { kind: "agent", id: "architect" } });
  assert.equal(result.ok, true);
  const pendingCall = calls.find((call) => call[0] === "pending");
  assert.ok(pendingCall !== undefined, "必须把 pending 落盘（否则重启后没人知道回执没发）");
  assert.deepEqual(pendingCall[1].initiator, { kind: "agent", id: "architect" });
  assert.equal(pendingCall[1].oldPid, 7918, "旧 pid 来自 pidOnPort");
  assert.equal(typeof pendingCall[1].at, "number");
  const pendingIndex = calls.findIndex((call) => call[0] === "pending");
  const drainIndex = calls.findIndex((call) => call[0] === "drain");
  assert.ok(pendingIndex < drainIndex, "pending 必须在 drain（随后就是被杀）之前写");
});

test("0018 T2：restart 调用点把三坐标写进 pending（taskId 非空）", async () => {
  const { io, calls } = fakeIo();
  await executeRestart(io, { ...BASE, projectId: "lifeos", featureId: "f-x", taskId: "0018", task: "0018", initiator: { kind: "agent", id: "architect" } });
  const pending = calls.find((call) => call[0] === "pending")?.[1];
  assert.ok(pending !== undefined, "必须写 pending");
  assert.equal(pending.taskId, "0018", "taskId 必须非空（T2 的判据）");
  assert.equal(pending.featureId, "f-x");
  assert.equal(pending.projectId, "lifeos");
});
