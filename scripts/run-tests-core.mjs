// 测试入口 wrapper 的判定核心（一切归家 C1 · feat f-qaw5zxw33ft5）。
// 这里只放可单测的纯函数：家目录解析、日期段、测试文件清单、run 根、超龄清理。
// 进程编排（spawn / 信号 / 收尾）在 `scripts/run-tests.mjs`。
//
// 口径对齐：`tmp/<purpose>/<YYYYMMDD>/...` 是 `lifeos_reclaim` 的 tmp scope 口径（src/reclaim.ts:332-390）；
// 超龄判据 = 树里最迟 mtime 的小数天 > olderThanDays（同 reclaim.ts:239-275 的 treeStat + ageDaysOf）。
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export const DAY_MS = 24 * 60 * 60 * 1000;

/** 家目录：`LIFEOS_HOME` 生效，否则 `~/.lifeos`（与 `resolveHome` 同口径）。 */
export function testsHomeOf(env = process.env) {
  const value = env.LIFEOS_HOME;
  return typeof value === "string" && value.trim() !== "" ? value : join(homedir(), ".lifeos");
}

/**
 * 子进程 `GIT_CEILING_DIRECTORIES`：runDir 封顶 + 保留已有条目（`path.delimiter` 分隔）。
 *
 * 为什么：家目录（`~/.lifeos`）本身是 git 仓；`TMPDIR` 拨到 `<home>/tmp/tests/<date>/run-*` 后，
 * 测试里的临时家目录嵌在仓内 → `git -C <temp-home>` 向上发现家仓（`branch already exists` /
 * `index.lock` 等，C5 实测 209 红）。封顶后 git 爬到 runDir 就停，不再越过它进入家仓。
 * 已有值原样保留（含空条目——git 用它关闭 ceiling 的 symlink 解析）；runDir 已在列表里则不重复加。
 */
export function gitCeilingDirectoriesOf(runDir, existing) {
  if (typeof existing !== "string" || existing === "") return runDir;
  if (existing.split(delimiter).includes(runDir)) return existing;
  return [runDir, existing].join(delimiter);
}

/** 本地日期段 `YYYYMMDD`（不是 UTC；与日志分片同口径）。 */
export function localDateStamp(now = new Date()) {
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
}

/** `test/*.test.mjs` 的等价物：readdir 排序，不靠 shell glob（wrapper 里没有 shell 展开）。 */
export function testFilesOf(repoRoot) {
  const dir = join(repoRoot, "test");
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.name.endsWith(".test.mjs") && !entry.isDirectory())
    .map((entry) => join("test", entry.name))
    .sort();
}

export function testsPurposeDirOf(home, now = new Date()) {
  return join(home, "tmp", "tests", localDateStamp(now));
}

/** mkdir -p `<home>/tmp/tests/<YYYYMMDD>` + mkdtemp `run-*`（每 run 一个根，互不冲突）。 */
export function prepareRunRoot(home, now = new Date()) {
  const purposeDir = testsPurposeDirOf(home, now);
  mkdirSync(purposeDir, { recursive: true });
  return mkdtempSync(join(purposeDir, "run-"));
}

/** 树里最迟写入的 mtime（lstat，不跟随符号链接；目录自身 mtime 也算——reclaim.ts:239-275 同口径）。 */
export function newestMtimeMsOf(root) {
  const info = lstatSync(root);
  let newest = info.mtimeMs;
  if (info.isSymbolicLink() || !info.isDirectory()) return newest;
  for (const name of readdirSync(root)) {
    newest = Math.max(newest, newestMtimeMsOf(join(root, name)));
  }
  return newest;
}

/**
 * 启动兜底清理（D7-②，用户 2026-12-24 拍板）：清 `<home>/tmp/tests/` 下「树里最迟写入 > olderThanDays」的日期目录。
 * - 只看 mtime，不按目录名判断；
 * - 只碰 `tests/` 这个 purpose（不扫同级的其它 purpose）；
 * - 符号链接与非目录不碰（与 reclaim 的 nonconforming 同口径）。
 * 返回 `{ removed, kept, failed }`（路径均为绝对路径）。
 */
