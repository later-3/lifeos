// 路径权限的**唯一判据**（0063）：哪个身份能对哪个路径做什么。
//
// ## 为什么是"声明表 + 一个函数"而不是散落的正则
//
// 此前同一件事有两套答案：`tool-guard` 只拦 `sessions/`、`/api/fs` 自己判"非主人不许碰家目录"、
// `write-guard` 另有一张 `PROGRAM_ONLY` 清单 —— 加一个受保护目录要改三处，漏一处就是洞
// （2026-12-17 实测：访客 `read ~/.lifeos/config/models.json` 能拿到明文 API key）。
// 现在：**受保护目录只在 `PATH_RULES` 里出现一次**；工具读、工具写、`/api/fs` 三个调用点都只调
// `pathPolicy()`，`canSee()` 的 `{type:"path"}` 也分发到它。
//
// ## 威胁模型（必须写清，别把"纵深"当"硬边界"）
//
// - **guest / 外部用户 = 不可信**：严格受限 —— 表内规则 + 可访问根（roots）之外一律拒；
// - **owner / agent（我们自己的 AI）= 可信**：默认放行（agent 有 `bash`，只收窄 read 不收窄 shell
//   是假防护）。表内对 agent 的 `none` 仍生效——那是**纵深**，不是硬边界；
//   agent 的 shell 边界是独立问题（todo #170），本机制不宣称封住它。
//
// ## 默认与失败方向
//
// - 命中规则 → 按表：`rw` 读写、`read` 只读、`none` 全拒；同一条路径命中多条时取**最具体**的那条
//   （见 `specificityOf`：`memory-runtime` 必须先于 `memory`）；**同具体度**依次按"更严者胜"
//   （none < read < rw）与 `rule.id` 字典序定——**结果与规则在表里的顺序无关**（0067 · A4）；
// - 不命中：owner `rw`；agent 放行；guest 仅当落在 `roots` 内；`none` 拒；
// - **fail-closed**：路径不是绝对路径、主体认不出、规则表坏了 → **拒**（并记 warn，不静默放行）。
//
// ## 两种 pattern 形态（0067 · A2）
//
// - **相对**（`config/**`）：相对 **LIFEOS home**（`resolveHome()`），既有规则全部是这种；
// - **绝对**（`~/.ssh/**`、`$HOME/…`、`/abs/…`）：`~`/`$HOME`/`${HOME}` 展开成 **OS home**（`os.homedir()`）。
//   先有这条，家目录之外的凭据路径（`~/.ssh/id_rsa`）才有边界——否则 `homeRelative()` 返回 undefined
//   就走"owner/agent 一律放行"，P2 的沙箱 profile 也无从由表生成。
//
// 每个通道是否真生效**不写在 `Decision` 里**，而是规则自己声明 `channels`（`enforced` / `planned`）；
// `test/path-channels.test.mjs` 对"规则 × 通道"跑真实入口，声明 enforced 而实测放行 = 红（A3）。
//
// ## 可写前缀（coder 0007）
//
// 写守卫判据 ④「哪些主区位置不经合并也能写」的放行来源也在本文件：`WRITABLE_PREFIXES` + 本表对主体给 `rw` **且属于运行数据类**的行
// （白名单 `RUNTIME_DATA_RULES`，默认不收），
// 经 `writableAreaOf()` 一个入口查。**不问 git 的忽略表**（授权判据的输入分级，见该节注释）。
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import type { Principal } from "../identity.ts";
import { resolveHome } from "../home.ts";
import { log } from "../logging.ts";
import type { Action, Decision } from "./types.ts";

export type PathAccess = "rw" | "read" | "none";

/** 主体（与 `tool-guard` 的 Actor 同构；`pathSubjectOf` 从 Principal 转）。 */
export type PathSubject =
  | { kind: "owner" }
  | { kind: "agent"; agentId: string }
  | { kind: "guest" }
  | { kind: "none" };

/** agent 的取值里 `self` = 通配段等于 `subject.agentId` 时按**只读**。 */
export type PathRuleAllow = PathAccess | "self";

/**
 * 通道 = 这条规则在哪个执行层真生效（0067 · A3）。**数据**，不是文档段落——
 * P2 的沙箱 profile 直接消费它（`sandbox` 本轮只占位：`planned`）。
 */
export type PathChannel = "tool-read" | "tool-write" | "api-fs" | "bash-read" | "bash-write" | "sandbox";
/** `enforced` = 该通道走 `pathPolicy` 且被测试证明拦得住；`planned` = 声明了但本轮不声称生效。 */
export type PathCoverage = "enforced" | "planned";

/** 全部通道（顺序就是测试遍历顺序；新增通道必须同时给每条规则补一格）。 */
export const PATH_CHANNELS: readonly PathChannel[] = ["tool-read", "tool-write", "api-fs", "bash-read", "bash-write", "sandbox"];

/**
 * 进程隔离用的二进制（0068 · P2）：macOS 的 `/usr/bin/sandbox-exec`。
 * 取不到 = 该平台没有可用的 OS 沙箱（Linux 需要 bubblewrap、Windows 没有）→ `channels.sandbox = "planned"`。
 * 为什么在**数据层**判：`channels` 是"这条规则在哪层真生效"的声明，不允许在没做的平台上写 enforced。
 */
export const sandboxBinaryOf = (): string | undefined =>
  process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? "/usr/bin/sandbox-exec" : undefined;

export const sandboxCoverage = (): PathCoverage => (sandboxBinaryOf() !== undefined ? "enforced" : "planned");

