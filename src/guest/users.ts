// 访客用户（契约 §2）：注册（与邀请码名额同一事务）、登录匹配、状态、邮箱。
//
// 事实：
// - 唯一性是**码内**的：`(invite_id, username_norm)` 与 `(invite_id, email_norm)`（契约 §6 的 UNIQUE）；
//   不同邀请码下可以有同名用户 —— 它们是两个主人各自的开户，不互相影响；
// - 归一化 = `trim()` → NFC → 小写；显示用原值（用户输入的写法），匹配用归一化值；
// - `status`：`active | pending | disabled`。**禁用即时生效**不靠删 token，而靠每次鉴权都重读用户状态
//   （`tokens.verifyToken`）——所以禁用与恢复都立刻生效，且可逆；
// - 注册必须在**同一事务**里做三件事：复查邀请码可用 → 查重 → 建用户 + `uses++`。
//   分开做就会出现"两个注册同时通过复查、把只允许 1 人的码用成 2 人"。
import { randomUUID } from "node:crypto";
import { guestError, type GuestError } from "./errors.ts";
import { nowIso, openGuestDb, text, tx } from "./db.ts";
import { consumeInviteUse, inviteFromRow, inviteProblem, readInviteByCode, type Invite } from "./invites.ts";
import { createGrant, grantsOf } from "../grants.ts";
import { ROLE_RANK, type Role } from "../grants.ts";
import { assertRoomNameAvailable, isMember, readRoom, upsertMember } from "../rooms/store.ts";

export type GuestUserStatus = "active" | "pending" | "disabled";

export type GuestUser = {
  id: string;
  inviteId: string;
  username: string;
  email: string;
  status: GuestUserStatus;
  createdAt: string;
  lastSeenAt?: string;
  disabledAt?: string;
};

const MAX_USERNAME = 32;
const MAX_EMAIL = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** 匹配用的用户名（唯一索引建在这一列上）。 */
export const normalizeUsername = (value: string): string => value.trim().normalize("NFC").toLowerCase();
/** 匹配用的邮箱（唯一索引建在这一列上）。 */
export const normalizeEmail = (value: string): string => value.trim().normalize("NFC").toLowerCase();

/** 用户名规则：1..32、无控制字符。允许中文（不做 ASCII 限制——产品面向中文用户）。 */
export function usernameProblem(value: string): string | undefined {
  const name = value.trim();
  if (name === "") return "用户名不能为空";
  if (name.length > MAX_USERNAME) return `用户名最多 ${MAX_USERNAME} 个字符`;
  if (CONTROL_RE.test(name)) return "用户名不能包含控制字符";
  return undefined;
}

/** 邮箱规则（契约 §2：**只做格式校验**，不发验证邮件）。 */
export function emailProblem(value: string): string | undefined {
  const email = value.trim();
  if (email === "") return "邮箱不能为空";
  if (email.length > MAX_EMAIL) return `邮箱最多 ${MAX_EMAIL} 个字符`;
  if (!EMAIL_RE.test(email)) return "邮箱格式不正确";
  return undefined;
}

function statusOf(value: string | undefined): GuestUserStatus {
  return value === "pending" || value === "disabled" ? value : "active";
}

function toUser(row: Record<string, unknown>): GuestUser | undefined {
  const id = text(row, "id");
  const inviteId = text(row, "invite_id");
  const username = text(row, "username");
  const email = text(row, "email");
  const createdAt = text(row, "created_at");
  if (id === undefined || inviteId === undefined || username === undefined || email === undefined || createdAt === undefined) return undefined;
  const lastSeenAt = text(row, "last_seen_at");
  const disabledAt = text(row, "disabled_at");
  return {
    id,
    inviteId,
    username,
    email,
    status: statusOf(text(row, "status")),
    createdAt,
    ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
    ...(disabledAt !== undefined ? { disabledAt } : {}),
  };
}

