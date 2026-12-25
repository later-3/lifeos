// instance-doctor 的 UT：fixtures 注入 DoctorWorld，三种构造各报对（Task 0009 验收）。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createDoctorWorld, runDoctor, preflightAllows, modeOf,
  RESERVED_BACKEND_PORT,
} from "../src/instance-doctor.ts";

const REPO = "/repo";
const NOW = 1_800_000_000_000;

/** 最小可用 world：全 ok 的空世界，测试按需覆写。 */
function baseWorld(overrides = {}) {
  return {
    port: RESERVED_BACKEND_PORT,
    repoRoot: REPO,
    lifeosHome: "/lifeos",
    osHome: "/os-home",
    now: NOW,
    pidOnPort: () => undefined,
    processStartOf: () => undefined,
    fileMtime: () => undefined,
    srcLatestMtime: () => undefined,
    commandOf: () => undefined,
    cwdOf: () => undefined,
    pathExists: () => true,
    listenersInRange: () => [],
    git: () => "",
    pnpmFrozenCheck: () => ({ supported: true, consistent: true, output: "" }),
    ...overrides,
  };
};

const checkOf = (report, id) => report.checks.find((c) => c.id === id);

test("构造1：bare 错版（产物比进程新）→ D1 fail，整体 fail", () => {
  const report = runDoctor(baseWorld({
    pidOnPort: () => 100,
    processStartOf: () => NOW - 60_000,
    fileMtime: (p) => (p.endsWith("server.mjs") ? NOW - 1_000 : undefined),   // 产物比进程新
    commandOf: () => "node dist/server.mjs",
    cwdOf: () => REPO,
  }));
  assert.equal(checkOf(report, "D1").state, "fail");
  assert.equal(report.state, "fail");
});

test("构造2：端口被外来进程占（cwd 不是本仓）→ D2 fail", () => {
  const report = runDoctor(baseWorld({
    pidOnPort: () => 200,
    processStartOf: () => NOW - 60_000,
    commandOf: () => "node /some/other/app.js",
    cwdOf: () => "/some/other",
  }));
  assert.equal(checkOf(report, "D2").state, "fail");
  assert.match(checkOf(report, "D2").evidence, /\/some\/other/);
});

test("构造3：孤儿 worktree 实例（监听 dev 段、cwd 目录已不存在）→ D3 fail", () => {
  const report = runDoctor(baseWorld({
    listenersInRange: () => [{ port: 43130, pid: 300 }],
    commandOf: (pid) => (pid === 300 ? "node --experimental-strip-types src/main.ts" : undefined),
    cwdOf: (pid) => (pid === 300 ? "/Users/x/.lifeos/agents/coder/projects/lifeos/features/x/tasks/0050/repo" : undefined),
    pathExists: (p) => p !== "/Users/x/.lifeos/agents/coder/projects/lifeos/features/x/tasks/0050/repo",
  }));
  assert.equal(checkOf(report, "D3").state, "fail");
  assert.match(checkOf(report, "D3").evidence, /目录已不存在/);
});

test("D4 残留进程：本仓 server、cwd 失效 → fail；无则 ok", () => {
  const dead = runDoctor(baseWorld({
    listenersInRange: () => [{ port: 43140, pid: 400 }],
    commandOf: () => "node dist/server.mjs",
    cwdOf: () => "/gone/directory",
    pathExists: (p) => p !== "/gone/directory",
  }));
  assert.equal(checkOf(dead, "D4").state, "fail");
  const clean = runDoctor(baseWorld({
    listenersInRange: () => [{ port: 43140, pid: 400 }],
    commandOf: () => "node dist/server.mjs",
    cwdOf: () => "/alive",
  }));
  assert.equal(checkOf(clean, "D4").state, "ok");
});