/** 五条通道接在 `pathPolicy` 上；`sandbox` 在支持的平台上由 `src/sandbox/*` 真执行（0068）。 */
export const enforcedChannels = (): Record<PathChannel, PathCoverage> => ({
  "tool-read": "enforced", "tool-write": "enforced", "api-fs": "enforced",
  "bash-read": "enforced", "bash-write": "enforced", sandbox: sandboxCoverage(),
});

export type PathRule = {
  /** 命中后进拒绝理由（"path rule <id>"）；测试按它断言"被哪条规则拒的"。 */
  id: string;
  /**
   * POSIX 通配：`**` = 任意尾、`*` = 一段、`{a,b}` = 枚举。
   * **相对或绝对**：不带前缀 → 相对 LIFEOS home；`~`/`$HOME`/`${HOME}`/`/` 开头 → 绝对（展开 OS home）。
   */
  pattern: string;
  allow: {
    owner: PathRuleAllow;
    agent: PathRuleAllow;
    guest: PathRuleAllow;
    none: PathRuleAllow;
  };
  /** 这条规则在哪些通道生效（每条规则必须写全 6 个键，见 `PATH_CHANNELS`）。 */
  channels: Record<PathChannel, PathCoverage>;
  /** 人话理由（进拒绝原因）。**证据级别写在这里**：A = 有参考实现/实测，B = 推断（别写成"参考如此"）。 */
  why: string;
};

/**
 * 声明表 —— **受保护路径只在这里出现一次**。加一个受保护目录 = 加一行（`test/path-policy.test.mjs`
 * 的"加一行即生效"就是这条的机器判据：`pathPolicy(..., { rules })` 注入后判定变化，不改任何分支）。
 *
 * 每行与既有实现的对应关系（迁移来源，避免"顺手改语义"）：
 * - `config/state/users`：`/api/fs` 原来的"非主人不许碰家目录"与 `write-guard` 的 PROGRAM_ONLY；
 * - `sessions`：`tool-guard` 原来的 `SESSIONS_SEGMENT`（**含主人**，程序专属）；
 * - `memory-runtime`：write-guard 的 PROGRAM_ONLY 四条（写坏 = 记忆丢失）；
 * - `memory`：新增只读行（agent 读自己的记忆），`self` = 该 `*` 等于自己的 agentId；
 * - `worktree-marker`：write-guard 的 PROGRAM_ONLY 最后一条（伪造工作区的第一步）。
 */
