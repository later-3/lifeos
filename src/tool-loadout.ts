/**
 * 工具集合的「每轮兜底」对齐（Task 0062）。
 *
 * 写侧（`setAgentToolGrants` → `applyAgentToolLoadout`）已经把新集合同步给**内存里已有的会话**；
 * 这里兜住写侧到不了的情况：重启后从盘恢复的会话、写侧漏推送、手工改了 agent.json。
 *
 * 语义依据（Pi）：
 * - `before_agent_start` 钩子里调 `setActiveTools()` → **本轮即生效**（`agent-session.js:1562-1566`：
 *   "Handlers may … call setActiveTools(), which updates the live loadout instead … is not undone here"）。
 * - 只有**不一致才调**：每次调都会重建系统提示，无变化时不该动。
 *
 * 已知边界：钩子里改 active set 后，本轮系统提示里的 `<tools>` 文字来自钩子之前的渲染快照，
 * 可能滞后一轮（工具调用本身由 active set 决定，不受影响）。兜底路径很少走到（写侧通常已经对齐），
 * 下一轮渲染自然恢复正确。
 */
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { readAgent } from "./agents.ts";
import { effectiveToolsOf, normalizeToolSettings, sameToolSet } from "./tool-policy.ts";
import { log } from "./logging.ts";
import { TOOL_SETS } from "./authorize/tool.ts";
import type { Role } from "./grants.ts";
import { currentOriginOf, isRoomSession, roleForTurn, type TurnRole } from "./tool-guard.ts";
import { reduceTurnOrigin } from "./turn-actor.ts";
import { pathSubjectOfActor } from "./authorize/path.ts";
import { setSandboxSubject, setSandboxTaskWorktree } from "./sandbox/wrap.ts";
import { activeScopeOf } from "./session-scope.ts";
import { resolveTaskDir } from "./tasks.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TurnOrigin } from "./turn-origin.ts";

/**
 * 本轮的工具集（0065 · F2 的**唯一算法**；钩子只做"取数 + 调它 + 比对/写入"）。
 *
 * ```
 * role   = roleForTurn(origin, roomContext)          // 与 tool-guard 同一入口（A2）
 * base   = role === "unrestricted" ? Agent 策略集 : TOOL_SETS[role]
 * target = Agent 策略集 ∩ base ∩ registered
 * ```
 *
 * - `TOOL_SETS` **不含 `lifeos_*`**：guest 分支自然拿不到系统工具（不需要额外名单）；
 * - `unrestricted` 分支不查 `TOOL_SETS`（owner 表只有 8 个内置，直接用它会把 `lifeos_*` 砍掉）；
 * - `registered` 交集沿用既有理由（按需注册/夹具），且**旧会话**的 registry 可能仍是窄集——
 *   那是 fail-closed 方向（见知识"每轮工具集"）。
 */
export type TurnToolSetInput = {
  origin: TurnOrigin | undefined;
  roomContext: boolean;
  /** Agent 的策略集（`effectiveToolsOf(agent)`）。 */
  agentTools: readonly string[];
  /** 本次会话 registry 里的工具（`pi.getAllTools()`）。 */
  registered: ReadonlySet<string>;
  /** 邀请码角色查表（测试注入；生产 `inviteRoleOf`）。 */
  roleOf?: (inviteId: string) => Role;
};

export function turnToolSet(input: TurnToolSetInput): { role: TurnRole; active: string[] } {
  const role = roleForTurn(input.origin, input.roomContext, input.roleOf);
  const base = role === "unrestricted" ? undefined : TOOL_SETS[role];
  const active = input.agentTools.filter((name) =>
    input.registered.has(name) && (base === undefined || base.includes(name)));
  return { role, active };
}

