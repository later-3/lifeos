// 身份地基（D1）：谁能发一个请求。
//
// 目标（`32-demo1-plan-and-dispatch.md` §2）：后端能回答"谁在请求"，且**开启登录前行为完全不变**。
//
// 四种 principal：
// - `user`            —— 带 `lifeos_session` cookie 且 token 有效（本机/远程一样）；
// - `guest`           —— 带 `lifeos_guest` cookie 且 token 有效（访客，属于某个邀请码）；
// - `anonymous-local` —— 没有有效 cookie、请求来自**回环**、且 `config/auth.json` 的 `requireLogin` 为 false；
// - `anonymous`       —— 其余（远程且没带有效 cookie）。
//
// 闸门：`/api/*` 除白名单外，`anonymous` 一律 401 `identity_required`；其余三种放行。
//
// 为什么 guest 也算"有身份"：访客的 `/api/guest/*` 调用（会话/消息）本来就要带 `lifeos_guest` cookie，
// 若把他当匿名，局域网里演示的访客流程会立刻 401 —— 那不是"身份地基"，那是把功能打断。
//
// 配置：`$LIFEOS_HOME/config/auth.json` 的 `{ "requireLogin": boolean }`；**文件缺失 / 坏 JSON 都当 false**。
// 缺省 false ⇒ 本机（回环）行为与今天完全一致；远程匿名从这一天起被挡（这是 G6 想要的效果）。
import type { Context, MiddlewareHandler } from "hono";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";
import { nowIso, openGuestDb, text } from "./guest/db.ts";
import { isGuestError } from "./guest/errors.ts";
import { readGuestToken } from "./guest/auth.ts";
import { TOKEN_COOKIE, verifyToken as verifyGuestTokenRaw } from "./guest/tokens.ts";
import { assertRuntimeAccessAllowed } from "./migrations/scope.ts";

export const SESSION_COOKIE = "lifeos_session";

export type Principal =
  /** `isOwner` = 这个登录用户是不是这个 Life OS 的主人（`users.kind === "owner"`）。 */
  | { kind: "user"; userId: string; username: string; isOwner: boolean }
  | { kind: "guest"; userId: string; inviteId: string; username?: string }
  | { kind: "anonymous-local" }
  | { kind: "anonymous" };

/** 白名单：这些路径**不需要**身份（契约/任务书 §2 第 4 条）。 */
export function isIdentityFreePath(pathname: string): boolean {
  if (pathname === "/api/lan") return true;
  if (pathname.startsWith("/api/guest/invite/")) return true;         // GET 公开探测邀请码
  if (pathname === "/api/guest/register" || pathname === "/api/guest/login") return true;
  if (pathname === "/api/guest/logout") return true;                  // 登出：没有有效 cookie 也应当能成功
  return false;
}

/**
 * 纯判定（可穷举单测）：**事实**进来，principal 出去。
 *
 * 只回答"该给谁什么身份"，不读盘、不验 token —— 那两件事在 `resolvePrincipal()` 里。
 */
export function pickPrincipal(facts: {
  hasUser: boolean;
  hasGuest: boolean;
  loopback: boolean;
  requireLogin: boolean;
  user?: { id: string; username: string; isOwner: boolean };
  guest?: { userId: string; inviteId: string; username?: string };
}): Principal {
  if (facts.hasUser && facts.user !== undefined) {
    return { kind: "user", userId: facts.user.id, username: facts.user.username, isOwner: facts.user.isOwner };
  }
  if (facts.hasGuest && facts.guest !== undefined) {
    return {
      kind: "guest",
      userId: facts.guest.userId,
      inviteId: facts.guest.inviteId,
      ...(facts.guest.username !== undefined ? { username: facts.guest.username } : {}),
    };
  }
  // 回环 + 未开启登录 = 和今天一样的"本机用户"。开了登录后，本机也必须登录（验收要求）。
  if (facts.loopback && !facts.requireLogin) return { kind: "anonymous-local" };
  return { kind: "anonymous" };
}

// —— 配置 ——

export type AuthConfig = { requireLogin: boolean };

let configCache: { path: string; mtimeMs: number; value: AuthConfig } | undefined;

/**
 * 读 `config/auth.json`（缺省 / 坏文件 → `requireLogin: false`）。
 *
 * 按 mtime 缓存：每个请求都解析一次 JSON 没必要，但**改了配置要能马上生效**（重启也行，
 * 不重启也行 —— 本文件用 mtime 做到了后者，测试也就不用为"改配置"重开进程）。
 */
