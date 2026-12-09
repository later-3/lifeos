// `pnpm vitals:report` 的纯判据（Task 0004 · P2）。
//
// 为什么值得测：报告是"真机数字能不能被读懂"的唯一出口。它错的时候不会报错——
// 只会安静地给出一个错的 p95（比如把秒当毫秒、把缺失当 0、把别人的日志算进来），
// 而人看着那张表去做优化决策。所以四件事各自要有一条断言：
// 分位数的定义、按天筛文件、只收 vitals 行、缺测不计 0。
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { filesOf, percentileOf, renderReport, summarize, vitalsRowsOf } from "../scripts/vitals-report.mjs";

test("P1 nearest-rank：p50/p95 只返回真实样本值，不插值", () => {
  assert.equal(percentileOf([120, 148], 50), 120);
  assert.equal(percentileOf([120, 148], 95), 148);
  assert.equal(percentileOf([4, 1, 3, 2], 50), 2);
  assert.equal(percentileOf([5], 95), 5);
  assert.equal(percentileOf([], 50), undefined, "空样本不给 0（0 会被读成'极快'）");
});

test("P2 filesOf：按文件名的本地日期筛最近 N 天（含今天），按日期升序", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-vitals-"));
  const logs = join(home, "logs");
  await mkdir(logs, { recursive: true });
  for (const name of ["frontend-2026-12-07.jsonl", "frontend-2026-12-08.jsonl", "frontend-2026-12-09.jsonl", "backend-2026-12-09.jsonl"]) {
    await writeFile(join(logs, name), "");
  }
  const now = new Date(2026, 11, 9, 12, 0, 0);   // 本地时间：日志按本地日期分文件
  assert.deepEqual((await filesOf(home, 1, now)).map((file) => file.date), ["2026-12-09"]);
  assert.deepEqual((await filesOf(home, 2, now)).map((file) => file.date), ["2026-12-08", "2026-12-09"]);
  assert.deepEqual((await filesOf(home, 9, now)).map((file) => file.date), ["2026-12-07", "2026-12-08", "2026-12-09"]);
});

test("P3 vitalsRowsOf：只收 module=vitals，坏行跳过（不补造）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-vitals-"));
  const logs = join(home, "logs");
  await mkdir(logs, { recursive: true });
  const file = join(logs, "frontend-2026-12-09.jsonl");
  await writeFile(file, [
    JSON.stringify({ module: "vitals", msg: "page-visit", details: { lcp: 1200, cls: 0.01 } }),
    "{ 坏行",
    JSON.stringify({ module: "run", msg: "不是 vitals" }),
    JSON.stringify({ module: "vitals", msg: "page-visit", details: { lcp: 900, cls: 0.2 } }),
  ].join("\n") + "\n");
  const rows = await vitalsRowsOf([file]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.details.lcp), [1200, 900]);
});

test("P4 summarize：n/p50/p95/max 逐指标算，缺测不按 0 计", () => {
  const rows = [
    { details: { lcp: 1000, cls: 0, inpApprox: 80 } },
    { details: { lcp: 3000, cls: 0.02 } },                     // 没有 inpApprox → 不参与 INP 的 n
    { details: { lcp: 2000, cls: 0.01, inpApprox: 160, ttfb: 250 } },
  ];
  const byKey = Object.fromEntries(summarize(rows).map((metric) => [metric.key, metric]));
  assert.deepEqual(byKey.lcp, { key: "lcp", label: "LCP", n: 3, p50: 2000, p95: 3000, max: 3000 });
  assert.equal(byKey.inpApprox.n, 2);
  assert.equal(byKey.inpApprox.p95, 160);
  assert.equal(byKey.ttfb.n, 1, "只有一条有 TTFB：n=1，不是 3");
  assert.equal(byKey.ttfb.p50, 250);
  assert.equal(byKey.fid.n, 0);
  assert.equal(byKey.fid.p50, undefined);
});

test("P5 renderReport：无数据时说'暂无'，有数据时表格含 n/p50/p95；多 host 时拆开", () => {
  const empty = renderReport({ days: 1, from: "2026-12-09", to: "2026-12-09", rows: [], byHost: new Map() });
  assert.match(empty, /暂无 vitals 数据/);

  const rows = [
    { details: { host: "phone.local", lcp: 2400, cls: 0.05, ttfb: 380 } },
    { details: { host: "desktop.local", lcp: 800, cls: 0.01, ttfb: 40 } },
  ];
  const byHost = new Map([["phone.local", 1], ["desktop.local", 1]]);
  const text = renderReport({ days: 1, from: "2026-12-09", to: "2026-12-09", rows, byHost });
  assert.match(text, /2 条 vitals 行/);
  assert.match(text, /指标\tn\tp50\tp95\tmax/);
  assert.match(text, /按 host/);
  assert.match(text, /phone\.local\t1 条\tLCP p50 2400/);
});
