// **一条 bash 命令的状态机**（coder 0008 · 第三轮 M1/M2 修订）。
//
// ## 为什么是状态机，不是"挑认得的命令"
//
// 旧实现是「看一条命令，挑出能认的几条（`cd` 认、`mkdir` 不认、`pushd` 不认）」，在**静态的** cwd 上判。
// 真实 shell 是「**按顺序执行，状态一路变**」：`mkdir d && cd d && …`、`pushd d`、`cd -`、子 shell、命令替换……
// 只要出现"先做一件改变文件系统的事、再依赖它"，旧模型就跟丢（M1：`mkdir` 建出的目录不被后续 `cd` 认；
// M2：`pushd` 没建模）。reviewer 2026-12-23 连续三轮都在这一族里找出绕过。
//
// 所以这里只做两件事：
// 1. **顺序走一遍**，维护 `{ logicalPwd, physicalCwd, oldPwd, dirStack, createdDirs, createdLinks }`；
// 2. **认不出来的构造 = fail-closed**：不认识的当没发生，等于"会发生我不知道的变化"。子 shell / 命令替换 /
//    反引号 / eval / source / exec / 未建模的 cd 变体 / `cd "$D"` / 控制结构（for/if/…）一律拒。
//
// 代价（如实）：`true || cd x` 这类"条件执行"无法静态判定，本状态机按**顺序**假设（与旧行为一致，登记 todo）；
// heredoc 的 body 不当命令执行（quoted 分隔符完全字面，unquoted 只检查命令替换）。
//
// ## 产出是什么
//
// `walkCommand` 产出**有序事件**（`read` / `write` / `git-write`）与每个事件发生时的 `cwd`：
// 写守卫只消费 `write`/`git-write`，读守卫只消费 `read`；两边共用同一个状态机（结构测试锁"状态更新只有这一处"）。
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { expandCreatedSymlinks, isExistingDirectory, shellLandingPathOf, type CreatedSymlink } from "./entry-path.ts";
import { realPathOf } from "./real-path.ts";

export type WalkEvent =
  | { kind: "read"; raw: string; cwd: string; segment: string }
  | { kind: "write"; raw: string; cwd: string; segment: string }
  | { kind: "git-write"; repo: string; cwd: string; segment: string };

export type WalkResult =
  | { ok: true; events: WalkEvent[]; scans: string[] }
  | { ok: false; reason: string; segment: string };

export type WalkCommandInput = { command: string; cwd: string; osHome?: string; depth?: number };

/** 一条命令的状态。**只有本文件能改它**（结构测试：别处出现这些字段的赋值即红）。 */
type WalkState = {
  logicalPwd: string;
  physicalCwd: string;
  oldPwd: string | undefined;
  dirStack: string[];
  createdDirs: { logical: string; physical: string }[];
  createdLinks: CreatedSymlink[];
};

const FORBIDDEN_COMMANDS = new Set(["eval", "source", ".", "exec"]);
/**
 * 常见的前缀词（用户 2026-12-23 拍板只收这一组“正常人会打的字”）：拆完判内层命令。
 * **不追求完备**：未知名包装词（`dash -c` 之类）明示不防（todo）。
 */
const PREFIX_WORDS = new Set(["builtin", "command", "time", "!", "env", "nice", "timeout", "nohup"]);
/** 控制结构：内部可能藏任意命令（含 cd），静态顺序模型表达不了 → fail-closed。 */
const CONTROL_KEYWORDS = new Set([
  "for", "while", "until", "if", "then", "else", "elif", "fi", "do", "done",
  "case", "esac", "function", "select", "{", "}",
]);
const SHELLS = new Set(["bash", "sh", "zsh"]);
const WRITE_COMMANDS = new Set([
  "rm", "rmdir", "mkdir", "touch", "mv", "cp", "ln", "install", "truncate", "dd", "tee", "chmod", "chown", "patch",
]);
const INTERPRETER = /^(python3?|node|perl|ruby|php|deno|bun)$/;
const GIT_READ_ONLY = new Set([
  "status", "log", "diff", "show", "ls-files", "ls-tree", "rev-parse", "rev-list", "merge-base",
  "cat-file", "describe", "blame", "for-each-ref", "show-ref", "shortlog", "name-rev", "symbolic-ref",
  "diff-tree", "diff-files", "diff-index", "help", "--version", "grep", "check-ignore", "var",
]);

