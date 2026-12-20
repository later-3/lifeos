#!/usr/bin/env python3
# 0009 P3：agent-tools.ts 接两个工具（doctor / restart）+ tool-policy 两条 admin
from pathlib import Path

p = Path("src/agent-tools.ts")
src = p.read_text()

# 1) import
old = 'import { itemInDoc, readScheduleDoc } from "./schedule-doc.ts";'
new = ('import { itemInDoc, readScheduleDoc } from "./schedule-doc.ts";\n'
       'import { runDoctor, createDoctorWorld, preflightAllows } from "./instance-doctor.ts";\n'
       'import { executeRestart, restartAllowed, buildRestartPlan, type RestartIo } from "./instance-lifecycle.ts";\n'
       'import { createNodeRestartIo } from "./instance-restart-io.ts";')
assert old in src, "import anchor missing"
src = src.replace(old, new)

# 2) 两个工具插在 mergeTaskTool 定义之前
anchor = "  const mergeTaskTool = defineTool({"
assert anchor in src, "mergeTaskTool anchor missing"
tools_code = '''  // —— 实例生命周期工具箱（Task 0009，life agent 专属）——

  const instanceDoctorTool = defineTool({
    name: "lifeos_instance_doctor",
    label: "Doctor the Life OS instance (read-only)",
    description:
      "Read-only health check of the running instance: version drift / port ownership / orphan worktree instances / "
      + "leftover processes / unmerged dev branches / dirty main / lockfile consistency. "
      + "Each check reports ok|warn|fail + evidence + advice. Never writes anything — run it before restart.",
    promptSnippet: "Read-only instance health check (admin only)",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params) {
      const report = runDoctor(createDoctorWorld({ repoRoot: process.cwd() }));
      const gate = preflightAllows(report);
      const lines = report.checks.map((c) =>
        `- ${c.id} [${c.state}] ${c.evidence}\\n  建议：${c.advice}`);
      return {
        content: [{ type: "text" as const, text:
          `${report.summary}\\npreflight：${gate.ok ? "通过" : `被 ${gate.blockers.join(",")} 阻断`}\\n\\n${lines.join("\\n")}` }],
        details: { ...report, preflight: gate },
      };
    },
  });

  const instanceRestartTool = defineTool({
    name: "lifeos_instance_restart",
    label: "Restart the Life OS instance (life agent only)",
    description:
      "Orchestrated restart: preflight (doctor) → merge source into main → install → build (bare only) → "
      + "warm-up on a temp port → drain → stop old / restart via supervisor (SIGHUP) → verify. "
      + "Hard rules: a failed warm-up never stops the running instance; the kill step validates the pid "
      + "belongs to this repo; every step is journaled to state/instance-restarts.jsonl. "
      + "Double gate: TOOL_POLICY admin + hard check that the caller is the life agent.",
    promptSnippet: "Restart the instance safely (life agent only, double-gated)",
    parameters: Type.Object({
      source: Type.Optional(Type.String({ description: 'Branch to merge into main before restarting (default "main" = use main as-is).' })),
      skipBuild: Type.Optional(Type.Boolean({ description: "Skip pnpm build (bare mode only; supervised runs src directly and never builds)." })),
      dryRun: Type.Optional(Type.Boolean({ description: "Run preflight + print the plan; no writes, no restart." })),
    }),
    async execute(_toolCallId, params) {
      // 双闸之二：执行层硬校验（TOOL_POLICY admin 是第一道；admin 被授予他人也不能用这个）
      const gate = restartAllowed({ toolAccess: "admin", agentId: ctx.agentId });
      if (!gate.ok) throw new Error(gate.reason);
      const source = (params.source ?? "main").trim() || "main";
      const skipBuild = params.skipBuild === true;
      const dryRun = params.dryRun === true;
      const portArg = process.argv.find((arg) => arg.startsWith("--port="));
      const port = portArg === undefined ? 43120 : Number(portArg.slice("--port=".length));
      const io: RestartIo & { port: number } = createNodeRestartIo({ port, repoRoot: process.cwd() });
      const result = await executeRestart(io, { source, skipBuild, dryRun, port, repoRoot: process.cwd() });
      void log.info("agent-tools", "instance-restart", result.ok ? "编排推进" : "编排阻断", {
        agentId: ctx.agentId,
        details: { mode: result.mode, ok: result.ok, dryRun, source, oldPid: result.oldPid, supervisorPid: result.supervisorPid, runnerPid: result.runnerPid },
      });
      return {
        content: [{ type: "text" as const, text: (result.ok ? "重启编排：" : "重启编排未继续：") + result.message }],
        details: result,
      };
    },
  });

'''
src = src.replace(anchor, tools_code + anchor)

# 3) 注册进返回的 customTools 列表：找 mergeTaskTool 的注册行
import re
m = re.search(r"^\s*mergeTaskTool,\s*$", src, re.M)
if m:
    src = src[:m.start()] + "    instanceDoctorTool,\n    instanceRestartTool,\n" + src[m.start():]
    print("registered into list after mergeTaskTool")
else:
    print("!! mergeTaskTool list entry not found — manual registration needed")

p.write_text(src)

# 4) tool-policy 两条 admin（放 lifeos_merge 之后）
tp = Path("src/tool-policy.ts")
tsrc = tp.read_text()
old_policy = '  admin("lifeos_merge", "把工作区合回 main 并删工作区——对「合并只由用户触发」的受控例外"),'
new_policy = (old_policy + "\n"
  + '  admin("lifeos_instance_doctor", "实例体检（只读）：错版/端口/孤儿实例/残留进程——restart 的 preflight（Task 0009）"),\n'
  + '  admin("lifeos_instance_restart", "重启用户实例：能 kill 进程、能停服——执行层另有 life agent 硬校验（Task 0009）"),')
assert old_policy in tsrc, "policy anchor missing"
tsrc = tsrc.replace(old_policy, new_policy)
tp.write_text(tsrc)
print("policy patched")
