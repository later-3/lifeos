// `PATH_RULES` → macOS seatbelt（SBPL）profile（0068 · P2 的核心：同一张表，两个执行层）。
//
// 形状对齐 srt 的 `generateSandboxProfile`（`reference/sandbox-runtime/src/sandbox/macos-sandbox-utils.ts:484`）：
// `(deny default)` 打底 → essentials → 读（宽 allow 后逐条 deny）→ 写（allow-only，再补 deny）→ 网络。
//
// 为什么读用"宽 allow + deny 表"而不是 allow-list：读的边界就是 `PATH_RULES` 的 deny 集；反过来列 allow
// 等于把系统路径（/usr、/System、node、pnpm store…）全抄一遍，漏一个就是随机坏。
// 写必须 allow-only：写是"能不能改这台机器"，只有 cwd / 自己的层 / TMPDIR 该有。
//
// 顺序的要害（A8）：**宽 allow 必须在该层的 deny 之前**——seatbelt 后匹配者胜，反了就不生效。
import { realpathSync, readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  pathRuleAccessOf, PATH_RULES, sandboxRegexOf, type PathRule, type PathSubject,
} from "../authorize/path.ts";

export type SandboxNetwork = "deny" | "allow";

export type SandboxProfileInput = {
  /** 这一轮的真实主体（0065/0067 同一套归约的结果）。 */
  subject: PathSubject;
  /** 会话 cwd（工具的工作目录）。 */
  cwd: string;
  /** 主体是 agent 时的 agentId（写允许集里"自己的层"要用）。 */
  agentId?: string;
  /**
   * 本轮的 **Task 工作区**（Task 0011）：会话指针指向某个 Task 时由 `wrapBashCommand` 传入；
   * 写根里加它，才能让"会话 cwd = 主仓、但工作在 Task 里"的轮次写得进自己的工作区。
   * 无 Task（默认 Task 之外的普通会话 / 没有指针）→ undefined，不加任何路径。
   */
  taskWorktree?: string;
  network: SandboxNetwork;
  lifeosHome: string;
  osHome: string;
  /** 只为测试注入。 */
  rules?: readonly PathRule[];
};

/**
 * 规范化成 seatbelt 认的路径：macOS 上 `/var` 是 `/private/var` 的符号链接，`(subpath "/var/…")`
 * **匹配不到**实际访问（内核看到的是 `/private/var/…`）——必须 realpath。
 * 实测：不 realpath 时 deny 整块失效（guest 能读 config、agent 能读 ~/.ssh），这是 0068 的 A9 抓出来的。
 */
const canonical = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

