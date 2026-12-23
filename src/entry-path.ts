// **入口路径的唯一解析**（coder 0008；0008 修订 D1/D2/D4）。
//
// ## 根因：判据用的串，必须就是执行者消费的那个串
//
// 同一个"读 / 写某个文件"有多个入口，**每个入口的规范化不同**：
//
// | 入口 | 执行者 | 规范化 | 内核看到的串 |
// |---|---|---|---|
// | `write`/`edit`/`read`/`grep`/`find`/`ls` | Pi | `normalizePath`（剥 `@`、`file://`→路径、Unicode 空白、`~`→OS home）+ `path.resolve`（**词法折叠 `..`**） | Pi 的 `resolveToCwd` 结果 |
// | `bash` / `powershell` 的 token | shell | 去引号、词展开、`~` → OS home；**不剥 `@`、不认 `file://`、不归一 Unicode**；**不折叠 `..`** | 原 token（内核按段解析 |
// | `/api/fs` 等本机路径 | node fs | `resolve`（Web 端给的就是路径，没有 `@`/`file://` 语义） | `resolve` 结果 |
//
// 守卫拿"原始串 + 未折叠串的 realpath"去判，执行者拿"折叠后的串"去打开，两者一错位，判过 ≠ 落到那。
// reviewer 2026-12-23 实测（`reviewer/lifeos/f-zczrijefjxbh/0003/evidence/`）：
//   - `a/../b/models.json`（a、b 双软链）：Pi 词法折成 `b/models.json`（→ config），守卫按未折叠串 realpath 判成 `deeper/b` → 放行（D1）；
//   - 把 Pi 的 `@` 剥离套到 shell token：字面文件 `@leak`（→ config 的软链）被当成 `/leak` → `cat @leak` 放行（D2）；
//   - `display === real` 时跳过第二遍判定：home 未规范化（`/var` vs `/private/var`）时 canonical 的 config 路径放行（D4）。
//
// 所以：**`real` 由"执行者规范化之后的串"求出**；Pi 语义与 shell 语义各只在这里实现一次，
// 调用方必须**显式声明语义**（`semantics`），不给自己拼一套。
import { statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { osHomeOf, pathPolicy, type PathSubject } from "./authorize/path.ts";
import type { Decision } from "./authorize/types.ts";
import { realPathOf, type RealPath } from "./real-path.ts";

/** 入口语义：由**执行者**决定，不由守卫选（D2：两套规范化不能混用）。 */
export type EntrySemantics =
  /** Pi 工具：唯一真相是 Pi 的 `resolveToCwd`（`normalizePath` + `path.resolve`）。 */
  | "pi"
  /** shell token：去引号（调用方做）、`~` 展开、相对拼 cwd；不剥 `@`、不认 `file://`、不折 `..`。 */
  | "shell"
  /** 本机路径（`/api/fs` 等，node fs 打开的就是 `resolve(path)`）。 */
  | "local";

/** Pi `normalizePath` 的 Unicode 空白集合（`pi-coding-agent/dist/utils/paths.js` 的 `UNICODE_SPACES`）。 */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** `~` / `~/x` → OS home（Pi 与 shell 都这样；`$HOME` 的字面态由 bash 原文兜底管，不在这里展开）。 */
function expandTilde(text: string, osHome: string): string {
  if (text === "~") return osHome;
  if (text.startsWith("~/")) return `${osHome}${sep}${text.slice(2)}`;
  return text;
}

/**
 * **Pi 的 landing**：复刻 `resolveToCwd`（`path-utils.js:42`）——`normalizePath` 之后 `path.resolve`。
 * `file://` 解析不了 → `undefined`（Pi 会抛，守卫 fail-closed）。
 */
export function piLandingPathOf(raw: string, cwd: string, osHome: string = osHomeOf()): string | undefined {
  let text = raw.replace(UNICODE_SPACES, " ");
  if (text.startsWith("@")) text = text.slice(1);
  if (/^file:\/\//.test(text)) {
    try {
      text = fileURLToPath(text);
    } catch {
      return undefined;
    }
  }
  return resolve(cwd, expandTilde(text, osHome));
}

/**
 * **shell token 的 landing**：去引号由调用方；`~` 展开；相对拼 cwd；**保留 `..`**（内核按段解析）。
 * 不剥 `@`、不认 `file://`、不归一 Unicode 空白——shell 里它们都不是路径语法（D2）。
 */
export function shellLandingPathOf(raw: string, cwd: string, osHome: string = osHomeOf()): string {
  const expanded = expandTilde(raw, osHome);
  if (isAbsolute(expanded)) return expanded;
  return `${cwd}${cwd.endsWith(sep) ? "" : sep}${expanded}`;
}

export type EntryResolution = { display: string; real?: RealPath; reason?: string };

/**
 * 入口解析：`display`（给人看：词法折叠后的绝对路径）+ `real`（执行者 landing 的 `realpath.native`）。
 *
 * - `semantics` **必填**：Pi 与 shell 的规范化不同，猜错方向就是 D1/D2（类型上不给默认值）。
 * - `real` 由**执行者 landing** 求出：Pi 是折叠后的串，shell 是未折叠的 token，local 是 `resolve` 结果。
 * - `real === undefined` = 解析不了（`file://` 坏串 / 悬空链接等）→ 调用方必须拒。
 */
export function resolveEntryPathOf(
  raw: string, cwd: string, options: { semantics: EntrySemantics; osHome?: string },
): EntryResolution {
  // **N2：不给默认值**。缺省/传错语义 = 猜执行者，而猜错就是 D1/D2——统一 fail-closed。
  // TS 调用点由类型拦住；这里拦 JS 调用点与 `{ semantics: undefined }`（reviewer recheck-focus12 1a/1b）。
  const semantics = options === undefined ? undefined : options.semantics;
  if (semantics !== "pi" && semantics !== "shell" && semantics !== "local") {
    return { display: raw, reason: `拒绝执行：入口语义未声明（semantics=${String(semantics)}，fail-closed）。` };
  }
  const osHome = options.osHome ?? osHomeOf();
  const landing = semantics === "pi" ? piLandingPathOf(raw, cwd, osHome)
    : semantics === "shell" ? shellLandingPathOf(raw, cwd, osHome)
    : resolve(raw);
  if (landing === undefined) {
    return {
      display: raw,
      reason: `拒绝执行：解析不了入口路径 ${raw}（file:// URL 不合法）——判据只认能解析到真实位置的路径。`,
    };
  }
  // display：给人看的绝对路径（词法折叠）。Pi/local 的 landing 已折叠；shell 只在这里折叠（判据仍用未折叠的 landing）。
  const display = semantics === "shell" ? resolve(landing) : landing;
  const real = realPathOf(landing);
  if (real === undefined) {
    return {
      display,
      reason: `拒绝执行：解析不了 ${display} 的真实落点（悬空的符号链接，或无权限解析）。\n`
        + "判据只认能解析到真实位置的路径——往解析不了的路径里写 / 读，落到的是别处。",
    };
  }
  return { display, real };
}

export type EntryDecision = Decision & {
  /** 拒绝发生在哪一遍：`display`（原始路径命中）或 `real`（真实落点命中）。文案要按它说清依据。 */
  side?: "display" | "real";
};

/**
 * 一条入口路径的判定：**display 与 real 各判一次**，任一拒绝即拒绝（coder 0008；0008 修订 D4）。
 *
 * - **不因 `display === real` 跳过第二遍**：两个串看起来一样，不等于两个基准等价
 *   （home 未规范化时 `/var/...` 与 `/private/var/...` 是同一处，但字符串不同）。
 * - **real 先判**（带得出 rule id），display 后判（补“字面在受保护形里、落点被链接搬走”）。
 * - **两遍各用与自己同形的基准**（N4）：real 那遍配 `realpath(home)` / 真实 OS home；
 *   display 那遍配**调用方给的 home / OS home**（display 是非规范拼写时，用 real 基准会漏匹配相对规则）。
 *   两遍都判完取严；**不得**以“real 那遍兜住了”为由降级 display 那遍。
 * - guest 的 roots：real 那遍用真实 roots；display 那遍用原 roots + 真实 roots（同一目录的两种拼写，
 *   避免“display 是真实拼写、roots 是原拼写”的假拒）。
 */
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
  const homeReal = realPathOf(options.home) ?? options.home;
  const osHomeReal = realPathOf(osHome) ?? osHome;
  const roots = options.roots;
  const realRoots = roots?.map((root) => realPathOf(root) ?? root);
  const displayRoots = roots === undefined ? undefined : [...roots, ...(realRoots ?? [])];

  // **真实落点先判**：它带得出 rule id（路径就在真实 home/OS home 下）；display 那一遍再补
  // “字面在受保护形里、落点被链接搬走”的情形。反过来先判 display 时，home 未规范化会让 display
  // 落到“不在任何根内”的兜底拒，rule id 丢失（reviewer 0003 的 A1/path-channels 回归）。
  const realDecision = pathPolicy(
    subject, action,
    { path: entry.real, ...(realRoots !== undefined ? { roots: realRoots } : {}) },
    { home: homeReal, osHome: osHomeReal },
  );
  if (!realDecision.allowed) return { ...realDecision, side: "real" };

  // **display 那遍用 display 同形的基准**（N4）：home/osHome 原样（不 realpath）——display 是哪种拼写，
  // 规则就按哪种拼写展开；否则 `/var` 这类非规范 display 会漏掉相对规则（allowed:true），是靠 real 那遍兜着。
  const displayDecision = pathPolicy(
    subject, action,
    { path: entry.display, ...(displayRoots !== undefined ? { roots: displayRoots } : {}) },
    { home: options.home, osHome },
  );
  return displayDecision.allowed ? displayDecision : { ...displayDecision, side: "display" };
}

