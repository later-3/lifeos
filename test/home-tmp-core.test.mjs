// 家内 tmp 路径约定（Task 0002）：<LIFEOS_HOME>/tmp/<purpose>/<YYYYMMDD>/…
// 与 src/reclaim.ts 的 tmp scope 判据同口径；家目录解析复用 src/home.ts 的 resolveHome。
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { homeTmpDir, localDateStamp, resolveHome } from "../scripts/home-tmp-core.mjs";
import { resolveHome as srcResolveHome } from "../src/home.ts";
import { parseDateSegment } from "../src/reclaim.ts";

test("localDateStamp：本地时区 YYYYMMDD，月日补零", () => {
  assert.equal(localDateStamp(new Date(2026, 0, 5, 0, 0, 0)), "20260105");
  assert.equal(localDateStamp(new Date(2026, 11, 24, 23, 59, 59)), "20261224");
  // 晚上 23:59 本地时间在 UTC 可能已是次日——日期段必须按本地日取
  const lateNight = new Date(2026, 11, 24, 23, 59, 59);
  assert.equal(localDateStamp(lateNight), "20261224");
});

test("localDateStamp 与 reclaim 的日期段判据同口径（合法日历日才进删除清单）", () => {
  for (const [year, month, day] of [[2026, 0, 5], [2026, 11, 31], [2024, 1, 29]]) {
    const stamp = localDateStamp(new Date(year, month, day, 12));
    assert.match(stamp, /^\d{8}$/);
    assert.ok(parseDateSegment(stamp) !== undefined, `${stamp} 应是合法 YYYYMMDD`);
  }
});

test("homeTmpDir：<home>/tmp/<purpose>/<YYYYMMDD>", () => {
  const now = new Date(2026, 11, 24, 8, 0, 0);
  assert.equal(homeTmpDir("tests", { home: "/h", now }), join("/h", "tmp", "tests", "20261224"));
  assert.equal(homeTmpDir("dev-supervisor", { home: "/h", now }), join("/h", "tmp", "dev-supervisor", "20261224"));
});

test("家目录解析与 src/home.ts 的 resolveHome 同一实现（LIFEOS_HOME 覆盖，否则 ~/.lifeos）", () => {
  const previous = process.env.LIFEOS_HOME;
  try {
    process.env.LIFEOS_HOME = "/fake/lifeos-home";
    assert.equal(resolveHome(), srcResolveHome());
    assert.equal(resolveHome(), "/fake/lifeos-home");
    assert.ok(homeTmpDir("p", { now: new Date(2026, 11, 24) }).startsWith(join("/fake/lifeos-home", "tmp", "p")));
    delete process.env.LIFEOS_HOME;
    assert.equal(resolveHome(), srcResolveHome());
    assert.equal(resolveHome(), join(homedir(), ".lifeos"));
  } finally {
    if (previous === undefined) delete process.env.LIFEOS_HOME;
    else process.env.LIFEOS_HOME = previous;
  }
});
