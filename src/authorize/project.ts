// project 的 policy：能看哪个项目。
//
// 项目归属挂在 Agent 上（Agent × project）。所以"能看项目" = 主人，或对**该项目所属 Agent**
// 有 grant，或有一条显式的 project grant。
import type { Principal } from "../identity.ts";
import { grantsOf, roleAtLeast } from "../grants.ts";
import { allow, deny, isOwnerPrincipal, principalKey, type Action, type Decision } from "./types.ts";

export function projectPolicy(
  principal: Principal,
  action: Action,
  project: { projectId: string; agentId?: string },
): Decision {
  if (isOwnerPrincipal(principal)) return allow("owner");
  if (principal.kind === "anonymous") return deny("anonymous");
  const key = principalKey(principal);
  if (key === undefined) return deny("no principal");
  const grants = grantsOf(key.principalType, key.principalId);
  const direct = grants.find((item) => item.resourceType === "project" && item.resourceId === project.projectId);
  const viaAgent = project.agentId === undefined
    ? undefined
    : grants.find((item) => item.resourceType === "agent" && item.resourceId === project.agentId);
  const role = direct?.role ?? viaAgent?.role;
  if (role === undefined) return deny("no grant on project");
  if (action === "manage") return deny("manage 只属于主人");
  if ((action === "write" || action === "run") && !roleAtLeast(role, "editor")) return deny(`角色 ${role} 不允许 ${action}`);
  return allow(role);
}
