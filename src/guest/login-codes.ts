// 一次性登录码（契约 §2）：6 位数字 / 10 分钟 / 一次性 / 失败 5 次锁。
//
// 事实：
// - 库里只存 `sha256(code)`；明文只在主人生成的那一次返回（主人转告访客）；
// - 校验对象是**该用户最新一个未使用的码**：旧码被新码取代（不需要额外字段）；
// - 失败计数写 `attempts`；`attempts >= 5` 即视为锁定，**不再比对**（正确码也不放行）。
//   契约 §6 的表没有 `locked_until` 列，不自行加列：码本身 10 分钟过期，
//   所以"锁 10 分钟"与"这个码在它剩余的有效期内不可用"是同一件事；到期后返回 `expired`；
// - 成功即写 `used_at`：一次性。
import { createHash, randomInt, randomUUID } from "node:crypto";
import { num, openGuestDb, text } from "./db.ts";
import { safeEqual } from "./tokens.ts";
import { resetRateLimit } from "./rate-limit.ts";

export const LOGIN_CODE_LENGTH = 6;
export const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
export const LOGIN_CODE_MAX_ATTEMPTS = 5;

/** 000000–999999 补足 6 位（`randomInt` 无模偏差）。 */
export function newLoginCode(): string {
  return String(randomInt(0, 10 ** LOGIN_CODE_LENGTH)).padStart(LOGIN_CODE_LENGTH, "0");
}

export const hashLoginCode = (code: string): string => createHash("sha256").update(code).digest("hex");

export type IssuedLoginCode = { code: string; expiresAt: string };

/** 给某个用户生成一次性登录码（主人操作）。同一个用户永远只保留最新一个可用码。 */
export function issueLoginCode(userId: string, now: Date = new Date()): IssuedLoginCode {
  const db = openGuestDb();
  const code = newLoginCode();
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + LOGIN_CODE_TTL_MS).toISOString();
  // 旧码作废：把该用户所有未使用的码标记为已用（否则访客手里可能同时有两张有效票）。
  db.prepare("UPDATE guest_login_codes SET used_at = ? WHERE user_id = ? AND used_at IS NULL").run(createdAt, userId);
  db.prepare("INSERT INTO guest_login_codes(id, user_id, code_hash, created_at, expires_at, used_at, attempts) VALUES(?, ?, ?, ?, ?, NULL, 0)")
    .run(`gc-${randomUUID()}`, userId, hashLoginCode(code), createdAt, expiresAt);
  // 新码 = 新密钥：把"这个用户"的尝试计数清掉，否则刚被猜过的人拿到新码也进不来。
  resetRateLimit(`login-code:${userId}`);
  return { code, expiresAt };
}

export type LoginCodeProblem = "invalid" | "expired" | "used" | "locked";

/**
 * 校验登录码。
 *
 * 顺序固定（先说"过期"再说"打爆"）：码过期是主人能看出来的事（再发一个），
 * 被打爆则说明有人在猜——两者对访客都是"这个码用不了"，但审计里要能分开记。
 */
export function verifyLoginCode(userId: string, code: string, now: Date = new Date()): true | LoginCodeProblem {
  const db = openGuestDb();
  const row = db.prepare(
    "SELECT * FROM guest_login_codes WHERE user_id = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1",
  ).get(userId);
  if (row === undefined) return "invalid";
  const id = text(row, "id");
  const hash = text(row, "code_hash");
  const expiresAt = text(row, "expires_at");
  const attempts = num(row, "attempts") ?? 0;
  if (id === undefined || hash === undefined) return "invalid";
  if (attempts >= LOGIN_CODE_MAX_ATTEMPTS) return "locked";
  if (expiresAt === undefined || Date.parse(expiresAt) <= now.getTime()) return "expired";

  if (safeEqual(hashLoginCode(code.trim()), hash)) {
    db.prepare("UPDATE guest_login_codes SET used_at = ? WHERE id = ?").run(now.toISOString(), id);
    return true;
  }
  const next = attempts + 1;
  // 只累加计数，**不写 `used_at`**：写 used 会让下一次校验变成"没有可用码"（语义从 locked 退化成 invalid）。
  db.prepare("UPDATE guest_login_codes SET attempts = ? WHERE id = ?").run(next, id);
  return next >= LOGIN_CODE_MAX_ATTEMPTS ? "locked" : "invalid";
}

/** 该用户是否还有可用登录码（主人列表显示"已发过码"；不做任何写）。 */
export function hasOpenLoginCode(userId: string, now: Date = new Date()): boolean {
  const row = openGuestDb()
    .prepare("SELECT * FROM guest_login_codes WHERE user_id = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1")
    .get(userId);
  if (row === undefined) return false;
  const expiresAt = text(row, "expires_at");
  const attempts = num(row, "attempts") ?? 0;
  return expiresAt !== undefined && Date.parse(expiresAt) > now.getTime() && attempts < LOGIN_CODE_MAX_ATTEMPTS;
}
