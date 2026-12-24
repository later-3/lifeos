// 一切归家 C1（feat f-qaw5zxw33ft5）：测试入口 wrapper（scripts/run-tests.mjs）的行为与接线。
//
// 从真实入口验（quality-norms §1）：spawn 真 wrapper 进程（cwd = 夹具仓，只含 test/sample.test.mjs），
// 断言 TMPDIR/TMP/TEMP 指到 `<LIFEOS_HOME>/tmp/tests/<YYYYMMDD>/run-*`、成功删 run 根、失败留现场、
// 启动清超龄日期目录（只看 mtime、只碰 tests/）、信号打断走同一收尾。
// RT-8：家目录本身是 git 仓时，子进程的 GIT_CEILING_DIRECTORIES=runDir 让临时家目录 `git -C`
// 不向上发现家仓（C5）；git init 后自身仓仍可用。
// 若把 wrapper 里的 TMPDIR 三行去掉 → RT-1 必红（活性见 Task 0001 log.md）；
// 若把 GIT_CEILING_DIRECTORIES 去掉 → RT-8 必红（活性见 Task 0007 log.md）。
// （C4）：原 RT-7（testsHomeOf 单元用例）随 helper 收敛删除——env 行为覆盖在 test/home-tmp-core.test.mjs，
// wrapper 接线（LIFEOS_HOME 生效）由 RT-1/RT-3 进程级覆盖。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DAY_MS, diffKnownFailures, gitCeilingDirectoriesOf, knownFailuresReportLines, loadKnownFailures,
  parseTapFailures, sweepOldTestDirs, TAP_SCAN_WINDOW,
} from "../scripts/run-tests-core.mjs";
import { localDateStamp } from "../scripts/home-tmp-core.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const WRAPPER = join(REPO, "scripts", "run-tests.mjs");

/** 夹具：一个最小仓（test/sample.test.mjs）+ 独立 LIFEOS_HOME。 */
function makeFixture(testSource) {
  const root = mkdtempSync(join(tmpdir(), "lifeos-run-tests-fixture-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "test", "sample.test.mjs"), testSource);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, repo, home };
}

function wrapperEnv(home, extra = {}) {
  return { ...process.env, LIFEOS_HOME: home, ...extra };
}

function runWrapper(fixture, extraEnv = {}) {
  return spawnSync(process.execPath, [WRAPPER], {
    cwd: fixture.repo,
    env: wrapperEnv(fixture.home, extraEnv),
    encoding: "utf8",
  });
}

const putFile = (path, text = "x") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};

/** 回拨 mtime（后序：先子后父——reclaim 的年龄判据取树里最迟 mtime）。 */
function backdateTree(root, when) {
  const walk = (path) => {
    const info = lstatSync(path);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      for (const name of readdirSync(path)) walk(join(path, name));
    }
    utimesSync(path, when, when);
  };
  walk(root);
}

