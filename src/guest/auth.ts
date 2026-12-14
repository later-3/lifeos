// 访客鉴权与 cookie（契约 §2/§7）：一条 cookie → token → user → invite，以及状态闸门。
//
// 事实：
// - cookie 名 `lifeos_guest`；httpOnly、SameSite=Lax、path=/、到期 = token 到期；
//   `Secure` **只在 HTTPS 时加**（本地 http 调试要能用；契约要求"HTTPS 时 Secure"）；
// - 状态闸门只有一处：`authenticate()` 要求 `active`；`resolveSession()` 不过闸门（只有 `/me` 用它，
//   否则访客看不到"我在等主人批准/我被禁用"这两个事实）；
// - 401 一律用 `invalid_credentials`（契约 §8 的错误码闭集里没有单独的"未登录"，
//   前端两条路径都导向登录页；区分"码错"与"没登录"对访客没有可行动的区别）。
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { log } from "../logging.ts";
import { guestError, type GuestError } from "./errors.ts";
import { TOKEN_COOKIE, verifyToken, type TokenSession } from "./tokens.ts";
import type { GuestUser } from "./users.ts";

/** 请求是否走 HTTPS（`x-forwarded-proto` 也认：反向代理后 `request.url` 可能是 http）。 */
export function isSecureRequest(c: Context): boolean {
  const url = c.req.url;
  if (url.startsWith("https:")) return true;
  const proto = c.req.header("x-forwarded-proto");
  return proto !== undefined && proto.split(",")[0]?.trim().toLowerCase() === "https";
}

/** 写登录 cookie（明文 token 只在这一次进响应头）。 */
export function setGuestCookie(c: Context, token: string, expiresAt: string): void {
  setCookie(c, TOKEN_COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: isSecureRequest(c),
    expires: new Date(expiresAt),
  });
}

export function clearGuestCookie(c: Context): void {
  deleteCookie(c, TOKEN_COOKIE, { path: "/", httpOnly: true, sameSite: "Lax", secure: isSecureRequest(c) });
}

/**
 * 访客 token 提取（**唯一入口**，R1-124 · 0035）：`Authorization: Bearer <t>` 优先，回落 `lifeos_guest` cookie。
 *
 * 事实：
 * - cookie 里装的就是 token 明文（`setGuestCookie`），两种投递是同一个凭据，只是“从哪来”不同；
 * - **Authorization 头一出现，cookie 即作废**（不回落）：无效凭据必须 401，不能“header 坏了再试试 cookie”——
 *   否则同一请求可能两次鉴权、审计口径不清；同时这也是防“被改回落逻辑”的钉子（负例有测试锁住）；
 * - scheme 大小写不敏感（RFC 7235 §2.1）；非 Bearer（如 Basic）或空 token 同样不回落 cookie，返回 undefined；
 * - 双凭据时记一条 log（架构师拍板“不静默”），内容只含路径，不含 token 明文或片段。
 *
 * 消费点只有两个：`resolveSession`（guest API）与 `identity.resolvePrincipal`（/api/* 闸门，含 rooms）。
 * WebSocket upgrade 不走这里（`identity.principalFromCookieHeader` 只认 cookie，无头场景用 REST，不在本任务范围）。
 */
export function readGuestToken(c: Context): { token: string; via: "header" | "cookie" } | undefined {
  const header = c.req.header("authorization");
  if (header !== undefined && header.trim() !== "") {
    const bearer = header.slice(0, 7).toLowerCase() === "bearer " ? header.slice(7).trim() : undefined;
    if (bearer === undefined || bearer === "") return undefined;
    const cookie = getCookie(c, TOKEN_COOKIE);
    if (cookie !== undefined && cookie !== "") {
      void log.info("guest", "readGuestToken", "双凭据（Authorization+cookie），取 header", {
        details: { path: new URL(c.req.url).pathname, method: c.req.method },
      });
    }
    return { token: bearer, via: "header" };
  }
  const cookie = getCookie(c, TOKEN_COOKIE);
  if (cookie === undefined || cookie === "") return undefined;
  return { token: cookie, via: "cookie" };
}

/** 只校验 token（不判状态）：`/me` 用。 */
export function resolveSession(c: Context): TokenSession | GuestError {
  const cred = readGuestToken(c);
  if (cred === undefined) {
    return guestError("invalid_credentials", "请先登录", 401);
  }
  return verifyToken(cred.token);
}

/** 状态闸门：`disabled` → 403 `user_disabled`；`pending` → 403 `user_pending`。 */
export function statusProblem(user: GuestUser): GuestError | undefined {
  if (user.status === "disabled") return guestError("user_disabled", "账号已被禁用，请联系主人", 403);
  if (user.status === "pending") return guestError("user_pending", "等待主人批准后即可使用", 403);
  return undefined;
}

/** 需要 `active` 的访客端点用这个（除 `/me` 之外的整段）。 */
export function authenticate(c: Context): TokenSession | GuestError {
  const session = resolveSession(c);
  if ("code" in session) return session;
  const problem = statusProblem(session.user);
  if (problem !== undefined) return problem;
  return session;
}

/** 客户端 IP（限流键用）。取 `x-forwarded-for` 第一跳，回落连接地址。 */
export function clientIp(c: Context): string {
  const forwarded = c.req.header("x-forwarded-for");
  if (forwarded !== undefined) {
    const first = forwarded.split(",")[0]?.trim();
    if (first !== undefined && first !== "") return first;
  }
  const raw = c.req.header("x-real-ip");
  if (raw !== undefined && raw !== "") return raw;
  // Hono 在 node-server 下把 `incoming.socket.remoteAddress` 挂在 `env` 里（缺省给 "unknown"）。
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? "unknown";
}
