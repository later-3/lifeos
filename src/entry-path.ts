// **入口路径的唯一解析**（coder 0008）：把"用户 / 模型写下的路径串"换成判定要用的两样东西。
//
// ## 为什么必须有这一层
//
// 判据再严，只要入口没解析到**同一个落点**，等于没解析。同一个"读/写某个文件"有多个入口：
// `write`/`edit` 的 `path`、`bash` 的写目标与读 token、`read`/`grep`/`find`/`ls` 的路径参数。
// 而 **Pi 的工具自己会先规范化**（`pi-coding-agent/dist/core/tools/path-utils.js` → `utils/paths.js` 的
// `resolveToCwd` / `normalizePath`）：
//
// - 前导 `@` 被剥掉（`stripAtPrefix`，`@foo` 读的是 `foo`）；
// - `file://` URL 转成路径（`fileURLToPath`）；
// - Unicode 空白（NBSP / 窄空格…）换成普通空格；
// - `~` 展开到 **OS home**（`homedir()`），不是 LIFEOS home。
//
// 守卫若按原串字面解析，判的路径与工具真正打开的路径**不是同一个**。2026-12-23 reviewer 实测
// （`reviewer/lifeos/f-zczrijefjxbh/0002/evidence/attack.mjs` §5）：`write` 传 `@<home>/config/models.json`
// 或 `file://<home>/config/models.json`，守卫判成 `<cwd>/@/…` 放行 → Pi 落到 `<home>/config/models.json`
// （写入 PWNED）；读侧 `@` + 大小写变体让 guest 读到 config 内容。
//
// ## 两个字段，缺一不可
//
// | 字段 | 是什么 | 用在哪 |
// |---|---|---|
// | `display` | 词法展开后的绝对路径（`..` 词法折叠） | 拒绝文案；绝对规则点名 `rule id` |
// | `real` | `realPathOf` 的真实落点（符号链接 / 大小写 / Unicode 按文件系统语义） | 放行与收紧判据 |
//
// ## 不在入口折叠 `..`
//
// `entryPathOf` 只做"串接"，**不调用 `path.resolve`**：内核按段解析——`a/..` 先解 `a`（可能是软链），
// 词法折叠会把 `<repo>/a/../knowledge` 判成 `<repo>/knowledge`，而真正落到主区（reviewer attack §2 的实测：
// `printf x > "$home/tmp/a/../knowledge/bypass2.md"` 经 `decideBash` 放行、文件落在主区）。
// `display` 才做词法折叠（只用于文案与规则点名）。
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { osHomeOf, pathPolicy, type PathSubject } from "./authorize/path.ts";
import type { Decision } from "./authorize/types.ts";
import { realPathOf, type RealPath } from "./real-path.ts";

/** Pi `normalizePath` 的 Unicode 空白集合（`utils/paths.js` 的 `UNICODE_SPACES`）。 */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * 按 Pi 的口径把入口串转成绝对路径（**不折叠 `..`**，不判存在）。
 *
 * 引号不在这里剥：工具不剥（引号是文件名的一部分），剥了反而让"文件名真的带引号"判错；
 * shell token 的引号由 `bash` 侧的 `cleanArg` 先去掉。`file://` 解析失败 → `undefined`（调用方 fail-closed）。
 */
export function entryPathOf(raw: string, cwd: string, osHome: string = osHomeOf()): string | undefined {
  let text = raw.replace(UNICODE_SPACES, " ");
  if (text.startsWith("@")) text = text.slice(1);
  if (/^file:\/\//.test(text)) {
    try {
      text = fileURLToPath(text);
    } catch {
      return undefined;
    }
  }
  if (text === "~") text = osHome;
  else if (text.startsWith("~/") || text.startsWith("~\\")) text = `${osHome}${sep}${text.slice(2)}`;
  if (isAbsolute(text)) return text;
  return `${cwd}${cwd.endsWith(sep) ? "" : sep}${text}`;
}

export type EntryResolution = { display: string; real?: RealPath; reason?: string };

/**
 * 入口解析：`display`（词法折叠，绝对）+ `real`（真实落点）。
 * `real === undefined` = 解析不了（`file://` 坏串 / 悬空链接等）→ 调用方必须拒。
 */
export function resolveEntryPathOf(raw: string, cwd: string, osHome: string = osHomeOf()): EntryResolution {
  const lexical = entryPathOf(raw, cwd, osHome);
  if (lexical === undefined) {
    return {
      display: raw,
      reason: `拒绝执行：解析不了入口路径 ${raw}（file:// URL 不合法）——判据只认能解析到真实位置的路径。`,
    };
  }
  const display = resolve(lexical);
  const real = realPathOf(lexical);
  if (real === undefined) {
    return {
      display,
      reason: `拒绝执行：解析不了 ${display} 的真实落点（悬空的符号链接，或无权限解析）。\n`
        + "判据只认能解析到真实位置的路径——往解析不了的路径里写 / 读，落到的是别处。",
    };
  }
  return { display, real };
}

