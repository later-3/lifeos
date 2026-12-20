// 日志系统测试（P1·1.5，T5）：字段齐全、debug 静默、凭据剥离、批量上报、滚动。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "./server-harness.mjs";
import { initLogs, logsDir, log, appendFrontendRows, flushLogs } from "../src/logging.ts";
// 与 src/logging.ts 的 localDate 同口径：日志按**本地**日期分文件；测试若用 UTC 日期，
// 北京时间 0–8 点两者不一致，会每天在这个时段假红（2026-10-25 实测）。
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

async function freshLogsHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-logs-"));

  process.env.LIFEOS_HOME = home;
  await initLogs();
  return { home, server: undefined };
}

test("T5a 字段齐全：info/error/warn 写入 backend-<date>.jsonl，debug 默认静默", async () => {
  const { home } = await freshLogsHome();
  await log.info("agent-host", "runTurn", "受理回合", { sessionId: "s1", turnId: "t1", projectId: "p1" });
  await log.error("agent-host", "runTurn", "回合失败", { sessionId: "s1", turnId: "t1", details: { message: "boom" } });
  const file = join(home, "logs", `backend-${localDay()}.jsonl`);
  const rows = (await readFile(file, "utf8")).trim().split("\n").map((tag) => JSON.parse(tag));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].level, "info");
  assert.equal(rows[0].module, "agent-host");
  assert.equal(rows[0].turnId, "t1");
  assert.equal(rows[1].level, "error");

  await log.debug("agent-host", "runTurn", "debug 不该写文件", {});
  await log.info("agent-host", "runTurn", "info 应该写文件", {});
  const after = (await readFile(file, "utf8")).trim().split("\n").length;
  assert.equal(after, 3, "debug 静默，不写文件");

  await rm(join(home, "logs"), { recursive: true });
});

test("T5b 凭据剥离：apiKey/token/password 不应写入日志行", async () => {
  const { home } = await freshLogsHome();
  await log.error("agent-host", "runTurn", "带凭据的行", { details: { apiKey: "AT", password: "AT", token: "tmp" } });
  const file = join(home, "logs", `backend-${localDay()}.jsonl`);
  const row = JSON.parse((await readFile(file, "utf8")).trim().split("\n").pop());
  assert.equal(Object.keys(row.details ?? {}).filter((key) => /api|token|password/i.test(key)).length, 0);
  await rm(join(home, "logs"), { recursive: true });
});

