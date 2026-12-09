// lifeos_merge 的权限与门禁（Task 0073）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { effectiveToolsOf, policyOf } from "../src/tool-policy.ts";
import { createAgentTools } from "../src/agent-tools.ts";

test("M1 lifeos_merge 是 admin 档：普通 Agent 不在 active set，管理员在，授予后也有", () => {
  assert.equal(policyOf("lifeos_merge")?.access, "admin", "必须是 admin 档（对「合并只由用户触发」的受控例外）");
  assert.ok(!effectiveToolsOf({ id: "reviewer" }).includes("lifeos_merge"), "普通 Agent 默认没有");
  assert.ok(effectiveToolsOf({ id: "lifeosagent" }).includes("lifeos_merge"), "管理员有");
  assert.ok(effectiveToolsOf({ id: "reviewer", tools: { granted: ["lifeos_merge"] } }).includes("lifeos_merge"),
    "被授予之后 reviewer 应当有（用户 2026-12-09：要让 life agent 给 reviewer 开）");
});

test("M2 工具已注册且描述说清「只做 git、不构建不重启、冲突不自动解」", () => {
  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "lifeos" })
    .find((candidate) => candidate.name === "lifeos_merge");
  assert.ok(tool !== undefined, "lifeos_merge 必须注册（能不能用由 active set 决定）");
  assert.match(tool.description, /build or restart/i, "必须写明不构建不重启");
  assert.match(tool.description, /never auto-resolves/i, "必须写明冲突不自动解");
  assert.match(tool.description, /dirty/i, "必须写明主区不干净会拒绝");
});
