// restart 编排的 Node 真机 IO（Task 0009）：child_process / fetch / ps / lsof / 票据与 jsonl 落盘。
// 判定与顺序在 instance-lifecycle.ts（DI），这里只做系统调用。
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, writeFileSync, statSync, lstatSync, readdirSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { runDoctor, createDoctorWorld, type DoctorReport } from "./instance-doctor.ts";
import type { RestartIo } from "./instance-lifecycle.ts";
import { setDraining } from "./session-runtime.ts";
import { writePendingRestart } from "./instance-pending.ts";

function execReal(command: string, args: string[], cwd: string): { ok: boolean; output: string } {
  try {
    const out = execFileSync(command, args, { cwd, encoding: "utf8", timeout: 300_000, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, output: out };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string; message?: string };
    return { ok: false, output: [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").slice(-2000) };
  }
}

function lsofLines(args: string[]): string {
  try {
    return execFileSync("lsof", args, { encoding: "utf8" });
  } catch {
    return "";
  }
}

function pidOnPortReal(port: number): number | undefined {
  const out = lsofLines(["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  const pid = Number.parseInt(out.trim().split("\n")[0] ?? "", 10);
  return Number.isInteger(pid) ? pid : undefined;
}

function commandOfReal(pid: number): string | undefined {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function srcLatestMtimeReal(root: string): number | undefined {
  const dir = join(root, "src");
  if (!existsSync(dir)) return undefined;
  let latest: number | undefined;
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else {
        const t = Math.round(st.mtimeMs);
        if (latest === undefined || t > latest) latest = t;
      }
    }
  };
  walk(dir);
  return latest;
}

export function createNodeRestartIo(input: { port: number; repoRoot: string; home?: string }): RestartIo & { port: number } {
  const home = input.home ?? (process.env.LIFEOS_HOME ?? homedir() + "/.lifeos");
  const stateDir = join(home, "state");
  const recordJsonl = (entry: Record<string, unknown>): void => {
    try {
      appendFileSync(join(stateDir, "instance-restarts.jsonl"), JSON.stringify({ ts: Date.now(), task: "0009", ...entry }) + "\n");
    } catch { /* 日志失败不阻断编排 */ }
  };

  const io: RestartIo & { port: number } = {
    port: input.port,
    now: () => Date.now(),
    pidOnPort: pidOnPortReal,
    parentCommandOf: (pid: number): string | undefined => {
      try {
        const ppid = Number.parseInt(execFileSync("ps", ["-p", String(pid), "-o", "ppid="], { encoding: "utf8" }).trim(), 10);
        if (!Number.isInteger(ppid) || ppid <= 0) return undefined;
        return commandOfReal(ppid);
      } catch {
        return undefined;
      }
    },
    runtimeBootId: (port: number): string | undefined => {
      // 同步化：用 execFileSync 起 node -e？——不，直接异步 fetch 在 executeRestart 里 io 是同步调用点……
      // executeRestart 是 async，所以这里可以是 async。但 RestartIo 类型签名是同步 string|undefined。
      // 用 Atomics+Worker 太重；改用 execFileSync 拉 curl？curl 可能不在白名单。
      // 真机实现：spawnSync node 一次性 fetch。代价一次性 ~200ms，可接受。
      try {
        const script = "fetch('http://127.0.0.1:" + String(port) + "/api/runtime').then(r=>r.json()).then(j=>console.log(j.bootId)).catch(()=>process.exit(1))";
        const out = execFileSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 5000 });
        return out.trim() || undefined;
      } catch {
        return undefined;
      }
    },
    supervisorPidOf: (childPid: number): number | undefined => {
      try {
        const ppid = Number.parseInt(execFileSync("ps", ["-p", String(childPid), "-o", "ppid="], { encoding: "utf8" }).trim(), 10);
        return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
      } catch {
        return undefined;
      }
    },
    runDoctor: (): DoctorReport => runDoctor(createDoctorWorld({ port: input.port, repoRoot: input.repoRoot })),
    exec: async (command, args, cwd) => execReal(command, args, cwd),
    spawnWarmup: ({ mode, tempPort }) => {
      const scriptArgs = mode === "supervised"
        ? ["--experimental-strip-types", join(input.repoRoot, "src", "main.ts"), `--port=${tempPort}`]
        : [join(input.repoRoot, "dist", "server.mjs"), `--port=${tempPort}`];
      const child = spawn(process.execPath, scriptArgs, {
        cwd: input.repoRoot,
        env: { ...process.env, LIFEOS_WARMUP: "1", LIFEOS_SCHEDULE_RUNNER: "off", LIFEOS_HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let tail = "";
      child.stdout?.on("data", (d: Buffer) => { tail = (tail + d.toString()).slice(-1200); });
      child.stderr?.on("data", (d: Buffer) => { tail = (tail + d.toString()).slice(-1200); });
      return {
        waitExit: () => new Promise<void>((resolve) => { child.once("exit", () => resolve()); }),
        stop: () => { try { child.kill("SIGKILL"); } catch { /* 已退出 */ } },
        tail: () => tail,
      };
    },
    waitForRuntime: async (port, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/runtime`, { signal: AbortSignal.timeout(1500) });
          if (res.ok) return true;
        } catch { /* 未起 */ }
        await new Promise<void>((resolve) => setTimeout(resolve, 800));
      }
      return false;
    },
    spawnRunner: (args: string[]) => {
      // --home 必传：runner 对缺 home 是 fail-closed（拒跑），编排必须显式给（P4 事故的另一半）。
      const withHome = args.includes("--home") ? args : [...args, "--home", home];
      const logFd = openSync(join(home, "state", "instance-restart-runner.log"), "a");
      const child = spawn(process.execPath, withHome, {
        cwd: input.repoRoot, detached: true, stdio: ["ignore", logFd, logFd],
        env: { ...process.env, LIFEOS_HOME: home },
      });
      child.unref();
      return child.pid ?? -1;
    },
    writeTicket: (ticket) => {
      writeFileSync(join(stateDir, "instance-restart-request.json"), JSON.stringify(ticket) + "\n");
    },
    signalSupervisor: (supervisorPid) => {
      process.kill(supervisorPid, "SIGHUP");
    },
    setDraining: (value) => setDraining(value),
    nodeModulesSymlinked: () => {
      try {
        // lstatSync（不是 statSync）：软链本身才是判断对象，stat 会跟随软链返回 false（P4 实测踩坑）。
        return lstatSync(join(input.repoRoot, "node_modules")).isSymbolicLink();
      } catch {
        return false;
      }
    },
    recordJsonl,
    writePendingRestart: (pending) => writePendingRestart(home, pending),
  };
  return io;
}
