/**
 * 身份级工具守卫（R3-P1 · Task 0049）：`tool_call` 钩子——在**内置工具**执行前按「这一轮是谁发起的」判。
 *
 * ## 为什么是扩展钩子（设计 §6.2.1）
 *
 * 房间公屏会话是**全工具**（`rooms/scheduler.ts` 建会话时不传工具集），`bash cat agents/*／projects/*／sessions/*.jsonl`
 * 就能读出别人（含房主）的 1:1 会话。包装工具做不到（`bash` 是 Pi 内置），会话级降权也做不到
 * （同一会话既被房主触发又被成员触发）。`tool_call` 能拦一切工具，包括 `bash`。
 *
 * ## 三条规则（设计 §6.2.1 + §11 P0-a/P0-b + §12.6/§13.2）
 *
 * 1. **身份降权**：guest 轮（含 batch 里含 guest）只允许 `TOOL_SETS[角色]`；房间上下文封顶 viewer
 *    （`runner` 邀请码成员会拿到 `bash`，而 bash 命令串不是安全边界）。agent 轮**不查 TOOL_SETS**
 *    （§11 P0-b：表里没有 agent，查表会抛 → agent↔agent 全部工具失效）。**无 origin → 最严**
 *    （viewer 工具集 + 禁会话路径 + lifeos_* 全挡），且**记 warn**（可观测，否则误拦无人知道）。
 * 2. **会话文件 = 程序专属**（所有主体，含房主）：`read/grep/find/ls/bash/powershell` 命中
 *    `<home>/agents/<a>/projects/<p>/sessions/**` → block。路径先过入口解析（`entry-path.ts`：
 *    Pi 的 `@` / `file://` / `~` 口径 + 真实落点）再比；bash/powershell 用 `write-guard` 的同款段解析
 *    （`segmentsOf`），**原文兜底**（挡 `$HOME`、通配）。
 *    `grep`/`find` 还会拦「搜索根是 sessions 的祖先」（缺省根 = cwd = 家目录时会递归读进会话文件）；
 *    `ls` 不拦祖先——它不递归。
 * 3. `lifeos_*` 的具体资源鉴权不在这里（`lifeos_session_read` 在自己的 execute 里接 `canSee`）——
 *    本守卫只负责"这个身份能不能用这个工具"。
 *
 * ## 不做什么
 *
 * - 不判写（`write/edit` 归 `write-guard.ts`；会话文件的写不在本 Task 范围）；
 * - 不改 Pi；不读盘做行扫描（只读会话分支 + 一次 invite/guest 查表）。
 */
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { resolveHome } from "./home.ts";
import { resolve } from "node:path";
import { log } from "./logging.ts";
import { ROOM_SESSION_ENTRY } from "./rooms/session-entry.ts";
import { TOOL_SETS } from "./authorize/tool.ts";
import type { Role } from "./grants.ts";
import { inviteRoleOf } from "./guest/invites.ts";
import { userRoleOf } from "./guest/users.ts";
import type { TurnOrigin } from "./turn-origin.ts";
import { segmentsOf, expandVariables, literalAssignments } from "./write-guard.ts";
import {
  createdSymlinksOf, decideEntryPath, expandCreatedSymlinks, isExistingDirectory, resolveEntryPathOf, shellLandingPathOf,
  type CreatedSymlink,
} from "./entry-path.ts";
import { realPathOf } from "./real-path.ts";
import {
  isAbsolutePattern, osHomeOf, PATH_RULES, pathPolicy, pathRuleBlocksUnder, pathSubjectOfActor, patternSpecificity,
  rawPatternOf, expandAbsolutePattern, type PathSubject,
} from "./authorize/path.ts";
// 0067：origin → Actor 的**唯一归约**搬到 `turn-actor.ts`（write-guard 也要用；反向 import 会成环）。
// 这里 re-export 保持既有 import 点（tool-loadout / rooms/dm / agent-tools / 测试）不变。
import { currentOriginOf, reduceTurnOrigin, type Actor, type BranchEntry } from "./turn-actor.ts";
export { currentOriginOf, reduceTurnOrigin, type Actor, type BranchEntry } from "./turn-actor.ts";

/** 视图类工具（只读）——TOOL_SETS.viewer 的同一份来源。 */
const VIEWER_TOOLS = TOOL_SETS.viewer;

/** 带路径参数的读工具；`path` 缺省时用 `ctx.cwd`（Pi 的默认根）。 */
const PATH_TOOLS = new Set(["read", "grep", "find", "ls"]);
/** 递归/内容型（根是 sessions 祖先也要拦）；`ls` 不在内——它不递归。 */
const RECURSIVE_TOOLS = new Set(["grep", "find"]);
/** 命令型工具。 */
const COMMAND_TOOLS = new Set(["bash", "powershell"]);