export function createLifeOsToolLoadoutExtension(agentId: string): InlineExtension {
  return {
    name: "lifeos-tool-loadout",
    hidden: true,
    factory: (pi) => {
      // 诊断只报一次（同一进程里每个会话实例一份）：工具被删/配置写错时不要每轮刷日志。
      let reportedUnknown = "";
      let reportedMeaningless = "";
      // 诊断只报一次：无 origin = fail-closed 到 viewer（与 guard 的 noOrigin warn 同一口径，不刷日志）。
      let reportedNoOrigin = false;
      pi.on("before_agent_start", async (_event, ctx) => {
        const record = await readAgent(agentId).catch(() => undefined);
        const settings = normalizeToolSettings(record?.tools);
        const unknown = [...settings.unknownDenied, ...settings.unknownGranted].sort().join(",");
        if (unknown !== "" && unknown !== reportedUnknown) {
          reportedUnknown = unknown;
          void log.warn("agent-host", "toolLoadout", "agent.json 的 tools 里有未知工具名（已忽略，不阻断）", {
            agentId, details: { tools: unknown },
          });
        }
        const meaningless = settings.meaninglessGranted.sort().join(",");
        if (meaningless !== "" && meaningless !== reportedMeaningless) {
          reportedMeaningless = meaningless;
          void log.debug("agent-host", "toolLoadout", "tools.granted 里有 all 档工具（无意义但幂等）", {
            agentId, details: { tools: meaningless },
          });
        }
        /*
         * 每轮工具集（0065）：**这一轮是谁发的 → 这一轮能用什么工具**。
         * 唯一角色入口 `roleForTurn`（与 tool-guard 同源）；算法在 `turnToolSet`（纯函数，12 条矩阵直接调它）。
         * #174 的 `sessionTrustFloor` 将来只加在 `roleForTurn` 上，不散在这里。
         */
        const branch = (ctx.sessionManager?.getBranch?.() ?? []) as ReadonlyArray<{ type?: string; customType?: string; data?: unknown }>;
        const origin = currentOriginOf(branch);
        /*
         * 进程隔离的每轮主体（0068 · P2）：`spawnHook` 拿不到会话上下文，只能从 `env.PI_SESSION_ID` 反查。
         * 这里与工具集**同一归约**（`reduceTurnOrigin` + `pathSubjectOfActor`）——两处打分就会"工具集按 guest 收窄、
         * 沙箱按 agent 放宽"这种最坏组合。取不到 origin 时 `reduceTurnOrigin` 已经回 none（最严）。
         */
        setSandboxSubject(ctx.sessionManager?.getSessionId?.(), pathSubjectOfActor(reduceTurnOrigin(origin)));
        /*
         * Task 0011：本轮的 **Task 工作区**也在这里算（与主体同一入口——spawnHook 拿不到 scope）。
         * 只有会话指针真的指向某个 Task 时才加；算不出来 → **清掉**（上一个会话的残留比没有更危险）。
         * 取 `repo/`（存在时）而不是整个 task 目录：写根越小越好；Task 目录属于它的上层，
         * 由 `agents/<id>` 那条覆盖。
         */
        {
          const sessionId = ctx.sessionManager?.getSessionId?.();
          let worktree: string | undefined;
          try {
            // scope 条目自带 projectId；只有老会话没有 scope 时才用 "workspace" 兜（activeScopeOf 的 fallback 参数）。
            const scope = ctx.sessionManager === undefined ? undefined : activeScopeOf(ctx.sessionManager, "workspace");
            if (scope !== undefined && scope.taskId !== undefined && scope.taskId !== "") {
              const taskDir = await resolveTaskDir({ agentId, projectId: scope.projectId }, scope.taskId, scope.featureId);
              if (taskDir !== undefined) {
                // 只有真有工作区的 Task（repo/ 或 home/）才算；默认 Task 只有骨架 → 不加写根。
                const repo = join(taskDir, "repo");
                const homeWt = join(taskDir, "home");
                worktree = existsSync(repo) ? repo : existsSync(homeWt) ? homeWt : undefined;
              }
            }
          } catch (error) {
            void log.warn("agent-host", "toolLoadout", "本轮 Task 工作区解析失败（写根不含它）", {
              agentId, details: { message: error instanceof Error ? error.message : String(error) },
            });
          }
          setSandboxTaskWorktree(sessionId, worktree);
        }
        const roomContext = isRoomSession(branch);
        if (origin === undefined && !reportedNoOrigin) {
          reportedNoOrigin = true;
          void log.warn("agent-host", "toolLoadout", "本轮没有 turn origin，工具集按最严收窄到 viewer（fail-closed）", {
            agentId, details: { reason: "no origin" },
          });
        }
        const expected = effectiveToolsOf(record ?? { id: agentId });
        // 注册层过滤：有效集里的工具不一定都在本次会话的 registry 里（按需注册 / 测试夹具），
        // 不能当成"缺失"每轮空转（setActiveTools 会忽略未知名字，但比对会永远不相等）。
        const registered = new Set(pi.getAllTools().map((tool) => tool.name));
        const { role, active: target } = turnToolSet({ origin, roomContext, agentTools: expected, registered });
        const active = pi.getActiveTools();
        if (sameToolSet(active, target)) return;
        pi.setActiveTools(target);
        void log.info("agent-host", "toolLoadout", "工具集合与策略不一致，已按策略对齐（本轮生效）", {
          agentId,
          details: {
            role,
            added: target.filter((name) => !active.includes(name)),
            removed: active.filter((name) => !target.includes(name)),
          },
        });
      });
    },
  } satisfies InlineExtension;
}
