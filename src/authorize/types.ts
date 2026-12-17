// 授权判定（D2）：`canSee(principal, action, resource)` —— 唯一入口（借 Outline 的 Ability 结构）。
//
// 结构（为什么按资源拆文件，而不是一个大 switch）：
// - 每个资源一份 policy，回答"这类资源该怎么判"；改动一个资源不会波及其他三个；
// - `index.ts` 只做分发，不含规则 —— 分发里写规则是下一次"两处判据漂移"的起点。
//
// 两种"主人"：
// - `anonymous-local`（回环 + 未开登录）= 本机主人，全权；
// - `user` 且 `kind === "owner"`（登录后的主人）同样全权。
// 访客（`guest`）与外部用户（`user.kind === "external"`）只能靠 grants + 自己的归属。
import type { Principal } from "../identity.ts";
import type { Role } from "../grants.ts";

export type Action = "read" | "write" | "run" | "manage";

export type Resource =
  | { type: "agent"; agentId: string }
  | { type: "session"; sessionId: string; agentId?: string; ownerPrincipal?: string }
  | { type: "project"; projectId: string; agentId?: string }
  | { type: "tool"; name: string }
  | { type: "room"; roomId: string }
  /**
   * 路径/文件（0063）：唯一判据是 `authorize/path.ts` 的 `pathPolicy`（工具读、工具写、`/api/fs`
   * 三个调用点也直接调它——`canSee` 这条分发只是让它同样能被"资源式"判定）。
   */
  | { type: "path"; path: string; roots?: readonly string[] };

/** 主体在 grants 表里的坐标：访客与普通用户都写 `user` + 用户 id。 */
export function principalKey(principal: Principal): { principalType: "user"; principalId: string } | undefined {
  if (principal.kind === "user" || principal.kind === "guest") {
    return { principalType: "user", principalId: principal.userId };
  }
  return undefined;
}

/** 会话/资源归属用的主体串（写进 `guest_sessions.owner_principal`）。 */
export function principalLabel(principal: Principal): string | undefined {
  if (principal.kind === "user" || principal.kind === "guest") return `user:${principal.userId}`;
  if (principal.kind === "anonymous-local") return "owner:local";
  return undefined;
}

export const isOwnerPrincipal = (principal: Principal): boolean =>
  principal.kind === "anonymous-local" || (principal.kind === "user" && principal.isOwner === true);

/** 角色强弱（与 `src/grants.ts` 同一张表；这里只做"至少需要"的比较）。 */
export const ROLE_RANK: Record<Role, number> = { viewer: 1, runner: 2, editor: 3, owner: 4 };
export const atLeast = (role: Role, required: Role): boolean => ROLE_RANK[role] >= ROLE_RANK[required];

export type Decision = { allowed: true; role?: Role } | { allowed: false; reason: string };

export const allow = (role?: Role): Decision => ({ allowed: true, ...(role !== undefined ? { role } : {}) });
export const deny = (reason: string): Decision => ({ allowed: false, reason });