/** 目录存在且确实是目录。bash `cd` 失败时 PWD 不变——守卫跟同一语义（不跟到不存在的路径）。 */
export function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 本机路径（`/api/fs`）的入口：与 Pi 同义（executor = node fs），只是没有 `@`/`file://`/`~` 语法。 */
export function resolveLocalEntry(path: string): EntryResolution {
  return resolveEntryPathOf(path, "/", { semantics: "local" });
}

/* ─────────────── 同一条命令里创建的符号链接（P1：`ln -s` 之后写穿） ─────────────── */

export type CreatedSymlink = { link: string; target: string };

/**
 * 从一段命令里取出 `ln -s` 会创建的符号链接（`{ link, target }`，两者都是**未折叠的 shell 路径**）。
 *
 * 为什么需要：守卫在**执行前**判整条命令。`cd <repo> && ln -s ../../.. link && printf x > link/y`
 * 里，判 `link/y` 时链接还不存在 → `realPathOf` 给出 `<repo>/link/y`（可写区里），执行时却写穿到主区。
 * 记录本段创建的链接，后续目标与 `cd` 先做前缀替换，再解析真实落点。
 *
 * shell 语义（D2）：不剥 `@`、不认 `file://`——`ln -s @leak link` 里的 `@leak` 是字面文件名。
 *
 * 边界（如实）：只认 `ln -s`；`ln`（硬链接）与外部并发换链接不在内——跨命令的链接在判的时候已经存在，
 * `realPathOf` 自己会拒。多源 `ln -s a b dir` 按 POSIX：链接落在 `dir/<basename(src)>`。
 */
export function createdSymlinksOf(segment: string, cwd: string, osHome: string = osHomeOf()): CreatedSymlink[] {
  const tokens = segment.trim().split(/\s+/).map((token) => token.replace(/^["']|["']$/g, ""));
  const at = tokens.indexOf("ln");
  if (at === -1) return [];
  const flags = tokens.slice(at + 1).filter((token) => token.startsWith("-"));
  if (!flags.some((flag) => flag.includes("s"))) return [];
  const positional = tokens.slice(at + 1).filter((token) => !token.startsWith("-") && token !== "");
  if (positional.length < 2) return [];
  const destRaw = positional.at(-1)!;
  const sources = positional.slice(0, -1);
  const dest = shellLandingPathOf(destRaw, cwd, osHome);
  const links: CreatedSymlink[] = [];
  for (const source of sources) {
    const link = sources.length === 1 ? dest : join(dest, basename(source));
    // POSIX：相对链接目标按**链接所在目录**解析（不是按当前 cwd）。
    const target = shellLandingPathOf(source, dirname(link), osHome);
    links.push({ link, target });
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
