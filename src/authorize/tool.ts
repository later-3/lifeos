// tool 的 policy：这个主体能不能用这个工具。
//
// 工具按**角色**下发（`30-demo1-scope.md` §8.3），不按"临时全开"（那正是 #96 要收回的）：
// - viewer  → read / grep / find / ls
// - runner  → viewer + bash（允许跑起来，但不给改文件）
// - editor  → viewer + write / edit
// - owner   → 全部（主人）
// 另有显式 `grant(tool, <name>)` 时以它为准（将来按码精细开某个工具用）。
import type { Principal } from "../identity.ts";
import { grantsOf, type Role } from "../grants.ts";
import { allow, deny, isOwnerPrincipal, principalKey, type Decision } from "./types.ts";

export const TOOL_SETS: Record<Role, readonly string[]> = {
  viewer: ["read", "grep", "find", "ls"],
  runner: ["read", "grep", "find", "ls", "bash"],
  editor: ["read", "grep", "find", "ls", "write", "edit"],
  owner: ["read", "grep", "find", "ls", "write", "edit", "bash", "powershell"],
};

/** 某个角色能用哪些工具（会话创建时把它交给 `createSession` 的会话级白名单）。 */
export const toolNamesForRole = (role: Role): readonly string[] => TOOL_SETS[role];

export function toolPolicy(principal: Principal, role: Role | undefined, toolName: string): Decision {
  if (isOwnerPrincipal(principal) || role === "owner") {
    return TOOL_SETS.owner.includes(toolName) ? allow("owner") : deny(`owner 也不允许 ${toolName}`);
  }
  const key = principalKey(principal);
  if (key !== undefined) {
    const explicit = grantsOf(key.principalType, key.principalId).find(
      (item) => item.resourceType === "tool" && item.resourceId === toolName,
    );
    if (explicit !== undefined) return allow(explicit.role);
  }
  const effective: Role = role ?? "viewer";
  return TOOL_SETS[effective].includes(toolName) ? allow(effective) : deny(`角色 ${effective} 不允许 ${toolName}`);
}
