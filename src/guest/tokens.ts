// 访客 token（契约 §2）：32 字节随机 base64url，库里只存 sha256。
//
// 事实：
// - 过期 = `min(now + 30 天, 邀请码到期)` —— 契约要求"取早"，所以签发时就把更早的那个写进 `expires_at`，
//   校验时只比自己的 `expires_at`（不每次都回查邀请码，避免"主人改了到期日 → 已发出的 token 行为漂移"）；
// - 禁用不删 token：`auth.ts` 每次鉴权重读用户状态 → 禁用/恢复都即时且可逆；
// - `last_seen_at` 在每次鉴权成功时更新（用户与 token 各一份）。
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { guestError, type GuestError } from "./errors.ts";
import { nowIso, openGuestDb, text } from "./db.ts";
import { readInvite, type Invite } from "./invites.ts";
import { readUser, touchUser, type GuestUser } from "./users.ts";

export const TOKEN_COOKIE = "lifeos_guest";
export const TOKEN_TTL_DAYS = 30;
const TOKEN_BYTES = 32;

/** 新的 token 明文（只在这一刻存在；之后库里只有 hash）。 */
export function newGuestToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

export function hashGuestToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** 到期时间：30 天与邀请码到期取早（契约 §2）。 */
export function tokenExpiry(now: Date, invite: Invite): string {
  const byTtl = now.getTime() + TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000;
  const byInvite = Date.parse(invite.expiresAt);
  const at = Number.isNaN(byInvite) ? byTtl : Math.min(byTtl, byInvite);
  return new Date(at).toISOString();
}

export type IssuedToken = { token: string; expiresAt: string };

/**
 * 签发：返回明文给 HTTP 层写 cookie，库里只落 hash。
 * `expiresAtOverride`（P0-2 · 0033）：借道登录（码已撤销/过期但用户已是成员）时，
 * `tokenExpiry` 会取到过去的邀请码到期 → 签出即过期的 token（假放行）。
 * 调用方显式给 30 天，码本身的有效期不变（不延长码，只保证这次登录的 token 可用）。
 */
export function issueToken(user: GuestUser, invite: Invite, now: Date = new Date(), expiresAtOverride?: string): IssuedToken {
  const token = newGuestToken();
  const expiresAt = expiresAtOverride ?? tokenExpiry(now, invite);
  openGuestDb().prepare(
    `INSERT INTO guest_tokens(id, user_id, token_hash, created_at, expires_at, revoked_at, last_seen_at)
     VALUES(?, ?, ?, ?, ?, NULL, ?)`,
  ).run(`gt-${randomBytes(8).toString("hex")}`, user.id, hashGuestToken(token), now.toISOString(), expiresAt, now.toISOString());
  return { token, expiresAt };
}

/** 撤销一个 token（登出）：写 `revoked_at`，不删行（审计要能看"用过哪些 token"）。 */
export function revokeToken(token: string): void {
  openGuestDb().prepare("UPDATE guest_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
    .run(nowIso(), hashGuestToken(token));
}

/** 撤销某用户的全部 token（M1 未接入口，M4 的"踢下线"用它；另见 `revokeToken`）。 */
export function revokeTokensOfUser(userId: string): number {
  const result = openGuestDb().prepare("UPDATE guest_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
    .run(nowIso(), userId);
  return Number(result.changes);
}

export type TokenSession = { user: GuestUser; invite: Invite; expiresAt: string; token: string };

/**
 * 校验 token（**只判 token 自身**：存在、未撤销、未过期、用户还在）。
 *
 * 状态（pending/disabled）的判断不在这里 —— 它在 `auth.ts`，因为 `/me` 需要"能看到自己待批准/被禁用"，
 * 而其他端点要 active。判定只留一处（backend 2.7）。
 */
export function verifyToken(token: string, now: Date = new Date()): TokenSession | GuestError {
  const hash = hashGuestToken(token);
  const row = openGuestDb().prepare("SELECT * FROM guest_tokens WHERE token_hash = ?").get(hash);
  const userId = row === undefined ? undefined : text(row, "user_id");
  if (row === undefined || userId === undefined) return guestError("invalid_credentials", "登录已失效，请重新登录", 401);
  const revokedAt = text(row, "revoked_at");
  const expiresAt = text(row, "expires_at");
  if (revokedAt !== undefined) {
    /*
     * 被吊销的 token 有两种原因：主人**禁用**了用户（D3：禁用时在同一事务里吊销全部 token），
     * 或者正常登出。前者要给出可行动的文案（"账号已被禁用"），否则用户只会看到"登录过期"而去反复重登。
     */
    const revokedUser = readUser(userId);
    if (revokedUser?.status === "disabled") return guestError("user_disabled", "账号已被禁用，请联系主人", 403);
    return guestError("invalid_credentials", "登录已失效，请重新登录", 401);
  }
  if (expiresAt === undefined || Date.parse(expiresAt) <= now.getTime()) {
    return guestError("invalid_credentials", "登录已过期，请重新登录", 401);
  }
  const user = readUser(userId);
  if (user === undefined) return guestError("invalid_credentials", "登录已失效，请重新登录", 401);
  const invite = readInvite(user.inviteId);
  if (invite === undefined) return guestError("invalid_credentials", "登录已失效，请重新登录", 401);
  // 最后活跃：用户与 token 各一份（失败不影响本次鉴权的结果）。
  const at = now.toISOString();
  touchUser(user.id, at);
  openGuestDb().prepare("UPDATE guest_tokens SET last_seen_at = ? WHERE token_hash = ?").run(at, hash);
  return { user: { ...user, lastSeenAt: at }, invite, expiresAt, token };
}

/** 恒定时间比较（登录码在这里比对；token 用的是 hash 查表，不走比较）。 */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
