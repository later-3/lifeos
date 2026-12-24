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
