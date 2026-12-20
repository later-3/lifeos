#!/usr/bin/env node
// instance-restart-runner（Task 0009）：restart 编排的**脱离进程**半段。
//
// 为什么存在：restart 工具在旧实例进程内执行——bare 模式的 kill 步骤杀的是宿主自己，
// 进程内编排会随之死亡；supervised 模式 verify 要在 supervisor 重启后仍有人写结果。
// runner 由工具以 detached（setsid/nohup、stdin=/dev/null）spawn，独立写
// `state/instance-restarts.jsonl` 与 `state/instance-restart-latest.json`。
//
// 两种模式（02-design §三）：
//   --mode bare-restart       等 running 清零 → kill 安全闸 → SIGTERM/5s/SIGKILL → detached start → verify → 写盘
//   --mode verify-supervised  轮询四要素（同一 supervisor + 新子 pid + 端口 + D1 ok）→ 写盘；超时 = failed（H3）
//
// 判定逻辑在 instance-restart-runner-core.mjs（纯函数 + 测试）。
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync, statSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { killGate, verifySupervised, verifyBare, failedLatest } from "./instance-restart-runner-core.mjs";

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};
const num = (v) => (v === undefined ? undefined : Number(v));

const mode = flag("mode") ?? "bare-restart";
const root = flag("root");
const port = num(flag("port")) ?? 43120;
// fail-closed（P4 事故）：不传 --home 就拒跑——默认回退真家目录会让 runner 在用户数据上起实例
// （2026-12-20 实测：编排漏传 --home，runner 退到真家目录且 record 吞错，万幸安全闸前就死了）。
const home = flag("home");
if (root === undefined || home === undefined) {
  console.error("缺少 --root 或 --home（runner 拒绝默认到真家目录——fail-closed，Task 0009 P4）");
  process.exit(2);
}
const oldPid = num(flag("old-pid"));
const expectBootId = flag("expect-boot-id");
const supervisorPid = num(flag("supervisor-pid"));
const childPidBefore = num(flag("child-pid"));
const startedAt = num(flag("started-at")) ?? Date.now();
const startDelayMs = num(flag("start-delay-ms")) ?? 0;

const stateDir = join(home, "state");
try { mkdirSync(stateDir, { recursive: true }); } catch { /* 已存在 */ }
const jsonlPath = join(stateDir, "instance-restarts.jsonl");
const latestPath = join(stateDir, "instance-restart-latest.json");
// 自身日志：stdio 是 ignore（detached），写坏了要能从文件里看到原因（P4 教训：静默死无观测）。
const runnerLog = join(stateDir, "instance-restart-runner.log");
const runnerLogFd = openSync(runnerLog, "a");

const record = (entry) => {
  const line = JSON.stringify({ ts: Date.now(), task: "0009", mode, ...entry });
  try { appendFileSync(jsonlPath, line + "\n"); } catch (e) { appendFileSync(runnerLogFd, `jsonl 写失败: ${String(e)}\n`); }
};
const writeLatest = (data) => {
  try { writeFileSync(latestPath, JSON.stringify(data, null, 2) + "\n"); } catch (e) { appendFileSync(runnerLogFd, `latest 写失败: ${String(e)}\n`); }
};
process.on("uncaughtException", (e) => {
  try { appendFileSync(runnerLogFd, `uncaughtException: ${e.stack ?? e}\n`); } catch { /* 尽力 */ }
  writeLatest(failedLatest({ mode, reason: `runner 崩溃：${String(e).slice(0, 200)}`, startedAt }));
  process.exit(5);
});
process.on("unhandledRejection", (e) => {
  try { appendFileSync(runnerLogFd, `unhandledRejection: ${String(e)}\n`); } catch { /* 尽力 */ }
});

const fetchRuntime = async (p = port) => {
  try {
    const res = await fetch(`http://127.0.0.1:${p}/api/runtime`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const pidOnPort = (p) => {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
    const pid = Number.parseInt(out.trim().split("\n")[0] ?? "", 10);
    return Number.isInteger(pid) ? pid : undefined;
  } catch { return undefined; }
};
const cwdOf = (pid) => {
  try {
    const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8" });
    const line = out.split("\n").find((l) => l.startsWith("n/"));
    return line === undefined ? undefined : line.slice(1);
  } catch { return undefined; }
};
const commandOf = (pid) => {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim() || undefined;
  } catch { return undefined; }
};
const processStartOf = (pid) => {
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim();
    const parsed = Date.parse(out);
    return Number.isNaN(parsed) ? undefined : parsed;
  } catch { return undefined; }
};
/** D1：新实例起后，进程启动必须不早于最新产物（bare）/ 跑的是当前 src（两种都查端口与进程存在）。 */
const d1Ok = (pid, spawnedAfterMs) => {
  // 进程启动时刻：ps 读不到时（沙箱内受限二进制，P4 发现）退回 runner 自己的 spawn 时刻——
  // 对 runner 亲手 spawn 的子进程两者等价。
  const start = processStartOf(pid) ?? spawnedAfterMs;
  if (start === undefined) return false;
  for (const rel of ["dist/server.mjs", "frontend/dist/index.html"]) {
    try {
      if (Math.round(statSync(join(root, rel)).mtimeMs) > start) return false;
    } catch { /* 产物缺失不算错版（supervised 无产物） */ }
  }
  return true;
};

record({ step: "runner-start", root, port, oldPid, supervisorPid });

