// 诊断用：打印 agent 主体 profile 的 deny 行格式（Task 0086）
import { buildSandboxProfile } from "/Users/xulater/.lifeos/agents/coder/projects/lifeos/features/f-bhbk56tf7gmx/tasks/0086-修（安全）：定时唤醒被归约为-owner（任何-Agent-自建-schedule-即提权）/repo/src/sandbox/profile.ts";

const p = buildSandboxProfile({
  subject: { kind: "agent", agentId: "coder" },
  cwd: "/Users/example/Code/lifeos", network: "deny",
  lifeosHome: "/Users/example/.lifeos", osHome: "/Users/example",
  agentId: "coder",
});
const lines = p.split("\n").filter((l) => l.includes("deny file-read"));
console.log("deny file-read count:", lines.length);
console.log(lines.slice(0, 3).join("\n"));
console.log("--- writes ---");
console.log(p.split("\n").filter((l) => l.includes("file-write*")).slice(0, 3).join("\n"));