test("D1 supervised 判据：src 比进程新 → warn（不是 fail）；父进程判据走 dev-supervisor", () => {
  const supervised = runDoctor(baseWorld({
    pidOnPort: () => 500,
    processStartOf: () => NOW - 60_000,
    srcLatestMtime: () => NOW - 1_000,                       // src 比进程新
    parentCommandOf: () => "node scripts/dev-supervisor.mjs",
    cwdOf: () => REPO,
  }));
  assert.equal(checkOf(supervised, "D1").state, "warn");
  assert.equal(supervised.state, "warn");
  const clean = runDoctor(baseWorld({
    pidOnPort: () => 500,
    processStartOf: () => NOW,
    srcLatestMtime: () => NOW - 60_000,
    parentCommandOf: () => "node scripts/dev-supervisor.mjs",
    cwdOf: () => REPO,
  }));
  assert.equal(checkOf(clean, "D1").state, "ok");
});

test("D5 未合并 dev 分支 → warn（在途工作不阻断）；D6 脏 main → warn", () => {
  const report = runDoctor(baseWorld({
    git: (_root, args) => (args[0] === "branch" ? "dev/coder/lifeos/f-x/0009" : args[0] === "rev-list" ? "3" : ""),
  }));
  assert.equal(checkOf(report, "D5").state, "warn");
  const dirty = runDoctor(baseWorld({ git: (_r, args) => (args[0] === "status" ? " M src/a.ts\n" : "") }));
  assert.equal(checkOf(dirty, "D6").state, "warn");
  assert.equal(preflightAllows(dirty).ok, true, "warn 不阻断 preflight");
});

test("preflight 门：fail 阻断；全 warn 放行", () => {
  const failReport = runDoctor(baseWorld({
    pidOnPort: () => 100,
    processStartOf: () => NOW - 60_000,
    fileMtime: (p) => (p.endsWith("server.mjs") ? NOW - 1_000 : undefined),
    commandOf: () => "node dist/server.mjs",
    cwdOf: () => REPO,
  }));
  const gate = preflightAllows(failReport);
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.blockers, ["D1"]);
});

/* ── 0014① preflight 自愈：D1「产物比进程新」在 restart 计划确有 build 时放行 ── */

/** 真实形状的 stale-build D1 fail（evidence 与 runDoctor 产物一致，含「产物比进程新」字样）。 */
const STALE_D1 = { id: "D1", state: "fail", evidence: "bare：产物比进程新（backend=… frontend=… > 进程 2026-12-25T00:00:00.000Z）——跑的是旧构建", advice: "先 build 再 restart" };
const D5_WARN = { id: "D5", state: "warn", evidence: "e", advice: "a" };
const D3_FAIL = { id: "D3", state: "fail", evidence: "别的 fail", advice: "a" };

const reportOf = (...checks) => ({ state: checks.some((c) => c.state === "fail") ? "fail" : "warn", checks, summary: "" });

test("0014① 默认（无 opts）：D1 stale 仍 fail → 阻断（doctor 工具的用途不变，不全局降级）", () => {
  const gate = preflightAllows(reportOf(STALE_D1, D5_WARN));
  assert.equal(gate.ok, false, "默认必须仍拦（doctor 只读报告用）");
  assert.deepEqual(gate.blockers, ["D1"]);
});

test("0014① allowStaleBuild：D1 stale 降为 warn 放行；D5 warn 照旧只提示", () => {
  const gate = preflightAllows(reportOf(STALE_D1, D5_WARN), { allowStaleBuild: true });
  assert.equal(gate.ok, true, "刚 build 完还没 restart 是正常中间态——计划里有 build 就放行");
  assert.deepEqual(gate.blockers, []);
  assert.ok(gate.warns.includes("D1") && gate.warns.includes("D5"), "降为 warn 而不是抹掉");
});

test("0014① 其它 fail 仍阻断：D1 stale 放行 ≠ 全放（D3 fail 在场 → 仍拦）", () => {
  const gate = preflightAllows(reportOf(STALE_D1, D3_FAIL), { allowStaleBuild: true });
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.blockers, ["D3"]);
});