export type ToolCallInput = { toolName?: unknown; input?: Record<string, unknown> };
export type ToolVerdict = { block: true; reason: string } | undefined;

/** 原文兜底：把 `$HOME/config/x`、通配串这类"解析不出绝对路径"的文本按规则表判（最严方向）。 */
function rawPathRuleBlock(
  raw: string | undefined, subject: PathSubject, toolName: string, home: string,
): ToolVerdict {
  if (raw === undefined || raw.trim() === "") return undefined;
  // 文本命中也要取**最具体**的那条规则（0067 · A4：与 `pathPolicy` 同一口径）。
  // 反例（实测）：`agents/a/projects/p/memory/coder/data/memos.db` 同时命中
  // `memory-runtime-shared`（projects 下的 memory 运行时通配）与 `memory-runtime-project` 的原文正则——
  // 按表序取第一条会把"被哪条规则拒的"说错，两个通道对同一路径给出不同 rule id。
  const normalized = raw.replace(/\\/g, "/");
  const hits = PATH_RULES.filter((rule) => rawPatternOf(rule).test(raw) || rawPatternOf(rule).test(normalized));
  if (hits.length === 0) return undefined;
  const specificityOf = (rule: (typeof PATH_RULES)[number]): number =>
    patternSpecificity(isAbsolutePattern(rule.pattern) ? expandAbsolutePattern(rule.pattern, osHomeOf()) : rule.pattern);
  const rankOf = (rule: (typeof PATH_RULES)[number]): number => {
    const access = rule.allow[subject.kind];
    const resolved = access === "self" ? "none" : access;
    return resolved === "none" ? 0 : resolved === "read" ? 1 : 2;
  };
  const best = hits.slice().sort((a, b) =>
    specificityOf(b) - specificityOf(a) || rankOf(a) - rankOf(b) || (a.id < b.id ? -1 : 1))[0]!;
  for (const rule of [best]) {
    // 文本命中只说明"提到这个受保护路径"：按主体对**其中段**做一次判定（用合成路径保持单一判据）。
    const probe = resolve(home, "__raw__", "x");
    const decision = pathPolicy(subject, "read", { path: probe, roots: [] }, {
      home,
      rules: [{
        id: rule.id, pattern: "__raw__/**",
        allow: rule.allow, channels: rule.channels, why: rule.why,
      }],
    });
    if (!decision.allowed) {
      return {
        block: true,
        // 理由必须点名"被哪条规则拒的"（0067：与 pathPolicy 的文案同口径，A3 的通道矩阵按它断言）。
        reason: `拒绝执行：${toolName} 的路径里出现受保护路径（${raw.trim()}）—— 命中规则 ${rule.id}：${decision.reason.split("——").at(-1)?.trim() ?? rule.why}`,
      };
    }
  }
  return undefined;
}

/** 拒绝理由：与 `pathPolicy` 的 reason 同源（带 rule id），再补一句"怎么改"。 */
const pathDeniedReason = (target: string, toolName: string, reason: string): string =>
  `拒绝执行：${toolName} 指向 ${target}。${reason}`
  + "\n要查目录内容，请把路径指到一个具体目录，或改用对应的读接口。";

/**
 * 规则 2（读侧）：`read/grep/find/ls` 的路径判据。
 *
 * coder 0008：**解析与判定同写侧**——`resolveEntryPathOf(..., { semantics: "pi" })`（Pi 的
 * `resolveToCwd` 口径：剥 `@`、认 `file://`、词法折 `..`）→ `decideEntryPath`（display 与 real 各判一次 `pathPolicy`）。
 * 2026-12-23 reviewer 实测：旧实现按字面判 → agent 读 `~/.SSH/id_rsa`、guest 读 `@…/CONFIG/models.json` 全放行。
 *
 * - guest 的 `roots` = 会话 cwd（真实路径；`/var` 与 `/private/var` 同基准）；
 * - `grep`/`find` 的搜索根：`pathRuleBlocksUnder` 判"根之下有没有该主体不可读的规则"（display + real 各一次）；
 * - **原文兜底**：raw 参数里出现受保护路径的形状（`$HOME`、通配、变量）→ 按规则表的派生正则命中即拒。
 */
