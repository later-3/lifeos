// agent 的 policy：能看/能用哪个 Agent。
//
// 规则（`30-demo1-scope.md` §8.1 B 类）：主人全权；其他人**只**按 grants 放行，
// 且 `read` 需要 viewer 起，`write`/`manage`（改配置、删 Agent）需要 owner 档 —— 访客永远拿不到 manage。
import { grantsOf, roleAtLeast } from "../grants.ts";
import { allow, deny, isOwnerPrincipal, principalKey, type Action, type Decision } from "./types.ts";
import type { Principal } from "../identity.ts";

export function agentPolicy(principal: Principal, action: Action, agentId: string): Decision {
  if (isOwnerPrincipal(principal)) return allow("owner");
  if (principal.kind === "anonymous") return deny("anonymous");
  const key = principalKey(principal);
  if (key === undefined) return deny("no principal");
  const grant = grantsOf(key.principalType, key.principalId).find(
    (item) => item.resourceType === "agent" && item.resourceId === agentId,
  );
  if (grant === undefined) return deny("no grant on agent");
  if (action === "manage") return deny("manage 只属于主人");
  if ((action === "write" || action === "run") && !roleAtLeast(grant.role, "editor")) {
    return deny(`角色 ${grant.role} 不允许 ${action}`);
  }
  return allow(grant.role);
}
