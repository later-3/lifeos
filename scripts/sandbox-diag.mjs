#!/usr/bin/env node
// 沙箱拒绝取证脚本（Task 0007 · P0-A 的验收手段）：
//
// 1. 跑指定命令（默认：node frontend/test/user-tree.mjs——Chromium 必然 SIGSEGV）
// 2. 用 `log show --last 60s` 回溯查询该时间窗内的 seatbelt 拒绝事件
//    （比 `log stream` 可靠：stream 可能因启动时序漏掉早期事件）
// 3. 把拒绝按 mach-lookup / file-write / file-read / 其他分组打印
//
// **必须在宿主（非沙箱）进程跑**——沙箱内的 `log` 命令会被拒（"Cannot run while sandboxed"）。
//
// 用法：node scripts/sandbox-diag.mjs ["被测命令"]

import { execSync } from "node:child_process";

const command = process.argv[2] ?? "node frontend/test/user-tree.mjs";

// **必须在宿主（非沙箱）进程跑**——沙箱内的 `log` 命令会被拒（"Cannot run while sandboxed"）。
// Agent 的 bash 工具本身被 0068 沙箱包裹，所以 Agent 侧跑不了这个脚本（0006 实测）。
// 检测方法：try log show --last 0s——沙箱内会报错。
try {
  execSync("log show --last 0s", { encoding: "utf8", timeout: 5000, stdio: "pipe" });
} catch {
  console.error("[diag] ❌ 当前进程在沙箱内，log 命令不可用。");
  console.error("[diag] 请在宿主终端（非 Agent bash）跑本脚本。");
  process.exit(3);
}
const lookbackSeconds = process.argv[3] ?? "60";

// ── 记录开始时间（log show 用绝对时间窗口） ──
console.log(`[diag] 开始: ${new Date().toISOString()}\n`);
const startEpoch = Math.floor(Date.now() / 1000);

// ── 跑被测命令 ──
console.log(`[diag] 跑: ${command}\n`);
let exitCode = 0;
try {
  execSync(command, { cwd: process.cwd(), stdio: "inherit", timeout: 120_000 });
} catch (e) {
  exitCode = e.status ?? 1;
}

console.log(`\n[diag] 被测命令结束 (exit=${exitCode})，查 ${lookbackSeconds}s 内的 seatbelt 拒绝…\n`);

// ── 用 log show 回溯查询 seatbelt 拒绝 ──
const predicate = '(process == "sandboxd" OR sender == "Sandbox" OR eventMessage CONTAINS "Sandbox:")';
let output = "";
try {
  output = execSync(
    `log show --last ${lookbackSeconds}s --style compact --predicate '${predicate}'`,
    { encoding: "utf8", timeout: 30_000, cwd: process.cwd() },
  );
} catch (e) {
  // log show 在沙箱内会失败，但宿主侧应该能跑
  output = e.stdout ?? "";
  if (!output && e.stderr) console.error(`[diag] log show 失败: ${e.stderr.slice(0, 200)}`);
}

// ── 分组 ──
const lines = output.split("\n").filter((line) => {
  const trimmed = line.trim();
  if (trimmed === "") return false;
  // 噪声过滤（srt 同款）
  if (trimmed.includes("mDNSResponder")) return false;
  if (trimmed.includes("mach-lookup com.apple.diagnosticd")) return false;
  if (trimmed.includes("mach-lookup com.apple.analyticsd")) return false;
  return true;
});

console.log(`[diag] seatbelt 相关日志 ${lines.length} 行\n`);

const groups = {};
for (const line of lines) {
  let kind = "other";
  if (line.includes("mach-lookup")) kind = "mach-lookup";
  else if (line.includes("file-write")) kind = "file-write";
  else if (line.includes("file-read")) kind = "file-read";
  else if (line.includes("file-ioctl")) kind = "file-ioctl";
  else if (line.includes("process-exec")) kind = "process-exec";
  else if (line.includes("deny(")) kind = "deny-other";
  groups[kind] = groups[kind] ?? [];
  groups[kind].push(line);
}

for (const [kind, kindLines] of Object.entries(groups)) {
  console.log(`── ${kind} (${kindLines.length} 条) ──`);
  for (const line of [...new Set(kindLines)].slice(0, 10)) console.log(`  ${line.trim()}`);
  if (kindLines.length > 10) console.log(`  … 另有 ${kindLines.length - 10} 条同类`);
  console.log("");
}

if (lines.length === 0) {
  console.log("[diag] 零拒绝——seatbelt 可能没有拦截任何操作，或 log show 谓词不匹配。\n");
}
console.log(`[diag] done (exit=${exitCode})`);
