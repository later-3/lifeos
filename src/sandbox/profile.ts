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
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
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

/** essentials：抄 srt 的类别（Chrome 沙箱同源），先给最小集；跑不动再按现象补。 */
const ESSENTIALS = [
  "(allow process*)",
  "(allow signal)",
  "(allow file-read*)",
  "(allow sysctl-read)",
  "(allow mach-lookup)",
  "(allow ipc-posix*)",
  "(allow system-socket)",
  '(allow file-write* (literal "/dev/null"))',
  '(allow file-ioctl (literal "/dev/null"))',
  '(allow file-write* (literal "/dev/tty"))',
];

/** 写允许集（架构师拍板）：cwd + 自己的层 + TMPDIR + /dev/null；guest 只有 cwd + TMPDIR。 */
function writeAllowPaths(input: SandboxProfileInput): string[] {
  const paths = [canonical(input.cwd)];
  if (input.subject.kind === "agent" && input.agentId !== undefined && input.agentId !== "") {
    paths.push(canonical(resolve(input.lifeosHome, "agents", input.agentId)));
  }
  paths.push(canonical(process.env.TMPDIR ?? "/tmp"));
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
 * 4. 写：allow-only（cwd / 自己的层 / TMPDIR），再对表内该主体不可写的规则补 deny（纵深）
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
  for (const path of writeAllowPaths(input)) profile.push(`(allow file-write* (subpath ${q(path)}))`);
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
  if (input.network === "allow" && !guestLike) profile.push("(allow network*)");

  return `${profile.join("\n")}\n`;
}

/** profile 的稳定指纹（缓存文件名用它；同一主体+网络+目录 → 同一份文件）。 */
export function sandboxProfileKey(input: SandboxProfileInput): string {
  return [input.subject.kind, input.subject.kind === "agent" ? input.subject.agentId : "", resolve(input.cwd), input.lifeosHome, input.osHome, input.network]
    .join("|");
}