export function authConfig(home: string = resolveHome()): AuthConfig {
  const path = join(home, "config", "auth.json");
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return { requireLogin: false };   // 没有这个文件 = 默认不开登录（本机零变化）
  }
  if (configCache !== undefined && configCache.path === path && configCache.mtimeMs === mtimeMs) {
    return configCache.value;
  }
  let value: AuthConfig = { requireLogin: false };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { requireLogin?: unknown };
    value = { requireLogin: raw.requireLogin === true };
  } catch (error) {
    // 坏配置不当成"开登录"也不当成"关登录"，而是**当作默认**并记一笔 —— 静默吞会让用户找不到原因。
    void log.warn("identity", "authConfig", "config/auth.json 解析失败，按 requireLogin=false 处理", {
      details: { path, message: error instanceof Error ? error.message : String(error) },
    });
    value = { requireLogin: false };
  }
  configCache = { path, mtimeMs, value };
  return value;
}

// —— 用户与会话 ——

export type UserKind = "owner" | "external";
export type UserStatus = "active" | "pending" | "disabled";
export type IdentityUser = {
  id: string;
  kind: UserKind;
  username: string;
  email?: string;
  status: UserStatus;
  createdAt: string;
  lastSeenAt?: string;
};

const toUser = (row: Record<string, unknown>): IdentityUser | undefined => {
  const id = text(row, "id");
  const username = text(row, "username");
  const createdAt = text(row, "created_at");
  if (id === undefined || username === undefined || createdAt === undefined) return undefined;
  const kind = text(row, "kind") === "external" ? "external" : "owner";
  const status = text(row, "status");
  const email = text(row, "email");
  const lastSeenAt = text(row, "last_seen_at");
  return {
    id, kind, username,
    ...(email !== undefined ? { email } : {}),
    status: status === "pending" || status === "disabled" ? status : "active",
    createdAt,
    ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
  };
};

export function listIdentityUsers(kind?: UserKind): IdentityUser[] {
  const rows = kind === undefined
    ? openGuestDb().prepare("SELECT * FROM users ORDER BY created_at").all()
    : openGuestDb().prepare("SELECT * FROM users WHERE kind = ? ORDER BY created_at").all(kind);
  return rows.flatMap((row) => {
    const user = toUser(row);
    return user === undefined ? [] : [user];
  });
}

export function readIdentityUser(id: string): IdentityUser | undefined {
  const row = openGuestDb().prepare("SELECT * FROM users WHERE id = ?").get(id);
  return row === undefined ? undefined : toUser(row);
}

/**
 * 启动自检：没有 owner 就建一个（`username: "owner"`）。
 *
 * **不强制登录**：`requireLogin=false` 时本机照旧匿名可用；这条 owner 只是让"以后要登录"时
 * 有一个现成的账号，而不是让用户面对空表。
 */
export function ensureOwnerUser(): IdentityUser {
  assertRuntimeAccessAllowed("ensureOwnerUser"); // files 迁移段不得写运行库（Task 0001 · P1）
  const existing = listIdentityUsers("owner")[0];
  if (existing !== undefined) return existing;
  const user: IdentityUser = {
    id: `u-${randomUUID()}`, kind: "owner", username: "owner", status: "active", createdAt: nowIso(),
  };
  try {
    openGuestDb().prepare(
      "INSERT INTO users(id, kind, username, email, status, created_at, last_seen_at) VALUES(?, ?, ?, NULL, ?, ?, NULL)",
    ).run(user.id, user.kind, user.username, user.status, user.createdAt);
    void log.info("identity", "ensureOwnerUser", "创建了 owner 用户（不强制登录）", { details: { userId: user.id } });
    return user;
  } catch (error) {
    // 并发（两个入口同时启动）：UNIQUE 撞了就重新读一次，不重复建。
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
      const again = listIdentityUsers("owner")[0];
      if (again !== undefined) return again;
    }
    throw error;
  }
}

export const hashUserToken = (token: string): string => createHash("sha256").update(token).digest("hex");

/** 给某个用户开一条登录会话（返回**明文 token**，库里只存 hash）。 */
export function issueUserSession(
  userId: string,
  options: { clientLabel?: string; now?: Date } = {},
): { token: string; expiresAt?: string } {
  const token = randomBytes(32).toString("base64url");
  const at = (options.now ?? new Date()).toISOString();
  openGuestDb().prepare(
    "INSERT INTO user_sessions(id, user_id, token_hash, created_at, last_seen_at, revoked_at, client_label) VALUES(?, ?, ?, ?, ?, NULL, ?)",
  ).run(`us-${randomUUID()}`, userId, hashUserToken(token), at, at, options.clientLabel ?? null);
  return { token };
}

/** 校验 token → 用户（禁用/不存在的用户一律视为无效）。 */
export function verifyUserSession(token: string, now: Date = new Date()): IdentityUser | undefined {
  const row = openGuestDb().prepare("SELECT * FROM user_sessions WHERE token_hash = ?").get(hashUserToken(token));
  if (row === undefined) return undefined;
  if (text(row, "revoked_at") !== undefined) return undefined;
  const userId = text(row, "user_id");
  if (userId === undefined) return undefined;
  const user = readIdentityUser(userId);
  if (user === undefined || user.status === "disabled") return undefined;
  openGuestDb().prepare("UPDATE user_sessions SET last_seen_at = ? WHERE token_hash = ?")
    .run(now.toISOString(), hashUserToken(token));
  return user;
}

