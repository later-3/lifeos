/**
 * 工具权限的写实现（Task 0062）——`lifeos_agent_grant` 只是外壳，业务全在这里。
 *
 * ## 顺序红线（必须）
 *
 * `校验 → writeAgent 落盘 → 改内存 active set → broadcast`
 *
 * 落盘失败时**不得**动内存、**不得**广播（ds-bot `test/tools-capabilities-2553-2576.test.js`
 * 的假成功教训：`detach_capability reported success but never took effect`）。
 *
 * ## 两道禁令（用户 2026-12-08 拍板，architect 采纳）
 *
 * 1. **不能改自己的** `granted` / `denied`（自我提权）；
 * 2. **不能经此工具改任何 `capabilities`**——参数里没有能力位，代码路径里也不写（能力位只属用户，
 *    否则 A→B→C 链式提权）。
 *
 * ## 为什么用注入的 applier 而不是 import agent-host
 *
 * `agent-host` 会 import `agent-tools`（createAgentTools），而 `agent-tools` 会 import 本模块；
 * 本模块再 import `agent-host` 就多一条循环边。沿用 `src/queue-dispatch.ts` 的手法：agent-host
 * 在模块加载时注册实现（`setToolLoadoutApplier`），本模块只负责按顺序调用。
 */
import { readAgent, writeAgent, type AgentDefinition } from "./agents.ts";
import { broadcast } from "./events.ts";
import { log } from "./logging.ts";
import {
  effectiveToolsOf, GRANT_TOOL_NAME, isToolAdmin, normalizeToolSettings, policyOf, TOOL_POLICY,
} from "./tool-policy.ts";

export type ToolGrantErrorCode = "invalid_request" | "invalid_tool" | "forbidden" | "unknown_agent" | "write_failed";

export type ToolGrantResult =
  | {
    ok: true;
    targetId: string;
    /** 变更前后的有效集（策略表顺序）。 */
    before: string[];
    after: string[];
    /** 落盘后的 `tools` 字段（空数组表示字段被删掉 = 按缺省）。 */
    granted: string[];
    denied: string[];
    /** 写侧同步到了几个内存会话（applier 没注入时是 0）。 */
    appliedSessions: number;
  }
  | { ok: false; code: ToolGrantErrorCode; message: string; status: 400 | 403 | 404 | 500 };

/** 写侧「改内存」的实现（由 agent-host 注入；返回同步到的会话数）。 */
type ToolLoadoutApplier = (agentId: string) => Promise<number> | number;

let loadoutApplier: ToolLoadoutApplier | undefined;

export function setToolLoadoutApplier(fn: ToolLoadoutApplier | undefined): void {
  loadoutApplier = fn;
}

const POLICY_INDEX = new Map(TOOL_POLICY.map((entry, index) => [entry.name, index]));
/** 按策略表顺序排序 → 落盘内容稳定、可 diff。 */
const byPolicyOrder = (names: Iterable<string>): string[] =>
  [...names].sort((a, b) => (POLICY_INDEX.get(a) ?? Number.MAX_SAFE_INTEGER) - (POLICY_INDEX.get(b) ?? Number.MAX_SAFE_INTEGER));

export type SetToolGrantsInput = {
  /** 调用者（工具：当前会话的 Agent）。 */
  actorId: string;
  /** 目标 Agent。 */
  targetId: string;
  /** 要授予/打开的工具名。 */
  grants?: readonly string[];
  /** 要撤销/关闭的工具名。 */
  revokes?: readonly string[];
};

/**
 * 授予/撤销一个 Agent 的工具（唯一写实现）。
 *
 * 语义（与 `effectiveToolsOf` 一致）：
 * - `grants`：`admin` 档 → 加入 `tools.granted`；`all` 档 → 从 `tools.denied` 移除（打开）。
 * - `revokes`：`admin` 档 → 从 `tools.granted` 移除；`all` 档 → 加入 `tools.denied`（关闭）。
 * - 分配权本身（`lifeos_agent_grant`）不能被授予：只有超级管理员（持有 lifeos_agent_grant）能持有。
 */
