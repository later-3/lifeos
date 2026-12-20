// Task 0007 · 宿主侧沙箱违规采集——噪声过滤 + 格式解析 + 默认关闭。
// 不起真 log stream（那是宿主进程的事）；这里只测**结构断言**（源码里该有的都在）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const source = readFileSync(
  new URL("../src/sandbox/violations.ts", import.meta.url),
  "utf8",
);

test("0007 噪声过滤：三类系统服务探测被排除（srt 同款）", () => {
  const noise = ["mDNSResponder", "com.apple.diagnosticd", "com.apple.analyticsd"];
  for (const pattern of noise) {
    assert.ok(source.includes(pattern), `噪声过滤清单必须有 "${pattern}"（srt 同款）`);
  }
});

test("0007 谓词覆盖：log stream 谓词抓 sandboxd 与 Sandbox: 消息", () => {
  assert.ok(source.includes('process == "sandboxd"'), "谓词要抓 sandboxd 进程");
  assert.ok(source.includes('eventMessage CONTAINS "Sandbox:"'), "谓词要抓 Sandbox: 消息");
});

test("0007 默认关闭：startViolationsCollector 只在显式调用时启动（无自动启动逻辑）", () => {
  // 防止有人在 server 启动流程里偷偷加上（"只在显式开启时启动"的任务约束）
  assert.ok(!source.includes("initLogs"), "violations.ts 不应引用 initLogs");
  assert.ok(!source.includes("onModuleInit"), "violations.ts 不应有自动启动钩子");
  assert.ok(source.includes("export function startViolationsCollector"), "启动函数必须导出（显式调用）");
});