const MAX_DEPTH = 4;

/* ───────────────────────── 切段（引号 / heredoc） ───────────────────────── */

type RawSegment = { text: string; sepBefore: "none" | "and" | "or" | "seq" | "pipe" };

/**
 * 把命令切成段，同时：
 * - 引号外（以及双引号内）的 `$( … )` / 反引号 / `( … )` 直接判失败（fail-closed）；
 * - heredoc 的 body 不当命令：quoted 分隔符完全字面；unquoted 只检查命令替换（`$( … )`、反引号会执行）。
 */
function splitCommand(command: string): { segments: RawSegment[]; scans: string[] } | { error: string; segment: string } {
  const segments: RawSegment[] = [];
  const scans: string[] = [];
  let buf = "";
  let sepBefore: RawSegment["sepBefore"] = "none";
  let quote: "'" | '"' | undefined;
  let i = 0;
  const flush = () => {
    const text = buf.trim();
    if (text !== "") segments.push({ text, sepBefore });
    buf = "";
  };
  while (i < command.length) {
    const ch = command[i]!;
    if (quote !== undefined) {
      if (ch === "\\" && quote === '"') { buf += ch + (command[i + 1] ?? ""); i += 2; continue; }
      if (ch === quote) { quote = undefined; buf += ch; i += 1; continue; }
      if (quote === '"' && ch === "$" && command[i + 1] === "(") return { error: "命令替换 $( … )", segment: buf };
      if (quote === '"' && ch === "`") return { error: "反引号命令替换", segment: buf };
      buf += ch; i += 1; continue;
    }
    if (ch === "\\") { buf += ch + (command[i + 1] ?? ""); i += 2; continue; }
    if (ch === "'" || ch === '"') { quote = ch; buf += ch; i += 1; continue; }
    if (ch === "`") return { error: "反引号命令替换", segment: buf };
    if (ch === "$" && command[i + 1] === "(") return { error: "命令替换 $( … )", segment: buf };
    if (ch === "(" || ch === ")") return { error: "子 shell / 分组 ( … )", segment: buf };
    if (ch === "&" && command[i + 1] === "&") { flush(); sepBefore = "and"; i += 2; continue; }
    if (ch === "|" && command[i + 1] === "|") { flush(); sepBefore = "or"; i += 2; continue; }
    if (ch === "|") { flush(); sepBefore = "pipe"; i += 1; continue; }
    if (ch === ";" || ch === "\n") { flush(); sepBefore = "seq"; i += 1; continue; }
    if (ch === "<" && command[i + 1] === "<") {
      const match = /^<<-?\s*("([^"]+)"|'([^']+)'|([A-Za-z_][A-Za-z0-9_]*))/.exec(command.slice(i));
      if (match === null) return { error: "heredoc 分隔符解析不了", segment: buf };
      const quotedDelimiter = match[2] !== undefined || match[3] !== undefined;
      const delimiter = (match[2] ?? match[3] ?? match[4])!;
      buf += match[0];
      const lineEnd = command.indexOf("\n", i + match[0].length);
      if (lineEnd === -1) { i = command.length; break; }
      let pos = lineEnd + 1;
      const body: string[] = [];
      let closed = false;
      while (pos <= command.length) {
        const end = command.indexOf("\n", pos);
        const line = command.slice(pos, end === -1 ? command.length : end);
        if (!quotedDelimiter && (line.includes("$(") || line.includes("`"))) {
          return { error: "heredoc 内容里的命令替换", segment: line };
        }
        if (line.trim() === delimiter) {
          closed = true;
          pos = end === -1 ? command.length : end + 1;
          break;
        }
        body.push(line);
        if (end === -1) { pos = command.length; break; }
        pos = end + 1;
      }
      if (!quotedDelimiter) scans.push(body.join("\n"));
      i = closed ? pos : command.length;
      continue;
    }
    buf += ch; i += 1;
  }
  flush();
  return { segments, scans };
}

