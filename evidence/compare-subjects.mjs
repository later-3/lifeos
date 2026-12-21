// 0088 判定：同一"会话属主"、两种主体下的写白名单对比（P1-b 之后）
import { buildSandboxProfile } from "../src/sandbox/profile.ts";

const home = "/Users/xulater/.lifeos";
const show = (label, subject, agentId) => {
  const p = buildSandboxProfile({ subject, cwd: "/Users/xulater/Code/lifeos", network: "deny", lifeosHome: home, osHome: "/Users/xulater", agentId });
  const lines = p.split("\n").filter((l) => l.includes("allow file-write*") && !l.includes("/dev/"));
  console.log(`--- ${label} ---`);
  for (const line of lines) console.log("  " + line.trim());
  console.log(`  agents/architect 在写白名单里: ${lines.some((l) => l.includes("agents/architect"))}`);
};

show("owner 主体 + 会话属主 architect（用户直接发给 architect 的轮次）", { kind: "owner" }, "architect");
show("agent:architect 主体 + 会话属主 architect（别的 Agent 派活给 architect）", { kind: "agent", agentId: "architect" }, "architect");
show("agent:architect 主体 + 会话属主 coder（P1-b 要防的提权形状）", { kind: "agent", agentId: "architect" }, "coder");
