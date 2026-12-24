// `pnpm test` 的唯一入口（一切归家 C1 · feat f-qaw5zxw33ft5）：
// 把测试进程的临时根拨回 `<LIFEOS_HOME>/tmp/tests/<YYYYMMDD>/<runId>`，跑完收掉、失败留现场。
//
// 为什么包一层而不是给 146 个测试文件补 after() rm：入口拥有生命周期，新写的测试自动归家；
// 漏 / 被杀有 `lifeos_reclaim scope=tmp` 按龄兜底（布局与 reclaim 的 tmp scope 同口径：
// `tmp/<purpose>/<YYYYMMDD>/**`，src/reclaim.ts:332-390）。
// 启动时顺手清 `<home>/tmp/tests/` 下超龄（树里最迟 mtime > 1 天）的日期目录（D7-②，用户拍板；只碰 tests/）。
//
// 退出码 0 → 删 run 根；非 0 / 被信号打断 → 保留现场并打印「失败现场：<runDir>」。
// 测试文件清单自己 readdir 排序（不走 shell glob）。`TMPDIR / TMP / TEMP` 三个都设（跨平台）；
// 同时设 `GIT_CEILING_DIRECTORIES=runDir`（+继承已有值）：家目录仓在 runDir 上层时，
// 测试里的临时家目录 `git -C` 不会向上发现家仓（C5）。
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  diffKnownFailures, gitCeilingDirectoriesOf, loadKnownFailures, parseTapFailures,
  prepareRunRoot, sweepOldTestDirs, testFilesOf, testsHomeOf,
} from "./run-tests-core.mjs";

const home = testsHomeOf(process.env);
const repoRoot = process.cwd();

const sweep = sweepOldTestDirs(home, { olderThanDays: 1 });
for (const removed of sweep.removed) console.log(`已清理超龄测试目录：${removed}`);
for (const failure of sweep.failed) console.error(`清理超龄测试目录失败：${failure.path}（${failure.reason}）`);

let files;
try {
  files = testFilesOf(repoRoot);
} catch (error) {
  console.error(`读不到测试目录：${join(repoRoot, "test")}（${error instanceof Error ? error.message : String(error)}）`);
  process.exit(1);
}
if (files.length === 0) {
  console.error(`没有测试文件：${join(repoRoot, "test")}/*.test.mjs`);
  process.exit(1);
}

const runDir = prepareRunRoot(home);
const tapLog = join(runDir, "tap.log");

/**
 * 跑完对比红名单（C7 · P3）：本次失败 ⊆ test/known-failures.txt？名单外 = 新增红。
 * 只影响输出，不改退出码（退出码仍由测试本身决定）；名单缺失/非 TAP 输出时跳过对比并说明。
 */
function reportKnownFailures() {
  let tapText;
  try {
    tapText = readFileSync(tapLog, "utf8");
  } catch {
    console.log("门禁红名单：读不到 tap 输出（子进程早期崩溃？），跳过新增红对比");
    return;
  }
  const { failures, parsedOk } = parseTapFailures(tapText);
  if (!parsedOk) {
    console.log("门禁红名单：tap 输出不含 TAP 头，跳过新增红对比");
    return;
  }
  let knownText;
  try {
    knownText = readFileSync(join(repoRoot, "test", "known-failures.txt"), "utf8");
  } catch {
    console.log(`门禁红名单：名单缺失（test/known-failures.txt），跳过对比；本次失败 ${failures.length} 条（清单见 ${tapLog}）`);
    return;
  }
  const diff = diffKnownFailures(failures, loadKnownFailures(knownText));
  if (diff.unknown.length > 0) {
    console.error(`门禁红名单：新增红 ${diff.unknown.length}（名单外）：`);
    for (const name of diff.unknown) console.error(`  ✖ ${name}`);
  } else {
    console.log(`门禁红名单：新增红 0（本次失败 ${diff.known.length} 条全在名单内）`);
  }
  if (diff.stale.length > 0) {
    console.log(`门禁红名单：名单中 ${diff.stale.length} 条本次未失败（修复后请收窄名单）：`);
    for (const name of diff.stale) console.log(`  - ${name}`);
  }
}

// 子进程 env：TMPDIR / TMP / TEMP 拨到 run 根；剥掉 NODE_TEST_CONTEXT——
// 若 wrapper 本身是从一个 `node --test` 夹具里 spawn 的（测试套 wrapper 就用这个形态），
// 继承它会让新的 `node --test` 把子进程当「递归 run」直接跳过所有文件并退出 0（安静假绿）。
const childEnv = { ...process.env, TMPDIR: runDir, TMP: runDir, TEMP: runDir };
delete childEnv.NODE_TEST_CONTEXT;
// git 向上发现封顶：runDir 嵌在 git 仓（如 ~/.lifeos）内时，子进程里的临时家目录不会被当成仓内目录。
childEnv.GIT_CEILING_DIRECTORIES = gitCeilingDirectoriesOf(runDir, process.env.GIT_CEILING_DIRECTORIES);
// 双 reporter（C7 · P3）：spec→stdout 给人看（体验不变），tap→runDir/tap.log 给机器解析
// （跑完对比红名单）。显式指定后默认 reporter 失效，所以两个都要写全。
const child = spawn(process.execPath, [
  "--experimental-strip-types", "--test",
  "--test-reporter=spec", "--test-reporter-destination=stdout",
  "--test-reporter=tap", `--test-reporter-destination=${tapLog}`,
  ...files,
], {
  cwd: repoRoot,
  env: childEnv,
  stdio: "inherit",
});

let finished = false;
/** 收尾只有这一处：退出码 0 且没被信号打断 → 删 run 根；否则保留现场。 */
function finish(code, signal) {
  if (finished) return;
  finished = true;
  if (code === 0 && signal === null) {
    rmSync(runDir, { recursive: true, force: true });
  } else {
    reportKnownFailures();
    console.log(`失败现场：${runDir}（超龄由 lifeos_reclaim scope=tmp 收）`);
  }
  process.exitCode = code ?? 1;
}

child.on("error", (error) => {
  console.error(`启动测试进程失败：${error instanceof Error ? error.message : String(error)}`);
  finish(1, null);
});
child.on("exit", (code, signal) => finish(code, signal));
// SIGINT / SIGTERM 走同一收尾：转给子进程，等它退出后按退出码决定删 / 留。
// 先注册监听再打印「测试临时根」——否则见路径就发信号的调用方会撞上还没注册的窗口。
process.on("SIGINT", () => child.kill("SIGINT"));
process.on("SIGTERM", () => child.kill("SIGTERM"));
console.log(`测试临时根：${runDir}`);