/** 段内分词：去引号、处理反斜杠转义；保留 `$`（变量展开在段处理里做）。 */
function tokenize(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== undefined) {
      if (ch === quote) { quote = undefined; continue; }
      if (ch === "\\" && quote === '"' && i + 1 < text.length) { cur += text[++i]; has = true; continue; }
      cur += ch; has = true; continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; has = true; continue; }
    if (ch === "\\" && i + 1 < text.length) { cur += text[++i]; has = true; continue; }
    if (/\s/.test(ch)) {
      if (has) { out.push(cur); cur = ""; has = false; }
      continue;
    }
    cur += ch; has = true;
  }
  if (has) out.push(cur);
  return out;
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/** 只把**字面**赋值抽出来（值含 `/` 或以 `~` 开头），供后续段展开（原 `literalAssignments`）。 */
function assignmentsOf(tokens: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const token of tokens) {
    const match = ASSIGNMENT.exec(token);
    const name = match?.[1];
    const value = match?.[2];
    if (name !== undefined && value !== undefined && (value.includes("/") || value.startsWith("~"))) out.set(name, value);
  }
  return out;
}

function expandVariables(text: string, vars: Map<string, string>): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (whole, braced: string | undefined, bare: string | undefined) => vars.get(braced ?? bare ?? "") ?? whole);
}

/** 段内重定向目标（`> f`、`>> f`、`2> f`）；`/dev/null` 与含 `$` 的挑不出来 → 跳过。 */
function redirectTargets(segment: string): string[] {
  const out: string[] = [];
  for (const match of segment.matchAll(/\d?>>?\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const value = raw.replace(/^["']|["']$/g, "");
    if (value !== "" && value !== "/dev/null" && !value.startsWith("&")) out.push(value);
  }
  return out;
}

/** 引号里的“像路径”的串（解释器一行流用）。 */
function quotedPaths(segment: string): string[] {
  const out: string[] = [];
  for (const match of segment.matchAll(/"([^"]+)"|'([^']+)'/g)) {
    const text = match[1] ?? match[2] ?? "";
    if (text.includes("/") || /\.(md|txt|json|ts|tsx|js|mjs|py|sh|yml|yaml)$/.test(text)) out.push(text);
  }
  return out;
}

/** `git` 调用是不是写、作用在哪个仓上（原 `gitVerdict`）。 */
function gitVerdict(segment: string): { writes: boolean; repo?: string } {
  const tokens = tokenize(segment);
  const at = tokens.indexOf("git");
  if (at === -1) return { writes: false };
  let index = at + 1;
  let repo: string | undefined;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === "-C" && tokens[index + 1] !== undefined) { repo = tokens[index + 1]; index += 2; continue; }
    if (token !== undefined && token.startsWith("-")) { index += 1; continue; }
    break;
  }
  const sub = tokens[index];
  if (sub === undefined) return { writes: false, ...(repo !== undefined ? { repo } : {}) };
  if (GIT_READ_ONLY.has(sub)) return { writes: false, ...(repo !== undefined ? { repo } : {}) };
  if (sub === "config") {
    const read = tokens.some((token) => token === "--get" || token === "--list" || token === "-l" || token === "--get-regexp");
    return { writes: !read, ...(repo !== undefined ? { repo } : {}) };
  }
  if (sub === "worktree" && tokens.includes("list")) return { writes: false, ...(repo !== undefined ? { repo } : {}) };
  if (sub === "stash" && tokens[index + 1] === "list") return { writes: false, ...(repo !== undefined ? { repo } : {}) };
  if (sub === "branch") {
    const write = tokens.some((token) => ["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "--set-upstream-to", "--unset-upstream"].includes(token));
    return { writes: write, ...(repo !== undefined ? { repo } : {}) };
  }
  if (sub === "tag") return { writes: false, ...(repo !== undefined ? { repo } : {}) };
  return { writes: true, ...(repo !== undefined ? { repo } : {}) };
}

/** 拆常见前缀词（最多 4 层）：返回内层命令词，或 fail-closed 理由。 */
function unwrapPrefixes(words: readonly string[]): string[] | string {
  let current = words.slice();
  for (let round = 0; round < 4; round += 1) {
    const head = current[0];
    if (head === undefined || !PREFIX_WORDS.has(head)) return current;
    let rest = current.slice(1);
    if (head === "builtin" || head === "command" || head === "time" || head === "!") {
      if (head === "command" && rest.some((token) => token === "-v" || token === "-V") ) return [];   // 查询而非执行
      rest = rest.filter((token) => !token.startsWith("-"));
    } else if (head === "env") {
      const kept: string[] = [];
      for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i]!;
        if (token === "--") { kept.push(...rest.slice(i + 1)); break; }
        if (token === "-C" || token === "--chdir" || token === "-S") {
          return `${head} 的 ${token} 会改 cwd / 求值（fail-closed）`;
        }
        if (token === "-u" || token === "--unset") { i += 1; continue; }
        if (token.startsWith("-")) continue;
        if (ASSIGNMENT.test(token)) continue;
        kept.push(token);
      }
      rest = kept;
    } else if (head === "nice") {
      if (rest[0] === "-n") rest = rest.slice(2);
      else if (rest[0] !== undefined && /^-\d+$/.test(rest[0])) rest = rest.slice(1);
      rest = rest.filter((token) => !token.startsWith("-"));
    } else if (head === "timeout") {
      const kept: string[] = [];
      for (let i = 0; i < rest.length; i += 1) {
        const token = rest[i]!;
        if (token === "-s" || token === "-k" || token === "--signal" || token === "--kill-after") { i += 1; continue; }
        if (token.startsWith("-")) continue;
        kept.push(token);
      }
      if (kept[0] !== undefined && /^\d+(\.\d+)?[smhd]?$/.test(kept[0])) kept.shift();
      rest = kept;
    } else {                                                        // nohup
      rest = rest.filter((token) => !token.startsWith("-"));
    }
    if (rest.length === 0) return [];
    current = rest;
  }
  return current;
}