export function readUser(id: string): GuestUser | undefined {
  const row = openGuestDb().prepare("SELECT * FROM guest_users WHERE id = ?").get(id);
  return row === undefined ? undefined : toUser(row);
}

export function findUserByUsername(inviteId: string, username: string): GuestUser | undefined {
  const row = openGuestDb()
    .prepare("SELECT * FROM guest_users WHERE invite_id = ? AND username_norm = ?")
    .get(inviteId, normalizeUsername(username));
  return row === undefined ? undefined : toUser(row);
}

export function findUserByEmail(inviteId: string, email: string): GuestUser | undefined {
  const row = openGuestDb()
    .prepare("SELECT * FROM guest_users WHERE invite_id = ? AND email_norm = ?")
    .get(inviteId, normalizeEmail(email));
  return row === undefined ? undefined : toUser(row);
}

/** 换设备登录：用户名与邮箱**都必须**与系统当前记录一致（契约 §2）。 */
export function findUserByLogin(inviteId: string, username: string, email: string): GuestUser | undefined {
  const row = openGuestDb()
    .prepare("SELECT * FROM guest_users WHERE invite_id = ? AND username_norm = ? AND email_norm = ?")
    .get(inviteId, normalizeUsername(username), normalizeEmail(email));
  return row === undefined ? undefined : toUser(row);
}

export function listUsersOfInvite(inviteId: string): GuestUser[] {
  const rows = openGuestDb()
    .prepare("SELECT * FROM guest_users WHERE invite_id = ? ORDER BY created_at")
    .all(inviteId);
  return rows.flatMap((row) => {
    const user = toUser(row);
    return user === undefined ? [] : [user];
  });
}

/**
 * 主人段的全量用户列表（`GET /api/guest/users`）：最新的在前。
 *
 * `inviteId` 缺省 = 全部；给了就只该码下的。**与 `listUsersOfInvite()` 分开不是重复实现**：
 * 那个是“码详情页”的顺序（旧的在前、且需要 `hasLoginCode`），这里是“全站用户列表”的顺序（新的在前）。
 * 两者共用 `toUser()` 同一份行映射，字段口径不会漂。
 */
export function listGuestUsers(inviteId?: string): GuestUser[] {
  const rows = inviteId === undefined
    ? openGuestDb().prepare("SELECT * FROM guest_users ORDER BY created_at DESC").all()
    : openGuestDb().prepare("SELECT * FROM guest_users WHERE invite_id = ? ORDER BY created_at DESC").all(inviteId);
  return rows.flatMap((row) => {
    const user = toUser(row);
    return user === undefined ? [] : [user];
  });
}

export type RegisterInput = {
  username: string;
  email: string;
  /**
   * 主人**亲手**建的用户（`POST /api/guest/users`，0071）：主人的动作本身就是批准 →
   * `status = "active"`，`requireApproval` 的码也一样。
   * **只影响 status 这一个字段**：重读码 / 查重 / 占名额 / 入房 / 落 grants 全部照旧。
   */
  ownerCreated?: boolean;
};

/** 房间内撞名的统一文案（两条路径共用一份：同码重名 UNIQUE 路径 + 跨码同名房间不变量路径，api 2.7）。 */
const ROOM_NAME_TAKEN = "这个房间已有同名用户，请换一个名字或用主人给的登录码登录";

export type JoinResult = {
  rooms: Array<{ id: string; title: string }>;
  agents: Array<{ agentId: string; projectId: string }>;
  /** 该码的 rooms + agents 我本来就有（前端据此不弹"已加入"提示）。 */
  alreadyMember: boolean;
};

