/**
 * 身份（B1 · 单壳）：`/g/<码>` 登录后 = 访客，其余 = 主人。
 *
 * 设计见 `0003/25-single-shell-design.md` §2。这里是**唯一**的身份判定：
 * - 渲染层只问 `principal.kind` 决定"有没有某个入口"，不各自去读 cookie/路径；
 * - 取数在 `api/transport.ts` 里按身份选前缀（B2 起接；B1 只搭骨架）。
 *
 * 返回三种，而不是两种：
 * - `guest`：已登录（`GET /api/guest/me` 成功）；
 * - `guest-entry`：`/g/<码>` 但没登录（401）——仍走现有注册/登录入口页（B4 前保留 `guest-portal`）；
 * - `owner`：其它所有路径。`/api/guest/me` 的网络错误**不**把主人判成访客（保守方向）。
 */
import { guestAuth, type GuestUser } from "./api/guest";

export type Principal =
  | { kind: "owner" }
  | { kind: "guest"; inviteCode: string; user: GuestUser };

export type ResolvedPrincipal =
  | Principal
  | { kind: "guest-entry"; inviteCode: string };

/** 从 `/g/<code>` 取码（与 `api/guest-path.ts` 同一规则，这里不重复实现）。 */
export { guestCodeFromPath } from "./api/guest-path";

/** 判定当前页面的身份。**只读**，不发任何写请求。 */
export async function resolvePrincipal(pathname: string, inviteCode: string | undefined): Promise<ResolvedPrincipal> {
  if (inviteCode === undefined) return { kind: "owner" };
  try {
    const me = await guestAuth.me();
    return { kind: "guest", inviteCode, user: me.user };
  } catch {
    // 401 = 没登录（仍看入口页）；网络错误也落到入口页——它自己会显示"连不上服务器"。
    void pathname;
    return { kind: "guest-entry", inviteCode };
  }
}
