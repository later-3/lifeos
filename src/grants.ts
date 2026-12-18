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

/**
 * grant 的资源种类（0073 扩展）：
 * - `agent` / `project`：授权的"骨架"（`userRoleOf` 只数这两类——session/tool 是会话绑定、
 *   feature/task 是 project 行的**细化**，都不参与角色推导，否则会抬角色）；
 * - `session` / `tool`：会话级绑定（buildSessionScope / allowedToolsOf 读写，与授权骨架无关）；
 * - `feature` / `task`：project 行的**细化**（resourceId = agentId/projectId/featureId[.taskId]），
 *   让「scopes == grants」能精确成立（两处答案必分叉的双源教训）。
 */
export type ResourceType = "agent" | "session" | "project" | "tool" | "feature" | "task";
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
  value === "agent" || value === "session" || value === "project" || value === "tool"
    || value === "feature" || value === "task" ? value : undefined;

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

/**
 * 幂等回填：给"D2 之前注册的访客"补 grants。
 *
 * 背景：grants 只在注册时写 → 存量用户（演示实例里 u5 / demouser / tooltest 这类）grants = 0，
 * 在新逻辑下看不到任何 Agent。回填判据**只看"这个用户在这个资源上有没有一条 grant"**，
 * 有就跳过 —— 所以重复启动不会重复插入，也不会覆盖主人后来手工改过的角色。
 *
 * 角色取邀请码的 `role`（缺省 viewer，最保守）；邀请码已被删掉的用户跳过（无从判断，不猜）。
 */
export function backfillGuestGrants(now: Date = new Date()): { users: number; inserted: number; skipped: number } {
  const db = openGuestDb();
  const rows = db.prepare("SELECT id, invite_id FROM guest_users").all();
  let users = 0;
  let inserted = 0;
  let skipped = 0;

  for (const row of rows) {
    const userId = text(row, "id");
    const inviteId = text(row, "invite_id");
    if (userId === undefined || inviteId === undefined) continue;

    const inviteRow = db.prepare("SELECT * FROM guest_invites WHERE id = ?").get(inviteId);
    if (inviteRow === undefined) { skipped += 1; continue; }
    const roleText = text(inviteRow, "role");
    const role: Role = roleText === "editor" || roleText === "runner" || roleText === "owner" ? roleText : "viewer";
    const allowedRaw = text(inviteRow, "allowed_json");
    let allowed: Array<{ agentId?: unknown; projectId?: unknown }> = [];
    try {
      const parsed: unknown = allowedRaw === undefined ? [] : JSON.parse(allowedRaw);
      if (Array.isArray(parsed)) allowed = parsed as Array<{ agentId?: unknown; projectId?: unknown }>;
    } catch {
      skipped += 1;
      continue;   // 坏数据不猜
    }

    let touched = false;
    for (const scope of allowed) {
      if (typeof scope?.agentId !== "string" || scope.agentId === "") continue;
      const wanted: Array<{ type: ResourceType; id: string }> = [{ type: "agent", id: scope.agentId }];
      if (typeof scope.projectId === "string" && scope.projectId !== "") {
        wanted.push({ type: "project", id: `${scope.agentId}/${scope.projectId}` });
      }
      for (const item of wanted) {
        const exists = grantsOf("user", userId, now).some(
          (grant) => grant.resourceType === item.type && grant.resourceId === item.id,
        );
        if (exists) continue;
        createGrant({
          resourceType: item.type, resourceId: item.id,
          principalType: "user", principalId: userId, role,
        });
        inserted += 1;
        touched = true;
      }
    }
    if (touched) users += 1;
  }
  return { users, inserted, skipped };
}