const q = (path: string): string => `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * SBPL 里用的是 POSIX ERE：`\/` 不是标准写法（RegExp#source 会把 `/` 转义成 `\/`，那是给 JS 字面量用的）。
 * 这里把 `\/` 还原成 `/`，profile 才是 seatbelt 能直接吃的内容。
 */
const sbplRegexSource = (regex: RegExp): string => regex.source.replace(/\\\//g, "/");

const regexRule = (action: "file-read*" | "file-write*", regex: RegExp, ruleId: string): string[] => [
  `(deny ${action}`,
  `  (regex #"${sbplRegexSource(regex)}")`,
  `  (with message "lifeos-sandbox:${ruleId}"))`,
];

/**
 * 规则对该主体的读/写是否被拒。`self` 规则（memory）没有捕获上下文：按"整条先 deny、再 allow 自己"处理，
 * 返回 "self" 让调用方补 allow——与 `pathRuleAccessOf` 的语义一致，但表达成 profile 需要两段。
 */
function coverageOf(rule: PathRule, subject: PathSubject): "allow" | "deny" | "self" {
  const access = pathRuleAccessOf(rule, subject, []);
  if (access === "rw") return "allow";
  if (access === "read") return "self";
  return "deny";
}

/** essentials：抄 srt 的类别（Chrome 沙箱同源，macos-sandbox-utils.ts:489–660 全量）。
 *  0006/0007 逐轮补齐：Chromium headless 在 `(deny default)` 下缺一类就崩——
 *  首轮六条（多进程生命线）不够，真机验证后按 srt 全量补齐：
 *  - iokit-open IOSurfaceRootUserClient：图形表面分配，缺了 SEGV_ACCERR（0007 真机实测）；
 *  - ipc-posix-sem：进程同步信号量；sysctl-write kern.tcsm_enable：V8 线程计算；
 *  - /dev/urandom 等 ioctl：熵源；mach-register：crashpad bootstrap_check_in。
 */
const ESSENTIALS = [
  "(allow process*)",
  "(allow process-exec)",
  "(allow process-fork)",
  "(allow process-info* (target same-sandbox))",
  "(allow mach-priv-task-port (target same-sandbox))",
  "(allow mach-register)",
  "(allow ipc-posix-shm)",
  "(allow ipc-posix-sem)",
  "(allow user-preference-read)",
  "(allow signal)",
  "(allow file-read*)",
  "(allow sysctl-read)",
  "(allow sysctl-write (sysctl-name \"kern.tcsm_enable\"))",
  "(allow mach-lookup)",
  "(allow ipc-posix*)",
  "(allow system-socket)",
  "(allow distributed-notification-post)",
  "(allow iokit-get-properties)",
  "(allow iokit-open",
  "  (iokit-registry-entry-class \"IOSurfaceRootUserClient\")",
  "  (iokit-registry-entry-class \"RootDomainUserClient\")",
  "  (iokit-user-client-class \"IOSurfaceSendRight\")",
  ")",
  '(allow file-write* (literal "/dev/null"))',
  '(allow file-ioctl (literal "/dev/null"))',
  '(allow file-ioctl (literal "/dev/zero"))',
  '(allow file-ioctl (literal "/dev/random"))',
  '(allow file-ioctl (literal "/dev/urandom"))',
  '(allow file-ioctl (literal "/dev/dtracehelper"))',
  '(allow file-write* (literal "/dev/tty"))',
];

/**
 * git 目录（Task 0002）：从 cwd 向上找 `.git`。
 *
 * - `.git` 是**目录**（普通仓）→ 私有 = 公共 = 它；
 * - `.git` 是**文件**（worktree）→ 读 `gitdir:` 得**私有 gitdir**，再读 `<私有>/commondir`
 *   得**公共 gitdir**（主仓 `.git`）——两者缺一不可：`index.lock` 在私有，`objects/`/`refs/` 在公共；
 * - 向上到根都没有（cwd 不在任何仓库里）→ undefined，白名单保持现状（不新增任何条目）。
 */
export function gitDirsOf(cwd: string): { privateGitDir: string; commonGitDir: string } | undefined {
  let current = canonical(cwd);
  for (;;) {
    const dotGit = join(current, ".git");
    if (existsSync(dotGit)) {
      if (statSync(dotGit).isDirectory()) {
        const dir = canonical(dotGit);
        return { privateGitDir: dir, commonGitDir: dir };
      }
      const gitdirLine = readFileSync(dotGit, "utf8")
        .split("\n")
        .find((line) => line.startsWith("gitdir:"));
      if (gitdirLine === undefined) return undefined;
      const privateGitDir = canonical(resolve(current, gitdirLine.slice("gitdir:".length).trim()));
      let commonGitDir = privateGitDir;
      const commondir = join(privateGitDir, "commondir");
      if (existsSync(commondir)) {
        commonGitDir = canonical(resolve(privateGitDir, readFileSync(commondir, "utf8").trim()));
      }
      return { privateGitDir, commonGitDir };
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * 写操作的四类（Task 0014）：`git merge` 要 unlink 旧文件 + rename 临时文件，
 * 只放 create/data 时它会在 `unable to unlink old …` 上停住（创建可以、替换不行）。
 */
export const WRITE_OPERATION_CLASSES = [
  "file-write-create",
  "file-write-data",
  "file-write-unlink",
  "file-write-mode",
  "file-write-times",
] as const;

/**
 * **规则派生的可写根**（Task 0088，判据唯一）：
 *
 * | 主体 | 可写根 | 依据 |
 * |---|---|---|
 * | `agent` | `agents/<主体 agentId>` | 自己的层（协议 §5.1） |
 * | `owner` | `agents/<会话属主 agentId>` | 用户是该会话 Agent 的属主；用户在**自己发起的轮次**里要能写它的工作区 |
 * | agent/owner | `state/ext` | `PATH_RULES` 的 `ext-state`（owner/agent `rw`，Task 0084） |
 * | agent/owner | `tmp` | 家内临时根（一切归家 C1）：测试入口 wrapper 把 `TMPDIR` 拨到 `tmp/tests/<YYYYMMDD>/<runId>`；写守卫层的 `WRITABLE_PREFIXES` 已放行 `tmp/**`（`src/authorize/path.ts:495`） |
 * | guest/none | 无 | 两者对这些路径都是 `none` |
 *
 * 为什么 owner 用**会话属主**：owner 主体只出现在用户自己发起的轮次，那一轮的会话属于某个 Agent，
 * 写它的工作区是合法能力（历史行为）。
 * 为什么 agent 主体只能用**自己**：`lifeos_schedule_other` 之后可以造出"创建者 ≠ 会话属主"，
 * 用会话属主算 = 创建者拿到受害者目录的写权限（Task 0086 P1-b 的洞）。
 *
 * 回归（Task 0088 实证）：这条曾经只在 `subject.kind === "agent"` 分支里 push，
 * 于是 **owner 主体的写白名单里没有 `agents/<会话属主>`** → 用户直接对话的 Agent 写不了自己的工作区（全 EPERM）。
 */
export function ruleWriteRootsOf(input: SandboxProfileInput): string[] {
  const roots: string[] = [];
  const sessionAgent = (input.agentId ?? "").trim();
  const subjectAgent = input.subject.kind === "agent" ? input.subject.agentId.trim() : "";
  if (subjectAgent !== "") roots.push(resolve(input.lifeosHome, "agents", subjectAgent));
  if (input.subject.kind === "owner" && sessionAgent !== "" && sessionAgent !== subjectAgent) {
    roots.push(resolve(input.lifeosHome, "agents", sessionAgent));
  }
  // 本 Task 工作区（Task 0011）：只有 agent/owner 给；guest/none 保持空。
  if (input.subject.kind === "agent" || input.subject.kind === "owner") {
    const worktree = (input.taskWorktree ?? "").trim();
    if (worktree !== "") roots.push(worktree);
  }
  // 外部工具状态目录（ext-state 对 owner/agent 是 rw；guest/none 是 none → 不给）。
  if (input.subject.kind === "owner" || input.subject.kind === "agent") {
    roots.push(resolve(input.lifeosHome, "state", "ext"));
  }
  // 家内临时根（一切归家 C1）：测试入口 wrapper 把 TMPDIR 拨到 `tmp/tests/<YYYYMMDD>/<runId>`，
  // 写守卫层已放行 `tmp/**`（authorize/path.ts 的 WRITABLE_PREFIXES:tmp）——沙箱层必须同口径，
  // 否则 Agent 会话里跑 `pnpm test` 第一步 mkdir 就 EPERM（feat f-qaw5zxw33ft5 S17 / P0）。
  // guest/none 不给（与 state/ext 同：它们对 tmp 也没有写权利）。
  if (input.subject.kind === "owner" || input.subject.kind === "agent") {
    roots.push(resolve(input.lifeosHome, "tmp"));
  }
  // 参考克隆根（协议 §5.4）：写守卫层已放行 `reference/**`（authorize/path.ts 的
  // WRITABLE_PREFIXES:reference，"外部参考克隆的唯一根"）——沙箱层必须同口径（tmp 同款理由，
  // S17/P0 先例），否则 Agent 会话里 `git clone` 到 `~/.lifeos/reference/` 永远 EPERM
  // （0015 实测，2026-12-25：策略层放行、seatbelt 拒，参考根对 Agent 整体不可用）。
  // guest/none 不给（与 tmp 同：对 reference 无写权利）。
  if (input.subject.kind === "owner" || input.subject.kind === "agent") {
    roots.push(resolve(input.lifeosHome, "reference"));
  }
  return [...new Set(roots.map((root) => canonical(root)))];
}

/**
 * 写允许集（架构师拍板）：cwd + 规则派生的可写根（自己的层 / task worktree / `state/ext` / 家内 `tmp`，
 * 见 `ruleWriteRootsOf`）+ TMPDIR + /dev/null；guest 只有 cwd + TMPDIR。
 * Task 0002 追加：cwd 在 git 仓库内时，**该仓库的 git 元数据**（私有 + 公共 gitdir）也在——
 * `git commit` 要写 index.lock（私有）与 objects/refs（公共），否则平台级阻断所有 Agent 的提交。
 * 只加这一类，不放开别的；主区文件仍不可写（主区不在工作区内）。
 */
function writeAllowPaths(input: SandboxProfileInput): string[] {
  const paths = [canonical(input.cwd)];
  // 规则派生的可写根（唯一派生点，见 `ruleWriteRootsOf`）——不要再在这里手写第二条清单。
  paths.push(...ruleWriteRootsOf(input));
  paths.push(canonical(process.env.TMPDIR ?? "/tmp"));
  const gitDirs = gitDirsOf(input.cwd);
  if (gitDirs !== undefined) paths.push(gitDirs.privateGitDir, gitDirs.commonGitDir);
  // LIFEOS_HOME 本身也是 git 仓（home worktree 的宿主）：home worktree 的提交写 ~/.lifeos/.git。
  // 这是 background 验收「home 与 repo 两条 worktree 都能 commit」的必要条件（会话 cwd 在 repo 时，
  // 上面的 cwd 查找只会放行项目仓的 .git）。guest/none 不给——访客不得写宿主仓的元数据。
  if (input.subject.kind !== "guest" && input.subject.kind !== "none") {
    const homeGitDirs = gitDirsOf(input.lifeosHome);
    if (homeGitDirs !== undefined) paths.push(homeGitDirs.privateGitDir, homeGitDirs.commonGitDir);
  }
  return [...new Set(paths)];
}

/**
 * 生成 profile。
 *
 * 结构（顺序即语义）：
 * 1. `(deny default)` + essentials（含 `(allow file-read*)`）
 * 2. guest/none：`(deny file-read* (subpath LIFEOS))` 整块先拒，再 `(allow file-read* (subpath cwd))`
 *    ——"后 allow 覆盖前 deny"实测成立（0068 反串讲 §1 的探针）。
 * 3. 规则层读：每条对该主体"不可读/只读自己"的规则 → deny（宽 allow 已在 1 里，顺序正确）
 * 4. 写：allow-only（cwd / 规则派生可写根：自己的层·task worktree·state/ext·家内 tmp / TMPDIR / git 元数据），再对表内该主体不可写的规则补 deny（纵深）
 * 5. 网络：默认 loopback 三条；`network === "allow"` 且主体不是 guest/none 时放开 `(allow network*)`
 */
export function buildSandboxProfile(input: SandboxProfileInput): string {
  const rules = input.rules ?? PATH_RULES;
  const home = canonical(input.lifeosHome);
  const cwd = canonical(input.cwd);
  const osHome = canonical(input.osHome);
  const guestLike = input.subject.kind === "guest" || input.subject.kind === "none";
  const profile: string[] = ["(version 1)", '(deny default (with message "lifeos-sandbox"))', "", "; essentials", ...ESSENTIALS];

  // guest 的读边界 = cwd 子树（先整块拒 LIFEOS，再放行 cwd）
  if (guestLike) {
    profile.push("", "; guest: LIFEOS 整块拒，只放行 cwd");
    profile.push(`(deny file-read* (subpath ${q(home)}))`);
    profile.push(`(allow file-read* (subpath ${q(cwd)}))`);
  }

  profile.push("", "; 规则：读");
  for (const rule of rules) {
    const coverage = coverageOf(rule, input.subject);
    if (coverage === "allow") continue;
    profile.push(...regexRule("file-read*", sandboxRegexOf(rule, { home, osHome }), rule.id));
    if (coverage === "self" && input.subject.kind === "agent") {
      // `memory` 规则：整条 deny 之后只把自己那一份放回来（同"后 allow 覆盖前 deny"）。
      profile.push(`(allow file-read* (subpath ${q(resolve(home, "agents", input.subject.agentId, "memory"))}))`);
    }
  }

  profile.push("", "; 规则：写（allow-only）");
  /*
   * Task 0014：写根必须覆盖 **四类操作**（create / data / unlink / rename）。
   *
   * 为什么不能只写 `(allow file-write* …)`：实测 `git merge` 报
   * `unable to unlink old '<file>': Operation not permitted` —— **创建/追加可以，替换/删除不行**，
   * 而 merge 的本质就是 rename 临时文件 + unlink 旧文件。所以四类逐条显式列出
   * （`file-write*` 仍保留，它兑其余子操作：flags/ioctl 等）。
   *
   * 判据仍**单点派生**：可写根只来自 `writeAllowPaths()`（内部的 `ruleWriteRootsOf`），
   * 这里不手写任何目录。
   */
  for (const path of writeAllowPaths(input)) {
    profile.push(`(allow file-write* (subpath ${q(path)}))`);
    for (const operation of WRITE_OPERATION_CLASSES) {
      profile.push(`(allow ${operation} (subpath ${q(path)}))`);
    }
  }
  for (const rule of rules) {
    if (coverageOf(rule, input.subject) === "allow") continue;
    profile.push(...regexRule("file-write*", sandboxRegexOf(rule, { home, osHome }), rule.id));
  }

  profile.push("", "; 网络");
  // loopback：本地测试/开发服务器要它（`pnpm test` 绑 127.0.0.1）。bind/inbound 用 `*:*` 是因为
  // 双栈 socket 的 ::ffff:127.0.0.1 不被 "localhost" 过滤匹配（srt 同款理由，见其 macos-sandbox-utils.ts:672+）。
  profile.push('(allow network-bind (local ip "*:*"))');
  profile.push('(allow network-inbound (local ip "*:*"))');
  profile.push('(allow network-outbound (remote ip "localhost:*"))');
  // unix socket（Task 0083）：Chrome ProcessSingleton 要在 $TMPDIR 下 bind SingletonSocket
  // （$TMPDIR/com.google.chrome.for.testing.*/SingletonSocket），bind EPERM → exit 21，
  // 23 个显式 executablePath 的门禁脚本起不来（architect 实测文档 §1 P2/P4）。
  // unix socket 的地址不是 ip，上面的 (local ip "*:*") 匹配不到它 → 必须单列。
  // 更严形态：只放 TMPDIR 子路径下的 unix socket——Chrome 的 socket 全在 TMPDIR，
  // /var/run/docker.sock 等本机服务 socket 不在放行面内；unix socket 到不了外网，
  // 不影响 network-outbound 对外的拒（sandbox-e2e A2 不变）。
  const tmpdir = canonical(process.env.TMPDIR ?? "/tmp");
  profile.push(`(allow network-bind (local unix-socket (subpath ${q(tmpdir)})))`);
  profile.push(`(allow network-inbound (local unix-socket (subpath ${q(tmpdir)})))`);
  profile.push(`(allow network-outbound (remote unix-socket (subpath ${q(tmpdir)})))`);
  if (input.network === "allow" && !guestLike) profile.push("(allow network*)");

  return `${profile.join("\n")}\n`;
}

/** profile 的稳定指纹（缓存文件名用它；同一主体+网络+目录 → 同一份文件）。 */
export function sandboxProfileKey(input: SandboxProfileInput): string {
  return [input.subject.kind, input.subject.kind === "agent" ? input.subject.agentId : "", resolve(input.cwd), input.lifeosHome, input.osHome, input.network]
    .join("|");
}
