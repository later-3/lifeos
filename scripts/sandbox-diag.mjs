#!/usr/bin/env node
// 沙箱拒绝取证脚本（Task 0007）：**HTTP 客户端**——发 loopback 请求给 server 端点，不需要宿主终端。
//
// 1. POST /api/sandbox/diagnostics {action:"start"} → server 启动 log stream 采集
// 2. 跑指定命令（默认：node frontend/test/user-tree.mjs——Chromium 必然 SIGSEGV）
// 3. POST {action:"stop"} → server 停止采集并返回去重分组
//
// **server 未启动时的报错**：fetch ECONNREFUSED → 提示先启动 server（pnpm dev 或等效）。
// **Agent 沙箱内跑**：只发 loopback HTTP（已放行），log stream 在 server 进程里跑（未沙箱）。

import { execSync } from "node:child_process";

const base = process.env.LIFEOS_API_BASE ?? "http://127.0.0.1:3000";
const command = process.argv[2] ?? "node frontend/test/user-tree.mjs";

const post = async (action) => {
  const response = await fetch(`${base}/api/sandbox/diagnostics`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action }),
  });
  return { status: response.status, body: await response.json().catch(() => undefined) };
};

// ── start ──
console.log(`[diag] start → ${base}/api/sandbox/diagnostics`);
const startResult = await post("start").catch((e) => ({ status: 0, body: { error: e.message } }));
if (startResult.status === 0) {
  console.error(`[diag] server 未启动（${startResult.body?.error ?? "ECONNREFUSED"}）——先启动 server（pnpm dev）。`);
  process.exit(3);
}
if (startResult.status !== 200) {
  console.error(`[diag] start 失败：${startResult.status} ${JSON.stringify(startResult.body)}`);
  process.exit(3);
}
console.log("[diag] 采集已启动\n");

// ── 跑被测命令 ──
console.log(`[diag] 跑: ${command}\n`);
let exitCode = 0;
try {
  execSync(command, { cwd: process.cwd(), stdio: "inherit", timeout: 120_000 });
} catch (e) {
  exitCode = e.status ?? 1;
}

// ── stop（返回分组） ──
const stop = await post("stop").catch((e) => ({ status: 0, body: { error: e.message } }));
if (stop.status === 200 && stop.body?.groups) {
  const { groups, window } = stop.body;
  console.log(`\n[diag] 采集结束：窗口 ${window?.from ?? "?"} → ${window?.to ?? "?"}，${window?.count ?? 0} 条\n`);
  for (const [kind, lines] of Object.entries(groups)) {
    console.log(`── ${kind} (${lines.length} 条) ──`);
    for (const line of [...new Set(lines)].slice(0, 10)) console.log(`  ${line}`);
    if (lines.length > 10) console.log(`  … 另有 ${lines.length - 10} 条同类`);
  }
  if (Object.values(groups).every((g) => g.length === 0)) {
    console.log("[diag] 零违规——seatbelt 可能没有拦截任何操作。\n");
  }
} else {
  console.log(`[diag] stop 响应异常：${stop.status} ${JSON.stringify(stop.body)}`);
}
console.log(`\n[diag] 被测命令 exit code: ${exitCode}`);
process.exit(exitCode);