/**
 * 一条入口路径的判定：**display 与 real 各判一次**，任一拒绝即拒绝（coder 0008）。
 *
 * - 两次检查**基准不同**：display 与调用方给的 `home` / `osHome` 同基准（绝对规则 `~/.ssh/**`
 *   按原写法点名 rule id）；real 与 **真实 home**（`realPathOf(home)`）/ 真实 OS home 同基准
 *   （macOS 的 `/var` → `/private/var`：只解析一侧会把合法路径判成"不在家目录里"）。
 * - 读和写走同一个函数、同一张 `PATH_RULES`：能读等于能外泄，不比能写轻。
 */
export type EntryDecision = Decision & {
  /** 拒绝发生在哪一遍：`display`（原始路径命中）或 `real`（真实落点命中）。文案要按它说清依据。 */
  side?: "display" | "real";
};

export function decideEntryPath(
  subject: PathSubject,
  action: "read" | "write",
  entry: EntryResolution,
  options: { home: string; roots?: readonly string[]; osHome?: string },
): EntryDecision {
  if (entry.real === undefined) {
    return { allowed: false, reason: entry.reason ?? `path policy: 入口路径没有真实落点（fail-closed）` };
  }
  const osHome = options.osHome ?? osHomeOf();
  const rawDecision = pathPolicy(subject, action, { path: entry.display, ...(options.roots !== undefined ? { roots: options.roots } : {}) }, { home: options.home, osHome });
  if (!rawDecision.allowed) return { ...rawDecision, side: "display" };
  if (entry.real === entry.display) return rawDecision;
  const realHome = realPathOf(options.home) ?? options.home;
  const realOsHome = realPathOf(osHome) ?? osHome;
  const realRoots = options.roots?.map((root) => realPathOf(root) ?? root);
  const realDecision = pathPolicy(subject, action, { path: entry.real, ...(realRoots !== undefined ? { roots: realRoots } : {}) }, { home: realHome, osHome: realOsHome });
  return realDecision.allowed ? realDecision : { ...realDecision, side: "real" };
}

/* ─────────────── 同一条命令里创建的符号链接（P1：`ln -s` 之后写穿） ─────────────── */

export type CreatedSymlink = { link: string; target: string };

/**
 * 从一段命令里取出 `ln -s` 会创建的符号链接（`{ link, target }`，两者都是绝对路径，`..` 不折叠）。
 *
 * 为什么需要：守卫在**执行前**判整条命令。`cd <repo> && ln -s ../../.. link && printf x > link/y`
 * 里，判 `link/y` 时链接还不存在 → `realPathOf` 给出 `<repo>/link/y`（可写区里），执行时却写穿到主区。
 * 记录本段创建的链接，后续目标与 `cd` 先做前缀替换，再解析真实落点。
 *
 * 边界（如实）：只认 `ln -s`；`ln`（硬链接）与外部并发换链接不在内——跨命令的链接在判的时候已经存在，
 * `realPathOf` 自己会拒。多源 `ln -s a b dir` 按 POSIX：链接落在 `dir/<basename(src)>`。
 */
export function createdSymlinksOf(segment: string, cwd: string): CreatedSymlink[] {
  const tokens = segment.trim().split(/\s+/).map((token) => token.replace(/^["']|["']$/g, ""));
  const at = tokens.indexOf("ln");
  if (at === -1) return [];
  const flags = tokens.slice(at + 1).filter((token) => token.startsWith("-"));
  if (!flags.some((flag) => flag.includes("s"))) return [];
  const positional = tokens.slice(at + 1).filter((token) => !token.startsWith("-") && token !== "");
  if (positional.length < 2) return [];
  const destRaw = positional.at(-1)!;
  const sources = positional.slice(0, -1);
  const dest = entryPathOf(destRaw, cwd);
  if (dest === undefined) return [];
  const links: CreatedSymlink[] = [];
  for (const source of sources) {
    const link = sources.length === 1 ? dest : join(dest, basename(source));
    // POSIX：相对链接目标按**链接所在目录**解析（不是按当前 cwd）。
    const target = entryPathOf(source, dirname(link));
    if (target !== undefined) links.push({ link, target });
  }
  return links;
}

/** 把路径里经过"同命令创建的符号链接"的前缀替换成它的目标（不折叠 `..`；环路由 `realPathOf` 的 ELOOP 兜住）。 */
export function expandCreatedSymlinks(path: string, links: readonly CreatedSymlink[]): string {
  let current = path;
  for (let step = 0; step < 8; step += 1) {
    const hit = links.find((entry) => current === entry.link || current.startsWith(`${entry.link}${sep}`));
    if (hit === undefined) return current;
    current = `${hit.target}${current.slice(hit.link.length)}`;
  }
  return current;
}