test("RT-1 成功路径：TMPDIR/TMP/TEMP 拨到 <home>/tmp/tests/<YYYYMMDD>/run-*，跑完删 run 根", () => {
  const seen = "seen.json";
  const fixture = makeFixture(`
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("tmp 落在 wrapper 给的 run 根里", () => {
  assert.equal(process.env.TMP, process.env.TMPDIR);
  assert.equal(process.env.TEMP, process.env.TMPDIR);
  assert.equal(tmpdir(), process.env.TMPDIR);
  writeFileSync(join(process.cwd(), ${JSON.stringify(seen)}), JSON.stringify({
    TMPDIR: process.env.TMPDIR, tmpdir: tmpdir(),
  }));
  const probe = mkdtempSync(join(tmpdir(), "probe-"));
  writeFileSync(join(probe, "f.txt"), "ok");
  writeFileSync(join(process.cwd(), "probe.txt"), probe);
});
`);
  try {
    const result = runWrapper(fixture);
    assert.equal(result.status, 0, `wrapper 必须成功：${result.stdout}\n${result.stderr}`);
    const info = JSON.parse(readFileSync(join(fixture.repo, seen), "utf8"));
    const runDir = info.TMPDIR;
    assert.equal(info.tmpdir, runDir, "子进程的 os.tmpdir() 必须等于 TMPDIR");
    assert.ok(runDir.startsWith(join(fixture.home, "tmp", "tests")), `run 根必须在 <home>/tmp/tests 下：${runDir}`);
    assert.equal(basename(dirname(runDir)), localDateStamp(), "日期段 = 本地 YYYYMMDD");
    assert.ok(basename(runDir).startsWith("run-"), `run 根是 mkdtemp 的 run-*：${runDir}`);
    assert.equal(existsSync(runDir), false, "成功跑完必须删掉 run 根");
    assert.deepEqual(readdirSync(dirname(runDir)), [], "日期目录里不留本次 run 的残渣");
    const probe = readFileSync(join(fixture.repo, "probe.txt"), "utf8");
    assert.ok(probe.startsWith(runDir), "测试里的 mkdtemp 落在 run 根里");
    assert.equal(existsSync(probe), false, "probe 目录随 run 根一起被删");
    assert.match(result.stdout, /测试临时根：/, "打印测试临时根（可见）");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("RT-2 失败路径：保留 run 根现场并打印「失败现场：<runDir>」", () => {
  const fixture = makeFixture(`
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
test("故意失败", () => {
  writeFileSync(join(process.env.TMPDIR, "scene.txt"), "kept");
  writeFileSync(join(process.cwd(), "run-dir.txt"), process.env.TMPDIR);
  assert.equal(1, 2, "故意失败");
});
`);
  try {
    const result = runWrapper(fixture);
    assert.notEqual(result.status, 0, "失败测试必须让 wrapper 非 0 退出");
    const runDir = readFileSync(join(fixture.repo, "run-dir.txt"), "utf8").trim();
    assert.match(result.stdout, new RegExp(`失败现场：${runDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
      `stdout 必须打印失败现场路径：${result.stdout}\n${result.stderr}`);
    assert.equal(existsSync(runDir), true, "失败时 run 根必须保留");
    assert.equal(readFileSync(join(runDir, "scene.txt"), "utf8"), "kept", "现场文件还在");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("RT-3 启动兜底：清 tmp/tests 下超龄（mtime > 1 天）日期目录；新近的、别的 purpose 不碰", () => {
  const fixture = makeFixture(`
import { test } from "node:test";
import assert from "node:assert/strict";
test("ok", () => { assert.equal(1, 1); });
`);
  try {
    const testsRoot = join(fixture.home, "tmp", "tests");
    const oldDir = join(testsRoot, "20200101");
    putFile(join(oldDir, "run-old", "f.txt"), "old");
    backdateTree(oldDir, new Date(Date.now() - 2 * DAY_MS));

    const freshDir = join(testsRoot, localDateStamp());
    putFile(join(freshDir, "run-fresh", "f.txt"), "fresh");

    const otherPurpose = join(fixture.home, "tmp", "other", "20200101");
    putFile(join(otherPurpose, "run-x", "f.txt"), "other");
    backdateTree(otherPurpose, new Date(Date.now() - 5 * DAY_MS));

    const result = runWrapper(fixture);
    assert.equal(result.status, 0, `wrapper 必须成功：${result.stdout}\n${result.stderr}`);
    assert.equal(existsSync(oldDir), false, "超龄日期目录必须在启动时清掉");
    assert.match(result.stdout, /已清理超龄测试目录：/, "打印清掉的目录");
    assert.equal(existsSync(join(freshDir, "run-fresh", "f.txt")), true, "今天的日期目录不删（里面有活 run）");
    assert.equal(existsSync(join(otherPurpose, "run-x", "f.txt")), true, "只碰 tests/ 这个 purpose");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("RT-4 sweep 判据：ageDays > 1 才删；只看 mtime 不看目录名", () => {
  const root = mkdtempSync(join(tmpdir(), "lifeos-run-tests-sweep-"));
  try {
    const home = join(root, "home");
    const testsRoot = join(home, "tmp", "tests");
    const freshByNameOld = join(testsRoot, "old-by-name-but-fresh");
    putFile(join(freshByNameOld, "f.txt"));
    const boundary = join(testsRoot, "20200101");
    putFile(join(boundary, "f.txt"));
    const nowMs = Date.now();
    backdateTree(boundary, new Date(nowMs - DAY_MS + 60_000));         // 0.999 天（未超）→ 不删
    const stale = join(testsRoot, "today-by-name-but-stale");
    putFile(join(stale, "f.txt"));
    backdateTree(stale, new Date(nowMs - DAY_MS - 60_000));            // 1 天 1 分钟 → 删

    const result = sweepOldTestDirs(home, { nowMs, olderThanDays: 1 });
    assert.equal(existsSync(stale), false, "树里最迟 mtime 超 1 天 → 删（与目录名无关）");
    assert.equal(existsSync(boundary), true, "未超龄（0.999 天）不删");
    assert.equal(existsSync(freshByNameOld), true, "目录名像旧日期但 mtime 新 → 不删");
    assert.deepEqual(result.removed, [stale]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("RT-5 接线：package.json 的 test 脚本走 wrapper", () => {
  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  assert.equal(pkg.scripts.test, "node scripts/run-tests.mjs", "pnpm test 必须经 wrapper 拨 TMPDIR");
  assert.equal(existsSync(WRAPPER), true);
});

test("RT-6 信号收尾：SIGTERM / SIGINT 打断 → 保留现场并打印失败现场", async () => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    const fixture = makeFixture(`
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
test("hang", async () => {
  writeFileSync(join(process.cwd(), "pid.txt"), String(process.pid));
  await new Promise(() => {});
});
`);
    try {
      const child = spawn(process.execPath, [WRAPPER], {
        cwd: fixture.repo, env: wrapperEnv(fixture.home), stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      let runDir;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      const gotRoot = new Promise((resolve) => {
        child.stdout.on("data", (chunk) => {
          output += chunk;
          const match = /测试临时根：(.+)/.exec(output);
          if (match !== null && runDir === undefined) {
            runDir = match[1].trim();
            resolve(runDir);
          }
        });
      });
      child.stderr.on("data", (chunk) => { output += chunk; });
      const closed = new Promise((resolve) => child.on("close", (code, sig) => resolve({ code, sig })));
      await gotRoot;
      // 等夹具测试真的开始跑（落 pid）再发信号，否则杀到的是还没起步的 runner
      // （R2 · 0001：100×20ms = 2s 窗口在满载机器上余量太薄，放大一个量级；读前判存在防 ENOENT 假红）
      const pidFile = join(fixture.repo, "pid.txt");
      for (let i = 0; i < 1000 && !existsSync(pidFile); i += 1) await new Promise((r) => setTimeout(r, 20));
      assert.ok(existsSync(pidFile), "夹具 20s 内没落 pid.txt（测试没起步，超窗口而非测试缺陷）");
      const testPid = Number(readFileSync(pidFile, "utf8"));
      child.kill(signal);
      const { code } = await closed;
      assert.notEqual(code, 0, `${signal} 打断后退出码必须非 0`);
      assert.match(output, /失败现场：/, `${signal} 也必须走同一收尾并打印失败现场：${output}`);
      assert.equal(existsSync(runDir), true, `${signal} 打断后现场必须保留`);
      // 不留孤儿测试进程（子进程要跟着收尾）
      await new Promise((r) => setTimeout(r, 200));
      let alive = true;
      try { process.kill(testPid, 0); } catch { alive = false; }
      if (alive) { try { process.kill(testPid, "SIGKILL"); } catch { /* 已退 */ } }
      assert.equal(alive, false, `${signal} 打断后夹具测试进程不得残留（pid ${testPid}）`);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("RT-8 git 向上发现封顶：家目录是 git 仓时，临时家目录找不到家仓；git init 后自身仓可用", () => {
  const fixture = makeFixture(`
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const git = (args) => spawnSync("git", args, { encoding: "utf8" });

test("temp home 在 runDir 内：git 不向上发现家仓；init 后自身仓可用", () => {
  const tempHome = mkdtempSync(join(tmpdir(), "lifeos-test-"));
  const outside = git(["-C", tempHome, "rev-parse", "--show-toplevel"]);
  const init = git(["init", "--quiet", tempHome]);
  const own = git(["-C", tempHome, "rev-parse", "--show-toplevel"]);
  writeFileSync(join(process.cwd(), "git-probe.json"), JSON.stringify({
    tmp: process.env.TMPDIR,
    ceiling: process.env.GIT_CEILING_DIRECTORIES ?? null,
    tempHome,
    outsideStatus: outside.status,
    outsideStdout: outside.stdout.trim(),
    initStatus: init.status,
    ownStatus: own.status,
    ownTopReal: own.status === 0 ? realpathSync(own.stdout.trim()) : null,
    tempHomeReal: realpathSync(tempHome),
  }));
});
`);
  try {
    // 家目录本身是 git 仓——复现 ~/.lifeos 是仓的形态（C5 的根因）
    const init = spawnSync("git", ["init", "--quiet", fixture.home], { encoding: "utf8" });
    assert.equal(init.status, 0, `夹具 git init home 失败：${init.stderr}`);
    const sentinel = "/pre-existing-git-ceiling";
    const result = runWrapper(fixture, { GIT_CEILING_DIRECTORIES: sentinel });
    assert.equal(result.status, 0, `wrapper 必须成功：${result.stdout}\n${result.stderr}`);
    const probe = JSON.parse(readFileSync(join(fixture.repo, "git-probe.json"), "utf8"));
    assert.ok(probe.ceiling !== null, "子进程必须设 GIT_CEILING_DIRECTORIES");
    const ceilings = probe.ceiling.split(delimiter);
    assert.equal(ceilings[0], probe.tmp, "ceiling 第一项 = TMPDIR（run 根）");
    assert.ok(ceilings.includes(sentinel), `必须保留已有 GIT_CEILING_DIRECTORIES：${probe.ceiling}`);
    assert.ok(probe.tempHome.startsWith(probe.tmp), "临时家目录必须落在 run 根内");
    assert.notEqual(probe.outsideStatus, 0, "git -C <temp-home> rev-parse 必须失败（不得发现家仓）");
    assert.equal(probe.outsideStdout, "", "不得解析出任何仓库顶层目录");
    assert.equal(probe.initStatus, 0, "夹具 git init 失败");
    assert.equal(probe.ownStatus, 0, "git init 后 rev-parse 必须成功");
    assert.equal(probe.ownTopReal, probe.tempHomeReal, "顶层目录必须是临时家目录自己");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("RT-9 gitCeilingDirectoriesOf：runDir 打头、已有值保留、已含 runDir 不重复、空条目保留", () => {
  const d = delimiter;
  assert.equal(gitCeilingDirectoriesOf("/run/1", undefined), "/run/1");
  assert.equal(gitCeilingDirectoriesOf("/run/1", ""), "/run/1");
  assert.equal(gitCeilingDirectoriesOf("/run/1", `/a${d}/b`), `/run/1${d}/a${d}/b`);
  assert.equal(gitCeilingDirectoriesOf("/run/1", `/run/1${d}/a`), `/run/1${d}/a`);
  assert.equal(gitCeilingDirectoriesOf("/run/1", `/a${d}`), `/run/1${d}/a${d}`);
});

// ── 红名单（一切归家 C7 · P3）：TAP 解析 / 名单加载 / 集合对比 ─────────────

// fixture 取自 2026-12-25 实测 node 22 TAP 输出（套件嵌套失败 = 叶子 + suite 两行 not ok；
// 名字里 #/\ 被转义）。断言：叶子收进、suite（subtestsFailed）排除、转义还原。
const TAP_FIXTURE = `TAP version 13
# Subtest: 顶层直过
ok 1 - 顶层直过
  ---
  duration_ms: 0.3
  ...
# Subtest: 顶层直挂 \\#含井号 与\\\\反斜杠
not ok 2 - 顶层直挂 \\#含井号 与\\\\反斜杠
  ---
  duration_ms: 0.3
  type: 'test'
  failureType: 'testCodeFailure'
  ...
# Subtest: 套件层
    # Subtest: 内部挂
    not ok 1 - 内部挂
      ---
      duration_ms: 3.5
      type: 'test'
      failureType: 'testCodeFailure'
      ...
    1..1
not ok 3 - 套件层
  ---
  duration_ms: 2.8
  type: 'test'
  failureType: 'subtestsFailed'
  error: '1 subtest failed'
  ...
not ok 4 - 跳过不算 - 被标注的条目 # SKIP
1..4
# tests 4
# fail 3
`;

test("RT-10 parseTapFailures：叶子收进、suite（subtestsFailed）排除、转义还原、SKIP 不算失败", () => {
  const { failures, parsedOk } = parseTapFailures(TAP_FIXTURE);
  assert.equal(parsedOk, true, "TAP 头应在");
  assert.deepEqual(failures.sort(), [
    "内部挂",
    "顶层直挂 #含井号 与\\反斜杠", // JS 字面量 = 未转义原文（一个反斜杠）；与 unescapeTapName 还原结果一致
  ].sort(), "套件层不收（subtestsFailed）；叶子（含转义名还原）收进");
  assert.ok(failures.includes("套件层") === false, "suite 行必须排除（双计）");
  assert.ok(failures.includes("跳过不算 - 被标注的条目") === false, "# SKIP 不是失败");
});

test("RT-11 parseTapFailures：空/非 TAP 输入 parsedOk=false 但不抛；纯 ok 全绿为空集", () => {
  const empty = parseTapFailures("");
  assert.deepEqual(empty.failures, []);
  assert.equal(empty.parsedOk, false, "空文本不算有效 TAP");
  assert.equal(empty.truncated, 0, "没有 yaml 块就没有超窗");
  const allOk = parseTapFailures("TAP version 13\nok 1 - 好\n1..1\n");
  assert.deepEqual(allOk.failures, []);
  assert.equal(allOk.parsedOk, true);
  assert.equal(allOk.truncated, 0);
});

test("RT-11b parseTapFailures：yaml 块超扫描窗口 → truncated 计数（不再静默）；窗口内结束不计", () => {
  const pad = Array.from({ length: TAP_SCAN_WINDOW + 50 }, (_, i) => `  extra: ${i}`).join("\n");
  const { failures, truncated } = parseTapFailures(`TAP version 13\nnot ok 1 - 巨块\n  ---\n${pad}\n1..1\n`);
  assert.deepEqual(failures, ["巨块"], "窗口耗尽仍按普通失败收进（行为不变）");
  assert.equal(truncated, 1, "超窗必须计数，调用方据此告警");
  // `...` 恰好落在窗口最后一行（j - i = 200）→ 不算超窗
  const edge = Array.from({ length: TAP_SCAN_WINDOW - 2 }, (_, i) => `  k${i}: v`).join("\n");
  const edgeResult = parseTapFailures(`TAP version 13\nnot ok 1 - 边界\n  ---\n${edge}\n  ...\n1..1\n`);
  assert.equal(edgeResult.truncated, 0, "窗口内等到 `...` 不计超窗");
  assert.deepEqual(edgeResult.failures, ["边界"]);
});

test("RT-12 loadKnownFailures：三列 TSV、注释与空行跳过、两列/一列容错", () => {
  const { known, duplicates } = loadKnownFailures(
    "# 注释行\n\nA 用例\tsandbox\t嵌套沙箱拒绝\nB 用例\tassertion\n单名列\n",
  );
  assert.deepEqual(known.get("A 用例"), { category: "sandbox", reason: "嵌套沙箱拒绝" });
  assert.deepEqual(known.get("B 用例"), { category: "assertion", reason: "" });
  assert.deepEqual(known.get("单名列"), { category: "", reason: "" });
  assert.equal(known.size, 3);
  assert.deepEqual(duplicates, [], "无重名时 duplicates 为空");
});

test("RT-12b loadKnownFailures：重名检测（同名后者覆盖前者，重名只列一次）", () => {
  const { known, duplicates } = loadKnownFailures(
    "重名\tsandbox\t旧原因\n重名\tassertion\t新原因\n单次\tassertion\t只出现一次\n重名\tnetwork\t第三次\n",
  );
  assert.deepEqual(known.get("重名"), { category: "network", reason: "第三次" }, "生效的是最后一条");
  assert.deepEqual(duplicates, ["重名"], "重名按首次重复顺序只列一次");
  assert.equal(known.size, 2);
});

test("RT-13 diffKnownFailures：known/unknown/stale 三集（stale = 名单有本次没红，候选收窄）", () => {
  const { known } = loadKnownFailures("红一\tsandbox\t环境\n红二\tassertion\t待修\n");
  const diff = diffKnownFailures(["红一", "新红"], known);
  assert.deepEqual(diff.unknown, ["新红"], "名单外 = 新增红");
  assert.deepEqual(diff.known, ["红一"]);
  assert.deepEqual(diff.stale, ["红二"], "名单有但本次没失败的条目报出来（修复后收名单用）");
});

test("RT-18 knownFailuresReportLines：四类消息文案固定在这一处（新增红/stale/超窗/重名）", () => {
  const { known } = loadKnownFailures("旧红\tassertion\t名单内\n沙箱红\tsandbox\t终端为绿\n");
  const lines = knownFailuresReportLines({
    failures: ["旧红", "新红"], knownMap: known, truncated: 2, duplicates: ["沙箱红"],
  });
  assert.deepEqual(lines.map((l) => l.text), [
    "门禁红名单：新增红 1（名单外）：",
    "  ✖ 新红",
    "门禁红名单：名单中 1 条本轮未出现（可能是环境差异或已修复——收窄名单前对照名单「分类/原因」列人工核对）：",
    "  - 沙箱红",
    `门禁红名单：2 条 not ok 的 yaml 块超过扫描窗口 ${TAP_SCAN_WINDOW} 行仍未结束，suite 双计判定可能失真（请人工核对 tap.log）`,
    "门禁红名单：名单重名 1 条（同名后者覆盖前者，生效的是最后一条，请去重）：",
    "  ⚠ 沙箱红",
  ]);
  assert.deepEqual(lines.map((l) => l.stream), ["stderr", "stderr", "stdout", "stdout", "stderr", "stderr", "stderr"]);
  const onlyKnown = loadKnownFailures("旧红\tassertion\t名单内\n");
  const okLines = knownFailuresReportLines({ failures: ["旧红"], knownMap: onlyKnown.known });
  assert.deepEqual(okLines, [{ stream: "stdout", text: "门禁红名单：新增红 0（本次失败 1 条全在名单内）" }]);
});

// ── 红名单（C7 · P3）：wrapper 进程级（从真实入口验，同 quality-norms §1） ─────────

/** 带「故意失败」/可选第二条失败测试的夹具 + 可选名单内容，跑真 wrapper 返回结果。 */
function runFixtureWithFailures({ secondTest = false, roster = "" } = {}) {
  const fixture = makeFixture(`
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
test("故意失败", () => {
  writeFileSync(join(process.env.TMPDIR, "scene.txt"), "kept");
  assert.equal(1, 2, "故意失败");
});
${secondTest ? `test("意外的新红", () => { assert.equal(2, 3); });` : ""}
`);
  if (roster !== "") writeFileSync(join(fixture.repo, "test", "known-failures.txt"), roster);
  const result = runWrapper(fixture);
  return { fixture, result };
}

test("RT-14 失败 ⊆ 名单 → 新增红 0（本次失败全在名单内）", () => {
  const { fixture, result } = runFixtureWithFailures({ roster: "故意失败\tassertion\tfixture 用例\n" });
  try {
    assert.notEqual(result.status, 0, "失败测试仍必须让 wrapper 非 0 退出（对比不改退出码）");
    assert.match(result.stdout, /新增红 0/, `stdout 应报新增红 0：${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /全在名单内/, "名单内计数也要说清");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("RT-15 名单外失败 → 新增红 1（stderr 逐名列出）+ 名单 stale 条报出来（文案不假设修好了）", () => {
  const { fixture, result } = runFixtureWithFailures({
    secondTest: true,
    roster: "故意失败\tassertion\tfixture 用例\n已修复的名字\tassertion\t本次没红了\n",
  });
  try {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /新增红 1（名单外）/ , `stderr 应报新增红 1：${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /✖ 意外的新红/, "名单外的名字逐条列出");
    assert.match(result.stdout, /名单中 1 条本轮未出现/, "stale 报出来（R8 新文案：不假设「没红=修好了」）");
    assert.match(result.stdout, /可能是环境差异或已修复/, "文案如实：环境差异也是未出现的原因");
    assert.match(result.stdout, /- 已修复的名字/, "stale 逐名列出");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("RT-17 名单重名 → stderr 告警（不再静默覆盖）", () => {
  const { fixture, result } = runFixtureWithFailures({
    roster: "故意失败\tassertion\tfixture 用例\n故意失败\tassertion\t重复行\n",
  });
  try {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /名单重名 1 条/, `stderr 应报重名：${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /⚠ 故意失败/, "重名的名字逐条列出");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("RT-16 名单缺失 → 跳过对比并说明（不误报、不挡测试退出码）", () => {
  const { fixture, result } = runFixtureWithFailures({});
  try {
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /名单缺失（test\/known-failures.txt），跳过对比/, "说明为什么跳过");
    assert.match(result.stdout, /本次失败 1 条/, "失败数仍可见（清单在 tap.log）");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
