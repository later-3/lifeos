// C3（feature f-qaw5zxw33ft5）`scripts/home-audit.mjs` 的 tmp 按日期老化契约。
//
// 用 `--home <fixture>` 跑真 CLI，锁六件事（`--json` 契约 + 人读输出）：
// ① `tmp/<purpose>/<YYYYMMDD>/` 日期布局：按日期子目录老化（old → stale、new → 不 stale），
//    体积来自同一趟 du（`tmpChildren[].bytes`、`tmp[].bytes`、`breakdown.tmpBytes` 互相对得上）；
// ② 既有 --json 字段仍在（tmp / needsDecision.staleTmp / counts.staleTmp / breakdown.tmpBytes / …），只加不改；
// ③ `needsDecision.staleTmp` 列的是**老化单元**（`tests/<YYYYMMDD>`），不把整个 tests 再列一次（不重复计字节）；
// ④ 非日期布局（`tmp/archive/` 下没有 YYYYMMDD 子目录）沿用旧判据：purpose 自身 mtime 超 30 天 → stale；
// ⑤ 非法日历日期段（20260230）不算日期子项（与 reclaim parseDateSegment 同口径）；
// ⑥ 人读输出能看见 `tmp/tests/` 的日期子项与超期标记。
//
// 活性（真的跑过，记录在 log.md）：把日期子目录扫描改回旧行为（`if (true) continue`，不看日期子项）→ HA-1/2/3 全红。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const SCRIPT = join(process.cwd(), "scripts", "home-audit.mjs");
const DAY_MS = 86_400_000;
const fixtures = [];

after(async () => {
  for (const dir of fixtures) await rm(dir, { recursive: true, force: true });
});

/** 临时家目录 fixture；realpath 一次：避免 `/var` → `/private/var` 让 du 索引键与 join 的路径对不上。 */
async function makeHome(prefix) {
  const root = await mkdtemp(join(tmpdir(), `lifeos-home-audit-${prefix}-`));
  fixtures.push(root);
  return realpath(root);
}

async function put(path, bytes = 16) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Buffer.alloc(bytes, 1));
}

/** 把整棵树（目录与文件）的 mtime 设成 `days` 天前（HOME 用真实时钟；home-audit 也读 Date.now()）。 */
async function ageTree(root, days) {
  const when = new Date(Date.now() - days * DAY_MS);
  const walk = async (path) => {
    const info = await lstat(path);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      for (const entry of await readdir(path)) await walk(join(path, entry));
    }
    await utimes(path, when, when);
  };
  await walk(root);
}

const cli = (args) => {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { code: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
};

test("HA-1 --json：tmp/tests/<YYYYMMDD> 按日期子目录老化（old stale / new 不 stale），体积正确，既有字段兼容", async () => {
  const home = await makeHome("dated");
  const oldBytes = 2 * 1024 * 1024;
  const newBytes = 4 * 1024;
  await put(join(home, "tmp", "tests", "20260101", "run-old", "payload.bin"), oldBytes);
  await put(join(home, "tmp", "tests", "20261224", "run-new", "payload.bin"), newBytes);
  await ageTree(join(home, "tmp", "tests", "20260101"), 45);
  // tests 目录自身 mtime 保持「现在」：旧实现拿它判 stale（整棵 tests 不算超龄）——这就是 ① 的活性锚点
  await utimes(join(home, "tmp", "tests"), new Date(), new Date());

  const r = cli(["--json", "--home", home]);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);

  // 既有 --json 字段还在（兼容契约：只加不改）
  for (const key of ["home", "generatedAt", "totalBytes", "breakdown", "counts", "reclaimable", "needsDecision", "reference", "tmp", "runtime", "biggestWorktrees"]) {
    assert.ok(key in report, `既有 --json 字段缺失：${key}`);
  }
  for (const key of ["depsRealBytes", "worktreeSourceBytes", "homeDocsBytes", "sessionsBytes", "evidenceBytes", "referenceBytes", "tmpBytes", "runtimeBytes", "gitBytes", "unaccountedBytes"]) {
    assert.ok(key in report.breakdown, `breakdown 既有字段缺失：${key}`);
  }
  assert.ok(typeof report.counts.staleTmp === "number");

  const testsRow = report.tmp.find((t) => t.name === "tests");
  assert.ok(testsRow, "tmp[] 里要有 tests 行");
  assert.equal(testsRow.path, "tmp/tests", "tmp[].path 相对 home（既有形状）");
  assert.equal(testsRow.dated, true);
  assert.equal(testsRow.stale, true, "有超龄日期子项 → tests 行 stale=true（任一子项 stale）");

  // tmpChildren：每个日期子目录一个老化单元
  const children = report.tmpChildren.filter((c) => c.purpose === "tests");
  assert.deepEqual(children.map((c) => c.name).sort(), ["tests/20260101", "tests/20261224"]);
  const oldChild = children.find((c) => c.stamp === "20260101");
  const newChild = children.find((c) => c.stamp === "20261224");
  assert.equal(oldChild.path, "tmp/tests/20260101");
  assert.equal(oldChild.stale, true, "45 天前的日期子项 → stale");
  assert.equal(newChild.stale, false, "刚创建的日期子项 → 不 stale");
  assert.ok(oldChild.bytes >= oldBytes, `字节至少覆盖 2MiB 文件（du -k 口径）：${oldChild.bytes}`);
  assert.ok(newChild.bytes < oldBytes / 10, `新目录只有 4KiB 文件（du -k 口径）：${newChild.bytes}`);
  assert.ok(testsRow.bytes >= oldChild.bytes + newChild.bytes, "tests 体积覆盖两个日期子项");
  assert.equal(report.breakdown.tmpBytes, report.tmp.reduce((s, t) => s + t.bytes, 0), "tmpBytes = tmp[] 合计");

  // staleTmp 是老化单元（tests/20260101），不是整个 tests
  assert.deepEqual(report.needsDecision.staleTmp.map((t) => t.name), ["tests/20260101"]);
  assert.equal(report.needsDecision.staleTmp[0].bytes, oldChild.bytes);
  assert.equal(report.counts.staleTmp, 1);
});

