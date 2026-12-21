#!/usr/bin/env python3
# 0085：注册 lifeos_ext_agent_reach（工具 + TOOL_POLICY）
from pathlib import Path

# 1) agent-tools：import 工厂 + 工具定义 + 注册
p = Path("src/agent-tools.ts")
s = p.read_text()

old_import = 'import { runDoctor, createDoctorWorld, preflightAllows } from "./instance-doctor.ts";'
new_import = ('import { runDoctor, createDoctorWorld, preflightAllows } from "./instance-doctor.ts";\n'
              'import { runExtTool, renderExtResult, type ExtToolSpec } from "./ext-tools.ts";\n'
              'import { recordAudit } from "./guest/audit.ts";')
assert old_import in s, "import anchor"
s = s.replace(old_import, new_import, 1)

anchor = "  const instanceDoctorTool = defineTool({"
assert anchor in s, "tool anchor"

tool_code = '''  /*
   * 外部工具包装层（Task 0085）：`lifeos_ext_agent_reach`。
   *
   * 单个包装只声明**差异**（二进制、白名单、安装提示）；六条统一处理在 `src/ext-tools.ts` 的
   * `runExtTool` 里（HOME 重定向 / 白名单 / 审计 / 错误归一 / 超时 / 截断）。
   * 白名单外（`login` / `add` / `update`）→ 拒：那些动作要用户在场，不能由 Agent 代做。
   */
  const EXT_AGENT_REACH: ExtToolSpec = {
    name: "agent-reach",
    bin: "agent-reach",
    allowedActions: ["channels", "search", "read", "doctor"],
    installHint: "安装见 ~/.agents/skills/agent-reach/SKILL.md；或用 `pipx install agent-reach`。",
  };

  const extAgentReachTool = defineTool({
    name: "lifeos_ext_agent_reach",
    label: "Run agent-reach (wrapped external tool)",
    description:
      "Run the external tool `agent-reach` **through Life OS**: its state lives in LIFEOS_HOME/state/ext/agent-reach "
      + "(HOME is redirected), every call is audited (ext_tool_run), output is truncated to 32KB and the timeout is bounded. "
      + "Allowed actions: channels / search / read / doctor. "
      + "Actions that need the user (login / add / update) are rejected — ask the owner to run them.",
    promptSnippet: "Run agent-reach through the Life OS wrapper (audited, state in Life OS)",
    promptGuidelines: [
      "Never call agent-reach directly via bash — always use this tool so the run is audited and its state stays inside Life OS.",
      "If it returns ext_not_installed, report the install hint to the user instead of trying to install it yourself.",
    ],
    parameters: Type.Object({
      action: Type.String({ description: "Sub-command: channels | search | read | doctor." }),
      args: Type.Optional(Type.Array(Type.String(), { description: "Arguments passed to the sub-command (count and length are bounded)." })),
      timeoutMs: Type.Optional(Type.Number({ description: "Timeout in ms (default 60000, max 300000)." })),
    }),
    async execute(_toolCallId, params) {
      const result = await runExtTool(EXT_AGENT_REACH, {
        action: params.action,
        args: params.args ?? [],
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        actor: ctx.agentId,
      }, {
        lifeosHome: resolveHome(),
        audit: (entry) => recordAudit({ action: "ext_tool_run", ...(entry.actor !== undefined ? { actor: entry.actor } : {}), detail: entry.detail }),
      });
      void log.info("agent-tools", "ext-tool", result.ok ? "外部工具调用成功" : "外部工具调用失败", {
        agentId: ctx.agentId,
        details: { tool: result.tool, action: result.action, exitCode: result.exitCode, durationMs: result.durationMs, error: result.error },
      });
      return {
        content: [{ type: "text" as const, text: renderExtResult(result) }],
        details: result,
        ...(result.ok ? {} : { isError: true }),
      };
    },
  });

'''
s = s.replace(anchor, tool_code + anchor, 1)

old_list = "const all = [create, remove, taskCreate, taskCreateOther, mergeTaskTool,"
new_list = "const all = [create, remove, taskCreate, taskCreateOther, mergeTaskTool, extAgentReachTool,"
assert old_list in s, "list anchor"
s = s.replace(old_list, new_list, 1)
p.write_text(s)

# 2) tool-policy：all 档
q = Path("src/tool-policy.ts")
t = q.read_text()
old_policy = '  all("lifeos_message_owner",'
new_policy = ('  all("lifeos_ext_agent_reach", "外部工具包装层（Task 0085）：agent-reach 经 Life OS 调用——状态在 Life OS、审计留痕、白名单不含 login/add/update"),\n'
              '  all("lifeos_message_owner",')
assert old_policy in t, "policy anchor"
t = t.replace(old_policy, new_policy, 1)
q.write_text(t)
print("tool + policy registered")
