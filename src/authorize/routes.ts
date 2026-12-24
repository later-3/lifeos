// 路由授权分类（reviewer C2）：**默认拒绝** —— 除白名单与"由处理器自己按 principal 过滤"的少数端点外，
// 非 owner（访客 / 外部登录用户）一律 403。
//
// 为什么要有这张表：`/api/*` 有 86 条路由，靠"记得在每条上加权限"必然漏（reviewer 实测就漏了
// `/api/tasks`、`/api/projects`、`/api/agents/:id/**`、`/api/review/*`、`/api/runtime/*`）。
// 所以判据反过来：**先默认 owner-only，再显式列出例外**，并且这张表同时是测试的输入（路由矩阵用例）。
import { isOwnerPrincipal } from "../authorize/index.ts";
import type { Principal } from "../identity.ts";

export type ApiAccess =
  /** 无需身份（`identityGate` 的白名单）：邀请码探测、注册/登录/登出、局域网地址。 */
  | "public"
  /** 访客域：处理器内部按 principal 分层（`/api/guest/*` 各自有主人守卫与归属判定）。 */
  | "guest-scoped"
  /** 任何已认证 principal 可用，但**处理器按 principal 过滤数据**（列表/文件/事件/焦点）。 */
  | "principal"
  /** 只有主人（本机 local-owner 或登录 owner）。 */
  | "owner";

/** `identityGate` 已放行的公开端点（这里再列一次，便于测试与文档对照）。 */
export const PUBLIC_PATHS: readonly string[] = [
  "/api/lan",
  "/api/guest/register",
  "/api/guest/login",
  "/api/guest/logout",
];

/**
 * "principal 过滤"的具体端点（**每一项都必须有肉眼可查的过滤实现**）：
 * - `/api/agents`（GET 列表）→ `canSee(agent, read)` 过滤；
 * - `/api/me` → 只回自己的身份；
 * - `/api/fs/*` → `fsScopeFor(principal)` + 家目录硬拒绝；
 * - `/api/events/focus` → 焦点/旁看逐项 `canSee(session, read)`。
 */
