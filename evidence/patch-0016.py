#!/usr/bin/env python3
# 0016：pending 存全坐标 + 唤醒复用发起会话 + 回执只报事实
from pathlib import Path

p = Path("src/instance-pending.ts")
s = p.read_text()

s = s.replace('''  /** 发起方：origin 的 agentId 或 user。 */
  initiator: { kind: "agent" | "user"; id: string };''',
'''  /** 发起方：origin 的 agentId 或 user。 */
  initiator: { kind: "agent" | "user"; id: string };
  /* Task 0016：**全坐标** —— 唤醒要回到发起会话里，不能新建一个空 workspace 会话。 */
  projectId?: string;
  featureId?: string;
  taskId?: string;
  /** 发起这次重启的 Agent（= 调工具的那只），回执按它分流。 */
  initiatorAgentId?: string;
  /** 发起会话；可用时唤醒直接复用它（上下文/坐标都在）。 */
  initiatorSessionId?: string;''')

s = s.replace('''      initiator: { kind: initiator.kind, id: initiator.id.trim() },''',
'''      initiator: { kind: initiator.kind, id: initiator.id.trim() },
      ...(typeof parsed.projectId === "string" && parsed.projectId.trim() !== "" ? { projectId: parsed.projectId.trim() } : {}),
      ...(typeof parsed.featureId === "string" && parsed.featureId.trim() !== "" ? { featureId: parsed.featureId.trim() } : {}),
      ...(typeof parsed.taskId === "string" && parsed.taskId.trim() !== "" ? { taskId: parsed.taskId.trim() } : {}),
      ...(typeof parsed.initiatorAgentId === "string" && parsed.initiatorAgentId.trim() !== "" ? { initiatorAgentId: parsed.initiatorAgentId.trim() } : {}),
      ...(typeof parsed.initiatorSessionId === "string" && parsed.initiatorSessionId.trim() !== "" ? { initiatorSessionId: parsed.initiatorSessionId.trim() } : {}),''')

# 唤醒文本：只报事实与路径（不写“验收通过”）
start = s.index('  return [\n    "【系统唤醒】')
end = s.index('].join("\\n");', start) + len('].join("\\n");')
s = s[:start] + '''  return [
    "【系统唤醒】上一次重启（instance_restart）在进程被杀前留下了未完成的回执。",
    `- 任务：${task}`,
    `- 发起方：${who}`,
    `- 坐标：project=${pending.projectId ?? "未知"} feature=${pending.featureId ?? "未知"} task=${pending.taskId ?? "未知"}`,
    `- 旧 pid：${pending.oldPid ?? "未知"}；写入时刻：${new Date(pending.at).toISOString()}`,
    "",
    "请做三件事（**只报事实与路径，不替请求方下“验收通过”的结论**）：",
    "1) 跑 lifeos_instance_doctor，记录 D1/端口等实际结果；",
    "2) 读重启记录文件的最后一行（路径见下），记录那次重启的终态原文（verify ok / failed + 原因）；",
    "3) 用 lifeos_send({session:{kind:\\"back\\"}}) 把**事实与路径**回给发起方：新 pid、main sha、verify 原文、记录文件路径。",
    "",
    "记录文件：<LIFEOS_HOME>/state/instance-restarts.jsonl",
    "不要写“验收通过/升级成功”这类判断——那是请求方（或用户）看到事实后自己下。",
    "提醒：pending 只唤醒这一次；回执发出后系统会删除它。",
  ].join("\\n");''' + s[end:]
p.write_text(s)
print("pending extended")

q = Path("src/instance-lifecycle.ts")
t = q.read_text()
t = t.replace('task?: string | null; initiator?: { kind: "agent" | "user"; id: string } }',
              'task?: string | null; initiator?: { kind: "agent" | "user"; id: string }; projectId?: string; featureId?: string; taskId?: string; initiatorAgentId?: string; initiatorSessionId?: string }')
t = t.replace('''      oldPid: oldPid ?? null,
      at: io.now(),
    });''',
'''      oldPid: oldPid ?? null,
      at: io.now(),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.featureId !== undefined ? { featureId: input.featureId } : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.initiatorAgentId !== undefined ? { initiatorAgentId: input.initiatorAgentId } : {}),
      ...(input.initiatorSessionId !== undefined ? { initiatorSessionId: input.initiatorSessionId } : {}),
    });''')
t = t.replace('  writePendingRestart(pending: { task: string | null; initiator: { kind: "agent" | "user"; id: string }; oldPid: number | null; at: number }): void;',
              '  writePendingRestart(pending: { task: string | null; initiator: { kind: "agent" | "user"; id: string }; oldPid: number | null; at: number; projectId?: string; featureId?: string; taskId?: string; initiatorAgentId?: string; initiatorSessionId?: string }): void;')
q.write_text(t)
print("lifecycle extended")

r = Path("src/agent-tools.ts")
u = r.read_text()
u = u.replace('''        // Task 0013：回执的收件人 = 本次调用的执行者（用户经 Life Agent 发起时就是那只 Agent）。
        initiator: { kind: "agent", id: ctx.agentId },''',
'''        // Task 0013/0016：回执收件人 = 调工具的那只 Agent；坐标 + 发起会话随 pending 落盘，
        // 唤醒要回到发起会话（不能新建一个空 workspace 会话）。
        initiator: { kind: "agent", id: ctx.agentId },
        projectId: ctx.projectId,
        initiatorAgentId: ctx.agentId,
        ...(ctx.sessionId !== undefined ? { initiatorSessionId: ctx.sessionId } : {}),''')
r.write_text(u)
print("tool passes coords")