test("0014① 形态判据：非「产物比进程新」形状的 D1 fail，allowStaleBuild 也不放过", () => {
  const weirdD1 = { id: "D1", state: "fail", evidence: "bare：其它未知形态", advice: "a" };
  const gate = preflightAllows(reportOf(weirdD1), { allowStaleBuild: true });
  assert.equal(gate.ok, false, "形态判据：只放 stale-build 形状，不按 id 一刀切");
  assert.deepEqual(gate.blockers, ["D1"]);
});

test("D7：pnpm 支持 dry-run 且一致 → ok；不支持 → mtime 启发（lock 旧于 pkg → warn）", () => {
  const ok = runDoctor(baseWorld({}));
  assert.equal(checkOf(ok, "D7").state, "ok");
  const stale = runDoctor(baseWorld({
    pnpmFrozenCheck: () => ({ supported: false, consistent: undefined, output: "pnpm 不支持 --dry-run" }),
    fileMtime: (p) => (p.endsWith("package.json") ? NOW : p.endsWith("pnpm-lock.yaml") ? NOW - 9_000_000 : undefined),
  }));
  assert.equal(checkOf(stale, "D7").state, "warn");
  assert.match(checkOf(stale, "D7").evidence, /mtime 启发/);
});

test("modeOf：父进程含 dev-supervisor → supervised；否则 bare", () => {
  const supervised = modeOf(baseWorld({ parentCommandOf: () => "node scripts/dev-supervisor.mjs" }), 1);
  const bare = modeOf(baseWorld({ parentCommandOf: () => "zsh -c pnpm start" }), 1);
  assert.equal(supervised, "supervised");
  assert.equal(bare, "bare");
});

test("真机 world 冒烟：createDoctorWorld 在本仓可跑（不 assert 状态，只 assert 结构）", () => {
  const world = createDoctorWorld({ repoRoot: process.cwd() });
  const report = runDoctor(world);
  assert.equal(report.checks.length, 9, "D1–D9 九项（0088 加 D8 写面正向自检；0005 加 D9 最近一次重启终态）");
  for (const c of report.checks) {
    assert.ok(["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8", "D9"].includes(c.id), `未知检查 id ${c.id}`);
    assert.ok(["ok", "warn", "fail"].includes(c.state));
    assert.ok(c.evidence.length > 0, `${c.id} 缺证据`);
  }
});

// ─────────── Task 0018 · T1：D7 只有"明确锁不匹配"才 fail ───────────

test("0018 T1 分类：超时/缺失/未知 → undefined（D7 warn）；明确锁不匹配 → false（D7 fail）", async () => {
  const { classifyFrozenCheckFailure } = await import("../src/instance-doctor.ts");
  for (const message of [
    "spawnSync pnpm ETIMEDOUT",
    "spawnSync pnpm ENOENT",
    "Error: spawn pnpm EACCES",
    "pnpm exited with an unknown error",
  ]) {
    assert.equal(classifyFrozenCheckFailure(message), undefined, `不应判成锁不一致：${message}`);
  }
  for (const message of [
    "ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with \"frozen-lockfile\" because pnpm-lock.yaml is not up to date",
    "Cannot install with \"frozen-lockfile\" as pnpm-lock.yaml is not consistent with package.json",
  ]) {
    assert.equal(classifyFrozenCheckFailure(message), false, `应判成锁不一致：${message}`);
  }
});

test("0018 T1 D7：无法判定 → warn（不是 fail，不拦 preflight）", () => {
  const report = runDoctor(baseWorld({
    pnpmFrozenCheck: () => ({ supported: true, consistent: undefined, output: "spawnSync pnpm ETIMEDOUT" }),
  }));
  const d7 = checkOf(report, "D7");
  assert.equal(d7.state, "warn", "无法判定锁状态时只能是 warn");
  assert.match(d7.evidence, /ETIMEDOUT/, "要保留原文");
});