if (mode === "bare-restart") {
  // —— 1. 等旧实例 running 清零（drain 由工具已置；≤120s，超时记录 interruptedTurns 继续——用户已授权重启）——
  const waitDeadline = Date.now() + 120_000;
  let interruptedTurns = 0;
  while (Date.now() < waitDeadline) {
    const runtime = await fetchRuntime();
    if (runtime === undefined) break;   // 旧实例已不可达（可能已被停/崩）→ 继续走 kill 流程
    const running = Array.isArray(runtime.running) ? runtime.running.length : 0;
    if (running === 0) break;
    interruptedTurns = Math.max(interruptedTurns, running);
    await sleep(1000);
  }
  if (interruptedTurns > 0) record({ step: "drain-wait", detail: `等到的 running 峰值 ${interruptedTurns}（已清零或超时）` });

  // —— 2. kill 安全闸 + 停旧 ——
  if (oldPid !== undefined) {
    // 杀前取证：bootId 从旧实例 /api/runtime 亲口取（HTTP 自证；ps 在沙箱内可能不可用——P4 发现）。
    let actualBootId;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/runtime`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) actualBootId = (await res.json()).bootId;
    } catch { /* 不可达：actual undefined */ }
    const gate = killGate({ cwd: cwdOf(oldPid), command: commandOf(oldPid), repoRoot: root, bootId: { expected: expectBootId, actual: actualBootId } });
    if (!gate.allow) {
      record({ step: "kill", state: "refused", detail: gate.reason });
      writeLatest(failedLatest({ mode, reason: gate.reason, startedAt, extra: { oldPid } }));
      process.exit(3);
    }
    record({ step: "kill", detail: `安全闸通过（${gate.reason}）；SIGTERM` });
    try { process.kill(oldPid, "SIGTERM"); } catch { /* 已退出 */ }
    const termDeadline = Date.now() + 5000;
    while (Date.now() < termDeadline) {
      const alive = commandOf(oldPid) !== undefined;
      if (!alive) break;
      await sleep(300);
    }
    if (commandOf(oldPid) !== undefined) {
      record({ step: "kill", detail: "SIGTERM 5s 未退 → SIGKILL" });
      try { process.kill(oldPid, "SIGKILL"); } catch { /* 已退出 */ }
    }
    // 端口释放等待 ≤10s
    const freeDeadline = Date.now() + 10_000;
    while (Date.now() < freeDeadline) {
      if (pidOnPort(port) === undefined) break;
      await sleep(300);
    }
    record({ step: "stopped", detail: `旧实例 ${oldPid} 已停，端口${pidOnPort(port) === undefined ? "已" : "未"}释放` });
  } else {
    record({ step: "stopped", detail: "没有旧 pid（实例原本没在跑），直接起" });
  }

  // —— 3. detached 起新实例 ——
  if (startDelayMs > 0) await sleep(startDelayMs);
  const spawnedAt = Date.now();
  const child = spawn(process.execPath, [join(root, "dist", "server.mjs"), `--port=${port}`], {
    cwd: root, detached: true, stdio: ["ignore", runnerLogFd, runnerLogFd],
    env: { ...process.env, LIFEOS_HOME: home },
  });
  child.unref();
  record({ step: "start", detail: `新实例 pid=${child.pid}（detached）` });

  // —— 4. verify（≤30s）——
  const verifyDeadline = Date.now() + 30_000;
  let portOk = false;
  while (Date.now() < verifyDeadline) {
    const runtime = await fetchRuntime();
    if (runtime !== undefined) { portOk = true; break; }
    await sleep(1000);
  }
  const newPid = pidOnPort(port) ?? child.pid;
  const d1 = portOk ? d1Ok(newPid, spawnedAt) : false;
  const verdict = verifyBare({ oldPid, newPid, portOk, d1Ok: d1 });
  if (verdict.ok) {
    record({ step: "verify", state: "ok", detail: `新实例 ${newPid} 在 ${port} 上运行，D1 ok` });
    writeLatest({ mode, state: "ok", startedAt, finishedAt: Date.now(), oldPid: oldPid ?? null, newPid, interruptedTurns, durationMs: Date.now() - startedAt });
  } else {
    record({ step: "verify", state: "failed", detail: verdict.reasons.join("; ") });
    writeLatest(failedLatest({ mode, reason: verdict.reasons.join("; "), startedAt, extra: { oldPid, newPid } }));
    process.exit(4);
  }
  process.exit(0);
}

if (mode === "verify-supervised") {
  // —— 四要素轮询（≤120s）：同一 supervisor + 新子 pid + 端口 + D1 ok；超时 = failed（H3）——
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await sleep(1000);
    const newChild = pidOnPort(port);
    if (newChild === undefined) continue;
    const supervisorAlive = supervisorPid !== undefined && commandOf(supervisorPid)?.includes("dev-supervisor") === true;
    const runtime = await fetchRuntime();
    const portOk = runtime !== undefined;
    const d1 = portOk && d1Ok(newChild);
    const verdict = verifySupervised({
      supervisorPidBefore: supervisorPid, supervisorPidAfter: supervisorAlive ? supervisorPid : undefined,
      childPidBefore, childPidAfter: newChild, portOk, d1Ok: d1,
    });
    if (verdict.ok) {
      record({ step: "verify", state: "ok", detail: `supervisor ${supervisorPid} 的新子 ${newChild} 在 ${port} 运行，D1 ok` });
      writeLatest({ mode, state: "ok", startedAt, finishedAt: Date.now(), supervisorPid, oldPid: childPidBefore ?? null, newPid: newChild, durationMs: Date.now() - startedAt });
      process.exit(0);
    }
  }
  const reason = `120s 内未达成四要素（supervisor=${supervisorPid} 旧子=${childPidBefore}）；supervisor 可能放弃了重启或子进程未起`;
  record({ step: "verify", state: "failed", detail: reason });
  writeLatest(failedLatest({ mode, reason, startedAt, extra: { supervisorPid, oldPid: childPidBefore ?? null } }));
  process.exit(4);
}

console.error(`未知 mode：${mode}`);
process.exit(2);