/* ───────────────────────── 状态转移 ───────────────────────── */

function newState(cwd: string): WalkState {
  const physical = realPathOf(cwd) ?? cwd;
  return { logicalPwd: cwd, physicalCwd: physical, oldPwd: undefined, dirStack: [], createdDirs: [], createdLinks: [] };
}

/** `cd` 目标是否可用：已存在、或**本命令此前建出**（`mkdir`）/链接指向（`ln -s`）。 */
function knownDirectory(targetLogical: string, state: WalkState): { logical: string; physical: string } | undefined {
  const viaLinks = expandCreatedSymlinks(targetLogical, state.createdLinks);
  if (isExistingDirectory(viaLinks)) {
    const physical = realPathOf(viaLinks);
    if (physical !== undefined) return { logical: targetLogical, physical };
  }
  for (const created of state.createdDirs) {
    if (created.logical === targetLogical || created.physical === viaLinks) return { logical: targetLogical, physical: created.physical };
  }
  return undefined;
}

/**
 * 把“穿过**本命令刚建出、还没落盘**的目录”的路径解析成可判定的真实路径（M1 的根因）。
 *
 * `realPathOf` 在 `<cwd>/d/../leak` 上会失败（`d` 还没建）：它从目标往上找存在的祖先，找不到 `d` 就把
 * `d/..` 当字面段又拼回去。这里先用 createdDirs 找到**最长的已建前缀**，从它的 physical 位置继续按段
 * 处理（`..` 弹一级），再对结果做 realPathOf（不存在则返回词法结果，与写目标语义一致）。
 */
function resolveThroughCreated(abs: string, createdDirs: { logical: string; physical: string }[]): string {
  const direct = realPathOf(abs);
  if (direct !== undefined) return direct;
  const hit = createdDirs
    .filter((entry) => abs === entry.physical || abs.startsWith(`${entry.physical}/`))
    .sort((a, b) => b.physical.length - a.physical.length)[0];
  if (hit === undefined) return abs;
  let base = hit.physical;
  const rest = abs.slice(hit.physical.length).split("/").filter((part) => part !== "");
  for (const part of rest) {
    if (part === "..") base = dirname(base);
    else if (part !== ".") base = `${base}/${part}`;
  }
  return realPathOf(base) ?? base;
}

/**
 * 处理一个段：产出事件 + 更新状态。返回字符串 = fail-closed 理由（拒绝）。
 * **状态字段只在这里（与调用它的 walk）被赋值**——结构测试的判据。
 */