export function readPathVerdict(input: {
  home: string; cwd: string; toolName: string; raw: string | undefined; subject: PathSubject;
}): ToolVerdict {
  const { home, cwd, toolName, raw, subject } = input;
  const rawBlocked = rawPathRuleBlock(raw, subject, toolName, home);
  if (rawBlocked !== undefined) return rawBlocked;
  const entry = raw === undefined || raw.trim() === ""
    ? resolveEntryPathOf(cwd, "/", { semantics: "pi" })
    : resolveEntryPathOf(raw, cwd, { semantics: "pi" });
  if (entry.real === undefined) return { block: true, reason: entry.reason ?? "拒绝执行：入口路径没有真实落点（fail-closed）" };
  const roots = subject.kind === "guest" ? [cwd] : undefined;
  const decision = decideEntryPath(subject, "read", entry, { home, ...(roots !== undefined ? { roots } : {}) });
  if (!decision.allowed) return { block: true, reason: pathDeniedReason(entry.display, toolName, decision.reason) };
  if (RECURSIVE_TOOLS.has(toolName)) {
    // 0008 修订 D4：两个基准都先 realpath；**不因 display===real 跳过第二遍**
    const homeReal = realPathOf(home) ?? home;
    const blocked = pathRuleBlocksUnder(subject, entry.display, { home: homeReal })
      ?? pathRuleBlocksUnder(subject, entry.real, { home: homeReal });
    if (blocked !== undefined) {
      return {
        block: true,
        reason: `拒绝执行：${toolName} 的搜索根是 ${entry.display}——它之下有受保护路径（规则 ${blocked.rule.id}：${blocked.rule.why}），`
          + "递归会读到那里。请把搜索根指到一个具体目录。",
      };
    }
  }
  return undefined;
}

/**
 * 规则 2（命令侧）：`bash/powershell` 的**读方向**。与 `write-guard.decideBash` 同款段解析
 * （切段 → 变量展开 → 跟 `cd` → 逐 token 解析），判定与写侧**同一个入口**，但语义是 **shell**：
 * `resolveEntryPathOf(..., { semantics: "shell" })`（不剥 `@`、不认 `file://`、不折 `..`）+
 * `decideEntryPath`（display 与 real 各判一次）。
 *
 * coder 0008：旧实现按字面路径判 → `cat ~/.SSH/id_rsa`、`cd <软链目录> && cat x`、
 * `ln -s ~/.ssh link; cat link/id_rsa` 全放行。shell cwd 与同命令 `ln -s` 都按真实落点跟。
 *
 * 为什么需要：`gain-runner` 角色的访客有 `bash`，`cat ~/.lifeos/config/models.json` 就能拿到明文 key ——
 * 关掉 `read` 的洞而开着 `bash` 的后门等于没关。诚实边界：**shell 不是安全边界**（`python -c "open(…)"`
 * 这类评估型命令挡不住；guest 要不要收回 bash 是产品决策，另行登记）。
 */
