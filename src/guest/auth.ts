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

/** 只校验 token（不判状态）：`/me` 用。 */
export function resolveSession(c: Context): TokenSession | GuestError {
  const token = getCookie(c, TOKEN_COOKIE);
  if (token === undefined || token === "") {
    return guestError("invalid_credentials", "请先登录", 401);
  }
  return verifyToken(token);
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