function step(
  segment: RawSegment, state: WalkState, vars: Map<string, string>, osHome: string,
  events: WalkEvent[], scans: string[], depth: number,
): string | undefined {
  // 变量展开（只展开本命令此前字面赋值过的名字；剩余 `$` 表示来源不明）
  const expanded = expandVariables(segment.text, vars);
  const tokens = tokenize(expanded);
  for (const [name, value] of assignmentsOf(tokens)) vars.set(name, value);
  // 去掉前导赋值词（`P=x cmd`）
  let start = 0;
  while (start < tokens.length && ASSIGNMENT.test(tokens[start]!)) start += 1;
  const words = tokens.slice(start);
  if (words.length === 0) return undefined;
  // 重定向不属于“命令词”：`pushd d >/dev/null` 的 `>/dev/null` 不能被当成 pushd 的第二个参数
  const commandWords: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (/^\d*(>>?|<)$/.test(word)) { i += 1; continue; }
    if (/^\d*(>>?|<)/.test(word)) continue;
    commandWords.push(word);
  }
  if (commandWords.length === 0) return undefined;
  const unwrapped = unwrapPrefixes(commandWords);
  if (typeof unwrapped === "string") return unwrapped;
  if (unwrapped.length === 0) return undefined;
  const inner = unwrapped;
  const command = inner[0]!;

  // fail-closed：不认识的“会改变状态”的构造
  if (FORBIDDEN_COMMANDS.has(command)) {
    return `不支持的构造：${command}（可能执行任意命令 / 改变状态）`;
  }
  if (CONTROL_KEYWORDS.has(command)) {
    return `不支持的控制结构：${command}（内部可能藏任意 cd / 写操作）`;
  }

  // 文档 §1②：`cd "$D"` / `pushd "$D"` 这类“变量展开得出的路径”一律 fail-closed——
  // 变量可能来自环境，静态展开不出来；展开得出来也不判（猜来源就是 D1/D2 的根因）。
  if (command === "cd" || command === "pushd") {
    const rawTokens = tokenize(segment.text);
    if (rawTokens.some((token) => token.includes("$"))) {
      return `${command} 的目标含变量/命令展开（${rawTokens.find((token) => token.includes("$")) ?? ""}）（fail-closed）`;
    }
  }

  const physicalCwd = state.physicalCwd;
  const emitRead = (raw: string) => {
    if (raw === "" || raw.startsWith("-") || raw.includes("$") || raw.startsWith("&")) return;
    events.push({ kind: "read", raw: resolveThroughCreated(expandCreatedSymlinks(shellLandingPathOf(raw, physicalCwd, osHome), state.createdLinks), state.createdDirs), cwd: physicalCwd, segment: segment.text });
  };
  const emitWrite = (raw: string) => {
    if (raw === "" || raw.startsWith("-") || raw.includes("$") || raw.startsWith("&")) return;
    events.push({ kind: "write", raw: resolveThroughCreated(expandCreatedSymlinks(shellLandingPathOf(raw, physicalCwd, osHome), state.createdLinks), state.createdDirs), cwd: physicalCwd, segment: segment.text });
  };

  // 读事件：命令词之后的每个非旗标 token（含裸名，D5）
  for (const token of inner.slice(1)) emitRead(token);

  // 写事件：重定向 / 写类命令 / sed -i / dd / 解释器引号
  for (const target of redirectTargets(expanded)) emitWrite(target);
  if (WRITE_COMMANDS.has(command)) {
    if (command === "mkdir") {
      const parsed = parseMkdirInvocation(inner.slice(1));
      if ("error" in parsed) return parsed.error;
      for (const dir of parsed.dirs) emitWrite(dir);
      recordCreatedDirs(parsed.dirs, parsed.parents, state, osHome);
    } else {
      const args = inner.slice(1).filter((token) => !token.startsWith("-"));
      if (["mv", "cp", "ln", "install"].includes(command)) {
        const dest = args.at(-1);
        if (dest !== undefined) emitWrite(dest);
      } else {
        for (const arg of args) emitWrite(arg);
      }
      if (command === "ln" && inner.some((token) => /^-[a-zA-Z]*s/.test(token))) {
        state.createdLinks.push(...createdSymlinksFor(segment.text, physicalCwd, osHome));
      }
    }
  }
  if (/(^|\s)sed\s+(-[a-zA-Z]*i|--in-place)/.test(expanded) || /(^|\s)perl\s+-[a-zA-Z]*i/.test(expanded)) {
    const last = inner.at(-1);
    if (last !== undefined) emitWrite(last);
  }
  for (const match of expanded.matchAll(/of=("[^"]+"|'[^']+'|\S+)/g)) {
    const raw = match[1]?.replace(/^["']|["']$/g, "");
    if (raw !== undefined) emitWrite(raw);
  }
  if (INTERPRETER.test(command) && inner.some((token) => token === "-c" || token === "-e" || token === "--eval")) {
    for (const raw of quotedPaths(segment.text)) emitWrite(raw);
  }

  // git 写操作（是否在 Task 工作区由写守卫判）
  if (command === "git") {
    const verdict = gitVerdict(expanded);
    if (verdict.writes) {
      const repo = expandCreatedSymlinks(shellLandingPathOf(verdict.repo ?? ".", physicalCwd, osHome), state.createdLinks);
      events.push({ kind: "git-write", repo, cwd: physicalCwd, segment: segment.text });
    }
  }

  // 改变 cwd 的内建：cd / pushd / popd
  if (command === "cd" || command === "pushd" || command === "popd") {
    const update = applyCwdCommand(command, inner.slice(1), state, osHome);
    if (typeof update === "string") return update;
    return undefined;
  }

  // 嵌套 shell：`bash script` / `bash -c '…'`（子进程：事件保留，状态不回流）
  if (SHELLS.has(command)) {
    const parsedShell = parseShellInvocation(inner.slice(1));
    if (parsedShell.kind === "error") return parsedShell.reason;
    if (parsedShell.kind === "none") return undefined;          // --help/--version/交互 shell：不执行命令
    if (parsedShell.kind === "command") {
      const nested = walkCommand({ command: parsedShell.inner, cwd: physicalCwd, osHome, depth: depth + 1 });
      if (!nested.ok) return nested.reason;
      events.push(...nested.events);
      scans.push(...nested.scans);
      return undefined;
    }
    const script = parsedShell.script;
    if (script.includes("$")) return `脚本路径含未展开变量：${script}（fail-closed）`;
    const real = realPathOf(expandCreatedSymlinks(shellLandingPathOf(script, physicalCwd, osHome), state.createdLinks));
    if (real === undefined || !existsSync(real)) return undefined;  // bash 自己也会报 not found
    let body: string;
    try {
      body = readFileSync(real, "utf8");
    } catch {
      return `脚本存在但读不了：${script}（fail-closed）`;
    }
    const nested = walkCommand({ command: body, cwd: dirname(real), osHome, depth: depth + 1 });
    if (!nested.ok) return nested.reason;
    events.push(...nested.events);
    scans.push(...nested.scans);
  }
  return undefined;
}

/**
 * `mkdir` 建出的目录：logical 与 physical 两份（供后续 `cd` 认；M1 的根因就在只认已存在的）。
 *
 * 真实语义（用户 2026-12-23 收口）：
 * - `-p`：每一级前缀都建 → 全记；
 * - 无 `-p`：父不存在（也不在本命令此前建出的目录里）→ 该目录建失败 → **一并不记**；
 * - 叶子已存在（目录则本来就在；文件则 mkdir 报错）→ 不记为“新建”；
 * - 选项值（`-m 755` 的 `755`）在 `parseMkdirInvocation` 里已被吃掉，不会走到这里。
 */
function recordCreatedDirs(dirs: readonly string[], parents: boolean, state: WalkState, osHome: string): void {
  for (const arg of dirs) {
    if (arg.includes("$")) continue;
    const logicalAbs = resolve(shellLandingPathOf(arg, state.logicalPwd, osHome));
    const physicalAbs = resolve(expandCreatedSymlinks(shellLandingPathOf(arg, state.physicalCwd, osHome), state.createdLinks));
    const logicalParts = logicalAbs.split("/").filter((part) => part !== "");
    const physicalParts = physicalAbs.split("/").filter((part) => part !== "");
    const recordAt = (i: number): void => {
      const logical = `/${logicalParts.slice(0, i).join("/")}`;
      const tail = logicalParts.length - i;
      const physical = physicalParts.length > tail ? `/${physicalParts.slice(0, physicalParts.length - tail).join("/")}` : physicalAbs;
      if (!state.createdDirs.some((entry) => entry.logical === logical)) state.createdDirs.push({ logical, physical });
    };
    if (parents) {
      for (let i = 2; i <= logicalParts.length; i += 1) recordAt(i);
      continue;
    }
    // 无 -p：父必须在盘上、或在本命令此前建出
    const parentLogical = logicalParts.slice(0, -1).join("/");
    const parentPath = parentLogical === "" ? "/" : `/${parentLogical}`;
    const parentKnown = isExistingDirectory(parentPath)
      || state.createdDirs.some((entry) => entry.logical === parentPath || entry.physical === parentPath);
    if (!parentKnown) continue;
    if (isExistingDirectory(logicalAbs)) continue;               // 已存在
    if (existsSync(logicalAbs)) continue;                        // 同名文件：mkdir 报错
    recordAt(logicalParts.length);
  }
}

/** `ln -s src dest` 创建的链接（dest 相对 physical cwd；相对 src 按链接所在目录解析）。 */
function createdSymlinksFor(segment: string, cwd: string, osHome: string): CreatedSymlink[] {
  const tokens = tokenize(segment);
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
    const link = sources.length === 1 ? dest : `${dest}/${source.split("/").at(-1) ?? source}`;
    links.push({ link, target: shellLandingPathOf(source, dirname(link), osHome) });
  }
  return links;
}

type ShellInvocation =
  | { kind: "command"; inner: string }
  | { kind: "script"; script: string }
  | { kind: "none" }
  | { kind: "error"; reason: string };

/**
 * `bash` 的选项解析（getopt 语义）：`-lc` 的 `c` 取**下一个 token** 作命令串；`-o`/`-O` 取一个值；
 * 不认得的选项 → fail-closed（用户 2026-12-23：`-o pipefail` 被当成命令串是 bug，不是绕）。
 */
function parseShellInvocation(args: readonly string[]): ShellInvocation {
  let i = 0;
  while (i < args.length) {
    const token = args[i]!;
    if (token === "--") {
      i += 1;
      return i < args.length ? { kind: "script", script: args[i]! } : { kind: "none" };
    }
    if (token.startsWith("--")) {
      if (["--noprofile", "--norc", "--posix", "--login", "--verbose", "--restricted"].includes(token)) { i += 1; continue; }
      if (token === "--help" || token === "--version") return { kind: "none" };
      return { kind: "error", reason: `bash 的选项 ${token} 未建模（fail-closed）` };
    }
    if (token.startsWith("-") && token !== "-") {
      const chars = token.slice(1);
      let wantsCommand = false;
      let takesValue = false;
      for (const ch of chars) {
        if (ch === "c") wantsCommand = true;
        else if (ch === "o" || ch === "O") takesValue = true;
        else if (!"abefhkmnptuvxldi".includes(ch)) {
          return { kind: "error", reason: `bash 的选项 -${ch} 未建模（fail-closed）` };
        }
      }
      i += 1;
      if (takesValue) {
        if (i >= args.length) return { kind: "error", reason: "bash -o/-O 缺值（fail-closed）" };
        i += 1;
      }
      if (wantsCommand) {
        if (i >= args.length) return { kind: "error", reason: "bash -c 缺命令串（fail-closed）" };
        return { kind: "command", inner: args[i]! };
      }
      continue;
    }
    return { kind: "script", script: token };
  }
  return { kind: "none" };
}

/** `mkdir` 的选项解析：`-p`/`--parents`；`-m/--mode` 取一个值（不是目录）；不认得的选项 → fail-closed。 */
function parseMkdirInvocation(args: readonly string[]): { dirs: string[]; parents: boolean } | { error: string } {
  const dirs: string[] = [];
  let parents = false;
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") { dirs.push(...args.slice(i + 1)); break; }
    if (token === "-p" || token === "--parents") { parents = true; continue; }
    if (token === "-v" || token === "--verbose") continue;
    if (token === "-m" || token === "--mode") {
      if (i + 1 >= args.length) return { error: "mkdir -m 缺值（fail-closed）" };
      i += 1;
      continue;
    }
    if (/^-m./.test(token) || token.startsWith("--mode=")) continue;
    if (token.startsWith("-")) return { error: `mkdir 的选项 ${token} 未建模（fail-closed）` };
    dirs.push(token);
  }
  return { dirs, parents };
}