export function sweepOldTestDirs(home, { nowMs = Date.now(), olderThanDays = 1 } = {}) {
  const root = join(home, "tmp", "tests");
  const result = { removed: [], kept: [], failed: [] };
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return result; // 还没建 tests/ → 没有可清的
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const path = join(root, entry.name);
    let info;
    try {
      info = lstatSync(path);
    } catch {
      continue; // 枚举后消失（并行 run 的收尾）
    }
    if (info.isSymbolicLink() || !info.isDirectory()) continue;
    let newest;
    try {
      newest = newestMtimeMsOf(path);
    } catch (error) {
      result.failed.push({ path, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const ageDays = Math.max(0, (nowMs - newest) / DAY_MS);
    if (!(ageDays > olderThanDays)) {
      result.kept.push(path);
      continue;
    }
    try {
      rmSync(path, { recursive: true, force: true });
      result.removed.push(path);
    } catch (error) {
      result.failed.push({ path, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

// ── 红名单（一切归家 C7 · P3）：门禁已知失败基线的解析与集合对比 ─────────────

/** TAP 名字转义还原（node 22 实测：`#`→`\#`、`\`→`\\`）。 */
function unescapeTapName(name) {
  return name.replace(/\\([#\\])/g, "$1");
}

/**
 * 从 TAP 输出解析失败测试名集合（wrapper 双 reporter 的 tap.log 就是这个形状）。
 *
 * 只收「真失败」：`not ok N - 名字`（任意缩进），排除两类：
 * ① 行尾 ` # SKIP` / ` # TODO` —— 不是失败；
 * ② 紧随 yaml 块里 `failureType: 'subtestsFailed'` 的行 —— 那是 suite 因子测试失败而失败
 *   （node 22 实测：嵌套失败产生叶子 + suite 两行 not ok），收它会双计同一失败。
 *
 * 返回 `{ failures: string[], parsedOk: boolean }`；`parsedOk` = 输入有 TAP 头
 * （无头 = 子进程早期崩溃/非 TAP 输出，调用方跳过对比而不是误报）。
 */
export function parseTapFailures(tapText) {
  const lines = tapText.split("\n");
  const failures = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^\s*not ok \d+ - (.+)$/.exec(lines[i]);
    if (match === null) continue;
    const rawName = match[1];
    if (/\s+# (SKIP|TODO)\s*$/.test(rawName)) continue;
    // 向后扫到本条 yaml 块结束（`...`），窗口限 200 行；subtestsFailed = suite 双计行，跳过。
    let isSuite = false;
    for (let j = i + 1; j < lines.length && j - i <= 200; j += 1) {
      if (/^\s*\.\.\.\s*$/.test(lines[j])) break;
      if (/failureType:\s*'subtestsFailed'/.test(lines[j])) { isSuite = true; break; }
    }
    if (!isSuite) failures.push(unescapeTapName(rawName));
  }
  return { failures, parsedOk: /^\s*TAP version 13/.test(tapText) };
}

/**
 * 读红名单文本（TSV 三列：`测试名<TAB>分类<TAB>原因`；# 注释与空行跳过；
 * 两列/单列容错——缺的原因留空）。返回 `Map<名字, {category, reason}>`。
 */
export function loadKnownFailures(text) {
  const map = new Map();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trimEnd();
    if (line === "" || line.startsWith("#")) continue;
    const firstTab = line.indexOf("\t");
    if (firstTab === -1) {
      map.set(line.trim(), { category: "", reason: "" });
      continue;
    }
    const name = line.slice(0, firstTab).trim();
    const rest = line.slice(firstTab + 1);
    const secondTab = rest.indexOf("\t");
    const category = (secondTab === -1 ? rest : rest.slice(0, secondTab)).trim();
    const reason = secondTab === -1 ? "" : rest.slice(secondTab + 1).trim();
    map.set(name, { category, reason });
  }
  return map;
}

/**
 * 集合对比（不比计数——计数会漂，集合可逐名对账，见 Task 0010 的 12 vs 11 定性）：
 * - `unknown`：本次失败但名单没有 = **新增红**（门禁要喊的）；
 * - `known`：本次失败且名单有；
 * - `stale`：名单有但本次没失败 = 修复后的候选收窄条目（报出来让人去删，不自动删）。
 */
export function diffKnownFailures(failures, knownMap) {
  const known = [];
  const unknown = [];
  for (const name of failures) (knownMap.has(name) ? known : unknown).push(name);
  const failedSet = new Set(failures);
  const stale = [...knownMap.keys()].filter((name) => !failedSet.has(name));
  return { known, unknown, stale };
}