export async function setAgentToolGrants(input: SetToolGrantsInput): Promise<ToolGrantResult> {
  const targetId = input.targetId.trim();
  const actorId = input.actorId.trim();
  if (targetId === "") {
    return { ok: false, code: "invalid_request", message: "需要 agent 字段（目标 Agent id）", status: 400 };
  }
  if (actorId === targetId) {
    // 禁令 1（用户 2026-12-08）：不能改自己的工具权限——否则任何持有分配权的 Agent 都能自我提权。
    return { ok: false, code: "invalid_request", message: "不能修改自己的工具权限（自我提权被禁止：请让超级管理员（Life Agent）来改）", status: 400 };
  }
  const grants = [...new Set((input.grants ?? []).map((name) => name.trim()).filter((name) => name !== ""))];
  const revokes = [...new Set((input.revokes ?? []).map((name) => name.trim()).filter((name) => name !== ""))];
  if (grants.length === 0 && revokes.length === 0) {
    return { ok: false, code: "invalid_request", message: "grants 与 revokes 至少要给一个（都为空等于什么也不做）", status: 400 };
  }
  const overlap = grants.filter((name) => revokes.includes(name));
  if (overlap.length > 0) {
    return { ok: false, code: "invalid_request", message: `同一个工具不能在 grants 与 revokes 同时出现：${overlap.join(", ")}`, status: 400 };
  }
  // 先查表：未知名字要在读盘之前报出来（错误的请求不该留下任何副作用）。
  for (const name of [...grants, ...revokes]) {
    if (policyOf(name) === undefined) {
      return { ok: false, code: "invalid_tool", message: `未知工具：${name}（工具名见 src/tool-policy.ts 的策略表）`, status: 400 };
    }
  }
  if (grants.includes(GRANT_TOOL_NAME)) {
    // 用户拍板：只有 Life Agent 有分配权。把分配工具授予别人等于把这条规则作废。
    return { ok: false, code: "invalid_tool", message: `${GRANT_TOOL_NAME} 不能被授予：分配权只属超级管理员（不可授出）`, status: 400 };
  }

  const actor = await readAgent(actorId);
  if (actor === undefined) {
    return { ok: false, code: "unknown_agent", message: `找不到调用者 Agent：${actorId}`, status: 404 };
  }
  if (!isToolAdmin(actor)) {
    return { ok: false, code: "forbidden", message: `工具分配只属超级管理员（持有 lifeos_agent_grant 的 Agent）`, status: 403 };
  }
  const target = await readAgent(targetId);
  if (target === undefined || target.archivedAt !== undefined) {
    return { ok: false, code: "unknown_agent", message: `找不到 Agent：${targetId}`, status: 404 };
  }

  const before = effectiveToolsOf(target);
  const current = normalizeToolSettings(target.tools);
  const granted = new Set(current.granted);
  const denied = new Set(current.denied);
  for (const name of grants) {
    if (policyOf(name)?.access === "admin") granted.add(name);
    else denied.delete(name);
  }
  for (const name of revokes) {
    if (policyOf(name)?.access === "admin") granted.delete(name);
    else denied.add(name);
  }
  const nextGranted = byPolicyOrder(granted);
  const nextDenied = byPolicyOrder(denied);
  const updated: AgentDefinition = { ...target };
  if (nextGranted.length === 0 && nextDenied.length === 0) delete updated.tools;
  else {
    updated.tools = {
      ...(nextGranted.length > 0 ? { granted: nextGranted } : {}),
      ...(nextDenied.length > 0 ? { denied: nextDenied } : {}),
    };
  }

  // ② 落盘：失败即返回，**内存与广播都不动**（顺序红线）。
  try {
    await writeAgent(updated);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    void log.warn("registry", "setAgentToolGrants", "工具授权落盘失败（内存与广播都不动）", {
      agentId: actorId, details: { targetId, message },
    });
    return { ok: false, code: "write_failed", message: `写入 agent.json 失败：${message}`, status: 500 };
  }

  // ③ 改内存（下一轮生效，不打断在跑轮）。失败只留痕：配置已落盘，每轮兜底会把它对齐。
  let appliedSessions = 0;
  try {
    appliedSessions = (await loadoutApplier?.(target.id)) ?? 0;
  } catch (error: unknown) {
    void log.warn("registry", "setAgentToolGrants", "工具授权已落盘，但内存会话同步失败（每轮兜底会重试）", {
      agentId: actorId, details: { targetId, message: error instanceof Error ? error.message : String(error) },
    });
  }

  // ④ 广播（写操作闭环到界面；在落盘与内存之后）。
  broadcast({ type: "agents_changed" });
  void log.info("registry", "setAgentToolGrants", "工具授权已更新", {
    agentId: actorId,
    details: { targetId, grants, revokes, granted: nextGranted, denied: nextDenied, appliedSessions },
  });
  return {
    ok: true,
    targetId: target.id,
    before,
    after: effectiveToolsOf(updated),
    granted: nextGranted,
    denied: nextDenied,
    appliedSessions,
  };
}
