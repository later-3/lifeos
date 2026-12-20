// Task 0007 · 宿主侧沙箱违规采集——噪声过滤 + 格式解析 + 默认关闭 + groupViolations 纯函数。
// 不起真 log stream（那是宿主进程的事）；这里测**结构断言** + **纯函数分组**。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { groupViolations } from "../src/sandbox/violations.ts";

const source = readFileSync(
  new URL("../src/sandbox/violations.ts", import.meta.url),
  "utf8",
);

// ---------- 结构断言（噪声过滤 / 谓词 / 默认关闭） ----------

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
  assert.ok(!source.includes("initLogs"), "violations.ts 不应引用 initLogs");
  assert.ok(!source.includes("onModuleInit"), "violations.ts 不应有自动启动钩子");
  assert.ok(source.includes("export function startViolationsCollector"), "启动函数必须导出（显式调用）");
});

// ---------- groupViolations 纯函数（architect 追加：喂真实样例 + 未知形状→other） ----------

test("groupViolations 喂真实 seatbelt 日志 → 四组正确归类", () => {
  // macOS seatbelt 实际日志形状（内核 deny 格式）
  const lines = [
    "chromium(12345) deny(1) mach-lookup com.apple.fontd",
    "chromium(12345) deny(1) mach-lookup com.apple.system.logger",
    "node(67890) deny(1) file-write-create /tmp/chrome-profile/prefs",
    "node(67890) deny(1) file-read-data /Users/x/.lifeos/config/models.json",
    "node(67890) deny(1) process-exec /usr/bin/sandbox-exec",
    "node(67890) deny(1) file-ioctl /dev/tty",
  ];
  const groups = groupViolations(lines);
  assert.equal(groups.machLookup.length, 2, "mach-lookup 2 条（fontd + system.logger）");
  assert.equal(groups.fileRead.length, 1, "file-read 1 条");
  assert.equal(groups.fileWrite.length, 1, "file-write 1 条");
  assert.equal(groups.other.length, 2, "process-exec + file-ioctl 落 other");
});

test("groupViolations 未知形状 → other（防日志格式变了静默丢）", () => {
  const groups = groupViolations(["完全不是 seatbelt 格式的行"]);
  assert.equal(groups.other.length, 1, "未知形状落 other（不静默丢）");
  assert.equal(groups.machLookup.length, 0);
  assert.equal(groups.fileRead.length, 0);
  assert.equal(groups.fileWrite.length, 0);
});

test("groupViolations 空数组 → 四组全空（不崩）", () => {
  const groups = groupViolations([]);
  assert.deepEqual(groups, { machLookup: [], fileRead: [], fileWrite: [], other: [] });
});
