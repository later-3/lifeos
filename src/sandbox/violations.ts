// 宿主侧沙箱违规采集（Task 0007 · P0-A）：
//
// seatbelt 拒绝一个操作时，内核会往 unified log 写一条
// `Sandbox: <process>(<pid>) deny(<op>) <path>` ——但**沙箱内的进程跑 `log` 命令会被拒**
//（"Cannot run while sandboxed"，实测 0006 · §P0-2），Agent 侧看不见自己的拒绝日志。
//
// 解法（srt 同款，`reference/sandbox-runtime/src/sandbox/macos-sandbox-utils.ts:974-1090`）：
// **宿主侧**（非沙箱进程）跑 `log stream` 监听，逐条过滤噪声后回调。
//
// 使用方式（**只在显式开启时启动**，默认关闭——避免每次启动都拉一个长驻日志进程）：
//   1. `scripts/sandbox-diag.mjs`（取证脚本：采集 → 跑命令 → 停止 → 分组打印）；
//   2. `LIFEOS_SANDBOX_DIAGNOSTICS=on` 环境变量（server 启动时采集，常驻诊断）。
//
// **不做**：不加任何允许项（放宽由架构按收集结果逐条决定）、不引入"测试豁免开关"。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, appendFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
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

/** 噪声过滤（srt 同款：macos-sandbox-utils.ts:1030-1036 的三类系统服务探测）。 */
const NOISE_PATTERNS = [
  "mDNSResponder",
  "mach-lookup com.apple.diagnosticd",
  "mach-lookup com.apple.analyticsd",
];

/** 谓词：抓内核 sandbox 拒绝事件（seatbelt deny）——不是我们的 profile 特有，是全部。 */
const STREAM_PREDICATE =
  '(process == "sandboxd" OR eventMessage CONTAINS "Sandbox:")';

let monitor: ChildProcess | undefined;
let violationsFile: string | undefined;

export function isViolationsActive(): boolean {
  return monitor !== undefined;
}

/** 启动采集（宿主侧；沙箱内跑不了 `log` 命令）。失败只 warn 一次，不影响主流程。 */
export function startViolationsCollector(lifeosHome: string): void {
  if (monitor !== undefined) return;
  violationsFile = join(lifeosHome, "state", "sandbox-violations.jsonl");

  const child = spawn("log", [
    "stream",
    "--predicate", STREAM_PREDICATE,
    "--style", "compact",
  ], { stdio: ["ignore", "pipe", "pipe"] });

  child.on("error", (err) => {
    log.warn("sandbox", "violations", "log stream 启动失败（宿主侧才能采集）", {
      details: { message: err.message },
    });
    monitor = undefined;
  });

  child.stderr?.on("data", (data: Buffer) => {
    const msg = data.toString().trim();
    if (msg.includes("Cannot run while sandboxed")) {
      log.warn("sandbox", "violations", "log stream 被沙箱拒（宿主侧才能采集）");
    }
  });

  child.stdout?.on("data", (data: Buffer) => {
    for (const raw of data.toString().split("\n")) {
      const line = raw.trim();
      if (line === "") continue;
      // 噪声过滤（srt 同款：macos-sandbox-utils.ts:1030-1036）
      if (NOISE_PATTERNS.some((pattern) => line.includes(pattern))) continue;
      // 归一化：取 "Sandbox: " 之后的部分（如果有的话）
      const match = line.match(/Sandbox:\s+(.+)$/);
      const process = match?.[1]?.split("(")[0]?.trim() ?? line;
      const violation: SandboxViolation = { line: match?.[1] ?? line, process, at: new Date().toISOString() };
      appendViolation(violationsFile!, violation);
    }
  });

  child.on("exit", (code) => {
    if (monitor === child) {
      monitor = undefined;
      log.warn("sandbox", "violations", `log stream 退出（code=${code}）`, {});
    }
  });

  monitor = child;
}

/** 停止采集。 */
export function stopViolationsCollector(): void {
  if (monitor !== undefined) {
    monitor.kill("SIGTERM");
    monitor = undefined;
  }
}

/** 分组（纯函数）：把原始日志行按操作类型归类，便于诊断脚本/端点消费。
 *  调用方（POST /api/sandbox/diagnostics stop/report）与测试共用同一实现。 */
export type ViolationGroups = { machLookup: string[]; fileRead: string[]; fileWrite: string[]; other: string[] };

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
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const text = readFileSync(path, "utf8");
    return text.trim().split("\n").filter(Boolean).slice(-limit)
      .map((line) => JSON.parse(line) as SandboxViolation);
  } catch {
    return [];
  }
}
