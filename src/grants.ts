// 授权地基（D2）：grants —— "谁对哪个资源有什么角色"。
//
// 设计取舍（`32-demo1-plan-and-dispatch.md` §3、`30-demo1-scope.md` §8.3）：
// - **一条 grant = 一个 (资源, 主体, 角色)**；角色只有四档：owner / editor / runner / viewer；
// - 邀请码注册时就落一条 `grant(agent, user, role)`（role 来自邀请码，缺省 viewer），
//   所以"访客能看到哪个 Agent"完全由授权决定，而不是由 `guest_invites.allowed` 临时算；
// - **会话不靠 agent 级 grant 放行**：会话的读权限看它自己的 `owner_principal`
//   （否则同码的 A 就能读 B 的会话 —— 那正是验收里"拿别人 sessionId → 404"要防的）。
//
// 本文件只做"存取"，判定在 `src/authorize/`。
import { randomUUID } from "node:crypto";
import { nowIso, openGuestDb, text } from "./guest/db.ts";

export type ResourceType = "agent" | "session" | "project" | "tool";
export type PrincipalType = "user" | "agent" | "anyone";
export type Role = "owner" | "editor" | "runner" | "viewer";

/** 角色强弱：越大越强。`canSee` 用它做"至少需要什么角色"的比较。 */
export const ROLE_RANK: Record<Role, number> = { viewer: 1, runner: 2, editor: 3, owner: 4 };

export const roleAtLeast = (role: Role, required: Role): boolean => ROLE_RANK[role] >= ROLE_RANK[required];

export type Grant = {
  id: string;
  resourceType: ResourceType;
  resourceId: string;
  principalType: PrincipalType;
  principalId: string;
  role: Role;
  expiresAt?: string;
  createdAt: string;
};

const asResourceType = (value: string | undefined): ResourceType | undefined =>
  value === "agent" || value === "session" || value === "project" || value === "tool" ? value : undefined;

const asPrincipalType = (value: string | undefined): PrincipalType | undefined =>
  value === "user" || value === "agent" || value === "anyone" ? value : undefined;

const asRole = (value: string | undefined): Role | undefined =>
  value === "owner" || value === "editor" || value === "runner" || value === "viewer" ? value : undefined;

function toGrant(row: Record<string, unknown>): Grant | undefined {
  const id = text(row, "id");
  const resourceType = asResourceType(text(row, "resource_type"));
  const resourceId = text(row, "resource_id");
  const principalType = asPrincipalType(text(row, "principal_type"));
  const principalId = text(row, "principal_id");
  const role = asRole(text(row, "role"));
  const createdAt = text(row, "created_at");
  if (id === undefined || resourceType === undefined || resourceId === undefined) return undefined;
  if (principalType === undefined || principalId === undefined || role === undefined || createdAt === undefined) return undefined;
  const expiresAt = text(row, "expires_at");
  return {
    id, resourceType, resourceId, principalType, principalId, role,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    createdAt,
  };
}

/** 生效中的 grant 才算数：`expires_at` 为空的永不过期。 */
const isLive = (grant: Grant, now: Date): boolean =>
  grant.expiresAt === undefined || Date.parse(grant.expiresAt) > now.getTime();

export function createGrant(input: {
  resourceType: ResourceType;
  resourceId: string;
  principalType: PrincipalType;
  principalId: string;
  role: Role;
  expiresAt?: string;
}): Grant {
  const grant: Grant = {
    id: `gr-${randomUUID()}`,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    principalType: input.principalType,
    principalId: input.principalId,
    role: input.role,
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    createdAt: nowIso(),
  };
  openGuestDb().prepare(
    `INSERT INTO grants(id, resource_type, resource_id, principal_type, principal_id, role, expires_at, created_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    grant.id, grant.resourceType, grant.resourceId, grant.principalType, grant.principalId,
    grant.role, grant.expiresAt ?? null, grant.createdAt,
  );
  return grant;
}

/** 某个主体的全部 grant（已过滤过期）。列表接口的过滤都从这里出发。 */
export function grantsOf(principalType: PrincipalType, principalId: string, now: Date = new Date()): Grant[] {
  return openGuestDb()
    .prepare("SELECT * FROM grants WHERE principal_type = ? AND principal_id = ? ORDER BY created_at")
    .all(principalType, principalId)
    .flatMap((row) => {
      const grant = toGrant(row);
      return grant === undefined || !isLive(grant, now) ? [] : [grant];
    });
}

/** 某个资源上的全部 grant（管理界面/排障用；已过滤过期）。 */
export function grantsOn(resourceType: ResourceType, resourceId: string, now: Date = new Date()): Grant[] {
  return openGuestDb()
    .prepare("SELECT * FROM grants WHERE resource_type = ? AND resource_id = ? ORDER BY created_at")
    .all(resourceType, resourceId)
    .flatMap((row) => {
      const grant = toGrant(row);
      return grant === undefined || !isLive(grant, now) ? [] : [grant];
    });
}

/** 撤销一条（删除；归档历史不在 D2 范围）。 */
export function deleteGrant(id: string): boolean {
  return Number(openGuestDb().prepare("DELETE FROM grants WHERE id = ?").run(id).changes) > 0;
}
