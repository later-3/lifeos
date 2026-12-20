// Task 0009 P2 的 UT：SIGHUP 通道纯函数（H1/H2）+ runner 判定核心（kill 闸 / verify / H3）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { decideRestart, sighupAccept, sighupGate, SIGHUP_WAIT_DEADLINE_MS } from "../scripts/dev-supervisor-core.mjs";
import { killGate, verifySupervised, verifyBare, failedLatest } from "../scripts/instance-restart-runner-core.mjs";

const NOW = 1_800_000_000_000;
const TICKET = { supervisorPid: 45223, childPid: 7918, requestedAt: NOW - 5_000 };

// ---------- H2 SIGHUP 来源验证（票据） ----------

test("H2：有效票 → 接受（pid 匹配 + 新鲜）", () => {
  const v = sighupAccept({ ticket: TICKET, selfPid: 45223, childPid: 7918, now: NOW });
  assert.deepEqual(v, { accept: true, reason: "ok" });
});

test("H2：无票 / 票不是我的 / 子 pid 不匹配 / 过期票 → 全拒", () => {
  assert.equal(sighupAccept({ ticket: undefined, selfPid: 45223, childPid: 7918, now: NOW }).accept, false);
  assert.match(sighupAccept({ ticket: TICKET, selfPid: 999, childPid: 7918, now: NOW }).reason, /ticket-not-mine/);
  assert.match(sighupAccept({ ticket: TICKET, selfPid: 45223, childPid: 1111, now: NOW }).reason, /ticket-child-mismatch/);
  assert.equal(sighupAccept({ ticket: TICKET, selfPid: 45223, childPid: 7918, now: NOW + SIGHUP_WAIT_DEADLINE_MS + 1 }).accept, false);
});

test("H2 活性：票据核验被摘掉（直接 accept）→ 无票 SIGHUP 会触发重启（构造对照）", () => {
  // 这条是"删闸变红"的镜像：正常实现下无票拒绝；若有人把 accept 改成恒真，
  // 下面的断言在真实 sighupAccept 上必然通过——把它钉在这里防止"优化掉"票据。
  const v = sighupAccept({ ticket: undefined, selfPid: 45223, childPid: 7918, now: NOW });
  assert.equal(v.accept, false);
  assert.equal(v.reason, "no-ticket");
});

// ---------- H1 幂等防抖 ----------

test("H1：未置位 → arm；已置位 → refresh（不排队第二次）；超 deadline → expired", () => {
  assert.deepEqual(sighupGate({ pending: false, armedAt: undefined, now: NOW }), { action: "arm" });
  assert.deepEqual(sighupGate({ pending: true, armedAt: NOW - 1_000, now: NOW }), { action: "refresh" });
  assert.deepEqual(sighupGate({ pending: true, armedAt: NOW - SIGHUP_WAIT_DEADLINE_MS - 1, now: NOW }), { action: "expired" });
});

test("H1 活性：decideRestart 仍要求 running=0 才 restart（防打断回合，2026-10-25 对应物）", () => {
  assert.equal(decideRestart({ changed: true, running: 2 }), "wait");
  assert.equal(decideRestart({ changed: true, running: 0 }), "restart");
  assert.equal(decideRestart({ changed: false, running: 0 }), "none");
});

// ---------- kill 安全闸 ----------

test("kill 闸：cwd 匹配 + 本仓命令行 → 允许；cwd 不匹配 / 命令行陌生 → 拒", () => {
  const ok = killGate({ cwd: "/repo", command: "node --experimental-strip-types src/main.ts", repoRoot: "/repo" });
  assert.equal(ok.allow, true);
  const foreignCwd = killGate({ cwd: "/elsewhere", command: "node src/main.ts", repoRoot: "/repo" });
  assert.equal(foreignCwd.allow, false);
  assert.match(foreignCwd.reason, /refused_kill: cwd/);
  const foreignCmd = killGate({ cwd: "/repo", command: "node /tmp/evil.js", repoRoot: "/repo" });
  assert.equal(foreignCmd.allow, false);
  assert.match(foreignCmd.reason, /命令行不是本仓/);
});

test("kill 闸：三模式都认（src/main.ts 优先 / dist/server.mjs / dev-supervisor.mjs）", () => {
  for (const command of [
    "node --experimental-strip-types src/main.ts",
    "node dist/server.mjs",
    "node scripts/dev-supervisor.mjs --port=43120",
  ]) {
    assert.equal(killGate({ cwd: "/repo", command, repoRoot: "/repo" }).allow, true, command);
  }
});

test("kill 闸：cwd 读不到 → 拒（宁可少杀不可错杀）", () => {
  const v = killGate({ cwd: undefined, command: "node src/main.ts", repoRoot: "/repo" });
  assert.equal(v.allow, false);
});

// ---------- verify 四要素（防双活假成功） ----------

test("supervised verify：四要素齐 → ok；缺任一 → fail 且列原因", () => {
  const ok = verifySupervised({ supervisorPidBefore: 45223, supervisorPidAfter: 45223, childPidBefore: 7918, childPidAfter: 8000, portOk: true, d1Ok: true });
  assert.equal(ok.ok, true);
  const bad = verifySupervised({ supervisorPidBefore: 45223, supervisorPidAfter: 9999, childPidBefore: 7918, childPidAfter: 7918, portOk: false, d1Ok: false });
  assert.equal(bad.ok, false);
  assert.equal(bad.reasons.length, 4);
});

test("bare verify：新 pid 必须存在且 ≠ 旧 pid", () => {
  assert.equal(verifyBare({ oldPid: 100, newPid: 200, portOk: true, d1Ok: true }).ok, true);
  const same = verifyBare({ oldPid: 100, newPid: 100, portOk: true, d1Ok: true });
  assert.equal(same.ok, false);
  assert.match(same.reasons.join(";"), /旧进程没死/);
});

// ---------- H3 失败路径落盘 ----------

test("H3：failedLatest 必带 state=failed + reason + finishedAt", () => {
  const startedAt = Date.now() - 120_000;
  const latest = failedLatest({ mode: "verify-supervised", reason: "120s 超时", startedAt });
  assert.equal(latest.state, "failed");
  assert.match(latest.reason, /超时/);
  assert.ok(latest.finishedAt >= latest.startedAt);
});

test("kill 闸 v2：命令行读不到时 bootId 自证（expected==actual）→ 允许；不匹配 → 拒", () => {
  const ok = killGate({ cwd: "/repo", command: undefined, repoRoot: "/repo", bootId: { expected: "b-1", actual: "b-1" } });
  assert.equal(ok.allow, true);
  assert.match(ok.reason, /bootId 自证/);
  const mismatch = killGate({ cwd: "/repo", command: undefined, repoRoot: "/repo", bootId: { expected: "b-1", actual: "b-2" } });
  assert.equal(mismatch.allow, false);
  assert.match(mismatch.reason, /bootId 不匹配或缺失/);
  const noBoot = killGate({ cwd: "/repo", command: undefined, repoRoot: "/repo" });
  assert.equal(noBoot.allow, false);
  // 命令行可读但不是本仓，即便 bootId 匹配也不许过（argv 可伪造，但它不是本仓特征就是不过？——
  // 不：bootId 是旧实例亲口自证，比 argv 强。语义：命令行 OK → 过；否则 bootId OK → 过。）
  const cmdForeign = killGate({ cwd: "/repo", command: "node /tmp/x.js", repoRoot: "/repo", bootId: { expected: "b-1", actual: "b-1" } });
  assert.equal(cmdForeign.allow, true);
});