export const PRINCIPAL_SCOPED: ReadonlyArray<{ method: string; pattern: RegExp; why: string }> = [
  { method: "GET", pattern: /^\/api\/agents$/, why: "列表按 canSee(agent, read) 过滤" },
  { method: "GET", pattern: /^\/api\/me$/, why: "只回自己的身份与 capabilities" },
  { method: "GET", pattern: /^\/api\/fs\/(roots|browse|tree|content)$/, why: "fsScopeFor(principal) + 家目录硬拒绝" },
  {
    method: "GET",
    pattern: /^\/api\/media\/catalog$/,
    why: "只读的素材索引（id/pack/keywords/source/license），不含用户数据；访客页的头像/表情选择器要用",
  },
  // 只读**资源**（r2-M6）：头像图、素材图、会话图片。它们不是 owner 数据面，
  // 但也不能"凭 id 任意取"——附件另有按会话的 canSee 校验（见 server.ts 的 ownedAttachmentRefs）。
  { method: "GET", pattern: /^\/api\/agents\/[^/]+\/avatar$/, why: "Agent 头像图（公开资源；取不到时前端回落首字母）" },
  { method: "GET", pattern: /^\/api\/profile\/avatar$/, why: "主人／访客自己的头像图（公开资源）" },
  { method: "GET", pattern: /^\/api\/media\/[^/]+$/, why: "素材图片字节（表情/头像素材）" },
  { method: "GET", pattern: /^\/api\/attachment$/, why: "会话图片：**按会话 canSee 校验**（只放行自己会话引用过的图）" },
  // 房间读写（R2-1 · W1）：从 owner-only 放宽到 principal —— 处理器内 `canSeeRoom(room, principal)` 收窄
  // （owner 或 room_members 命中；非成员 404，防探测语义不泄房间存在性）。
  // 建房 `POST /api/rooms` **不在**这里：能力表 §9.5 建房只 owner，保持默认拒绝。
  { method: "GET", pattern: /^\/api\/rooms$/, why: "列表按 canSeeRoom(room, principal) 过滤（R2-1：成员可见自己加入的房间）" },
  { method: "GET", pattern: /^\/api\/rooms\/[^/]+$/, why: "canSeeRoom(room, principal)；非成员 404" },
  // 0058 · G1：成员名单对成员放行 —— 处理器内 roomFor → canSeeRoom（唯一判据）；非成员 404。
  { method: "GET", pattern: /^\/api\/rooms\/[^/]+\/members$/, why: "canSeeRoom(room, principal)；成员可见名单，非成员 404" },
  { method: "POST", pattern: /^\/api\/rooms\/[^/]+\/messages$/, why: "canSeeRoom 收窄；作者署当前 principal（R2-7）" },
  // R3-P2（Task 0050）：建私聊——canSeeRoom（房主或成员）+ 处理器内校验 agent ∈ room_members。
  // 不加这一行就默认 owner-only，房间码访客无法给自己建私聊（V15 / §12.8 的登记要求）。
  { method: "POST", pattern: /^\/api\/rooms\/[^/]+\/dm$/, why: "canSeeRoom 收窄；建私聊（agent ∈ 成员），归属随当前 principal" },
  // R3-P2.1（Task 0051）→ **3c（Task 0069）取代**：房间下会话列表——canSeeRoom 收窄；
  // 公屏**只房主可见**（原口径"成员也能看公屏"已作废）；私聊只出 owner 与房主（处理器内过滤）。
  { method: "GET", pattern: /^\/api\/rooms\/[^/]+\/sessions$/, why: "canSeeRoom 收窄；公屏只房主可见、私聊只 owner 与房主（3c）" },
  { method: "GET", pattern: /^\/api\/rooms\/[^/]+\/messages$/, why: "canSeeRoom(room, principal)；非成员 404" },
  { method: "GET", pattern: /^\/api\/rooms\/[^/]+\/state$/, why: "canSeeRoom(room, principal)；非成员 404" },
  { method: "POST", pattern: /^\/api\/rooms\/[^/]+\/read$/, why: "canSeeRoom 收窄；游标按当前 principal 推进" },
  // 0006c1：归档/恢复房间——放行到处理器，处理器内判「主人或房主」（并集）；非授权一律 403
  // （房间在不在都同一响应，不泄存在性）；不提供 DELETE。
  { method: "POST", pattern: /^\/api\/rooms\/[^/]+\/archive$/, why: "主人或房主（并集，处理器内判）；非授权一律 403，不泄存在性" },
  // `/api/events`（SSE 兼容路径）**不在**这里：访客走 WebSocket（`event-socket.ts` 自己有身份闸 + 快照过滤），
  // SSE 是主人的排障通道，按 owner-only 处理（少一条“要记得过滤”的路径）。
  { method: "PUT", pattern: /^\/api\/events\/focus$/, why: "焦点/旁看逐项 canSee(session, read)" },
];

/**
 * 一个请求需要什么权限（**唯一分类实现**）。
 *
 * 顺序：公开 → 访客域 → 明确列出的 principal 端点 → **其余一律 owner**。
 * 新加路由不需要动这里：默认就是 owner-only，想放宽必须显式加到 `PRINCIPAL_SCOPED` 或 `PUBLIC_PATHS`。
 */
export function apiAccessOf(method: string, pathname: string): ApiAccess {
  if (PUBLIC_PATHS.includes(pathname)) return "public";
  if (pathname.startsWith("/api/guest/invite/")) return "public";
  if (pathname.startsWith("/api/guest/")) return "guest-scoped";
  const upper = method.toUpperCase();
  for (const rule of PRINCIPAL_SCOPED) {
    if (rule.method === upper && rule.pattern.test(pathname)) return "principal";
  }
  return "owner";
}

/** 主人之外的人能不能过这道门（`principal` 与 `guest-scoped` 都放行，由处理器再收窄）。 */
export function routeAllows(principal: Principal, method: string, pathname: string): boolean {
  const access = apiAccessOf(method, pathname);
  if (access === "public" || access === "principal" || access === "guest-scoped") return true;
  return isOwnerPrincipal(principal);
}

/**
 * 测试用：把 `PRINCIPAL_SCOPED` 翻译成一条具体路径（`/api/agents` 这类没有参数，可直接用）。
 * 有参数的端点（目前没有）返回 undefined —— 测试会跳过并提示补一条。
 */
export const concretePathOf = (pattern: RegExp): string | undefined => {
  const source = pattern.source.replace(/^\^/, "").replace(/\$$/, "");
  if (/[(){}[\]+*?|\\]/.test(source)) {
    // `(roots|browse|tree|content)` 这类取第一项，其余仍可代表性地测一次
    const first = /\(([a-z|]+)\)/.exec(source)?.[1]?.split("|")[0];
    if (first === undefined) return undefined;
    return source.replace(/\([a-z|]+\)/, first);
  }
  return source;
};
