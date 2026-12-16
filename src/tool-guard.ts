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
 *    `<home>/agents/<a>/projects/<p>/sessions/**` → block。路径先 `resolveTarget(ctx.cwd)` 再比；
 *    bash/powershell 用 `write-guard` 的同款段解析（`segmentsOf`），**原文兜底**（挡 `$HOME`、通配）。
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
import { isAbsolute, resolve, sep } from "node:path";
import { ROLE_RANK } from "./authorize/types.ts";
import { log } from "./logging.ts";
import { TURN_ORIGIN_ENTRY, parseOrigin, type StoredOrigin, type TurnOrigin } from "./turn-origin.ts";
import { ROOM_SESSION_ENTRY } from "./rooms/session-entry.ts";
import { TOOL_SETS } from "./authorize/tool.ts";
import type { Role } from "./grants.ts";
import { inviteRoleOf } from "./guest/invites.ts";
import { segmentsOf, expandVariables, literalAssignments } from "./write-guard.ts";

/** 视图类工具（只读）——TOOL_SETS.viewer 的同一份来源。 */
const VIEWER_TOOLS = TOOL_SETS.viewer;

/** 带路径参数的读工具；`path` 缺省时用 `ctx.cwd`（Pi 的默认根）。 */
const PATH_TOOLS = new Set(["read", "grep", "find", "ls"]);
/** 递归/内容型（根是 sessions 祖先也要拦）；`ls` 不在内——它不递归。 */
const RECURSIVE_TOOLS = new Set(["grep", "find"]);
/** 命令型工具。 */
const COMMAND_TOOLS = new Set(["bash", "powershell"]);

/**
 * 会话文件路径的形状（设计 §6.2.1 规则 2）：`agents/<a>/projects/<p>/sessions(/…)`。
 *
 * `<a>`/`<p>` 可以是字面 `*`（bash 通配符）——`[^/]+` 天然接受它；所以同一份判据既过的绝对路径
 * 也过原文里的通配串，不需要为"通配"另写一条。
 */
const SESSIONS_SEGMENT = /(?:^|[\\/])agents[\\/][^\\/]+[\\/]projects[\\/][^\\/]+[\\/]sessions(?:[\\/]|$)/;

/** 绝对路径是否是会话文件（或会话目录本身），以及在路径里出现的位置（判"祖先根"用）。 */
function sessionsMatchOf(absolute: string): boolean {
  return SESSIONS_SEGMENT.test(absolute);
}

/** `absolute` 是否等于/位于某个 sessions 目录的祖先链上（grep/find 的搜索根用）。 */
export function isSessionsAncestor(absolute: string, home: string): boolean {
  // 家目录本身也是祖先（sessions 总在 `<home>/agents/<a>/projects/<p>/sessions` 下），
  // 其余是 `.../agents`、`.../agents/<a>`、`.../agents/<a>/projects`、`.../agents/<a>/projects/<p>`——
  // 再深一层就是 sessions 本身（那是 sessionsMatchOf 的活）。
  if (resolve(absolute) === resolve(home)) return true;
  const joined = absolute.split(/[\\/]/).filter((part) => part !== "").join("/");
  const candidates = [
    /(?:^|\/)agents$/,
    /(?:^|\/)agents\/[^/]+$/,
    /(?:^|\/)agents\/[^/]+\/projects$/,
    /(?:^|\/)agents\/[^/]+\/projects\/[^/]+$/,
  ];
  return joined !== "" && candidates.some((regex) => regex.test(joined));
}