/** `cd` / `pushd` / `popd`：复刻 bash 默认 logical 语义；无法建模的变体 fail-closed。 */
function applyCwdCommand(command: string, args: readonly string[], state: WalkState, osHome: string): string | undefined {
  const positionals: string[] = [];
  let physical = false;
  let endOfFlags = false;
  for (const arg of args) {
    if (!endOfFlags && arg === "--") { endOfFlags = true; continue; }
    if (!endOfFlags && arg.startsWith("-") && arg !== "-") {
      if (command !== "cd") return `${command} 的旗标 ${arg} 未建模（fail-closed）`;
      if (arg === "-L") { physical = false; continue; }
      if (arg === "-P") { physical = true; continue; }
      if (/^-L*P*$/.test(arg) || /^-P*L*$/.test(arg)) { physical = arg.includes("P"); continue; }
      return `cd 的旗标 ${arg} 未建模（fail-closed）`;
    }
    positionals.push(arg);
  }
  if (command === "popd") {
    if (positionals.length > 0) return "popd 的参数未建模（fail-closed）";
    const target = state.dirStack.pop();
    if (target === undefined) return undefined;                 // bash: directory stack empty（无变化）
    const known = knownDirectory(target, state);
    if (known === undefined) return undefined;
    state.oldPwd = state.logicalPwd;
    state.logicalPwd = physical ? known.physical : target;
    state.physicalCwd = known.physical;
    return undefined;
  }
  if (positionals.length > 1) return `${command} 的参数个数未建模（fail-closed）`;
  let target: string;
  if (command === "pushd") {
    if (positionals.length === 0) return "pushd（无参数）未建模（fail-closed）";
    target = positionals[0]!;
    if (target.startsWith("+") || target.startsWith("-") && /^[+-]\d+$/.test(target)) {
      return "pushd 的栈序号未建模（fail-closed）";
    }
  } else if (positionals.length === 0) {
    target = "~";                                                // bash: cd → HOME
  } else {
    target = positionals[0]!;
  }
  if (target.includes("$")) return `cd 到变量/命令展开的路径（${target}）未建模（fail-closed）`;
  // 用户 2026-12-23：cwd 变更目标必须是字面路径——`cd d*` 这类 glob 正常人不写
  if (/[*?\[\]{}]/.test(target)) return `cd 目标含 glob（${target}）（fail-closed）`;
  if (target === "-") {
    if (state.oldPwd === undefined) return undefined;            // OLDPWD 未设：cd 失败
    target = state.oldPwd;
  }
  let landing: string;
  try {
    landing = shellLandingPathOf(target, state.logicalPwd, osHome);
  } catch {
    return `cd 目标解析不了：${target}`;
  }
  // bash 的 logical cd 先把参数**词法规范化**（`cd link && cd ..` 的 `..` 按 $PWD 字符串退一级），
  // 再 chdir 到规范化后的串（内核跟链接）。所以目标判定与 logicalPwd 都用 `resolve(landing)`。
  const newLogical = resolve(landing);
  const known = knownDirectory(newLogical, state);
  if (known === undefined) return undefined;                     // cd 失败：PWD 不变（bash 语义）
  if (command === "pushd") state.dirStack.push(state.logicalPwd);
  state.oldPwd = state.logicalPwd;
  state.logicalPwd = physical ? known.physical : newLogical;
  state.physicalCwd = known.physical;
  return undefined;
}

