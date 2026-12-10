// `canSee()` —— 授权判定的**唯一入口**（借 Outline 的 Ability：多个 policy 汇成一次判定）。
//
// 只做分发，不含规则：规则在各资源的 policy 文件里（agent / session / project / tool 各一份）。
import type { Principal } from "../identity.ts";
import { agentPolicy } from "./agent.ts";
import { projectPolicy } from "./project.ts";
import { sessionPolicy } from "./session.ts";
import { toolPolicy } from "./tool.ts";
import type { Action, Decision, Resource } from "./types.ts";

export type { Action, Decision, Resource } from "./types.ts";
export { TOOL_SETS, toolNamesForRole, toolPolicy } from "./tool.ts";
export { isOwnerPrincipal, principalKey, principalLabel } from "./types.ts";

export function canSee(principal: Principal, action: Action, resource: Resource): Decision {
  // 匿名（远程无 cookie）一律拒；本机主人由各 policy 的 isOwnerPrincipal 放行。
  if (principal.kind === "anonymous") return { allowed: false, reason: "anonymous" };
  switch (resource.type) {
    case "agent": return agentPolicy(principal, action, resource.agentId);
    case "session": return sessionPolicy(principal, action, resource);
    case "project": return projectPolicy(principal, action, resource);
    case "tool": return toolPolicy(principal, undefined, resource.name);
  }
}

/** 便捷：只看"能不能"。 */
export const allows = (principal: Principal, action: Action, resource: Resource): boolean =>
  canSee(principal, action, resource).allowed;