/**
 * 已登录访客凭码**补加入**（R3 · Task 0057，设计 0010/07 Q2：显式动作，不静默扩权）。
 *
 * 与 `registerGuestUser` 的复用关系（**同一套判据，不另起一套**）：
 * - 同名闸：每间**我还没加入**的房都过同一个 `assertRoomNameAvailable`（全部通过才写）；
 * - 授权：与注册同一个写法（agent 级 + project 级 grant，角色 = invite.role）。
 *
 * 与注册的差别（有意）：
 * - **不 INSERT 用户、不改写 `invite_id`**（他仍是原码的用户；补加只扩大可用范围）；
 * - **不 `consumeInviteUse`**（不是新入场，不占名额）；
 * - 已有 grant 且角色不同 → **不动**（只补缺，不提权不降权）。
 *
 * 失败即"一行未写"：所有校验在事务之前完成；事务内只有 upsertMember / createGrant（都幂等）。
 * 无效/撤销/过期/用尽的码统一 404「找不到这个邀请码」——与其它 guest 端点反探测口径一致，不区分原因。
 */
/**
 * 用户的角色 = 该用户 grants（**只数 agent / project 行**）里**最弱**的那个。
 *
 * 为什么不存 `guest_users.role` 列（reviewer B0）：加列则空值不得回退实时 `inviteRoleOf`（双源），
 * 必须同事务同步——比推导更复杂。为什么只数 agent/project：session/tool 是**会话绑定**、
 * feature/task 是 project 行的**细化**，都不该参与角色推导（否则"开了个 task 细化"会抬角色）。
 * 无 grants → `viewer`（fail-closed）。
 */
export function userRoleOf(userId: string): Role {
  let weakest: Role | undefined;
  for (const grant of grantsOf("user", userId)) {
    if (grant.resourceType !== "agent" && grant.resourceType !== "project") continue;
    if (weakest === undefined || ROLE_RANK[grant.role] < ROLE_RANK[weakest]) weakest = grant.role;
  }
  return weakest ?? "viewer";
}

export async function joinByCode(user: GuestUser, code: string): Promise<JoinResult | GuestError> {
  const invite = readInviteByCode(code.trim());
  if (invite === undefined || inviteProblem(invite) !== undefined) {
    return guestError("invite_not_found", "找不到这个邀请码", 404);
  }
  const pendingRooms = invite.rooms.filter((room) => !isMember(room.roomId, "user", user.id));
  for (const room of pendingRooms) {
    const admit = await assertRoomNameAvailable(room.roomId, { name: user.username, why: "补加入用户" });
    if (!admit.ok) {
      const title = readRoom(room.roomId)?.title ?? room.roomId;
      return guestError("user_exists", `房间「${title}」已有同名用户，无法加入（其他房间也未被加入）`, 409);
    }
  }
  const existing = grantsOf("user", user.id);
  const hasGrant = (resourceType: "agent" | "project", resourceId: string): boolean =>
    existing.some((grant) => grant.resourceType === resourceType && grant.resourceId === resourceId);
  const pendingScopes = invite.allowed.filter((scope) =>
    !hasGrant("agent", scope.agentId)
    || (scope.projectId !== undefined && !hasGrant("project", `${scope.agentId}/${scope.projectId}`)));

  const db = openGuestDb();
  tx(db, () => {
    for (const room of pendingRooms) {
      upsertMember({ roomId: room.roomId, principalType: "user", principalId: user.id, role: "member" });
    }
    for (const scope of pendingScopes) {
      if (!hasGrant("agent", scope.agentId)) {
        createGrant({ resourceType: "agent", resourceId: scope.agentId, principalType: "user", principalId: user.id, role: invite.role });
      }
      if (scope.projectId !== undefined && !hasGrant("project", `${scope.agentId}/${scope.projectId}`)) {
        createGrant({ resourceType: "project", resourceId: `${scope.agentId}/${scope.projectId}`, principalType: "user", principalId: user.id, role: invite.role });
      }
    }
  });
  return {
    rooms: invite.rooms.map((room) => ({ id: room.roomId, title: readRoom(room.roomId)?.title ?? room.roomId })),
    agents: invite.allowed.map((scope) => ({ agentId: scope.agentId, projectId: scope.projectId })),
    alreadyMember: pendingRooms.length === 0 && pendingScopes.length === 0,
  };
}