export function bashReadVerdict(input: {
  home: string; cwd: string; command: string; toolName?: string; subject: PathSubject;
}): ToolVerdict {
  const toolName = input.toolName ?? "bash";
  const vars = new Map<string, string>();
  // **N1：logical PWD 与 physical cwd 两个都跟**（与 decideBash 同口径）：
  // `cd` 的参数 / `..` 按 logicalPwd 词法折叠；相对 token 由内核按 physicalCwd 打开。
  let logicalPwd = input.cwd;
  let physicalCwd = realPathOf(input.cwd) ?? input.cwd;
  // guest 的授权根 = **会话初始 cwd**（不随 cd 漂移）；真实拼写由 decideEntryPath 内部补。
  const guestRoots = input.subject.kind === "guest" ? [input.cwd] : undefined;
  const createdLinks: CreatedSymlink[] = [];
  const judge = (landing: string): ToolVerdict => {
    // 同命令 `ln -s` 创建的前缀先替换（P1 的读方向同形：`ln -s ~/.ssh link; cat link/id_rsa`）
    const entry = resolveEntryPathOf(expandCreatedSymlinks(landing, createdLinks), "/", { semantics: "shell" });
    if (entry.real === undefined) return { block: true, reason: entry.reason ?? "拒绝执行：入口路径没有真实落点（fail-closed）" };
    const decision = decideEntryPath(input.subject, "read", entry, { home: input.home, ...(guestRoots !== undefined ? { roots: guestRoots } : {}) });
    return decision.allowed ? undefined : { block: true, reason: pathDeniedReason(entry.display, toolName, decision.reason) };
  };
  for (const rawSegment of segmentsOf(input.command)) {
    const segment = expandVariables(rawSegment, vars);
    for (const [name, value] of literalAssignments(segment)) vars.set(name, value);
    // 原文判一次：`$HOME/config/...`、通配、被引号包住的路径（解析不出的段按原文命中处理）
    const rawBlocked = rawPathRuleBlock(segment, input.subject, toolName, input.home);
    if (rawBlocked !== undefined) return rawBlocked;
    const cd = /^cd\s+("[^"]+"|'[^']+'|\S+)\s*$/.exec(segment);
    if (cd !== null) {
      const landing = shellLandingPathOf((cd[1] ?? "").replace(/^["']|["']$/g, ""), logicalPwd);
      const verdict = judge(landing);
      if (verdict !== undefined) return verdict;
      // bash 的 `cd` 是 logical：先按 logicalPwd 词法折 `..`，再 chdir（跟链接）得 physical；失败则 PWD 不变。
      const newLogical = resolve(landing);
      const expanded = expandCreatedSymlinks(newLogical, createdLinks);
      if (isExistingDirectory(expanded)) {
        logicalPwd = newLogical;
        physicalCwd = realPathOf(expanded) ?? expanded;
      }
      continue;
    }
    for (const token of segment.split(/\s+/).slice(1)) {
      const cleaned = token.replace(/^["']|["']$/g, "");
      if (cleaned === "" || cleaned.startsWith("-")) continue;
      // 0008 修订 D5：**裸名也要判**——cwd 可被 `cd` 改，裸名 + cwd 就是完整路径。
      // 之前"无 `/` 就跳过"让 `cd ~ && cat .netrc` 绕过了 `credentials-netrc`。
      // 相对 token 由内核按 **physical cwd** 打开（N1）
      const landing = shellLandingPathOf(cleaned, physicalCwd);
      const verdict = judge(landing);
      if (verdict !== undefined) return verdict;
    }
    // `ln -s` 创建的链接对**后续段**生效（执行时链接已存在，而判的时候还没有）；目标按 physical cwd 解析
    createdLinks.push(...createdSymlinksOf(segment, physicalCwd));
  }
  return undefined;
}

/* ───────────────────────── 身份归约（§11 P0-a / §12.1） ───────────────────────── */
// origin → Actor 的归约与「当前轮 origin」的读取都在 `turn-actor.ts`（0067 抽出，write-guard 共用同一处）。

/** 会话是否在**房间上下文**（§14 第 2 条：分支里有 `lifeos_room` 条目；与 `allowedToolsOf` 同手法，不查库）。 */
export function isRoomSession(branch: ReadonlyArray<BranchEntry>): boolean {
  return branch.some((entry) => entry?.type === "custom" && entry.customType === ROOM_SESSION_ENTRY);
}

/**
 * 本轮身份的**角色**（0065 · F2 的唯一角色映射；guard 的 `allowedToolsOf` 与 tool-loadout 钩子共用）。
 *
 * `"unrestricted"` = owner / agent（不查 `TOOL_SETS`，只用 Agent 的策略集）；
 * 其余是 `TOOL_SETS` 的角色。**fail-closed**：`none`（无 origin/损坏）→ `viewer`。
 */
export type TurnRole = "unrestricted" | Role;

export function roleOfActor(actor: Actor, roomContext: boolean, roleOf: (inviteId: string) => Role = inviteRoleOf): TurnRole {
  if (actor.kind === "owner" || actor.kind === "agent") return "unrestricted";
  if (actor.kind === "none") return "viewer";   // 无 origin / 损坏 = 最严（fail-closed）
  // 0073 · B2：访客角色**下沉到用户 grants**（`userRoleOf` 取最弱）——改邀请码不再实时改已注册用户的角色；
  // `inviteRoleOf` 只剩注册时的默认值。房间上下文仍封顶 viewer。
  return roomContext ? "viewer" : userRoleOf(actor.userId);
}

/**
 * 一轮 origin → 角色（**唯一入口**：tool-guard 的判定与 tool-loadout 的每轮工具集都从这里取）。
 *
 * 归约复用 `reduceTurnOrigin`（batch 取最弱、`schedule → owner`），角色复用 `roleOfActor`——
 * 钩子与 guard 不各写一套，这是 0065 的核心纪律（A2）。
 *
 * `schedule → owner` 的理由（**写死在这里，别在 #174 加 sessionTrustFloor 时被质疑掉**）：
 * 定时任务是**主人自己排的**（`/api/schedules` owner-only；origin 只由服务端 runner 构造，
 * HTTP 入口造不出 `kind:"schedule"`，`turn-origin.ts:109-110`）——它不是外部来源，等价房主本人的自动化。
 * 将来 `min(本轮, 会话历史最低)` 只应作用于 **guest 来源**的轮次；schedule/owner 不是"低信任"，
 * 若把它算进历史最低，主人给自己排的定时任务会被一次访客发言永久降权。
 */
export function roleForTurn(
  origin: TurnOrigin | undefined, roomContext: boolean,
  roleOf: (inviteId: string) => Role = inviteRoleOf,
): TurnRole {
  return roleOfActor(reduceTurnOrigin(origin, roleOf), roomContext, roleOf);
}

/**
 * 身份 → 允许的工具名集合（`undefined` = 不按工具集限制）。**判定走 `roleOfActor`（同一处）**。
 *
 * - guest：`TOOL_SETS[role]`；**房间上下文封顶 viewer**（§12.6/§13.2：封顶只对房间会话）；
 * - agent：`undefined`（§11 P0-b：不查表）；
 * - owner：`undefined`；
 * - none（无 origin，最严）：viewer 四件。
 */
export function allowedToolsOf(actor: Actor, roomContext: boolean, roleOf: (inviteId: string) => Role = inviteRoleOf): readonly string[] | undefined {
  const role = roleOfActor(actor, roomContext, roleOf);
  return role === "unrestricted" ? undefined : TOOL_SETS[role];
}

/**
 * 一次工具调用的完整判定（导出的唯一入口；扩展里只做取参 + 调它）：
 * ① 工具集（guest / none）；② 路径规则（所有主体）。
 */
export function decideToolCall(input: {
  home: string; cwd: string; branch: ReadonlyArray<BranchEntry>; toolName: string; params: Record<string, unknown>;
  roleOf?: (inviteId: string) => Role;
}): ToolVerdict {
  const origin = currentOriginOf(input.branch);
  const actor = reduceTurnOrigin(origin, input.roleOf);
  const allowed = allowedToolsOf(actor, isRoomSession(input.branch), input.roleOf);
  if (allowed !== undefined && !allowed.includes(input.toolName)) {
    const who = actor.kind === "guest" ? `访客 ${actor.userId}` : actor.kind === "none" ? "无发起者标记（最严）" : actor.kind;
    return {
      block: true,
      reason: `拒绝执行：${who} 这一轮不允许工具 ${input.toolName}（可用：${allowed.join(", ")}）。`,
    };
  }
  const subject = pathSubjectOfActor(actor);
  if (PATH_TOOLS.has(input.toolName)) {
    const raw = input.params.path;
    return readPathVerdict({
      home: input.home, cwd: input.cwd, toolName: input.toolName,
      raw: typeof raw === "string" ? raw : undefined,
      subject,
    });
  }
  if (COMMAND_TOOLS.has(input.toolName)) {
    const command = input.params.command;
    if (typeof command !== "string" || command.trim() === "") return undefined;  // 参数不合法交给工具自己报
    return bashReadVerdict({ home: input.home, cwd: input.cwd, command, toolName: input.toolName, subject });
  }
  return undefined;
}

/**
 * 挂到会话上的工具守卫（装配点：`createHostedResourceLoader` 的 `extensionFactories`）。
 *
 * 全部**现读**：origin 与房间标记每轮都可能变（同一会话既被房主触发又被成员触发），
 * 创建时取一次会永久滞后——与 `write-guard` 的 `getTaskId` 同一纪律。
 */
export function createLifeOsToolGuardExtension(agentId?: string): InlineExtension {
  return {
    name: "lifeos-tool-guard",
    hidden: true,
    factory: (pi) => {
      pi.on("tool_call", async (event, ctx) => {
        const typed = event as ToolCallInput;
        const toolName = typeof typed.toolName === "string" ? typed.toolName : "";
        if (toolName === "") return;
        const branch = (ctx.sessionManager?.getBranch?.() ?? []) as ReadonlyArray<BranchEntry>;
        const verdict = decideToolCall({
          home: resolveHome(),
          cwd: ctx.cwd,
          branch,
          toolName,
          params: typed.input ?? {},
        });
        if (verdict === undefined) return;
        // 「无 origin → 最严」必须**可观测**（架构师 0049 约束 2）：否则一次误拦只有模型看到，
        // 人看不到是谁/哪条会话/哪个工具。只在真正拦截时记（放行不刷日志）。
        if (currentOriginOf(branch) === undefined) {
          void log.warn("tool-guard", "noOrigin", "会话没有 turn origin，按最严拦截工具调用", {
            ...(agentId !== undefined ? { agentId } : {}),
            sessionId: ctx.sessionManager?.getSessionId?.() ?? "unknown",
            details: { toolName, sessionId: ctx.sessionManager?.getSessionId?.() ?? "unknown" },
          });
        }
        return { block: true, reason: verdict.reason };
      });
    },
  } satisfies InlineExtension;
}
