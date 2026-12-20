// 宿主侧沙箱违规采集（Task 0007 · P0-A；0007 追加：健康诊断 + raw 查询）：
//
// seatbelt 拒绝一个操作时，内核会往 unified log 写一条
// `Sandbox: <process>(<pid>) deny(<op>) <path>` ——但**沙箱内的进程跑 `log` 命令会被拒**
//（"Cannot run while sandboxed"，实测 0006 · §P0-2），Agent 侧看不见自己的拒绝日志。
//
// 解法（srt 同款，`reference/sandbox-runtime/src/sandbox/macos-sandbox-utils.ts:974-1090`）：
// **宿主侧**（非沙箱进程）跑 `log stream` 监听，逐条过滤噪声后回调。
//
// 使用方式（**只在显式开启时启动**，默认关闭——避免每次启动都拉一个长驻日志进程）：
//   1. `POST /api/sandbox/diagnostics {action:"start"}`（owner-only HTTP 端点触发）；
//   2. `scripts/sandbox-diag.mjs`（HTTP 客户端：start → 跑命令 → stop → 分组打印）。
//
// **不做**：不加任何允许项（放宽由架构按收集结果逐条决定）、不引入"测试豁免开关"。
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { log } from "../logging.ts";

export type SandboxViolation = {
  /** 内核日志原文（compact 格式单行） */
  line: string;
  /** 进程名（从日志行解析；解析失败 = 原始行） */
  process: string;
  /** 采集时间 */
  at: string;
};

/** 采集器自身健康（0007 追加：失败要能被看见，不能只 warn 在 server 日志里）。 */
export type StreamDiagnostics = {
  /** log stream 子进程是否存在 */
  streamStarted: boolean;
  /** 子进程 PID（start 成功后有值） */
  pid: number | undefined;
  /** 启动/运行失败的 stderr 摘要 */
  stderr: string[];
  /** 退出码（子进程退出后） */
  exitCode: number | undefined;
  /** 退出原因 */
  exitReason: string | undefined;
};

export type ViolationGroups = {
  machLookup: string[];
  fileRead: string[];
  fileWrite: string[];
  other: string[];
};

export function groupViolations(lines: string[]): ViolationGroups {
  const groups: ViolationGroups = { machLookup: [], fileRead: [], fileWrite: [], other: [] };
  for (const line of lines) {
    if (line.includes("mach-lookup")) groups.machLookup.push(line);
    else if (line.includes("file-read")) groups.fileRead.push(line);
    else if (line.includes("file-write")) groups.fileWrite.push(line);
    else groups.other.push(line);
  }
  return groups;
}

/** 噪声过滤（srt 同款：macos-sandbox-utils.ts:1030-1036 的三类系统服务探测）。 */
const NOISE_PATTERNS = [
  "mDNSResponder",
  "mach-lookup com.apple.diagnosticd",
  "mach-lookup com.apple.analyticsd",
];

/**
 * 谓词：抓内核 sandbox 拒绝事件。
 * 0007 追加：先跑 `raw` 查日志实际形状，再收窄谓词（不在没看到数据前猜）。
 */
export const STREAM_PREDICATE =
  '(process == "sandboxd" OR eventMessage CONTAINS "Sandbox:")';

let monitor: ChildProcess | undefined;
let violationsFile: string | undefined;

/** 采集器自身健康（0007 追加）：暴露给 stop 响应，失败要能被调用方看见。 */
const streamDiag: StreamDiagnostics = {
  streamStarted: false,
  pid: undefined,
  stderr: [],
  exitCode: undefined,
  exitReason: undefined,
};

export function getStreamDiagnostics(): StreamDiagnostics {
  return {
    ...streamDiag,
    streamStarted: monitor !== undefined,
    pid: monitor?.pid,
  };
}

export function isViolationsActive(): boolean {
  return monitor !== undefined;
}

