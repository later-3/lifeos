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
import { PATH_RULES, pathPolicy, pathRuleBlocksUnder, rawPatternOf, type PathSubject } from "./authorize/path.ts";

/** 视图类工具（只读）——TOOL_SETS.viewer 的同一份来源。 */
const VIEWER_TOOLS = TOOL_SETS.viewer;

/** 带路径参数的读工具；`path` 缺省时用 `ctx.cwd`（Pi 的默认根）。 */
const PATH_TOOLS = new Set(["read", "grep", "find", "ls"]);
/** 递归/内容型（根是 sessions 祖先也要拦）；`ls` 不在内——它不递归。 */
const RECURSIVE_TOOLS = new Set(["grep", "find"]);
/** 命令型工具。 */
const COMMAND_TOOLS = new Set(["bash", "powershell"]);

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

/** Actor → 路径判定的主体（0063：`pathPolicy` 的唯一入参形状）。 */
const pathSubjectOfActor = (actor: Actor): PathSubject => {
  if (actor.kind === "guest") return { kind: "guest" };
  if (actor.kind === "agent") return { kind: "agent", agentId: actor.agentId };
  if (actor.kind === "owner") return { kind: "owner" };
  return { kind: "none" };
};

/** 原文兜底：把 `$HOME/config/x`、通配串这类"解析不出绝对路径"的文本按规则表判（最严方向）。 */
function rawPathRuleBlock(
  raw: string | undefined, subject: PathSubject, toolName: string, home: string,
): ToolVerdict {
  if (raw === undefined || raw.trim() === "") return undefined;
  for (const rule of PATH_RULES) {
    if (!rawPatternOf(rule).test(raw) && !rawPatternOf(rule).test(raw.replace(/\\/g, "/"))) continue;
    // 文本命中只说明"提到这个受保护路径"：按主体对**其中段**做一次判定（用合成路径保持单一判据）。
    const probe = resolve(home, "__raw__", "x");
    const decision = pathPolicy(subject, "read", { path: probe, roots: [] }, {
      home,
      rules: [{
        id: rule.id, pattern: "__raw__/**",
        allow: rule.allow, why: rule.why,
      }],
    });
    if (!decision.allowed) {
      return {
        block: true,
        reason: `拒绝执行：${toolName} 的路径里出现受保护路径（${raw.trim()}）。${decision.reason.split("——").at(-1)?.trim() ?? rule.why}`,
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
 * 规则 2（读侧）：`read/grep/find/ls` 的路径判据 —— **判定走 `pathPolicy`（唯一判据）**，
 * 这里只保留"解析"（`\~` 展开、相对路径按 cwd）与"递归根"两件机械事。
 *
 * - 解析后的绝对路径走 `pathPolicy(subject, "read", {path, roots})`；guest 的 roots = 会话 cwd；
 * - `grep`/`find` 的搜索根：`pathRuleBlocksUnder` 判"根之下有没有该主体不可读的规则"（递归会读到）；
 * - **原文兜底**：raw 参数里出现受保护路径的形状（`$HOME`、通配、变量）→ 按规则表的派生正则命中即拒。
 */
export function readPathVerdict(input: {
  home: string; cwd: string; toolName: string; raw: string | undefined; subject: PathSubject;
}): ToolVerdict {
  const { home, cwd, toolName, raw, subject } = input;
  const rawBlocked = rawPathRuleBlock(raw, subject, toolName, home);
  if (rawBlocked !== undefined) return rawBlocked;
  const target = raw === undefined || raw.trim() === "" ? cwd : resolveGuardedPath(raw, cwd, home);
  const roots = subject.kind === "guest" ? [cwd] : undefined;
  const decision = pathPolicy(subject, "read", { path: target, ...(roots !== undefined ? { roots } : {}) }, { home });
  if (!decision.allowed) return { block: true, reason: pathDeniedReason(target, toolName, decision.reason) };
  if (RECURSIVE_TOOLS.has(toolName)) {
    const blocked = pathRuleBlocksUnder(subject, target, { home });
    if (blocked !== undefined) {
      return {
        block: true,
        reason: `拒绝执行：${toolName} 的搜索根是 ${target}——它之下有受保护路径（规则 ${blocked.rule.id}：${blocked.rule.why}），`
          + "递归会读到那里。请把搜索根指到一个具体目录。",
      };
    }
  }
  return undefined;
}

/**
 * 规则 2（命令侧）：`bash/powershell` 的**读方向**。与 `write-guard.decideBash` 同款段解析
 * （切段 → 变量展开 → 跟 `cd` → 逐 token 解析），判定走 `pathPolicy`；**解析不出的段按原文命中处理**（最严）。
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
  let cwd = input.cwd;
  const roots = input.subject.kind === "guest" ? [input.cwd] : undefined;
  const judge = (path: string): ToolVerdict => {
    const decision = pathPolicy(input.subject, "read", { path, ...(roots !== undefined ? { roots } : {}) }, { home: input.home });
    return decision.allowed ? undefined : { block: true, reason: pathDeniedReason(path, toolName, decision.reason) };
  };
  for (const rawSegment of segmentsOf(input.command)) {
    const segment = expandVariables(rawSegment, vars);
    for (const [name, value] of literalAssignments(segment)) vars.set(name, value);
    // 原文判一次：`$HOME/config/...`、通配、被引号包住的路径（解析不出的段按原文命中处理）
    const rawBlocked = rawPathRuleBlock(segment, input.subject, toolName, input.home);
    if (rawBlocked !== undefined) return rawBlocked;
    const cd = /^cd\s+("[^"]+"|'[^']+'|\S+)\s*$/.exec(segment);
    if (cd !== null) {
      cwd = resolveGuardedPath((cd[1] ?? "").replace(/^["']|["']$/g, ""), cwd, input.home);
      const verdict = judge(cwd);
      if (verdict !== undefined) return verdict;
      continue;
    }
    for (const token of segment.split(/\s+/).slice(1)) {
      const cleaned = token.replace(/^["']|["']$/g, "");
      if (cleaned === "" || cleaned.startsWith("-")) continue;
      if (!cleaned.includes("/") && !cleaned.startsWith("~") && !cleaned.includes("*") && !cleaned.endsWith(".jsonl")) continue;
      const verdict = judge(resolveGuardedPath(cleaned, cwd, input.home));
      if (verdict !== undefined) return verdict;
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
  /*
   * 形状损坏（kind 不认识、batch 的 `origins` 不是数组）→ **最严**（none，落 viewer）。
   * 0065：这条是 fail-closed 的一部分——会话文件可被手工改坏，损坏值绝不能抛错、也不能放行。
   */
  const batchOrigins = Array.isArray(origin.origins) ? origin.origins : undefined;
  if (batchOrigins === undefined) return { kind: "none" };
  if (origin.hasUnresolvableGuest === true) {
    const guest = batchOrigins.find((inner): inner is Extract<TurnOrigin, { kind: "guest" }> => inner.kind === "guest");
    return { kind: "guest", userId: guest?.userId ?? "unknown", inviteId: guest?.inviteId ?? "unknown" };
  }
  const guests = batchOrigins.filter((inner): inner is Extract<TurnOrigin, { kind: "guest" }> => inner.kind === "guest");
  if (guests.length > 0) {
    let weakest = guests[0]!;
    for (const guest of guests.slice(1)) {
      if (ROLE_RANK[roleOf(guest.inviteId)] < ROLE_RANK[roleOf(weakest.inviteId)]) weakest = guest;
    }
    return { kind: "guest", userId: weakest.userId, inviteId: weakest.inviteId };
  }
  const agent = batchOrigins.find((inner): inner is Extract<TurnOrigin, { kind: "agent" }> => inner.kind === "agent");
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
 * 本轮身份的**角色**（0065 · F2 的唯一角色映射；guard 的 `allowedToolsOf` 与 tool-loadout 钩子共用）。
 *
 * `"unrestricted"` = owner / agent（不查 `TOOL_SETS`，只用 Agent 的策略集）；
 * 其余是 `TOOL_SETS` 的角色。**fail-closed**：`none`（无 origin/损坏）→ `viewer`。
 */
export type TurnRole = "unrestricted" | Role;

export function roleOfActor(actor: Actor, roomContext: boolean, roleOf: (inviteId: string) => Role = inviteRoleOf): TurnRole {
  if (actor.kind === "owner" || actor.kind === "agent") return "unrestricted";
  if (actor.kind === "none") return "viewer";   // 无 origin / 损坏 = 最严（fail-closed）
  return roomContext ? "viewer" : roleOf(actor.inviteId);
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
