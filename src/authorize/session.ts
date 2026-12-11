// session 的 policy：谁能读/写某个会话。
//
// **关键判据：看会话自己的 `owner_principal`，不看 agent 级 grant。**
// 同一条邀请码下的 A 和 B 对同一个 agent 都有 grant；若按 agent 放行，
// A 拿到 B 的 sessionId 就能读 —— 那正是验收里要防的（应 404）。
import type { Principal } from "../identity.ts";
import { allow, deny, isOwnerPrincipal, principalLabel, principalKey, type Action, type Decision } from "./types.ts";
import { grantsOf, roleAtLeast } from "../grants.ts";

export function sessionPolicy(
  principal: Principal,
  action: Action,
  session: { sessionId: string; agentId?: string; ownerPrincipal?: string },
): Decision {
  if (isOwnerPrincipal(principal)) return allow("owner");
  if (principal.kind === "anonymous") return deny("anonymous");
  const mine = principalLabel(principal);
  const owner = session.ownerPrincipal;
  if (owner !== undefined && mine !== undefined && owner === mine) {
    // 自己的会话：读永远是 viewer 起；写（改稿/发消息）要 editor。
    return allow(action === "read" ? "viewer" : "editor");
  }
  const key = principalKey(principal);
  if (key !== undefined) {
    // 显式的 session 级 grant 可以放行别人给的会话（将来"分享"用它）。
    const own = grantsOf(key.principalType, key.principalId).find(
      (item) => item.resourceType === "session" && item.resourceId === session.sessionId,
    );
    if (own !== undefined) {
      if (action === "read") return allow(own.role);
      if (roleAtLeast(own.role, "editor")) return allow(own.role);
      return deny(`角色 ${own.role} 不允许 ${action}`);
    }
  }
  // 有 agent 级 grant 也**不**放行别人的会话（那会破坏 A/B 隔离）。
  return deny("不是你的会话");
}