/** 启动采集（宿主侧 server 进程；Agent 的 bash 在沙箱内跑不了 `log` 命令）。失败记入诊断。 */
export function startViolationsCollector(lifeosHome: string): void {
  if (monitor !== undefined) return;
  violationsFile = join(lifeosHome, "state", "sandbox-violations.jsonl");
  streamDiag.stderr = [];

  const child = spawn("log", [
    "stream",
    "--predicate", STREAM_PREDICATE,
    "--style", "compact",
  ], { stdio: ["ignore", "pipe", "pipe"] });

  child.on("error", (err) => {
    log.warn("sandbox", "violations", "log stream 启动失败", {
      details: { message: err.message },
    });
    streamDiag.stderr.push(`spawn error: ${err.message}`);
    monitor = undefined;
  });

  child.stderr?.on("data", (data: Buffer) => {
    const msg = data.toString().trim();
    if (msg !== "") streamDiag.stderr.push(msg);
    if (msg.includes("Cannot run while sandboxed")) {
      log.warn("sandbox", "violations", "log stream 被沙箱拒（宿主侧才能采集）");
    }
  });

  child.stdout?.on("data", (data: Buffer) => {
    for (const raw of data.toString().split("\n")) {
      const line = raw.trim();
      if (line === "") continue;
      if (NOISE_PATTERNS.some((pattern) => line.includes(pattern))) continue;
      const match = line.match(/Sandbox:\s+(.+)$/);
      const process = match?.[1]?.split("(")[0]?.trim() ?? line;
      const violation: SandboxViolation = { line: match?.[1] ?? line, process, at: new Date().toISOString() };
      if (violationsFile !== undefined) appendViolation(violationsFile, violation);
    }
  });

  child.on("exit", (code) => {
    if (monitor === child) {
      monitor = undefined;
      streamDiag.exitCode = code ?? undefined;
      streamDiag.exitReason = `log stream 退出（code=${code}）`;
      log.warn("sandbox", "violations", `log stream 退出（code=${code}）`, {});
    }
  });

  monitor = child;
  streamDiag.streamStarted = true;
}

/** 停止采集。 */
export function stopViolationsCollector(): void {
  if (monitor !== undefined) {
    monitor.kill("SIGTERM");
    monitor = undefined;
  }
}

/** 追加一条违规到 jsonl（目录创建 + 追加写入；失败静默——采集器不能影响主流程）。 */
function appendViolation(path: string, violation: SandboxViolation): void {
  const line = JSON.stringify(violation) + "\n";
  mkdir(dirname(path), { recursive: true, mode: 0o700 })
    .then(() => appendFile(path, line, { encoding: "utf8" }))
    .catch(() => { /* 静默——采集器不能影响主流程 */ });
}

/** 读取已采集的违规（诊断脚本用；返回最近 limit 条）。 */
export function readViolations(lifeosHome: string, limit = 200): SandboxViolation[] {
  try {
    const path = join(lifeosHome, "state", "sandbox-violations.jsonl");
    const text = readFileSync(path, "utf8");
    return text.trim().split("\n").filter(Boolean).slice(-limit)
      .map((line) => JSON.parse(line) as SandboxViolation);
  } catch {
    return [];
  }
}

/** 0007 追加：宿主侧 `log show` 回溯查询（Agent 不需要终端权限——server 进程执行）。 */
export function rawLogQuery(lifeosHome: string, lookbackSeconds = 120, maxLines = 50): { lines: string[]; error?: string } {
  void lifeosHome; // lifeosHome 未用于 log 命令（unified log 是系统级的），保留参数以备未来 per-home 过滤
  const predicate = '(process == "sandboxd" OR eventMessage CONTAINS "Sandbox:")';
  try {
    const output = execSync(
      `log show --last ${lookbackSeconds}s --style compact --predicate '${predicate}'`,
      { encoding: "utf8", timeout: 30_000 },
    );
    const lines = output.split("\n").filter((line) => {
      const trimmed = line.trim();
      if (trimmed === "") return false;
      if (trimmed.startsWith("Timestamp") || trimmed.startsWith("Filtering")) return false; // log show 头部
      if (NOISE_PATTERNS.some((p) => trimmed.includes(p))) return false;
      return true;
    }).slice(-maxLines);
    return { lines };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { lines: [], error: message };
  }
}