test("T5c POST /api/logs：批量上报进 frontend-<date>.jsonl；>50 条或非数组 → 400", async () => {
  const { server, base, home } = await start();
  try {
    const response = await fetch(`${base}/api/logs`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        events: [{ level: "info", module: "run", msg: "from browser" }],
      }),
    });
    assert.equal(response.status, 200);
    const file = join(home, "logs", `frontend-${localDay()}.jsonl`);
    const row = JSON.parse((await readFile(file, "utf8")).trim().split("\n").pop());
    assert.equal(row.module, "run");

    // 超量
    const many = { events: Array.from({ length: 51 }, () => ({ level: "info", module: "run", msg: "x" })) };
    const bad = await fetch(`${base}/api/logs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(many) });
    assert.equal(bad.status, 400);
  } finally { server.close(); }
});

test("T5d 滚动：14 天前的日志文件被启动清理；8 天前不被清理", async () => {
  const { home, server } = await start();
  try {
    server.close();
    await mkdir(join(home, "logs"), { recursive: true });   // 先建目录再放文件，防回写竞态
    // 手动造一个 8 天前的合法文件 + 一个 20 天前的过期文件
    const staleAt = localDay(new Date(Date.now() - 20 * 24 * 60 * 60 * 1000));
    const recentAt = localDay(new Date(Date.now() - 8 * 24 * 60 * 60 * 1000));
    await writeFile(join(home, "logs", `backend-${staleAt}.jsonl`), "{}\n");
    await writeFile(join(home, "logs", `backend-${recentAt}.jsonl`), "{}\n");
    await initLogs();
    const names = (await import("node:fs/promises")).readdir(join(home, "logs"));
    const list = await names;
    assert.ok(!list.includes(`backend-${staleAt}.jsonl`), "20 天前的应该被清掉");
    assert.ok(list.includes(`backend-${recentAt}.jsonl`), "8 天前的应该保留");
  } catch (error) { throw error; }
});

/*
 * T5e（issue #2，2026-12-10）：一次写失败**不允许**毒化后续写。
 *
 * 修复前 `appendLine` 把 rejected 的 promise 留在链上，`previous.then(fn)` 在 rejected 上
 * 直接跳过 `fn` → 之后每一条 `log.*` 都静默不写，直到进程重启（cause 早就消失了也没用）。
 *
 * 造失败的方式：把今天这份 jsonl 换成**同名目录** → `appendFile` 报 EISDIR。
 * 不用 ENOSPC/EACCES，是因为那个要 root 或平台相关；EISDIR 在任意 tmpdir 都能稳定复现
 * （architect 2026-11-23 手工验修复用的也是这个手法）。
 *
 * 这条断言必须「修复前红、修复后绿」：
 *   - 修复后：恢复目录后第二条真的落盘 → rows.length === 1；
 *   - 修复前：第二条被跳过（`fn` 不执行）→ 文件根本不存在 → readFile 抛 ENOENT。
 */
test("T5e 一次写失败不毒化后续：报一次 stderr，恢复后下一条必须真的落盘", async () => {
  const { home } = await freshLogsHome();
  const file = join(home, "logs", `backend-${localDay()}.jsonl`);
  await mkdir(file, { recursive: true });          // 同名目录 → appendFile 报 EISDIR

  const reported = [];
  const originalError = console.error;
  console.error = (...args) => { reported.push(args.map((arg) => String(arg)).join(" ")); };
  try {
    await log.info("agent-host", "runTurn", "第一条：注定失败的写", {});
  } finally { console.error = originalError; }
  assert.equal(reported.length, 1, "失败必须被报出来一次（否则用户不知道日志已经坏了）");
  assert.match(reported[0], /写失败/);

  await rm(file, { recursive: true });             // cause 消失（磁盘/权限恢复正常）
  await log.info("agent-host", "runTurn", "第二条：失败之后的写", {});
  await flushLogs();

  const rows = (await readFile(file, "utf8")).trim().split("\n").map((tag) => JSON.parse(tag));
  assert.equal(rows.length, 1, "失败那一条不进文件，但后续条目必须能写（链没被毒化）");
  assert.equal(rows[0].msg, "第二条：失败之后的写");
  await rm(join(home, "logs"), { recursive: true });
});

// ---------- Task 0004：懒创建（appendLine 直写）也必须补 AGENTS.md ----------
//
// 缺陷（home-check 红 5 条的根因）：`appendLine` 只 mkdir 不写说明文件——
// 「没走 initLogs 就先写日志」的路径（tool-guard / protocol-flow 等首条日志先于 main 启动）
// 会留下无说明的 `logs/`，违反协议 §5.2。修法：mkdir 后补写（wx + 进程内每目录只试一次 + 静默）。
// 活性：删掉 appendLine 里的补写块 → 本用例必红（AGENTS.md 不存在）。

test("0004 appendLine 懒创建：不 initLogs 也留下 AGENTS.md（协议 §5.2）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-logging-"));
  process.env.LIFEOS_HOME = home;
  try {
    await log.info("backend", "0004", "第一条日志（未 initLogs）");
    await flushLogs();
    const note = await readFile(join(logsDir(), "AGENTS.md"), "utf8");
    assert.match(note, /运行日志/, "说明文件必须在懒创建路径也落盘（wx，进程内每目录一次）");
    // 幂等：再写一条不报错（wx + 每目录只试一次）
    await log.info("backend", "0004", "第二条");
    await flushLogs();
    assert.equal((await readFile(join(logsDir(), "AGENTS.md"), "utf8")).slice(0, 8), note.slice(0, 8));
  } finally { await rm(home, { recursive: true, force: true }); }
});