test("HA-2 非日期布局沿用旧判据；非法日历日期段不算日期子项", async () => {
  const home = await makeHome("legacy");
  await put(join(home, "tmp", "archive", "notes.txt"), 16);
  await ageTree(join(home, "tmp", "archive"), 40);
  await put(join(home, "tmp", "ocr", "20260230", "x.txt"), 16);
  await put(join(home, "tmp", "ocr", "20260101", "y.txt"), 16);
  await ageTree(join(home, "tmp", "ocr"), 40);

  const r = cli(["--json", "--home", home]);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);

  const archive = report.tmp.find((t) => t.name === "archive");
  assert.equal(archive.dated, false);
  assert.equal(archive.stale, true, "非日期布局：purpose 自身 mtime 40 天前 → stale（旧判据保留）");

  const ocr = report.tmp.find((t) => t.name === "ocr");
  assert.equal(ocr.dated, true, "有合法日期子项 → 日期布局");
  const ocrChildren = report.tmpChildren.filter((c) => c.purpose === "ocr");
  assert.deepEqual(ocrChildren.map((c) => c.name), ["ocr/20260101"], "20260230 不是合法日历日，不进日期子项");
  assert.equal(ocrChildren[0].stale, true);
  assert.equal(ocr.stale, true);

  assert.deepEqual(report.needsDecision.staleTmp.map((t) => t.name).sort(), ["archive", "ocr/20260101"]);
  assert.equal(report.counts.staleTmp, 2);
});

test("HA-3 人读输出：能看出 tmp/tests/ 的日期子项与超期标记（不带 --json）", async () => {
  const home = await makeHome("human");
  await put(join(home, "tmp", "tests", "20260101", "run-old", "a.bin"), 64 * 1024);
  await put(join(home, "tmp", "tests", "20261224", "run-new", "b.bin"), 1024);
  await ageTree(join(home, "tmp", "tests", "20260101"), 45);
  await utimes(join(home, "tmp", "tests"), new Date(), new Date());

  const r = cli(["--home", home]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /tmp\/ 日期子项/);
  // 只取「tmp/ 日期子项」行（`  <字节>  tests/<YYYYMMDD>  <超 30 天|未超龄>`）：wrapper 下
  // TMPDIR=<home>/tmp/tests/<当天日期>/run-*，夹具 home 路径里也含 `tests/20261224`，裸 includes
  // 会先匹配到首行「家目录：…」（C6 HA-3 实测）。
  const dateChildRow = (stamp) => new RegExp(`^\\s+\\S+\\s+tests/${stamp}\\s+(超 30 天|未超龄)$`);
  const lines = r.stdout.split("\n");
  const oldLine = lines.find((line) => dateChildRow("20260101").test(line));
  const newLine = lines.find((line) => dateChildRow("20261224").test(line));
  assert.ok(oldLine !== undefined, "人读输出要列出 tests/20260101");
  assert.ok(newLine !== undefined, "人读输出要列出 tests/20261224");
  assert.match(oldLine, /超 30 天/);
  assert.doesNotMatch(oldLine, /未超龄/);
  assert.match(newLine, /未超龄/);
  assert.doesNotMatch(newLine, /超 30 天/);
  assert.match(r.stdout, /tmp\/ 超过 30 天的目录\s+1/);
});
