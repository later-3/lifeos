// P4 supervised 轮：真起 supervisor（隔离家目录 + 隔离端口 + user 形态=生产守卫形态），
// 走 票据 → SIGHUP → supervisor drain+wait+重启子进程 的真链，然后做四要素核验。
// 说明：会话沙箱内 ps 不可用（0006/0007 同源发现），模式判定/父进程读取走不通 executeRestart，
// 所以这一轮直接驱动被验对象（SIGHUP 链本身），四要素里的"同一 supervisor"用 kill -0（signal 权限可用）。
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync, mkdtempSync, readFileSync, existsSync, openSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = process.cwd();
const port = 43140;
const tmpB = mkdtempSync(join(tmpdir(), "0009-sup-XXXX"));
const stateDir = join(tmpB, "state");
mkdirSyncWrap(stateDir);
function mkdirSyncWrap(d) { try { execFileSync("mkdir", ["-p", d]); } catch { /* exists */ } }

const jsonl = (entry) => appendFileSync(join(stateDir, "instance-restarts.jsonl"),
  JSON.stringify({ ts: Date.now(), task: "0009", mode: "supervised-p4", ...entry }) + "\n");

// 1) 起 supervisor（剥掉 PI_* → user 形态；LIFEOS_HOME=隔离）
const env = {};
for (const [k, v] of Object.entries(process.env)) {
  if (!k.startsWith("PI_")) env[k] = v;
}
env.LIFEOS_HOME = tmpB;
const supLog = join(tmpB, "supervisor.log");
const supLogFd = openSync(supLog, "a");
const sup = spawn(process.execPath, [join(repo, "scripts", "dev-supervisor.mjs"), `--port=${port}`], {
  cwd: repo, env, stdio: ["ignore", supLogFd, supLogFd],
});
console.log("supervisor pid:", sup.pid);
await new Promise((r) => setTimeout(r, 5000));

// 2) 等后端子进程起来
const pidOnPort = (p) => {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${p}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
    const pid = Number.parseInt(out.trim().split("\n")[0] ?? "", 10);
    return Number.isInteger(pid) ? pid : undefined;
  } catch { return undefined; }
};
let oldPid;
const bootDeadline = Date.now() + 30_000;
while (Date.now() < bootDeadline) {
  oldPid = pidOnPort(port);
  if (oldPid !== undefined) break;
  await new Promise((r) => setTimeout(r, 1000));
}
if (oldPid === undefined) {
  console.log("FAIL: 后端子进程 30s 未起");
  try { execFileSync("cat", [supLog]); } catch {}
  process.exit(1);
}
const runtime = async () => {
  try { const r = await fetch(`http://127.0.0.1:${port}/api/runtime`, { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
};
const up = await runtime();
console.log(`old child pid=${oldPid} runtime=${up}`);
if (!up) process.exit(1);
jsonl({ step: "boot", detail: { supervisorPid: sup.pid, childPid: oldPid, port } });

// 3) 写票据 → SIGHUP
const requestedAt = Date.now();
writeFileSync(join(stateDir, "instance-restart-request.json"), JSON.stringify({ supervisorPid: sup.pid, childPid: oldPid, requestedAt }) + "\n");
jsonl({ step: "ticket", detail: { supervisorPid: sup.pid, childPid: oldPid } });

try { process.kill(sup.pid, "SIGHUP"); } catch (e) { console.log("SIGHUP 失败:", String(e)); process.exit(1); }
jsonl({ step: "sighup", detail: { supervisorPid: sup.pid } });

// 4) 四要素轮询：同一 supervisor（kill -0）+ 新子 pid + 端口 200 + D1 近似（新子刚起）
const supervisorAlive = () => { try { process.kill(sup.pid, 0); return true; } catch { return false; } };
const deadline = Date.now() + 120_000;
let newPid;
let ok = false;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 1500));
  const cur = pidOnPort(port);
  if (cur !== undefined && cur !== oldPid && (await runtime())) {
    newPid = cur;
    ok = supervisorAlive();
    break;
  }
}
const durationMs = Date.now() - requestedAt;
if (ok) {
  jsonl({ step: "verify", state: "ok", detail: { supervisorPid: sup.pid, oldChildPid: oldPid, newChildPid: newPid, durationMs } });
  const latest = { mode: "supervised-p4", state: "ok", startedAt: requestedAt, finishedAt: Date.now(), supervisorPid: sup.pid, oldPid, newPid, durationMs };
  writeFileSync(join(stateDir, "instance-restart-latest.json"), JSON.stringify(latest, null, 2) + "\n");
  console.log(`SUPERVISED-OK supervisor=${sup.pid} old=${oldPid} new=${newPid} durationMs=${durationMs}`);
  console.log(`TMPB=${tmpB}`);
} else {
  const reason = `120s 内未达成四要素（新子=${newPid ?? "未出现"}；supervisor 活=${supervisorAlive()}）`;
  jsonl({ step: "verify", state: "failed", detail: reason });
  writeFileSync(join(stateDir, "instance-restart-latest.json"), JSON.stringify({ mode: "supervised-p4", state: "failed", reason, startedAt: requestedAt, finishedAt: Date.now() }, null, 2) + "\n");
  console.log("SUPERVISED-FAIL", reason);
  try { console.log(readFileSync(supLog, "utf8").trim().split("\n").slice(-15).join("\n")); } catch {}
  process.exit(1);
}