/**
 * 注册。调用方传入**已按 code 查到**的邀请码；本函数在事务里复查它的可用性
 * （名额可能刚好被别人用掉、码可能刚被撤销/过期），因此调用点不必自己再判一次。
 *
 * 房间码（0033/0037）：同名禁入是房间不变量（createRoom/addRoomMember 同判据），注册是第三个
 * 写入口——在**开事务前**过唯一可入房闸 assertRoomNameAvailable（tx 只收同步回调；tx 对返回
 * 错误值是 COMMIT——检查放 INSERT 之后会留下半个用户）。拒绝时 guest_users / room_members /
 * grants / 名额四样全未动，失败干净。
 */
export async function registerGuestUser(
  invite: Invite,
  input: RegisterInput,
): Promise<{ user: GuestUser; invite: Invite } | GuestError> {
  const usernameIssue = usernameProblem(input.username);
  if (usernameIssue !== undefined) return guestError("invalid_request", usernameIssue, 400);
  const emailIssue = emailProblem(input.email);
  if (emailIssue !== undefined) return guestError("invalid_request", emailIssue, 400);

  /*
   * 房间容器（Task 0055，设计 0010/07 §3）：同名禁入是**每个房间**的不变量（createRoom/addRoomMember
   * 同判据），注册是第三个写入口。`rooms` 可 0..N → **逐个预检，全部通过才继续**；
   * 任一失败直接 409，此时 guest_users / room_members / grants / 名额四样全未动（"不放半只脚"）。
   *
   * 预检放在开事务之前：`tx` 只收同步回调，而 `assertRoomNameAvailable` 是 async；
   * 放到 INSERT 之后会留下半个用户（0033 的原始教训，这里扩展成 N 个房间）。
   * 已知边界（沿用单房路径）：预检不是并发安全；成员表没有 name 唯一索引，两个并发注册仍可能都过。
   */
  for (const room of invite.rooms) {
    const admit = await assertRoomNameAvailable(room.roomId, {
      name: input.username.trim(),
      why: "新注册用户",
    });
    if (!admit.ok) return guestError("user_exists", ROOM_NAME_TAKEN, 409);
  }

  const db = openGuestDb();
  try {
    return tx(db, () => {
      // 事务内重读邀请码：外界可能在"查码"与"建用户"之间撤销/轮换/用掉最后一个名额。
      const row = db.prepare("SELECT * FROM guest_invites WHERE id = ?").get(invite.id);
      const fresh = row === undefined ? undefined : inviteFromRow(row);
      if (fresh === undefined) return guestError("invite_invalid", "邀请码已失效", 401);
      const problem = inviteProblem(fresh);
      if (problem !== undefined) return inviteInvalid(problem);

      const taken = db.prepare("SELECT username_norm, email_norm FROM guest_users WHERE invite_id = ? AND (username_norm = ? OR email_norm = ?)")
        .get(fresh.id, normalizeUsername(input.username), normalizeEmail(input.email));
      if (taken !== undefined) {
        // 房间码（0033）撞名/撞邮箱：给可行动文案（同一房间内同名 → 指去登录/换名，不假装成功——
        // 访客没有密码，同名无法验证身份）。普通码维持原文案。
        const sameName = text(taken, "username_norm") === normalizeUsername(input.username);
        return guestError("user_exists", fresh.rooms.length > 0 ? ROOM_NAME_TAKEN : sameName ? "用户名已被使用" : "邮箱已被使用", 409);
      }

      const user: GuestUser = {
        id: `gu-${randomUUID()}`,
        inviteId: fresh.id,
        username: input.username.trim(),
        email: input.email.trim(),
        status: fresh.requireApproval && input.ownerCreated !== true ? "pending" : "active",
        createdAt: nowIso(),
        lastSeenAt: nowIso(),
      };
      try {
        db.prepare(
          `INSERT INTO guest_users(id, invite_id, username, username_norm, email, email_norm, status, created_at, last_seen_at, disabled_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).run(
          user.id, user.inviteId, user.username, normalizeUsername(user.username), user.email,
          normalizeEmail(user.email), user.status, user.createdAt, user.lastSeenAt ?? null,
        );
      } catch (error) {
        // 并发兜底：两个请求同时过了上面的查重，库上的 UNIQUE 会挡住第二个（backend 2.3 的"稳定键唯一"）。
        if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
          return guestError("user_exists", "用户名或邮箱已被使用", 409);
        }
        throw error;
      }
      consumeInviteUse(fresh.id);
      /*
       * 房间容器（Task 0055）：注册即加入**全部** rooms，与建用户同一事务（不会出现“用户建了但没入房”）。
       * 成员写入走唯一入口 upsertMember（ON CONFLICT DO NOTHING：重复/并发幂等）。
       * 入房资格只走 `room_members`，不发 grants。
       */
      for (const room of fresh.rooms) {
        upsertMember({ roomId: room.roomId, principalType: "user", principalId: user.id, role: "member" });
      }
      /*
       * 授权落库（D2）：邀请码的 `allowed` 每条都变成一条 `grant(agent, user, role)`。
       * 从此“这个访客能看到哪个 Agent”由 grants 决定，不再每次去算 `allowed`；
       * 工具集由角色算（viewer=只读四件，editor=+write/edit），没有“临时全开”。
       */
      for (const scope of fresh.allowed) {
        createGrant({
          resourceType: "agent",
          resourceId: scope.agentId,
          principalType: "user",
          principalId: user.id,
          role: fresh.role,
        });
        if (scope.projectId !== undefined) {
          createGrant({
            resourceType: "project",
            resourceId: `${scope.agentId}/${scope.projectId}`,
            principalType: "user",
            principalId: user.id,
            role: fresh.role,
          });
          // feature/task 也落 grant（0073 · B1'）：否则「scopes == grants」不精确，
          // feature/task 维度永远只能读邀请码 = 双源复发。行形状见 scope.ts scopesOfGrants。
          if (scope.featureId !== undefined) {
            createGrant({
              resourceType: "feature",
              resourceId: `${scope.agentId}/${scope.projectId}/${scope.featureId}`,
              principalType: "user",
              principalId: user.id,
              role: fresh.role,
            });
            if (scope.taskId !== undefined) {
              createGrant({
                resourceType: "task",
                resourceId: `${scope.agentId}/${scope.projectId}/${scope.featureId}/${scope.taskId}`,
                principalType: "user",
                principalId: user.id,
                role: fresh.role,
              });
            }
          }
        }
      }
      return { user, invite: { ...fresh, uses: fresh.uses + 1 } };
    });
  } catch (error) {
    // 事务失败必须可见（backend 2.9）：不吞，交给路由层记日志并回 500。
    throw error;
  }
}

/** 改邮箱（契约 §2：格式校验 + 码内唯一；改完登录用新邮箱匹配）。 */
export function updateUserEmail(userId: string, email: string): GuestUser | GuestError {
  const issue = emailProblem(email);
  if (issue !== undefined) return guestError("invalid_request", issue, 400);
  const user = readUser(userId);
  if (user === undefined) return guestError("user_not_found", "找不到这个访客用户", 404);
  const clash = findUserByEmail(user.inviteId, email);
  if (clash !== undefined && clash.id !== user.id) return guestError("user_exists", "邮箱已被使用", 409);
  const next: GuestUser = { ...user, email: email.trim() };
  openGuestDb().prepare("UPDATE guest_users SET email = ?, email_norm = ? WHERE id = ?")
    .run(next.email, normalizeEmail(next.email), userId);
  return next;
}

/** 禁用 / 恢复（`disabled` 立即让 token 失效：鉴权每次重读状态）。 */
export function setUserStatus(
  userId: string,
  status: "active" | "disabled",
  now: Date = new Date(),
): GuestUser | GuestError {
  const user = readUser(userId);
  if (user === undefined) return guestError("user_not_found", "找不到这个访客用户", 404);
  const disabledAt = status === "disabled" ? (user.disabledAt ?? now.toISOString()) : null;
  const at = now.toISOString();
  const db = openGuestDb();
  /*
   * 禁用要**立即生效**（D3）：状态与两类凭据的吊销放在**同一个事务**里。
   *
   * 为什么不能只改 `status`：鉴权是"每次重读用户状态"（所以状态位本身就足够挡住），
   * 但审计与排查需要"这些 token 已被吊销"这个事实——否则事后看库，分不清"用户被禁用导致失效"
   * 与"token 还活着只是被状态挡着"。顺带把身份会话（`user_sessions`，将来外部账号）一起吊销。
   *
   * 恢复（enable）**不**恢复 token：禁用是"作废凭据"，恢复是"允许重新登录"。
   */
  return tx(db, () => {
    db.prepare("UPDATE guest_users SET status = ?, disabled_at = ? WHERE id = ?").run(status, disabledAt, userId);
    if (status === "disabled") {
      db.prepare("UPDATE guest_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(at, userId);
      db.prepare("UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(at, userId);
    }
    return { ...user, status, ...(disabledAt !== null ? { disabledAt } : {}) };
  });
}

/** 主人批准 pending 用户（契约 §1 requireApproval 的出口）。 */
export function approveUser(userId: string): GuestUser | GuestError {
  const user = readUser(userId);
  if (user === undefined) return guestError("user_not_found", "找不到这个访客用户", 404);
  if (user.status === "pending") openGuestDb().prepare("UPDATE guest_users SET status = 'active' WHERE id = ?").run(userId);
  return { ...user, status: user.status === "pending" ? "active" : user.status };
}

/** 最后活跃（主人列表显示；失败不改事实，所以吞掉异常并记日志由调用方负责——这里只做更新）。 */
export function touchUser(userId: string, at: string = nowIso()): void {
  openGuestDb().prepare("UPDATE guest_users SET last_seen_at = ? WHERE id = ?").run(at, userId);
}

/** 邀请码不可用的统一响应（三种原因给同一个 code：不让探测者区分“撤销”还是“过期”之外的信息）。 */
export function inviteInvalid(problem: "revoked" | "expired" | "exhausted"): GuestError {
  const message = problem === "revoked" ? "邀请码已撤销" : problem === "expired" ? "邀请码已过期" : "邀请码可用次数已用完";
  return guestError("invite_invalid", message, 401);
}

/**
 * P0-2 借道登录的唯一判据（0033）：邀请码已失效（撤销/过期/用尽）时，按 username+email 找本房成员。
 * 码必须指向房间（普通码没有“房”可回，不借道）；成员命中与正常登录同一判据（findUserByLogin）。
 * - `undefined`：不是本房成员 → 调用方维持原错误（401）；
 * - `{ allowed: true }`：active 成员 → 放行登录；
 * - `{ allowed: false }`：disabled/pending 成员 → 调用方给可行动的 403：**禁用与审批闸
 *   不因码失效而失效**（architect 2026-12-14 拍板：否则“禁用”被绕过）；文案也不能是
 *   “邀请码已撤销”——否则被禁人只会反复试码（与 verifyToken 对被吊销 token 的处理同一理由）。
 */
export function findRoomMemberForRelogin(
  invite: Invite,
  username: string,
  email: string,
): { user: GuestUser; allowed: boolean } | undefined {
  // 房间容器（Task 0055）：老码（room_id 折叠成 rooms）与新房码（rooms_json）同一判据；
  // 只要有**任意一个**邀请码房间尚未被移出，即视为"房间类重登录"（成员闸仍按 room_members）。
  if (invite.rooms.length === 0) return undefined;
  const user = findUserByLogin(invite.id, username, email);
  if (user === undefined || !invite.rooms.some((room) => isMember(room.roomId, "user", user.id))) return undefined;
  return { user, allowed: user.status === "active" };
}