/** 登出 = 吊销那条 token（前端删 cookie 只是顺带，`29-scenario-separation.md` §8.1）。 */
export function revokeUserSession(token: string): boolean {
  const result = openGuestDb()
    .prepare("UPDATE user_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
    .run(nowIso(), hashUserToken(token));
  return Number(result.changes) > 0;
}

// —— 请求侧 ——

const cookieValue = (c: Context, name: string): string | undefined => {
  const header = c.req.header("cookie");
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      const value = rest.join("=").trim();
      return value === "" ? undefined : decodeURIComponent(value);
    }
  }
  return undefined;
};

/** 请求是否来自回环（本机）。`x-forwarded-for` 不算数：它是可伪造的，只认 socket 地址。 */
export function isLoopbackRequest(c: Context): boolean {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  const raw = env?.incoming?.socket?.remoteAddress;
  return raw === undefined ? false : isLoopbackAddress(raw);
}

/**
 * 从 **cookie 头 + 远端地址** 解析 principal（给不走 Hono 的入口用：WebSocket upgrade）。
 *
 * 与 `resolvePrincipal(c)` 共用同一套判定（`pickPrincipal`）与同一份校验实现，
 * 只是"事实从哪来"不同：upgrade 只有 `req.headers.cookie` 与 socket 地址。
 */
export function principalFromCookieHeader(cookieHeader: string | undefined, remoteAddress: string): Principal {
  const cookies = new Map<string, string>();
  for (const part of (cookieHeader ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === undefined || key === "") continue;
    const value = rest.join("=").trim();
    if (value !== "") cookies.set(key, decodeURIComponent(value));
  }
  const sessionToken = cookies.get(SESSION_COOKIE);
  const guestToken = cookies.get(TOKEN_COOKIE);
  const user = sessionToken === undefined ? undefined : verifyUserSession(sessionToken);
  const guest = guestToken === undefined ? undefined : verifyGuestToken(guestToken);
  return pickPrincipal({
    hasUser: user !== undefined,
    hasGuest: guest !== undefined,
    loopback: isLoopbackAddress(remoteAddress),
    requireLogin: authConfig().requireLogin,
    ...(user !== undefined ? { user: { id: user.id, username: user.username, isOwner: user.kind === "owner" } } : {}),
    ...(guest !== undefined ? { guest } : {}),
  });
}

/** socket 地址是否回环（`::ffff:127.0.0.1` 与 `::1` 都算）。 */
export function isLoopbackAddress(raw: string): boolean {
  const address = raw.startsWith("::ffff:") ? raw.slice("::ffff:".length) : raw;
  return address === "127.0.0.1" || address === "::1";
}

/** 解析这个请求的 principal（不抛错：解析不出来就是更弱的身份）。 */
export function resolvePrincipal(c: Context): Principal {
  const sessionToken = cookieValue(c, SESSION_COOKIE);
  const guestCred = readGuestToken(c);
  const user = sessionToken === undefined ? undefined : verifyUserSession(sessionToken);
  const guest = guestCred === undefined ? undefined : verifyGuestToken(guestCred.token);
  return pickPrincipal({
    hasUser: user !== undefined,
    hasGuest: guest !== undefined,
    loopback: isLoopbackRequest(c),
    requireLogin: authConfig().requireLogin,
    ...(user !== undefined ? { user: { id: user.id, username: user.username, isOwner: user.kind === "owner" } } : {}),
    ...(guest !== undefined ? { guest } : {}),
  });
}

/**
 * 访客 token → 归属（唯一的校验实现仍在 `src/guest/tokens.ts`；这里只做"调用 + 取需要的字段"）。
 * 走动态 import 会破坏同步签名，所以直接用同一模块的静态导入。
 */
function verifyGuestToken(token: string): { userId: string; inviteId: string; username?: string } | undefined {
  const session = verifyGuestTokenRaw(token);
  if (isGuestError(session)) return undefined;
  return {
    userId: session.user.id,
    inviteId: session.invite.id,
    ...(session.user.username !== "" ? { username: session.user.username } : {}),
  };
}

/**
 * `/api/*` 的身份闸门。
 *
 * 放行：白名单、`user`、`guest`、`anonymous-local`；其余 → 401 `identity_required`。
 * **不缓存**：每个请求现算（`requireLogin` 改完立即生效，见 `authConfig()` 的 mtime 缓存）。
 */
export function identityGate(): MiddlewareHandler {
  return async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (!path.startsWith("/api/") || isIdentityFreePath(path)) return await next();
    const principal = resolvePrincipal(c);
    if (principal.kind !== "anonymous") return await next();
    void log.info("identity", "identityGate", "未认证的 /api 请求被拒", {
      details: { path, method: c.req.method },
    });
    return c.json({ error: { code: "identity_required", message: "需要登录后才能访问" } }, 401);
  };
}
