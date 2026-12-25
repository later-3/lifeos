// 测试入口 wrapper 的判定核心（一切归家 C1 · feat f-qaw5zxw33ft5）。
// 这里只放可单测的纯函数：测试文件清单、run 根、超龄清理、红名单解析与集合对比。
// 家目录解析与日期段**不自持实现**：一律取自 `scripts/home-tmp-core.mjs`（C4 收敛——
// `resolveHome` / `localDateStamp` / `homeTmpDir` 是 `<home>/tmp/<purpose>/<YYYYMMDD>` 的唯一实现，
// 本文件是它的消费方，不再有第二份定义）。
// 进程编排（spawn / 信号 / 收尾）在 `scripts/run-tests.mjs`。
//
// 口径对齐：`tmp/<purpose>/<YYYYMMDD>/...` 是 `lifeos_reclaim` 的 tmp scope 口径（src/reclaim.ts:332-390）；
// 超龄判据 = 树里最迟 mtime 的小数天 > olderThanDays（同 reclaim.ts:239-275 的 treeStat + ageDaysOf）。
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { delimiter, join } from "node:path";
import { homeTmpDir } from "./home-tmp-core.mjs";

export const DAY_MS = 24 * 60 * 60 * 1000;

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

/** `test/*.test.mjs` 的等价物：readdir 排序，不靠 shell glob（wrapper 里没有 shell 展开）。 */
export function testFilesOf(repoRoot) {
  const dir = join(repoRoot, "test");
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.name.endsWith(".test.mjs") && !entry.isDirectory())
    .map((entry) => join("test", entry.name))
    .sort();
}