/* ───────────────────────── 入口 ───────────────────────── */

/**
 * 顺序走一条命令，产出有序事件；遇到无法建模且**会改变状态**的构造 → fail-closed。
 *
 * 这是 bash 侧**唯一**的状态机：`decideBash` 与 `bashReadVerdict` 都只消费它的事件。
 */
export function walkCommand(input: WalkCommandInput): WalkResult {
  const depth = input.depth ?? 0;
  if (depth > MAX_DEPTH) return { ok: false, reason: "嵌套脚本/子 shell 超过上限（fail-closed）", segment: input.command.slice(0, 120) };
  const osHome = input.osHome ?? (process.env.HOME ?? "/");
  const split = splitCommand(input.command);
  if ("error" in split) return { ok: false, reason: split.error, segment: split.segment };

  // 管道：两侧各是子 shell，cd 不回流——只要管道里有改变 cwd 的命令就无法静态建模
  for (let i = 0; i < split.segments.length; i += 1) {
    const segment = split.segments[i]!;
    const next = split.segments[i + 1];
    const inPipe = segment.sepBefore === "pipe" || next?.sepBefore === "pipe";
    if (inPipe) {
      const first = tokenize(expandVariables(segment.text, new Map()))[0];
      if (first === "cd" || first === "pushd" || first === "popd") {
        return { ok: false, reason: "管道里改变 cwd（子 shell 语义未建模）", segment: segment.text };
      }
    }
  }

  const state = newState(input.cwd);
  const events: WalkEvent[] = [];
  const scans: string[] = [...split.scans];
  const vars = new Map<string, string>();
  for (const segment of split.segments) {
    scans.push(segment.text);
    const failure = step(segment, state, vars, osHome, events, scans, depth);
    if (failure !== undefined) return { ok: false, reason: failure, segment: segment.text };
  }
  return { ok: true, events, scans };
}
