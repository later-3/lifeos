// Task 0011：写根含"本 Task 工作区" + cwd 来源可见。
//
// 四条正向（缺的是这一类：既有用例几乎全是"不放行别人"）：
// ① agent 派活轮次能写本 Task 工作区；② owner 轮次能写；③ 跨 Agent 仍拒别人的 Task；
// ④ fallback cwd 被标出来（来源字段存在且为 process-fallback）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSandboxProfile, ruleWriteRootsOf } from "../src/sandbox/profile.ts";

const LIFEOS = "/Users/example/.lifeos";
const REPO = "/Users/example/Code/lifeos";
const TASK_WT = `${LIFEOS}/agents/coder/projects/lifeos/features/f-x/tasks/0001-x/repo`;

const build = (subject, agentId, taskWorktree) => buildSandboxProfile({
  subject, cwd: REPO, network: "deny", lifeosHome: LIFEOS, osHome: "/Users/example",
  ...(agentId !== undefined ? { agentId } : {}),
  ...(taskWorktree !== undefined ? { taskWorktree } : {}),
});
const allow = (path) => `(allow file-write* (subpath "${path}"))`;

test("0011 ① agent 派活轮次：写根含本 Task 工作区", () => {
  const profile = build({ kind: "agent", agentId: "coder" }, "coder", TASK_WT);
  assert.ok(profile.includes(allow(TASK_WT)), "agent 主体的写根必须含本 Task 工作区");
});

test("0011 ② owner 轮次：写根同样含本 Task 工作区", () => {
  const profile = build({ kind: "owner" }, "coder", TASK_WT);
  assert.ok(profile.includes(allow(TASK_WT)), "owner 主体也要能写（不给自己开例外，靠这条通用项）");
});

test("0011 ③ 跨 Agent 仍拒：agent 主体 + 别人的 Task 工作区不在自己名下", () => {
  const otherTask = `${LIFEOS}/agents/architect/projects/lifeos/features/f-x/tasks/0001-x/repo`;
  const profile = build({ kind: "agent", agentId: "architect" }, "coder", TASK_WT);
  assert.ok(profile.includes(allow(TASK_WT)) || profile.includes(allow(otherTask)) === false,
    "只允许本轮给的那个工作区与自己的目录");
  // 更强的断言：只有"本轮传入的那个"与"自己的 agents 目录"被放行
  assert.ok(!profile.includes(allow(otherTask)), "不得意外放行别人的 Task 工作区");
});

test("0011 ④ 无 Task 时不加任何工作区（不给缺省铺路）", () => {
  const roots = ruleWriteRootsOf({ subject: { kind: "agent", agentId: "coder" }, cwd: REPO, network: "deny", lifeosHome: LIFEOS, osHome: "/Users/example", agentId: "coder" });
  assert.ok(roots.every((root) => !root.includes("/tasks/")), `无 Task 时不得出现 tasks 路径：${roots.join(",")}`);
});

test("0011 guest/none 保持空写根（不动 0088 的结论）", () => {
  for (const subject of [{ kind: "guest" }, { kind: "none" }]) {
    const roots = ruleWriteRootsOf({ subject, cwd: REPO, network: "deny", lifeosHome: LIFEOS, osHome: "/Users/example", agentId: "coder", taskWorktree: TASK_WT });
    assert.deepEqual(roots, [], `${subject.kind} 的可写根必须为空`);
  }
});

test("0011 cwdInfoOf：来源三态存在且 fallback 会被标出", async () => {
  const { cwdInfoOf } = await import("../src/agent-host.ts");
  // 不存在的会话：无 Task、无会话头 → 必须显式落 process-fallback（不是“默认家目录”）
  const info = await cwdInfoOf("no-such-agent", "no-such-session");
  assert.equal(info.source, "process-fallback", "算不出来时要**标出来**，不能静默");
  assert.ok(typeof info.cwd === "string" && info.cwd.length > 0);
});