/** 把 `raw` 解析成绝对路径（`~` 展开 + 相对按 cwd），复刻 `write-guard.resolveTarget` 的口径。 */
export function resolveGuardedPath(raw: string, cwd: string, home: string): string {
  const trimmed = raw.trim();
  const unquoted = trimmed.length >= 2 && ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ? trimmed.slice(1, -1)
    : trimmed;
  const expanded = unquoted === "~" ? home : unquoted.startsWith("~/") ? `${home}${sep}${unquoted.slice(2)}` : unquoted;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

export type ToolCallInput = { toolName?: unknown; input?: Record<string, unknown> };
export type ToolVerdict = { block: true; reason: string } | undefined;

/** 给模型的拒绝理由：说清**怎么改**，不只说"拒绝"（review.md §4 交付四问）。 */
const sessionFileReason = (target: string, toolName: string): string =>
  `拒绝执行：${toolName} 指向会话文件（${target}）。会话文件是**程序专属**：读会话请用 lifeos_session_read 或界面，`
  + `不要经文件工具直读（里面是别人与你自己的对话原文）。要查目录内容，请把搜索根指到一个具体目录。`;

/**
 * 规则 2（读侧）：`read/grep/find/ls` 的路径判据。
 *
 * - 解析后的绝对路径命中 sessions → block；
 * - `grep`/`find` 的搜索根是 sessions 的祖先 → block（缺省根 = cwd；房间会话 cwd = 家目录）；
 * - **原文兜底**：raw 参数里出现 `agents/…/projects/…/sessions`（`$HOME`、通配、变量）→ block。
 */
export function sessionPathVerdict(input: {
  home: string; cwd: string; toolName: string; raw: string | undefined;
}): ToolVerdict {
  const { home, cwd, toolName, raw } = input;
  if (raw !== undefined && (SESSIONS_SEGMENT.test(raw) || SESSIONS_SEGMENT.test(raw.replace(/\\/g, "/")))) {
    return { block: true, reason: sessionFileReason(raw, toolName) };
  }
  const target = raw === undefined || raw.trim() === "" ? cwd : resolveGuardedPath(raw, cwd, home);
  if (sessionsMatchOf(target)) return { block: true, reason: sessionFileReason(target, toolName) };
  if (RECURSIVE_TOOLS.has(toolName) && isSessionsAncestor(target, home)) {
    return {
      block: true,
      reason: `拒绝执行：${toolName} 的搜索根是 ${target}——它会递归进 agents/*/projects/*/sessions（会话文件是程序专属）。`
        + `请把搜索根指到一个具体目录（例如这个项目的源码目录），不要从家目录/agents 层递归。`,
    };
  }
  return undefined;
}

/**
 * 规则 2（命令侧）：`bash/powershell`。与 `write-guard.decideBash` 同款段解析：
 * 切段 → 变量展开 → 跟 `cd` → 逐 token 解析；**解析不出的段按原文命中处理**（最严，§12.7）。
 */
export function bashSessionVerdict(input: { home: string; cwd: string; command: string; toolName?: string }): ToolVerdict {
  const toolName = input.toolName ?? "bash";
  const vars = new Map<string, string>();
  let cwd = input.cwd;
  for (const rawSegment of segmentsOf(input.command)) {
    const segment = expandVariables(rawSegment, vars);
    for (const [name, value] of literalAssignments(segment)) vars.set(name, value);
    // 原文判一次：`$HOME/agents/...`、`agents/*/projects/*/sessions/*.jsonl`、`cd .../sessions`
    if (SESSIONS_SEGMENT.test(segment)) {
      return { block: true, reason: sessionFileReason(segment.trim(), toolName) };
    }
    const cd = /^cd\s+("[^"]+"|'[^']+'|\S+)\s*$/.exec(segment);
    if (cd !== null) {
      cwd = resolveGuardedPath((cd[1] ?? "").replace(/^["']|["']$/g, ""), cwd, input.home);
      if (sessionsMatchOf(cwd)) return { block: true, reason: sessionFileReason(cwd, toolName) };
      continue;
    }
    // 逐 token：以 / 或 ~ 开头的，或与 `.jsonl` 结尾的，都解析后判（`cat x.jsonl` 在 sessions 目录里时靠 cwd）
    for (const token of segment.split(/\s+/).slice(1)) {
      const cleaned = token.replace(/^["']|["']$/g, "");
      if (cleaned === "" || cleaned.startsWith("-")) continue;
      if (!cleaned.includes("/") && !cleaned.startsWith("~") && !cleaned.endsWith(".jsonl")) continue;
      const target = resolveGuardedPath(cleaned, cwd, input.home);
      if (sessionsMatchOf(target)) return { block: true, reason: sessionFileReason(target, toolName) };
    }
  }
  return undefined;
}

/* ───────────────────────── 身份归约（§11 P0-a / §12.1） ───────────────────────── */

export type Actor =
  | { kind: "guest"; userId: string; inviteId: string }
  | { kind: "owner" }
  | { kind: "agent"; agentId: string }
  | { kind: "none" };

/**
 * batch origin 归约（唯一实现；guard 与测试都用它）。
 *
 * - `hasUnresolvableGuest` → guest（最严；角色由调用方按 viewer 处理）；
 * - 含 guest → 对每个 guest 取角色后**取最小**，返回该 guest（"最弱"= `viewer < runner < editor < owner`）；
 * - 否则含 agent → agent；否则 → owner；
 * - 非 batch：guest / user→owner / agent 各归各位。
 *
 * `roleOf` 注入是为了保持纯逻辑（真实调用传 `inviteRoleOf`；测试传固定表）。
 */
export function reduceTurnOrigin(origin: TurnOrigin | undefined, roleOf: (inviteId: string) => Role = inviteRoleOf): Actor {
  if (origin === undefined) return { kind: "none" };
  if (origin.kind === "user") return { kind: "owner" };
  if (origin.kind === "guest") return { kind: "guest", userId: origin.userId, inviteId: origin.inviteId };
  if (origin.kind === "agent") return { kind: "agent", agentId: origin.agentId };
  /*
   * 定时任务（schedule）：**只由服务端 runner 构造**，HTTP 入口造不出（`turn-origin.ts:109-110`），
   * 而 `/api/schedules` 是 owner-only（未进 `PRINCIPAL_SCOPED`）→ 等价房主自己的自动化。
   */
  if (origin.kind === "schedule") return { kind: "owner" };
  if (origin.hasUnresolvableGuest === true) {
    const guest = origin.origins.find((inner): inner is Extract<TurnOrigin, { kind: "guest" }> => inner.kind === "guest");
    return { kind: "guest", userId: guest?.userId ?? "unknown", inviteId: guest?.inviteId ?? "unknown" };
  }
  const guests = origin.origins.filter((inner): inner is Extract<TurnOrigin, { kind: "guest" }> => inner.kind === "guest");
  if (guests.length > 0) {
    let weakest = guests[0]!;
    for (const guest of guests.slice(1)) {
      if (ROLE_RANK[roleOf(guest.inviteId)] < ROLE_RANK[roleOf(weakest.inviteId)]) weakest = guest;
    }
    return { kind: "guest", userId: weakest.userId, inviteId: weakest.inviteId };
  }
  const agent = origin.origins.find((inner): inner is Extract<TurnOrigin, { kind: "agent" }> => inner.kind === "agent");
  if (agent !== undefined) return { kind: "agent", agentId: agent.agentId };
  return { kind: "owner" };
}

/** 会话分支里的条目（只要 custom 判据需要的两列）。 */
type BranchEntry = { type?: string; customType?: string; data?: unknown };

/** 当前轮 origin（从分支末尾往前找最后一条——与 `lastOriginOf` 同手法，这里只读**现读**）。 */
export function currentOriginOf(branch: ReadonlyArray<BranchEntry>): TurnOrigin | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== "custom" || entry.customType !== TURN_ORIGIN_ENTRY) continue;
    return parseOrigin(entry.data as StoredOrigin | undefined);
  }
  return undefined;
}

/** 会话是否在**房间上下文**（§14 第 2 条：分支里有 `lifeos_room` 条目；与 `allowedToolsOf` 同手法，不查库）。 */
export function isRoomSession(branch: ReadonlyArray<BranchEntry>): boolean {
  return branch.some((entry) => entry?.type === "custom" && entry.customType === ROOM_SESSION_ENTRY);
}

/**
 * 身份 → 允许的工具名集合（`undefined` = 不按工具集限制）。
 *
 * - guest：`TOOL_SETS[role]`；**房间上下文封顶 viewer**（§12.6/§13.2：封顶只对房间会话）；
 * - agent：`undefined`（§11 P0-b：不查表）；
 * - owner：`undefined`；
 * - none（无 origin，最严）：viewer 四件。
 */
export function allowedToolsOf(actor: Actor, roomContext: boolean, roleOf: (inviteId: string) => Role = inviteRoleOf): readonly string[] | undefined {
  if (actor.kind === "owner" || actor.kind === "agent") return undefined;
  if (actor.kind === "none") return VIEWER_TOOLS;
  const role = roomContext ? "viewer" : roleOf(actor.inviteId);
  return TOOL_SETS[role];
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
  if (PATH_TOOLS.has(input.toolName)) {
    const raw = input.params.path;
    return sessionPathVerdict({
      home: input.home, cwd: input.cwd, toolName: input.toolName,
      raw: typeof raw === "string" ? raw : undefined,
    });
  }
  if (COMMAND_TOOLS.has(input.toolName)) {
    const command = input.params.command;
    if (typeof command !== "string" || command.trim() === "") return undefined;  // 参数不合法交给工具自己报
    return bashSessionVerdict({ home: input.home, cwd: input.cwd, command, toolName: input.toolName });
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
