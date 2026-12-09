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

export function createLifeOsToolLoadoutExtension(agentId: string): InlineExtension {
  return {
    name: "lifeos-tool-loadout",
    hidden: true,
    factory: (pi) => {
      // 诊断只报一次（同一进程里每个会话实例一份）：工具被删/配置写错时不要每轮刷日志。
      let reportedUnknown = "";
      let reportedMeaningless = "";
      pi.on("before_agent_start", async (_event) => {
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
        const expected = effectiveToolsOf(record ?? { id: agentId });
        // 注册层过滤：能力位裁剪掉的工具（如 feature-admin 专属）不在 registry 里，
        // 不能当成"缺失"每轮空转（setActiveTools 会忽略未知名字，但比对会永远不相等）。
        const registered = new Set(pi.getAllTools().map((tool) => tool.name));
        const target = expected.filter((name) => registered.has(name));
        const active = pi.getActiveTools();
        if (sameToolSet(active, target)) return;
        pi.setActiveTools(target);
        void log.info("agent-host", "toolLoadout", "工具集合与策略不一致，已按策略对齐（本轮生效）", {
          agentId,
          details: {
            added: target.filter((name) => !active.includes(name)),
            removed: active.filter((name) => !target.includes(name)),
          },
        });
      });
    },
  } satisfies InlineExtension;
}