/** mkdir -p `<home>/tmp/tests/<YYYYMMDD>` + mkdtemp `run-*`（每 run 一个根，互不冲突）。 */
export function prepareRunRoot(home, now = new Date()) {
  const purposeDir = homeTmpDir("tests", { home, now });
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
 * - 符号链接与非目录不碰（与 reclaim 的 nonconforming 判据**仅这一点**同口径）。
 *
 * 与 reclaim 的已知差异（R2 · 0001 检视登记）：reclaim 的 scanTmp 只删合法 YYYYMMDD 子目录、
 * 其余进 nonconforming 永不自动删；本函数**不校验目录名**——`tmp/tests/` 的子目录全部由本 wrapper
 * 自己 mkdtemp 建出（日期段），不存在用户手写名字的入口，故不对齐「合法日历日」判据。
 * 若未来开放别的东西写 `tmp/tests/`，先补目录名校验再放开。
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
 * 返回 `{ failures, parsedOk, truncated }`；`parsedOk` = 输入有 TAP 头
 * （无头 = 子进程早期崩溃/非 TAP 输出，调用方跳过对比而不是误报）；
 * `truncated` = yaml 块在扫描窗口 `TAP_SCAN_WINDOW` 行内没等到 `...` 结束的条数（R8：超窗不再静默——
 * 此时 suite 双计判定可能失真，调用方打印告警，由人核对 tap.log）。
 */
export const TAP_SCAN_WINDOW = 200;

export function parseTapFailures(tapText) {
  const lines = tapText.split("\n");
  const failures = [];
  let truncated = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^\s*not ok \d+ - (.+)$/.exec(lines[i]);
    if (match === null) continue;
    const rawName = match[1];
    if (/\s+# (SKIP|TODO)\s*$/.test(rawName)) continue;
    // 向后扫到本条 yaml 块结束（`...`），窗口限 TAP_SCAN_WINDOW 行；subtestsFailed = suite 双计行，跳过。
    let isSuite = false;
    let j = i + 1;
    for (; j < lines.length && j - i <= TAP_SCAN_WINDOW; j += 1) {
      if (/^\s*\.\.\.\s*$/.test(lines[j])) break;
      if (/failureType:\s*'subtestsFailed'/.test(lines[j])) { isSuite = true; break; }
    }
    if (isSuite) continue;
    // 窗口耗尽还没等到 `...`（j - i 越过窗口）→ yaml 块没扫完，suite 判定可能失真；计数报给调用方。
    if (j - i > TAP_SCAN_WINDOW) truncated += 1;
    failures.push(unescapeTapName(rawName));
  }
  return { failures, parsedOk: /^\s*TAP version 13/.test(tapText), truncated };
}

/**
 * 读红名单文本（TSV 三列：`测试名<TAB>分类<TAB>原因`；# 注释与空行跳过；
 * 两列/单列容错——缺的原因留空）。
 *
 * 返回 `{ known: Map<名字, {category, reason}>, duplicates: string[] }`（R8：重名不再静默覆盖——
 * 同名条目后者覆盖前者，重名的名字按首次重复顺序列进 `duplicates`，调用方打印告警）。
 */
export function loadKnownFailures(text) {
  const known = new Map();
  const duplicates = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trimEnd();
    if (line === "" || line.startsWith("#")) continue;
    const firstTab = line.indexOf("\t");
    let name;
    let category;
    let reason;
    if (firstTab === -1) {
      name = line.trim();
      category = "";
      reason = "";
    } else {
      name = line.slice(0, firstTab).trim();
      const rest = line.slice(firstTab + 1);
      const secondTab = rest.indexOf("\t");
      category = (secondTab === -1 ? rest : rest.slice(0, secondTab)).trim();
      reason = secondTab === -1 ? "" : rest.slice(secondTab + 1).trim();
    }
    if (known.has(name) && !duplicates.includes(name)) duplicates.push(name);
    known.set(name, { category, reason });
  }
  return { known, duplicates };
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

/**
 * 红名单对比报告的固定文案（R8 · 0010 检视）：wrapper 只负责打印，不持有文案——
 * 四类消息（新增红 / stale / 超窗 / 重名）都在这一处，可单元断言。
 *
 * stale 的措辞**不假设「本次没红 = 修好了」**：名单里 sandbox-nested 等条目的适用环境是 agent 沙箱
 * （用户终端跑为绿），环境差异也会造成「本轮未出现」——所以只列名 + 指回名单「分类/原因」列，
 * 收窄名单前人工核对。
 */
export function knownFailuresReportLines({ failures, knownMap, truncated = 0, duplicates = [] }) {
  const lines = [];
  const diff = diffKnownFailures(failures, knownMap);
  if (diff.unknown.length > 0) {
    lines.push({ stream: "stderr", text: `门禁红名单：新增红 ${diff.unknown.length}（名单外）：` });
    for (const name of diff.unknown) lines.push({ stream: "stderr", text: `  ✖ ${name}` });
  } else {
    lines.push({ stream: "stdout", text: `门禁红名单：新增红 0（本次失败 ${diff.known.length} 条全在名单内）` });
  }
  if (diff.stale.length > 0) {
    lines.push({ stream: "stdout", text: `门禁红名单：名单中 ${diff.stale.length} 条本轮未出现（可能是环境差异或已修复——收窄名单前对照名单「分类/原因」列人工核对）：` });
    for (const name of diff.stale) lines.push({ stream: "stdout", text: `  - ${name}` });
  }
  if (truncated > 0) {
    lines.push({ stream: "stderr", text: `门禁红名单：${truncated} 条 not ok 的 yaml 块超过扫描窗口 ${TAP_SCAN_WINDOW} 行仍未结束，suite 双计判定可能失真（请人工核对 tap.log）` });
  }
  if (duplicates.length > 0) {
    lines.push({ stream: "stderr", text: `门禁红名单：名单重名 ${duplicates.length} 条（同名后者覆盖前者，生效的是最后一条，请去重）：` });
    for (const name of duplicates) lines.push({ stream: "stderr", text: `  ⚠ ${name}` });
  }
  return lines;
}