export const PATH_RULES: readonly PathRule[] = [
  {
    id: "config", pattern: "config/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "配置目录（models.json 含明文 API key、认证配置）：只有主人可读写，配模型请用 PUT /api/agents/<id>/config",
  },
  {
    id: "state", pattern: "state/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "运行状态目录（数据库、索引、审计）：程序专属",
  },
  {
    id: "ext-state", pattern: "state/ext/**",
    allow: { owner: "rw", agent: "rw", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "外部工具状态目录（agent-reach/gh/yt-dlp 的 HOME 重定向落点，Task 0084）：各工具互不干扰、统一在 Life OS 下；位置 state/ext/ 与 0085 包装层共用（具体度高于 state/**，匹配按具体度优先，表内顺序无关）",
  },
  {
    id: "users", pattern: "users/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "用户层（每用户的知识/日记/待办）：只有主人可读写",
  },
  {
    id: "sessions", pattern: "agents/*/projects/*/sessions/**",
    allow: { owner: "none", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "会话文件是**程序专属**（含主人）：里面是对话原文，读会话请用 lifeos_session_read 或界面",
  },
  {
    id: "backup", pattern: "backup/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "运行数据快照（lifeos_snapshot 的产物）：里面是 sessions 原文与 config/ 的**副本**，与源目录同等级——给 Agent 读就等于绕过了 sessions/config 两条规则",
  },
  {
    id: "memory-runtime-shared", pattern: "projects/*/memory/**/{data,daemon,skills,logs}/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "共享项目记忆库的运行时存储（sqlite 同族）：写坏 = 记忆丢失",
  },
  {
    id: "memory-runtime-project", pattern: "agents/*/projects/*/memory/**/{data,daemon,skills,logs}/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "项目记忆库的运行时存储（sqlite 同族）：写坏 = 记忆丢失",
  },
  {
    id: "memory-runtime-user", pattern: "memory/**/{data,daemon,skills,logs}/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "用户记忆库的运行时存储（memory/…/data 等，sqlite 同族）：写坏 = 记忆丢失",
  },
  {
    id: "memory-runtime", pattern: "agents/*/memory/**/{data,daemon,skills,logs}/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "记忆库的运行时存储（data/daemon/skills/logs）：写坏 = 记忆丢失",
  },
  {
    id: "memory", pattern: "agents/*/memory/**",
    allow: { owner: "rw", agent: "self", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "Agent 私有记忆：只有该 Agent 自己（只读）与主人可访问",
  },
  {
    id: "worktree-marker", pattern: ".lifeos-worktree.json",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "工作区注册标记，只由建工作区的动作写（伪造它 = 造一份绕过检视的假工作区）",
  },
  /*
   * 凭据路径（0067 · A2）——**只收有 A 级来源的**（协议 §3.13：没有参考/实测不自创约束）。
   * 候补（aws / gnupg / gcloud / npmrc / git-credentials / docker / kube）见
   * knowledge/architecture/authorization.md 与 todo：拿到 A 级来源再加一行，机制已支持。
   */
  {
    id: "credentials-ssh", pattern: "~/.ssh/**",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "SSH 私钥目录（**A 级证据**：srt README:193/268/353/362 的 denyRead: ['~/.ssh']）",
  },
  {
    id: "credentials-netrc", pattern: "~/.netrc",
    allow: { owner: "rw", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(),
    why: "netrc 明文凭据（**A 级证据**：srt test/sandbox/credential-deny.test.ts:108 把 ~/.netrc 作为 deny 的凭据文件示例）",
  },
];

/* ───────────────────────── 模式匹配（唯一的实现） ───────────────────────── */

type PatternSegment = { kind: "literal"; text: string } | { kind: "star" } | { kind: "rest" }
  | { kind: "oneOf"; options: string[] };

function parsePattern(pattern: string): PatternSegment[] {
  return pattern.split("/").filter((part) => part !== "").flatMap((part): PatternSegment[] => {
    if (part === "**") return [{ kind: "rest" }];
    if (part === "*") return [{ kind: "star" }];
    if (part.startsWith("{") && part.endsWith("}")) {
      return [{ kind: "oneOf", options: part.slice(1, -1).split(",").map((item) => item.trim()) }];
    }
    return [{ kind: "literal", text: part }];
  });
}

const parsedCache = new Map<string, PatternSegment[]>();
function segmentsOfPattern(pattern: string): PatternSegment[] {
  const cached = parsedCache.get(pattern);
  if (cached !== undefined) return cached;
  const parsed = parsePattern(pattern);
  parsedCache.set(pattern, parsed);
  return parsed;
}

/** 模式匹配：返回 `undefined` = 不命中；命中返回 `*` 捕获序列（`self` 判定用）。 */
function matchPattern(pattern: string, pathSegments: readonly string[]): string[] | undefined {
  const segments = segmentsOfPattern(pattern);
  const captures: string[] = [];
  const walk = (pi: number, si: number): boolean => {
    if (pi === segments.length) return si === pathSegments.length;
    const segment = segments[pi]!;
    if (segment.kind === "rest") {
      for (let take = 0; si + take <= pathSegments.length; take += 1) {
        const mark = captures.length;
        if (walk(pi + 1, si + take)) return true;
        captures.length = mark;
      }
      return false;
    }
    if (si >= pathSegments.length) return false;
    const value = pathSegments[si]!;
    if (segment.kind === "literal" && value !== segment.text) return false;
    if (segment.kind === "oneOf" && !segment.options.includes(value)) return false;
    if (segment.kind === "star") captures.push(value);
    return walk(pi + 1, si + 1);
  };
  return walk(0, 0) ? captures : undefined;
}

/**
 * 具体程度：谁更应该在多规则命中时胜出。
 * 1) 第一个 `**` 之前的段越多越具体；2) **确定段**（字面段或枚举 `{a,b}`）越多越具体。
 * 第 2 项的枚举要算"确定"：`memory-runtime` 的 `{data,daemon,skills,logs}` 让它比 `memory` 的裸 `**` 更具体
 * （0063 的口径「memory-runtime 先于 memory」就是这条；不数枚举时两者会打平，只能靠表序，违背 0067 的顺序无关）。
 * 3) 同具体度不在这里决定——见 `pathPolicy` 的 tie-break（更严 → rule id 字典序）。
 */
export function patternSpecificity(pattern: string): number {
  const segments = segmentsOfPattern(pattern);
  const firstRest = segments.findIndex((segment) => segment.kind === "rest");
  const beforeRest = firstRest === -1 ? segments.length : firstRest;
  const definite = segments.filter((segment) => segment.kind === "literal" || segment.kind === "oneOf").length;
  return beforeRest * 100 + definite * 10;
}

/** 绝对 pattern 的判据：`/` 开头，或 `~` / `$HOME` / `${HOME}` 开头（后接 `/` 或到末尾）。 */
const ABSOLUTE_PATTERN = /^(?:\/|~(?=\/|$)|\$HOME(?=\/|$)|\$\{HOME\}(?=\/|$))/;

export const isAbsolutePattern = (pattern: string): boolean => ABSOLUTE_PATTERN.test(pattern);

/** OS home（`~` 展开到它，**不是** LIFEOS home）；测试用 `opts.osHome` 注入，保证不依赖跑测试那台机器。 */
export const osHomeOf = (): string => process.env.HOME ?? homedir();

/** 绝对 pattern 展开：`~`/`$HOME`/`${HOME}` → OS home，收敛重复 `/`（通配段原样保留）。 */
export function expandAbsolutePattern(pattern: string, osHome: string): string {
  const expanded = pattern
    .replace(/^~(?=\/|$)/, osHome)
    .replace(/^\$\{HOME\}(?=\/|$)/, osHome)
    .replace(/^\$HOME(?=\/|$)/, osHome);
  return expanded.replace(/\/{2,}/g, "/");
}

/** 规则"开始受保护"的那一层（第一个通配之前的字面前缀，POSIX 相对路径，带尾 `/`）。 */
export function rulePrefixOf(pattern: string): string {
  const parts: string[] = [];
  for (const segment of segmentsOfPattern(pattern)) {
    if (segment.kind !== "literal") break;
    parts.push(segment.text);
  }
  return parts.length === 0 ? "" : `${parts.join("/")}/`;
}

/* ───────────────────────── 判定 ───────────────────────── */

const toPosix = (path: string): string => path.split(sep).join("/");

/** 家目录下的相对路径（POSIX，无尾斜杠）；不在家目录下 → undefined。 */
function homeRelative(path: string, home: string): string | undefined {
  const target = resolve(path);
  const root = resolve(home);
  if (target === root) return "";
  const withSep = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!target.startsWith(withSep)) return undefined;
  return toPosix(target.slice(withSep.length));
}

const within = (roots: readonly string[], target: string): boolean => {
  const resolvedTarget = resolve(target);
  return roots.some((root) => {
    const base = resolve(root);
    return resolvedTarget === base || resolvedTarget.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
  });
};

/** 规则命中后，按主体解出实际访问档（`self` 只有通配段等于自己的 agentId 才算，且只读）。 */
export function pathRuleAccessOf(rule: PathRule, subject: PathSubject, captures: readonly string[]): PathAccess {
  const raw = rule.allow[subject.kind];
  if (raw !== "self") return raw;
  if (subject.kind !== "agent") return "none";
  return captures.includes(subject.agentId) ? "read" : "none";
}

const RANK: Record<PathAccess, number> = { none: 0, read: 1, rw: 2 };

/**
 * 路径判定（**唯一入口**；工具读、工具写、`/api/fs`、`canSee` 都调它）。
 *
 * `resource.path` 必须是**绝对路径**（解析是调用方的事：工具侧有 `entry-path.ts` 的
 * `entryPathOf`/`resolveEntryPathOf`（coder 0008），`/api/fs` 有 `resolve`）；不是绝对路径 = 调用方 bug → fail-closed（拒 + warn）。
 * `opts.rules` 只为测试注入（"加一行即生效"的判据）；生产永远用 `PATH_RULES`。
 */
export function pathPolicy(
  subject: PathSubject,
  action: "read" | "write",
  resource: { path: string; roots?: readonly string[] },
  opts: { rules?: readonly PathRule[]; home?: string; osHome?: string } = {},
): Decision {
  const rules = opts.rules ?? PATH_RULES;
  const home = opts.home ?? resolveHome();
  const osHome = opts.osHome ?? osHomeOf();
  if (subject.kind !== "owner" && subject.kind !== "agent" && subject.kind !== "guest" && subject.kind !== "none") {
    void log.warn("authorize", "pathPolicy", "主体认不出，按 fail-closed 拒绝", { details: { subject: String(subject) } });
    return { allowed: false, reason: "path policy: 无法识别的主体（fail-closed）" };
  }
  if (!isAbsolute(resource.path)) {
    void log.warn("authorize", "pathPolicy", "路径不是绝对路径，按 fail-closed 拒绝", {
      details: { path: resource.path, subject: subject.kind },
    });
    return { allowed: false, reason: "path policy: 路径未被解析成绝对路径（fail-closed）" };
  }
  const relative = homeRelative(resource.path, home);
  const absoluteSegments = toPosix(resolve(resource.path)).split("/").filter((part) => part !== "");
  const relativeSegments = relative === undefined ? undefined : relative === "" ? [] : relative.split("/");
  /**
   * 命中比较（0067 · A4）：先比具体度；**同分按更严者胜**（none < read < rw，按该主体解出的实际 access）；
   * 再同按 `rule.id` 字典序。三步都是全序 → **结果与规则在表里的顺序无关**。
   */
  const better = (candidate: { rule: PathRule; captures: string[]; specificity: number }, current: typeof best): boolean => {
    if (current === undefined) return true;
    if (candidate.specificity !== current.specificity) return candidate.specificity > current.specificity;
    const candidateRank = RANK[pathRuleAccessOf(candidate.rule, subject, candidate.captures)];
    const currentRank = RANK[pathRuleAccessOf(current.rule, subject, current.captures)];
    if (candidateRank !== currentRank) return candidateRank < currentRank;
    return candidate.rule.id < current.rule.id;
  };
  let best: { rule: PathRule; captures: string[]; specificity: number } | undefined;
  for (const rule of rules) {
    // 规则按自身形态挑候选：绝对规则永远比绝对路径，相对规则只在 LIFEOS home 内比（家目录外 → 不命中）。
    const absolute = isAbsolutePattern(rule.pattern);
    const segments = absolute ? absoluteSegments : relativeSegments;
    if (segments === undefined) continue;
    const pattern = absolute ? expandAbsolutePattern(rule.pattern, osHome) : rule.pattern;
    let captures: string[] | undefined;
    try {
      captures = matchPattern(pattern, segments);
    } catch (error) {
      void log.warn("authorize", "pathPolicy", "规则匹配抛错，按 fail-closed 拒绝", {
        details: { rule: rule.id, message: error instanceof Error ? error.message : String(error) },
      });
      return { allowed: false, reason: `path policy: 规则 ${rule.id} 匹配失败（fail-closed）` };
    }
    if (captures === undefined) continue;
    const candidate = { rule, captures, specificity: patternSpecificity(pattern) };
    if (better(candidate, best)) best = candidate;
  }
  if (best === undefined) {
    if (relative === undefined) {
      // 家目录之外、没有绝对规则命中：owner/agent 放行；guest 必须在 roots 内；无 origin 只读放行。
      if (subject.kind === "owner" || subject.kind === "agent") return { allowed: true };
      if (subject.kind === "none") {
        return action === "read"
          ? { allowed: true }
          : { allowed: false, reason: "path policy: 无 origin 的身份不能写文件（默认拒绝）" };
      }
      if (subject.kind === "guest" && resource.roots !== undefined && within(resource.roots, resource.path)) {
        return { allowed: true };
      }
      return { allowed: false, reason: `path policy: ${resource.path} 不在允许的根内（guest 只能访问被授权的项目目录）` };
    }
    // 家目录下、未命中任何规则 → 默认（owner rw / agent 放行 / 无 origin 只读 / guest 按 roots）。
    // `none` 的**读**保持放行：它的工具集已经被收成 viewer 四件（tool-guard 规则 1），
    // 这里再拒会改变既有行为（G6）；但**写**一律拒（纵深，写路径本来也到不了它）。
    if (subject.kind === "owner" || subject.kind === "agent") return { allowed: true };
    if (subject.kind === "none") {
      return action === "read"
        ? { allowed: true }
        : { allowed: false, reason: "path policy: 无 origin 的身份不能写文件（默认拒绝）" };
    }
    if (subject.kind === "guest" && resource.roots !== undefined && relative !== "" && within(resource.roots, resource.path)) {
      return { allowed: true };
    }
    return { allowed: false, reason: `path policy: ${resource.path} 没有规则覆盖，且不在允许的根内（默认拒绝）` };
  }
  const access = pathRuleAccessOf(best.rule, subject, best.captures);
  if (RANK[access] >= RANK[action === "write" ? "rw" : "read"]) return { allowed: true };
  const mode = access === "none" ? "不可访问" : "只读（不能写）";
  return {
    allowed: false,
    reason: `path policy: ${resource.path} 命中规则 ${best.rule.id}（${mode}）—— ${best.rule.why}`,
  };
}

/* ───────────────────────── 可写前缀（写守卫判据 ④ 的静态表 · coder 0007） ───────────────────────── */

/**
 * 可写前缀 —— **主区里不经合并也可以写的位置**，声明在代码里（写守卫 `decideWrite` 判据 ④ 的放行来源）。
 *
 * ## 为什么是代码里的表，而不是"git 看不看得见"——授权判据的输入分级
 *
 * 判据 ④ 原来是「git 完全看不见（ignored 且未 tracked）→ 允许」，实现是 spawn `git check-ignore`。
 * "看不看得见"由忽略表决定，而忽略表有四个来源，**全在 Agent 可写位置**：工作区 `.gitignore`、
 * `.git/config` 的 `core.excludesFile`、`.git/worktrees/<n>/config.worktree`、`.git/info/exclude`
 * （沙箱 profile 明确放行 git 元数据目录，否则没有 Agent 能提交）。实测（reviewer 2026-12-22，
 * `reviewer/lifeos/f-b75pwn5nnrer/0003` §2.1-④）：一条 `git config core.excludesFile <f>` 就能让
 * `projects/<pid>/knowledge/x.md`、`agents/<别的 agent>/specs/x.md` 从拒变放行——用被守卫方随便能改的事实做放行决定。
 *
 * 两条规则（本表与 `write-guard.ts` 共同遵守）：
 * - **放行方向的输入必须在信任边界内**——边界 = 进程内的代码。哪些位置可写，只由本表、
 *   `PATH_RULES` 的运行数据类 `rw` 行（`RUNTIME_DATA_RULES`）、`worktree-mount.ts` 说了算；
 * - **收紧方向的输入可以从边界外读**：目标在主区索引里（tracked；`git ls-files`，忽略表影响不到它）→ 仍拒。
 *   被守卫方最多让自己少一项权利，换不到新权利。
 *
 * ## 行从哪来、锚定怎么定（2026-12-23 从模板 `.gitignore` 逐条反推；A 级 = 源码用点或真家目录实测）
 *
 * - 只收"承担『允许写』语义"的忽略项：外部克隆、临时目录、运行日志、过程证据、依赖与虚拟环境；
 * - 受保护的忽略项（config / state / backup / 记忆运行时）**不进本表**——它们在 `PATH_RULES` 里，
 *   对 owner 的写权限由下面的"规则派生"给出，不在这里再写一遍；
 * - 不进表、保持拒的（架构师 2026-12-23 裁决，逐条理由）：`attachments/`、`cache/`——该走各自的模块通道，不是 Agent 直接写；
 *   散落的 `*.log`——本来就不该由 Agent 写进家目录；tasks 下的 reference 目录——过程资料，真需要就走 Task 工作区（判据 ①②），不走主区；
 *   `.DS_Store` / `Thumbs.db`——OS 的产物。旧判据下它们是顺带放行的。
 * - 唯一放开的“段内通配”忽略项：`.commitmsg-*`（Agent `git commit -F` 的稿子，P1′ 已把它当临时文件）——模式语言的 `*` 只表达整段，
 *   所以用 `namePrefix`（最后一段以它开头，任意深度），不去改共用的模式引擎；
 * - 锚定跟证据走：实测只出现在家目录根的就锚在根（`tmp/**`、`logs/**`、`venv-mlx/**`、`reference/**`）；
 *   工具目录下也会出现的就不锚（`.venv` / `node_modules` / `__pycache__` 三个目录名，任意深度）。
 *   `reference/**` 只锚在根还有一条实测理由：真家目录那份 `.gitignore` 的 `reference/` 没带前导斜杠，
 *   把 `projects/<pid>/specs/reference/*.md` 两份规范正文也忽略了——它们在旧判据下成了"看不见"（可写），不该是。
 *
 * ## 加一行之前必须回答
 *
 * 1. 谁在写它？（A 级证据：源码 `join(…)` 用点，或 `ls-files --others --ignored` 的实测条目）
 * 2. 它是不是已经被 `PATH_RULES` 保护？（受保护先于可写，见 `writableAreaOf`；同时命中时必须拒）
 * 3. 它在模板 `.gitignore` 里真被忽略吗？没被忽略的位置写进去会变成主区的未跟踪文件 → `git status` 变脏、
 *    合并被 `main-dirty` 拒。
 *
 * 结构测试：`test/authorize-static.test.mjs`（判据 ④ 路径上不得再出现忽略表的任何来源）。
 */
export type WritablePrefix = {
  /** 命中后的标识（规则派生的行是 `rule:<规则 id>`）；测试与诊断按它说"被哪条前缀放行"。 */
  id: string;
  /** POSIX 通配，语法同 `PathRule.pattern`；**相对 LIFEOS home**（判据 ④ 只管家目录仓，家目录之外一律不算）。与 `namePrefix` 二选一。 */
  pattern?: string;
  /**
   * 文件名前缀：**最后一段**以它开头即命中，任意深度。给 `.commitmsg-*` 这种"段内通配"的忽略项用——
   * 模式语言的 `*` 只表达"整段任意"，写不了"一段里以某串开头"；不去扩共用的模式引擎（`PATH_RULES` 的另几个消费者都按段种类分派）。
   */
  namePrefix?: string;
  /** 人话理由 + 证据级别（A = 有参考实现/实测，B = 推断）。 */
  why: string;
};

export const WRITABLE_PREFIXES: readonly WritablePrefix[] = [
  { id: "reference", pattern: "reference/**",
    why: "外部参考克隆的唯一根（协议 §5.4；模板 .gitignore 的 `/reference/` 行；A 级：真家目录实测 969 条）" },
  { id: "tmp", pattern: "tmp/**",
    why: "临时目录（模板 .gitignore 的 `tmp/` 行；A 级：程序只写根——reclaim.ts:335、review.ts:247；真家目录实测 35,569 条全在根、嵌套 0 条）" },
  { id: "logs", pattern: "logs/**",
    why: "运行日志（模板 .gitignore 的 `logs/` 行；A 级：logging.ts:13-18 只写根；嵌套的 logs/ 只出现在 evidence 克隆与记忆运行时里）" },
  { id: "task-evidence", pattern: "**/tasks/*/evidence/**",
    why: "Task 的过程证据（协议 §3.7「过程证据」；模板 .gitignore 的 `**/tasks/*/evidence/` 行；A 级：真家目录实测 16,504 条）。里面 add -f 跟踪的 .md 仍由「未 tracked」那一半拦" },
  { id: "task-refs", pattern: "**/tasks/*/refs/**", why: "Task 的过程资料（模板 .gitignore 的 `**/tasks/*/refs/` 行）" },
  { id: "task-shots", pattern: "**/tasks/*/shots/**", why: "Task 的截图（模板 .gitignore 的 `**/tasks/*/shots/` 行）" },
  { id: "node-modules", pattern: "**/node_modules/**",
    why: "Node 依赖（模板 .gitignore 的 `**/node_modules/` 行；工具目录下也会出现，不锚）" },
  { id: "venv", pattern: "**/.venv/**",
    why: "Python 虚拟环境（模板 .gitignore 的 `**/.venv/` 行；A 级：真家目录实测 5,000 条，含 agents/<a>/projects/<p>/tools/<t>/.venv/，不锚）" },
  { id: "pycache", pattern: "**/__pycache__/**", why: "Python 字节码缓存（模板 .gitignore 的 `**/__pycache__/` 行）" },
  { id: "venv-mlx", pattern: "venv-mlx/**",
    why: "MLX 虚拟环境（模板 .gitignore 的 `venv-mlx/` 行；A 级：真家目录实测 1,905 条全在根）" },
  { id: "commitmsg", namePrefix: ".commitmsg-",
    why: "Agent 的 `git commit -F` 稿子（模板 .gitignore 的 `.commitmsg-*` 行；A 级：P1′ 已把它当临时文件；架构师 2026-12-23 裁决放开）。任意深度，只看最后一段" },
];

/**
 * 规则派生只收**运行数据类**的规则——白名单，**默认不收**（架构师 2026-12-23 裁决；案例 C554）。
 *
 * 为什么不是"表里给了 rw 就派生"：`PATH_RULES` 里 `users` / `memory` 给 owner `rw`，说的是"主人**能改自己的资料**"——
 * 那是 `PUT /api/profile`、`lifeos_memory_*` 这些**特权通道**的事，不是"owner 这一轮的 `write` 工具能直写主区文档"。
 * `config` / `state` / `ext-state` / `backup` 不同：它们是运行数据，主人经界面 / 工具直接落盘是常态。
 * 第一版按 rw 自动派生，owner 因此多出两处可写（`users`、各 Agent 的 `memory` 文档区——没被 `.gitignore` 忽略，旧判据 ⑤ 对它们是拒），
 * 绕过合并，文件还立刻出现在 `git status`。自己立的"加一行之前必须回答"第 3 问，派生行没答。
 *
 * 白名单 = 默认不收：将来新加一条 `rw` 划出行，**不会**自动变成主区的可写面；要进这张清单先回答那三问
 * （`test/authorize-static.test.mjs` W6 逐条机器验证第 3 问）。不改既有规则的形状。
 *
 * 仍然派生而不抄写：`write-guard.test.mjs` A1 的口径「主人写 config 按表放行（owner: rw）」在运行数据上成立，加一条运行数据类的 `rw` 划出行可写面自动跟上。
 *
 * 明确不收的：`users`、`memory`（文档区，没被忽略——特权通道）；四条 `memory-runtime`（记忆库的运行时存储：走 `lifeos_memory_*`，
 * 直写是"写坏 = 记忆丢失"；第二轮曾照交叉核对报告收过，按裁决去掉——对 owner 是比旧判据更严）；`worktree-marker`（注册标记，
 * 只由建工作区的动作写——它被忽略，不收是拍板的收紧）；`credentials-*`（家目录之外的绝对规则，判据 ④ 只管家目录仓）。
 */
export const RUNTIME_DATA_RULES: ReadonlySet<string> = new Set([
  "config", "state", "ext-state", "backup",
]);

export function grantedPrefixesOf(
  subject: PathSubject,
  rules: readonly PathRule[] = PATH_RULES,
  runtimeRules: ReadonlySet<string> = RUNTIME_DATA_RULES,
): WritablePrefix[] {
  return rules
    .filter((rule) => rule.allow[subject.kind] === "rw" && runtimeRules.has(rule.id))
    .map((rule) => ({ id: `rule:${rule.id}`, pattern: rule.pattern, why: rule.why }));
}

/** 命中返回具体度，不命中返回 `undefined`。`namePrefix` 行的具体度记 0：任何按段匹配的前缀都比它具体；两样都没写 = 表坏了，当不命中。 */
function specificityOfPrefix(prefix: WritablePrefix, segments: readonly string[]): number | undefined {
  if (prefix.pattern !== undefined) {
    return matchPattern(prefix.pattern, segments) === undefined ? undefined : patternSpecificity(prefix.pattern);
  }
  if (prefix.namePrefix !== undefined) return segments.at(-1)?.startsWith(prefix.namePrefix) === true ? 0 : undefined;
  return undefined;
}

/**
 * 目标落在哪个可写区域（没命中 → undefined）。写守卫判据 ④ 的**唯一查表入口**。
 *
 * **受保护先于可写，构造上成立，不靠调用顺序**：先按该主体过一遍 `pathPolicy`，拒就直接算"不可写"——
 * 同一条路径同时命中受保护规则与可写前缀时（`backup/**` 既是规则又被注入成前缀），结果必须是拒。
 * 多条前缀命中时取最具体的一条（同分按 id 字典序），结果与表序无关。
 * 家目录之外一律 undefined；相对路径 fail-closed。
 */
export function writableAreaOf(
  subject: PathSubject,
  target: string,
  opts: { home?: string; prefixes?: readonly WritablePrefix[]; rules?: readonly PathRule[]; runtimeRules?: ReadonlySet<string> } = {},
): WritablePrefix | undefined {
  const home = opts.home ?? resolveHome();
  const rules = opts.rules ?? PATH_RULES;
  if (!pathPolicy(subject, "write", { path: target }, { home, rules }).allowed) return undefined;
  const relative = homeRelative(target, home);
  if (relative === undefined) return undefined;
  const segments = relative === "" ? [] : relative.split("/");
  let best: { prefix: WritablePrefix; specificity: number } | undefined;
  for (const prefix of [...(opts.prefixes ?? WRITABLE_PREFIXES), ...grantedPrefixesOf(subject, rules, opts.runtimeRules)]) {
    const specificity = specificityOfPrefix(prefix, segments);
    if (specificity === undefined) continue;
    if (best === undefined || specificity > best.specificity
      || (specificity === best.specificity && prefix.id < best.prefix.id)) {
      best = { prefix, specificity };
    }
  }
  return best?.prefix;
}

/**
 * Actor（工具侧，`tool-guard`/`write-guard` 共用）→ 主体。
 *
 * **这是 Actor→subject 的唯一映射**：write-guard 曾写死 `{kind:"agent"}`（0067 修复），
 * 若在别处再写一份，guest 的写方向就又会静默失效。
 */
export function pathSubjectOfActor(actor: { kind: "guest" } | { kind: "owner" } | { kind: "agent"; agentId: string } | { kind: "none" }): PathSubject {
  if (actor.kind === "guest") return { kind: "guest" };
  if (actor.kind === "agent") return { kind: "agent", agentId: actor.agentId };
  if (actor.kind === "owner") return { kind: "owner" };
  return { kind: "none" };
}

/** Principal → 主体（`canSee` 与 `/api/fs` 用）。 */
export function pathSubjectOf(principal: Principal): PathSubject {
  if (principal.kind === "anonymous-local") return { kind: "owner" };
  if (principal.kind === "user") return principal.isOwner ? { kind: "owner" } : { kind: "guest" };
  if (principal.kind === "guest") return { kind: "guest" };
  return { kind: "none" };
}

export type PathResource = { type: "path"; path: string; roots?: readonly string[] };

/** `canSee()` 的分发入口（与工具/`/api/fs` 同一个 `pathPolicy`）。 */
export function pathPolicyFor(principal: Principal, action: Action, resource: { path: string; roots?: readonly string[] }): Decision {
  if (action !== "read" && action !== "write") {
    return { allowed: false, reason: `path policy: 路径资源只支持 read/write（收到 ${action}）` };
  }
  return pathPolicy(pathSubjectOf(principal), action, resource);
}

/**
 * `dirSegments` 是否是"规则模式能覆盖的某条路径"的前缀（含通配段内部、`**` 任意尾）。
 * 例：sessions 规则的通配串，搜索根 `agents/coder/projects` → true（它的子树里有 sessions）。
 */
function patternCoversPrefix(pattern: readonly PatternSegment[], dir: readonly string[]): boolean {
  const walk = (pi: number, di: number): boolean => {
    if (di === dir.length) return true;                    // dir 已全部消费：模式剩余部分都在 dir 之下
    if (pi === pattern.length) return false;
    const segment = pattern[pi]!;
    if (segment.kind === "rest") return true;              // `**` 吞掉 dir 的剩余部分
    const value = dir[di]!;
    const ok = segment.kind === "star"
      || (segment.kind === "literal" && segment.text === value)
      || (segment.kind === "oneOf" && segment.options.includes(value));
    return ok && walk(pi + 1, di + 1);
  };
  return walk(0, 0);
}

/**
 * 递归工具（`grep`/`find`）的搜索根判据：`dir` 之下是否有"该主体不可读"的规则前缀。
 * 有 → 返回该规则（调用方拒并给理由）；没有 → undefined。
 *
 * 为什么需要：`grep -r ~/.lifeos` 的搜索根本身不命中 `sessions/**`（它是祖先），
 * 但会递归读到里面——只判"根路径"会放它过去。
 */
export function pathRuleBlocksUnder(
  subject: PathSubject,
  dir: string,
  opts: { rules?: readonly PathRule[]; home?: string; osHome?: string } = {},
): { rule: PathRule } | undefined {
  const rules = opts.rules ?? PATH_RULES;
  const home = opts.home ?? resolveHome();
  const osHome = opts.osHome ?? osHomeOf();
  const relative = homeRelative(dir, home);
  const absoluteSegments = toPosix(resolve(dir)).split("/").filter((part) => part !== "");
  for (const rule of rules) {
    // 0067 · A2：绝对规则也要参与递归根判定（`grep -r ~` 的根是 `~/.ssh` 的祖先）。
    const absolute = isAbsolutePattern(rule.pattern);
    const dirSegments = absolute ? absoluteSegments : relative === undefined ? undefined : relative === "" ? [] : relative.split("/");
    if (dirSegments === undefined) continue;
    const patternSegments = segmentsOfPattern(absolute ? expandAbsolutePattern(rule.pattern, osHome) : rule.pattern);
    if (patternSegments.length === 1 && patternSegments[0]?.kind === "literal") continue; // 根级单文件规则：不构成"递归前缀"
    if (!patternCoversPrefix(patternSegments, dirSegments)) continue;                     // 这个根不在规则覆盖范围内（也不是祖先）
    if (dirSegments.length === 0) {
      // 家目录本身：只要规则对"目录里的文件"是拒的，就拦（否则 grep 家目录会递归读进受保护区）。
      const anyDenied = pathRuleAccessOf(rule, subject, []) === "none";
      if (anyDenied) return { rule };
      continue;
    }
    // 该规则对"搜索根本身"是否可读？可读就不用拦（例如 owner 的 memory）。
    const ruleDirAccess = pathRuleAccessOf(rule, subject, []);
    if (RANK[ruleDirAccess] >= RANK.read) continue;
    return { rule };
  }
  return undefined;
}

/**
 * 从规则表派生"原文兜底"文本匹配（bash 命令串里的 `$HOME/config/...`、通配、变量）。
 *
 * 为什么不用另写一份正则清单：那正是本 Task 要消灭的"同一件事两处实现"。这里由 `PATH_RULES`
 * 的 pattern 生成等价正则（`**`→`.*`、`*`→`[^/]+`、`{a,b}`→`(a|b)`），只用于**未解析出绝对路径**的段。
 */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 段序列 → 正则体（`**`→`.*`、`*`→`[^/]+`、`{a,b}`→`(a|b)`）。 */
function patternBodyOf(segments: readonly PatternSegment[]): string {
  return segments.map((segment) => {
    if (segment.kind === "rest") return ".*";
    if (segment.kind === "star") return "[^/]+";
    if (segment.kind === "oneOf") return `(${segment.options.map(escapeRegExp).join("|")})`;
    return escapeRegExp(segment.text);
  }).join("/");
}

export function rawPatternOf(rule: PathRule, osHome: string = osHomeOf()): RegExp {
  // 0067 · A2：绝对规则同时认"展开态"（`/Users/x/.ssh/…`）与"原文态"（`~/.ssh/…`、`$HOME/.ssh/…`）。
  const written = segmentsOfPattern(rule.pattern);
  const bodies = [patternBodyOf(written)];
  if (isAbsolutePattern(rule.pattern)) {
    bodies.push(patternBodyOf(segmentsOfPattern(expandAbsolutePattern(rule.pattern, osHome))));
    if (!rule.pattern.startsWith("/")) {
      bodies.push(["(?:~|\\$HOME|\\$\\{HOME\\})", ...written.slice(1).map((segment) => patternBodyOf([segment]))].join("/"));
    }
  }
  const body = bodies.length === 1 ? bodies[0]! : `(?:${bodies.join("|")})`;
  // 允许前缀任意（变量/引号/空格），允许尾部继续（`x/` 之后的内容由 `**` 覆盖）。
  return new RegExp(`(^|[/'"\\s])${body}([/'"\\s]|$)`);
}

/**
 * 规则 → seatbelt 正则（0068 · P2）：把同一条 `PATH_RULES` 行翻译成 sandbox profile 里的匹配串。
 *
 * 用途只有一个：**进程隔离层用同一张表**（0068 的核心："同一张表，两个执行层"）。
 * 形态：绝对规则按 `expandAbsolutePattern` 展开（`~` → OS home），相对规则加 LIFEOS home 前缀；
 * 段通配与 `pathPolicy` 同一套（`**`→`.*`、`*`→`[^/]+`、`{a,b}`→`(a|b)`），结尾要求 `(/|$)`。
 * 返回的是**正则正文**（调用方拼成 `(regex #"^…")`）。
 */
export function sandboxRegexOf(rule: PathRule, opts: { home?: string; osHome?: string } = {}): RegExp {
  const home = opts.home ?? resolveHome();
  const osHome = opts.osHome ?? osHomeOf();
  const absolute = isAbsolutePattern(rule.pattern);
  const expanded = absolute ? expandAbsolutePattern(rule.pattern, osHome) : `${toPosix(resolve(home))}/${rule.pattern}`;
  const body = segmentsOfPattern(expanded).map((segment) => {
    if (segment.kind === "rest") return ".*";
    if (segment.kind === "star") return "[^/]+";
    if (segment.kind === "oneOf") return `(${segment.options.map(escapeRegExp).join("|")})`;
    return escapeRegExp(segment.text);
  }).join("/");
  // 绝对路径：`segmentsOfPattern` 会丢掉开头的 `/`（它按 `/` 切段），这里补回来。
  return new RegExp(`^/${body}(/|$)`);
}

/** 供诊断/测试：规则表的指纹（改了一行就要能看出来）。 */
export const pathRulesFingerprint = (rules: readonly PathRule[] = PATH_RULES): string =>
  createHash("sha256").update(rules.map((rule) => `${rule.id}:${rule.pattern}`).join("\n")).digest("hex").slice(0, 12);
