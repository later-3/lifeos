// `canSee()` —— 授权判定的**唯一入口**（借 Outline 的 Ability：多个 policy 汇成一次判定）。
//
// 只做分发，不含规则：规则在各资源的 policy 文件里（agent / session / project / tool 各一份）。
import type { Principal } from "../identity.ts";
import { grantsOf } from "../grants.ts";
import { agentPolicy } from "./agent.ts";
import { projectPolicy } from "./project.ts";
import { sessionPolicy } from "./session.ts";
import { toolPolicy } from "./tool.ts";
import { canSeeRoom } from "./room.ts";
import { pathPolicyFor } from "./path.ts";
import { readRoom } from "../rooms/store.ts";
import { isOwnerPrincipal, principalKey } from "./types.ts";
import type { Action, Decision, Resource } from "./types.ts";

export type { Action, Decision, Resource } from "./types.ts";
export { TOOL_SETS, toolNamesForRole, toolPolicy } from "./tool.ts";
export { isOwnerPrincipal, principalKey, principalLabel } from "./types.ts";
export { PATH_RULES, pathPolicy, pathPolicyFor, pathSubjectOf, type PathAccess, type PathRule, type PathSubject } from "./path.ts";

export function canSee(principal: Principal, action: Action, resource: Resource): Decision {
  // 匿名（远程无 cookie）一律拒；本机主人由各 policy 的 isOwnerPrincipal 放行。
  if (principal.kind === "anonymous") return { allowed: false, reason: "anonymous" };
  switch (resource.type) {
    case "agent": return agentPolicy(principal, action, resource.agentId);
    case "session": return sessionPolicy(principal, action, resource);
    case "project": return projectPolicy(principal, action, resource);
    case "tool": return toolPolicy(principal, undefined, resource.name);
    case "path": return pathPolicyFor(principal, action, resource);
    case "room": {
      // 房间可见性（R2-1）：分发到唯一判据 canSeeRoom，不在分发里另写规则（文件头注）。
      const room = readRoom(resource.roomId);
      if (room === undefined) return { allowed: false, reason: "not_found" };
      return canSeeRoom(room, principal) ? { allowed: true } : { allowed: false, reason: "not_member" };
    }
  }
}

/** 便捷：只看"能不能"。 */
export const allows = (principal: Principal, action: Action, resource: Resource): boolean =>
  canSee(principal, action, resource).allowed;

/**
 * `/api/me` 的 capabilities（前端 P2a 已按它渲染）。
 *
 * 规则（架构师 2026-12-10 给的口径）：
 * - `anonymous-local` / 登录的 owner → `canAdmin: true, canWrite: true`；
 * - `guest` → 按它的 grants **最高角色**算：viewer / runner → 都 false；editor → `canWrite: true`；
 *   `canAdmin` 恒 false；
 * - 外部登录用户（`user` 但 `kind !== "owner"`）→ 与 guest 同口径（看 grants），`canAdmin` 恒 false。
 *
 * 为什么取"最高角色"而不是"某个具体资源上的角色"：capabilities 是**整个界面**的开关（顶部菜单/写按钮），
 * 不是一个资源上的判定；具体资源仍由 `canSee()` 逐次判。若按"第一个 grant"取，多码用户的结果会因为顺序而变。
 */
export function capabilitiesOf(principal: Principal): { canAdmin: boolean; canWrite: boolean } {
  if (isOwnerPrincipal(principal)) return { canAdmin: true, canWrite: true };
  if (principal.kind === "anonymous") return { canAdmin: false, canWrite: false };
  const key = principalKey(principal);
  if (key === undefined) return { canAdmin: false, canWrite: false };
  const grants = grantsOf(key.principalType, key.principalId);
  const canWrite = grants.some((grant) => grant.role === "editor" || grant.role === "owner");
  return { canAdmin: false, canWrite };
}
