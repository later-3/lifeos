// 访客 HTTP 外壳（契约 §7）：`/api/guest/*` 的访客段 + 主人段，以及 Agent 对外开关。
//
// 分层（backend 2.6）：本文件只做三件事——解析输入、调共享模块、把结果/错误转成 HTTP。
// 业务判定（码是否可用、用户是否唯一、token 是否有效、scope 是否放行）都在各自模块里，
// 且都能单测；这里不写"如果 A 且 B 则 C"这类分支。
//
// 主人段**没有鉴权**：与全仓现有 `/api/*` 一致（本地 API 无鉴权），公网/鉴权是契约 §0 的后置项。
// 这条已写进 02-design §取舍 4，不允许被当成"已经安全"。
import type { Context, Hono } from "hono";
import { broadcast } from "../events.ts";
import { agentKindOf, readAgent, writeAgent } from "../agents.ts";
import { problem } from "../problem.ts";
import { log } from "../logging.ts";
import { getCookie } from "hono/cookie";
import { clientIp, authenticate, clearGuestCookie, resolveSession, setGuestCookie } from "./auth.ts";
import { countAudit, recordAudit, listAudit } from "./audit.ts";
import { isGuestError, guestError, type GuestError } from "./errors.ts";
import {
  createInvite, countSessionsOfInvite, countUsersOfInvite, inviteProblem, listInvites, readInvite,
  readInviteByCode, revokeInvite, rotateInvite, unrevokeInvite, updateInvite, type Invite, type InviteProblem,
} from "./invites.ts";
import { hasOpenLoginCode, issueLoginCode, verifyLoginCode } from "./login-codes.ts";
import {
  AUTH_RATE_LIMIT, LOGIN_CODE_RATE_LIMIT, MESSAGE_RATE_LIMIT, consumeRateLimit, refundRateLimit,
} from "./rate-limit.ts";
import {
  describeScopes, parseScope, parseScopes, userScopesOf, validateScopes, type InviteScope,
} from "./scope.ts";
import { TOKEN_COOKIE, TOKEN_TTL_DAYS, extendUserTokens, issueToken, revokeToken } from "./tokens.ts";
import {
  assertGuestCanAccess, createGuestSession, listGuestSessionLinks, readGuestSessionLink, rowsOfLinks,
  type GuestSessionLink,
} from "./sessions.ts";
import type { GuestReply, GuestReplyState } from "./messages.ts";
import { decideReply, hasPendingReply, listRepliesForOwner, sendGuestMessage, visibleMessagesOf } from "./messages.ts";
import { getSession, markSessionViewed } from "../agent-host.ts";
import { resolvePrincipal, type Principal } from "../identity.ts";
import { canSee, isOwnerPrincipal } from "../authorize/index.ts";
import {
  approveUser, findRoomMemberForRelogin, findUserByLogin, joinByCode, listGuestUsers, listUsersOfInvite,
  readUser, registerGuestUser, setUserStatus, updateUserEmail, userRoleOf, type GuestUser,
} from "./users.ts";
import { createGrant, grantsOf, type ResourceType } from "../grants.ts";
import { nowIso, openGuestDb, tx } from "./db.ts";
import { isMember, readRoom, roomRegisteredSessionIds, readMembers, roomIdsOfPrincipal, addRoomMember, removeMember } from "../rooms/store.ts";

const json = (error: GuestError) => ({ body: { error: { code: error.code, message: error.message } }, status: error.status });

/**
 * 访客可见的邀请码信息（**不含 id 与 code**：id 会通向无鉴权的主人段，code 就是口令本身）。
 *
 * R3（Task 0055）：邀请码是**容器** —— 同时返回它携带的 Agent 与房间。
 * - `agents`：从 `allowed` 展开（名字查 agent 注册表；查不到给 id，不编）；
 * - `rooms`：从 `invite.rooms` 解析（房被归档 → 该条省略 + warn）；
 * - 旧的 `roomId` / `roomTitle` **保留一个版本**（= rooms[0]），供前端 0034 切换前使用。
 */
async function publicInvite(invite: Invite) {
  const agents = await Promise.all(invite.allowed.map(async (scope) => {
    const agent = await readAgent(scope.agentId).catch(() => undefined);
    return { id: scope.agentId, name: agent?.name ?? scope.agentId, projectId: scope.projectId };
  }));
  const rooms = invite.rooms.flatMap((room) => {
    const record = readRoom(room.roomId);
    if (record === undefined) {
      // 房被归档/删除：省略该条（不 500、不编标题）；主人视角可查日志。
      void log.warn("guest", "publicInvite", "邀请码里的房间已不可见，已从公开探测里省略", {
        details: { inviteId: invite.id, roomId: room.roomId },
      });
      return [];
    }
    return [{ id: record.id, title: record.title }];
  });
  return {
    note: invite.note ?? null,
    // 组名（0071）：只用于显示；未命名 → null（前端按 `name ?? note ?? "未命名组"` 回退）。
    name: invite.name ?? null,
    expiresAt: invite.expiresAt,
    readOnly: invite.readOnly,
    autoReply: invite.autoReply,
    requireApproval: invite.requireApproval,
    revoked: invite.revokedAt !== undefined,
    agents,
    rooms,
    // 兼容旧字段一个版本（前端 0034 切到 agents/rooms 后删）。
    roomId: rooms[0]?.id ?? null,
    roomTitle: rooms[0]?.title ?? null,
  };
}

/** 主人列表里的一行：邀请码本体 + 两个计数（单位写进字段名，api 2.10）。 */
function adminInvite(invite: Invite) {
  return {
    ...invite,
    userCount: countUsersOfInvite(invite.id),
    sessionCount: countSessionsOfInvite(invite.id),
  };
}

/** 对外可见的用户形状（**永不含** token/hash）。 */
function publicUser(user: GuestUser) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    status: user.status,
    createdAt: user.createdAt,
    lastSeenAt: user.lastSeenAt ?? null,
    disabledAt: user.disabledAt ?? null,
  };
}

function inviteProblemMessage(problem: InviteProblem): GuestError {
  const message = problem === "revoked" ? "邀请码已撤销" : problem === "expired" ? "邀请码已过期" : "邀请码可用次数已用完";
  return guestError("invite_invalid", message, 401);
}

async function readJsonBody(c: Context): Promise<Record<string, unknown> | undefined> {
  const raw: unknown = await c.req.json().catch(() => undefined);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  return raw as Record<string, unknown>;
}

/** 注册/登录共用：限流 → 查码 → 判可用。返回错误时调用方直接回包。 */
function gateByCode(c: Context, code: string, action: "register" | "login"): { invite: Invite; key: string } | { error: GuestError } {
  const key = `${action}:${code}:${clientIp(c)}`;
  const limit = consumeRateLimit(key, AUTH_RATE_LIMIT);
  if (!limit.allowed) {
    recordAudit({ action: "rate_limited" });
    c.header("Retry-After", String(Math.ceil(limit.retryAfterMs / 1000)));
    return { error: guestError("rate_limited", "尝试次数过多，请稍后再试", 429) };
  }
  const invite = readInviteByCode(code);
  if (invite === undefined) return { error: guestError("invite_invalid", "邀请码无效", 401) };
  const problemOfInvite = inviteProblem(invite);
  if (problemOfInvite !== undefined) {
    recordAudit({ action: "user_login_failed", inviteId: invite.id });
    return { error: inviteProblemMessage(problemOfInvite) };
  }
  return { invite, key };
}

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

export function registerGuestRoutes(app: Hono): void {
  // 身份/token 相关响应一律不缓存（代理与浏览器都不该留）。
  app.use("/api/guest/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });

  // —— 访客段 ——

  /** 公开探测：这个码现在能不能用（不泄露任何用户信息）。 */
  app.get("/api/guest/invite/:code", async (c) => {
    const invite = readInviteByCode(c.req.param("code"));
    if (invite === undefined) return c.json({ valid: false, reason: "invalid" as const });
    const problemOfInvite = inviteProblem(invite);
    if (problemOfInvite !== undefined) return c.json({ valid: false, reason: problemOfInvite });
    /*
     * 已登录客人再点链接（0033）：已是本房成员 → alreadyMember:true，前端直接进房、不再调注册——
     * 幂等的实现就在这里（重复注册无法验证身份：访客没有密码）。只对**有效码**回答；
     * 非房间码恒 false（形状稳定，前端不需要分支判字段存在）。
     */
    const session = resolveSession(c);
    // 多房间（Task 0055）：**任一**邀请码房间已加入即 alreadyMember（不再只看 rooms[0]）。
    const alreadyMember = !isGuestError(session)
      && invite.rooms.some((room) => isMember(room.roomId, "user", session.user.id));
    return c.json({ valid: true, reason: null, alreadyMember, ...(await publicInvite(invite)) });
  });

  app.post("/api/guest/register", async (c) => {
    const body = await readJsonBody(c);
    if (body === undefined) { const error = json(guestError("invalid_request", "请求体无效", 400)); return c.json(error.body, error.status); }
    const code = str(body.code);
    const username = str(body.username);
    const email = str(body.email);
    if (code === undefined || code.trim() === "") { const error = json(guestError("invalid_request", "需要 code", 400)); return c.json(error.body, error.status); }
    if (username === undefined || email === undefined) { const error = json(guestError("invalid_request", "需要 username 与 email", 400)); return c.json(error.body, error.status); }

    const gate = gateByCode(c, code, "register");
    if ("error" in gate) { const error = json(gate.error); return c.json(error.body, error.status); }

    const result = await registerGuestUser(gate.invite, { username, email });
    if (isGuestError(result)) { const error = json(result); return c.json(error.body, error.status); }

    const issued = issueToken(result.user, result.invite);
    setGuestCookie(c, issued.token, issued.expiresAt);
    recordAudit({ action: "user_register", userId: result.user.id, inviteId: result.invite.id });
    return c.json({
      user: publicUser(result.user),
      invite: await publicInvite(result.invite),
      scopes: await describeScopes(await userScopesOf(result.user.id)),
      // 明文 token 只在这里回这一次（无头客户端拿它走 Bearer；浏览器继续用 cookie，R1-124）。
      token: issued.token,
      expiresAt: issued.expiresAt,
    });
  });

  app.post("/api/guest/login", async (c) => {
    const body = await readJsonBody(c);
    if (body === undefined) { const error = json(guestError("invalid_request", "请求体无效", 400)); return c.json(error.body, error.status); }
    const code = str(body.code);
    const username = str(body.username);
    const email = str(body.email);
    const oneTimeCode = str(body.oneTimeCode);
    if (code === undefined || code.trim() === "") { const error = json(guestError("invalid_request", "需要 code", 400)); return c.json(error.body, error.status); }
    if (username === undefined || email === undefined || oneTimeCode === undefined) {
      const error = json(guestError("invalid_request", "需要 username / email / oneTimeCode", 400));
      return c.json(error.body, error.status);
    }

    const gate = gateByCode(c, code, "login");
    if ("error" in gate) {
      /*
       * P0-2（0033）：码已失效（撤销/过期）但该用户已是本房成员 → 仍放行登录。
       * 判据只有 findActiveRoomMember 一处（active + 成员命中 + 码指向房间）；
       * 不满足则维持原错误。429（限流）不借道：借道不能绕过限流。
       * token 有效期显式给 30 天（tokenExpiry 会取到已过期的码到期 → 签出即过期）。
       */
      const reloginInvite = gate.error.code === "invite_invalid" ? readInviteByCode(code) : undefined;
      const member = reloginInvite !== undefined && inviteProblem(reloginInvite) !== undefined
        ? findRoomMemberForRelogin(reloginInvite, username, email)
        : undefined;
      if (member === undefined || reloginInvite === undefined) {
        const error = json(gate.error);
        return c.json(error.body, error.status);
      }
      if (!member.allowed) {
        // disabled/pending 成员：可行动文案，不是「邀请码已撤销」（否则被禁人只会反复试码）。
        recordAudit({ action: "user_login_failed", userId: member.user.id, inviteId: reloginInvite.id });
        const error = json(guestError(
          member.user.status === "disabled" ? "user_disabled" : "user_pending",
          member.user.status === "disabled" ? "账号已被禁用，请联系主人" : "等待主人批准后即可使用",
          403,
        ));
        return c.json(error.body, error.status);
      }
      const issued = issueToken(
        member.user, reloginInvite, new Date(),
        new Date(Date.now() + TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000).toISOString(),
      );
      setGuestCookie(c, issued.token, issued.expiresAt);
      recordAudit({ action: "user_login", userId: member.user.id, inviteId: reloginInvite.id });
      return c.json({
        user: publicUser(member.user),
        invite: await publicInvite(reloginInvite),
        scopes: await describeScopes(await userScopesOf(member.user.id)),
        token: issued.token,
        expiresAt: issued.expiresAt,
      });
    }

    const user = findUserByLogin(gate.invite.id, username, email);
    if (user === undefined) {
      recordAudit({ action: "user_login_failed", inviteId: gate.invite.id });
      const error = json(guestError("invalid_credentials", "用户名或邮箱与记录不一致", 401));
      return c.json(error.body, error.status);
    }
    if (user.status === "disabled") {
      recordAudit({ action: "user_login_failed", userId: user.id, inviteId: gate.invite.id });
      const error = json(guestError("user_disabled", "账号已被禁用，请联系主人", 403));
      return c.json(error.body, error.status);
    }
    const codeKey = `login-code:${user.id}`;
    const codeLimit = consumeRateLimit(codeKey, LOGIN_CODE_RATE_LIMIT);
    if (!codeLimit.allowed) {
      recordAudit({ action: "rate_limited", userId: user.id, inviteId: gate.invite.id });
      c.header("Retry-After", String(Math.ceil(codeLimit.retryAfterMs / 1000)));
      const error = json(guestError("rate_limited", "登录码尝试次数过多，请稍后再试", 429));
      return c.json(error.body, error.status);
    }
    const verdict = verifyLoginCode(user.id, oneTimeCode);
    if (verdict !== true) {
      recordAudit({ action: "user_login_failed", userId: user.id, inviteId: gate.invite.id });
      const message = verdict === "locked"
        ? "登录码已失效，请让主人重新生成"
        : verdict === "expired" ? "登录码已过期，请让主人重新生成" : "登录码不正确";
      const error = json(guestError("invalid_credentials", message, 401));
      return c.json(error.body, error.status);
    }

    const issued = issueToken(user, gate.invite);
    setGuestCookie(c, issued.token, issued.expiresAt);
    recordAudit({ action: "user_login", userId: user.id, inviteId: gate.invite.id });
    return c.json({
      user: publicUser(user),
      invite: await publicInvite(gate.invite),
      scopes: await describeScopes(await userScopesOf(user.id)),
      // 明文 token 只在这里回这一次（无头客户端拿它走 Bearer；浏览器继续用 cookie，R1-124）。
      token: issued.token,
      expiresAt: issued.expiresAt,
    });
  });

  /** 登出：撤销当前 token 并清 cookie。token 已失效也回成功（幂等）。 */
  app.post("/api/guest/logout", (c) => {
    const session = resolveSession(c);
    if (!isGuestError(session)) {
      revokeToken(session.token);
      recordAudit({ action: "user_logout", userId: session.user.id, inviteId: session.invite.id });
    }
    clearGuestCookie(c);
    return c.json({ ok: true });
  });

  /**
   * 自己的资料。**同样过状态闸门**（契约 §8：disabled → 403 `user_disabled`、pending → 403 `user_pending`）：
   * 访客从 403 的 code/message 就能读出"在等批准 / 被禁用"，比给一个 200 更不容易被界面漏掉。
   */
  app.get("/api/guest/me", async (c) => {
    const session = authenticate(c);
    if (isGuestError(session)) { const error = json(session); return c.json(error.body, error.status); }
    return c.json({
      user: publicUser(session.user),
      invite: await publicInvite(session.invite),
      expiresAt: session.expiresAt,
    });
  });

  app.patch("/api/guest/me", async (c) => {
    const session = authenticate(c);
    if (isGuestError(session)) { const error = json(session); return c.json(error.body, error.status); }
    const body = await readJsonBody(c);
    if (body === undefined) { const error = json(guestError("invalid_request", "请求体无效", 400)); return c.json(error.body, error.status); }
    const email = str(body.email);
    if (email === undefined) {
      const error = json(guestError("invalid_request", "需要 email", 400));
      return c.json(error.body, error.status);
    }
    const updated = updateUserEmail(session.user.id, email);
    if (isGuestError(updated)) { const error = json(updated); return c.json(error.body, error.status); }
    recordAudit({ action: "email_updated", userId: updated.id, inviteId: updated.inviteId });
    return c.json({ user: publicUser(updated) });
  });

  /*
   * 已登录访客凭码**补加入**（R3 · Task 0057，设计 0010/07 Q2）：显式动作，不静默扩权。
   *
   * 鉴权口径：本路径由 `/api/guest/` 前缀规则判定为 `guest-scoped`（`authorize/routes.ts:73`），
   * **不进** `PRINCIPAL_SCOPED`（那条判断在其后，加了是永不命中的死条目——死条目会骗后来的人）。
   *
   * 语义：不 INSERT 用户、不改写 `invite_id`、不消耗名额；rooms 逐个入房（同名闸全过才写），
   * `allowed` 里我还没有的授权补上；失败即一行未写。
   */
  app.post("/api/guest/join", async (c) => {
    const session = authenticate(c);
    if (isGuestError(session)) { const error = json(session); return c.json(error.body, error.status); }
    const body = await readJsonBody(c);
    const code = typeof body?.code === "string" ? body.code.trim() : "";
    if (code === "") {
      const error = json(guestError("invalid_request", "需要 code 字段（邀请码）", 400));
      return c.json(error.body, error.status);
    }
    const joined = await joinByCode(session.user, code);
    if (isGuestError(joined)) { const error = json(joined); return c.json(error.body, error.status); }
    return c.json({ joined: { rooms: joined.rooms, agents: joined.agents }, alreadyMember: joined.alreadyMember });
  });

  app.get("/api/guest/scopes", async (c) => {
    const session = authenticate(c);
    if (isGuestError(session)) { const error = json(session); return c.json(error.body, error.status); }
    // 0073 · B1：scopes 读**用户 grants**（userScopesOf），不再实时读邀请码——改码不影响已注册用户。
    return c.json({ items: await describeScopes(await userScopesOf(session.user.id)) });
  });

  // —— 访客会话（M2a，契约 §3/§7）——
  //
  // 三个端点都在这里：
  // · `POST /sessions`：按 allowed scope 建**普通** Life OS 会话，工具只读四件；
  // · `GET  /sessions`：带 guest cookie → 自己的；**没有** cookie → 主人看全部（可过滤）；
  // · `GET  /sessions/:id`：自己的；越权一律 404（不泄露存在性）。

  app.post("/api/guest/sessions", async (c) => {
    const session = authenticate(c);
    if (isGuestError(session)) { const error = json(session); return c.json(error.body, error.status); }
    const body = await readJsonBody(c);
    if (body === undefined) { const error = json(guestError("invalid_request", "请求体无效", 400)); return c.json(error.body, error.status); }
    const scope = parseScope(body);
    if (scope === undefined) {
      const error = json(guestError("invalid_request", "需要 {agentId, projectId, featureId?, taskId?}", 400));
      return c.json(error.body, error.status);
    }
    if (scope.featureId !== undefined && scope.taskId === undefined) {
      const error = json(guestError("invalid_request", "给了 feature 就必须给 taskId（契约 §1）", 400));
      return c.json(error.body, error.status);
    }
    const created = await createGuestSession(session, scope);
    if (isGuestError(created)) { const error = json(created); return c.json(error.body, error.status); }
    recordAudit({
      action: "session_created", userId: session.user.id, inviteId: session.invite.id,
      agentId: created.link.agentId, projectId: created.link.projectId, sessionId: created.link.sessionId,
    });
    return c.json({ sessionId: created.link.sessionId, session: created.row ?? null }, 201);
  });

  app.get("/api/guest/sessions", async (c) => {
    /*
     * 带 principal 的查询（D2）：**在数据层按身份取**，不在 handler 里 if 两遍。
     *
     * - 主人（本机 local-owner 或登录主人）：自己 Agent 下的**全部**访客会话；
     * - 访客 / 外部用户：只有自己的；
     * - 匿名：身份闸门已经 401（本路由不再有"无 cookie = 主人视角"这条分支 —— 那是 D2 之前的提权口）。
     */
    const principal = resolvePrincipal(c);
    if (principal.kind === "anonymous") {
      const error = json(guestError("identity_required", "需要登录后才能访问", 401));
      return c.json(error.body, error.status);
    }
    if (isOwnerPrincipal(principal)) {
      const all = listGuestSessionLinks({
        ...(c.req.query("user") !== undefined ? { userId: String(c.req.query("user")) } : {}),
        ...(c.req.query("invite") !== undefined ? { inviteId: String(c.req.query("invite")) } : {}),
        ...(c.req.query("agent") !== undefined ? { agentId: String(c.req.query("agent")) } : {}),
      });
      /*
       * 房间私聊**不进「访客」组**（R3-fix · Task 0052，设计 0010 §6.4 / Q3）：
       * 私聊只在房间入口（`GET /api/rooms/:id/sessions`）。判据 = `room_sessions` 有登记行
       * （登记表是唯一判据；**不扫会话文件名**——文件名不是分类事实）。
       * 实测事故：R3 用 `guest_sessions` 存私聊归属后，房主访客列表里冒出 2 条房间私聊（V11）。
       */
      const roomOwned = roomRegisteredSessionIds(all.map((link) => link.sessionId));
      const links = all.filter((link) => !roomOwned.has(link.sessionId));
      const rows = await rowsOfLinks(links);
      return c.json({
        items: links.flatMap((link) => {
          const row = rows.get(link.sessionId);
          return row === undefined ? [] : [{ ...row, guest: guestOf(link) }];
        }),
      });
    }
    /*
     * 非主人：只自己的（`owner_principal` 命中），**并且排除房间会话**（Task 0070 / reviewer A-8）。
     * 判据与房主分支**同一条**：`room_sessions` 有登记行（`roomRegisteredSessionIds`，登记表是唯一判据，
     * 不扫文件名）。房间私聊的入口在房间视图（`GET /api/rooms/:id/sessions`），不在访客左栏的普通列表里。
     * 0052 当时的「先不动」在这里显式取代：产品语义已拍板（A-8）。
     */
    const mine = principal.kind === "user" || principal.kind === "guest" ? `user:${principal.userId}` : undefined;
    const all = mySessionLinks(mine);
    const roomOwned = roomRegisteredSessionIds(all.map((link) => link.sessionId));
    const links = all.filter((link) => !roomOwned.has(link.sessionId));
    const rows = await rowsOfLinks(links);
    return c.json({ items: rowsInOrder(links, rows) });
  });

  app.get("/api/guest/sessions/:id", async (c) => {
    const session = authenticate(c);
    if (isGuestError(session)) { const error = json(session); return c.json(error.body, error.status); }
    const link = await assertGuestCanAccess(session, c.req.param("id"));
    if (isGuestError(link)) { const error = json(link); return c.json(error.body, error.status); }
    /*
     * 已读（R3-P2 · Task 0050，设计 §12.4）：**读接口**写已读，且只写自己的。
     * 传 `user:<自己>` —— `markSessionViewed` 内部按 `owner_principal` 收口（别人的会话不写）。
     */
    markSessionViewed(link.agentId, link.sessionId, new Date().toISOString(), link.projectId, `user:${session.user.id}`);
    const rows = await rowsOfLinks([link]);
    const row = rows.get(link.sessionId);
    if (row === undefined) {
      // 索引在、会话文件不在 = 会话被主人删了；对访客仍是"找不到"（不泄露删除动作）。
      const error = json(guestError("session_not_found", "找不到这个会话", 404));
      return c.json(error.body, error.status);
    }
    /*
     * 三态（0058 · G3）：`activity.state === "running"` = Agent 还在跑（`SessionRow` 既有字段）；
     * `pendingReply` = 回复已生成、在 `guest_replies` 里等主人批准；两者都不 = 已回可读（或还没问过）。
     * 加法字段：只加在访客详情，不改共享 `SessionRow`/列表形状（api 2.7）。
     * T5a · 0074：属主是 **human** 的会话 `pendingReply` 恒 false（人没有"待批准"）——字段必须在（形状不变）。
     */
    const ownerEntity = await readAgent(link.agentId).catch(() => undefined);
    const isHuman = ownerEntity !== undefined && agentKindOf(ownerEntity) === "human";
    return c.json({ ...row, pendingReply: isHuman ? false : hasPendingReply(link.sessionId) });
  });

  // —— 访客消息（M2b，契约 §4）——
  //
  // 只有两条：发（202 立刻回，后台跑一轮）与读（自己的 user + 已批准回复；pending 不出现）。
  // 审批/改稿/拒绝、未读、主人 UI 属于 M3/M4，不在这里。

  app.post("/api/guest/sessions/:id/messages", async (c) => {
    const session = authenticate(c);
    if (isGuestError(session)) { const error = json(session); return c.json(error.body, error.status); }
    const link = await assertGuestCanAccess(session, c.req.param("id"));
    if (isGuestError(link)) { const error = json(link); return c.json(error.body, error.status); }
    const body = await readJsonBody(c);
    const text = body === undefined ? undefined : str(body.text);
    if (text === undefined || text.trim() === "") {
      const error = json(guestError("invalid_request", "需要非空的 text", 400));
      return c.json(error.body, error.status);
    }
    /*
     * 发消息限流（M3 · G8）：每 guest user 每分钟 20 条（依据见 `rate-limit.ts` 的 `MESSAGE_RATE_LIMIT` 注释）。
     * 放在归属校验**之后**：越权请求先得 404，不该消耗自己的额度，也不该让别人能替你打满额度。
     */
    const quotaKey = `guest-message:${session.user.id}`;
    const quota = consumeRateLimit(quotaKey, MESSAGE_RATE_LIMIT);
    if (!quota.allowed) {
      recordAudit({ action: "rate_limited", userId: session.user.id, inviteId: session.invite.id, sessionId: link.sessionId });
      c.header("Retry-After", String(Math.ceil(quota.retryAfterMs / 1000)));
      const error = json(guestError("rate_limited", "发得太快了，稍等一会儿再试", 429));
      return c.json(error.body, error.status);
    }
    const sent = await sendGuestMessage(session, link, text.trim());
    if (isGuestError(sent)) {
      // 只有"真的开跑"才该消耗额度：409（会话正在回复）那次没发出消息，退回去。
      if (sent.code === "session_running") refundRateLimit(quotaKey);
      const error = json(sent);
      return c.json(error.body, error.status);
    }
    return c.json({ messageId: sent.messageId, state: sent.state }, 202);
  });

  app.get("/api/guest/sessions/:id/messages", async (c) => {
    const session = authenticate(c);
    if (isGuestError(session)) { const error = json(session); return c.json(error.body, error.status); }
    const link = await assertGuestCanAccess(session, c.req.param("id"));
    if (isGuestError(link)) { const error = json(link); return c.json(error.body, error.status); }
    const state = await getSession(link.agentId, link.sessionId);
    if (state === undefined) {
      const error = json(guestError("session_not_found", "找不到这个会话", 404));
      return c.json(error.body, error.status);
    }
    // T5a · 0074：human 属主的会话，"其余 speaker"按 assistant 投影（人的回复 / AI 送达）。
    return c.json({ items: await visibleMessagesOf(state, session.user.id, link.agentId) });
  });

  // —— 主人段（本地；无鉴权，见文件头）——

  /*
   * 主人**直接添加一个访客用户**（T4b/c · 0071；reviewer 0011 §2 选 2）。
   *
   * 为什么处理器里**必须** requireOwner：`/api/guest/*` 前缀在 `authorize/routes.ts:80` 归 guest-scoped，
   * 访客 Bearer 也能进到这个处理器；不判主人就等于"任何访客都能给自己造新用户"。
   *
   * 为什么仍要 `inviteId`：用户的 `invite_id`、role、allowed/rooms 都得从码上取；
   * "不选码"等于要造一套新的授权来源（T7 的事）。
   *
   * 实现**复用 `registerGuestUser`**（唯一写入口）：重读码 / 查重 / INSERT / 占名额 / 入房 / 落 grants 全不动，
   * 只加 `ownerCreated`（主人的动作本身就是批准 → 直接 active）。
   */
  app.post("/api/guest/users", async (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const body = await readJsonBody(c);
    if (body === undefined) { const error = json(guestError("invalid_request", "请求体无效", 400)); return c.json(error.body, error.status); }
    const inviteId = str(body.inviteId)?.trim() ?? "";
    const username = str(body.username);
    const email = str(body.email);
    if (inviteId === "") {
      const error = json(guestError("invalid_request", "需要 inviteId（邀请码 id，不是 12 位码）", 400));
      return c.json(error.body, error.status);
    }
    if (username === undefined || email === undefined) {
      const error = json(guestError("invalid_request", "需要 username 与 email", 400));
      return c.json(error.body, error.status);
    }
    const invite = readInvite(inviteId);
    if (invite === undefined) {
      const error = json(guestError("invite_not_found", "找不到这个邀请码", 404));
      return c.json(error.body, error.status);
    }
    /*
     * 码不可用 → **409**（不是注册接口的 401/403）：这是"码当前的状态冲突"，与"用户已存在"同一档；
     * 事务内 race（读码后刚好被撤销/用尽）由 `registerGuestUser` 返回 `invite_invalid(401)`，
     * 这里同样映射成 409，两种路径给客户端同一码。
     */
    const problemOfInvite = inviteProblem(invite);
    if (problemOfInvite !== undefined) {
      const error = json(inviteProblemMessage(problemOfInvite));
      return c.json(error.body, 409);
    }
    const created = await registerGuestUser(invite, { username, email, ownerCreated: true });
    if (isGuestError(created)) {
      const status = created.code === "invite_invalid" ? 409 : created.status;
      const error = json(created);
      return c.json(error.body, status);
    }
    recordAudit({ action: "user_created", userId: created.user.id, inviteId: invite.id });
    return c.json({ user: publicUser(created.user) }, 201);
  });

  /*
   * 用户级 PATCH（0073 · B3，owner-only）：**全量替换**该用户的授权 scopes。
   *
   * - 同一事务（tx）：validateScopes 失败/任一写入失败 → 全部回滚，不留半份；
   * - 删除范围 resource_type IN ('agent','project','feature','task')，**只保留 session/tool**（会话绑定不动）；
   * - "拒空"拆开：scopes: [] 允许（= 收回全部授权，session/tool 保留）；字段缺失才 400；
   * - role：**全行同 role**（body.role ?? 该用户当前 userRoleOf）——v1 就是"每用户一个角色"，不做按行 role；
   * - diff 审计：只写增减数量与 role，不写 id 清单（与"审计不写内容"一致）。
   */
  app.patch("/api/guest/users/:id/scopes", async (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const userId = c.req.param("id") ?? "";
    const target = readUser(userId);
    if (target === undefined) { const error = json(guestError("user_not_found", "找不到这个访客用户", 404)); return c.json(error.body, 404); }
    const body = await readJsonBody(c);
    if (body === undefined || body.scopes === undefined || !Array.isArray(body.scopes)) {
      const error = json(guestError("invalid_request", "需要 scopes 数组（空数组 = 收回全部授权）", 400));
      return c.json(error.body, 400);
    }
    const parsed = parseScopes(body.scopes);
    if (parsed === undefined) {
      const error = json(guestError("invalid_request", "scopes 需为 [{agentId, projectId, featureId?, taskId?}]", 400));
      return c.json(error.body, 400);
    }
    if (parsed.length > 0) {
      const scopeIssue = await validateScopes(parsed);
      if (scopeIssue !== undefined) { const error = json(scopeIssue); return c.json(error.body, error.status); }
    }
    const role = body.role === "viewer" || body.role === "editor" || body.role === "runner" ? body.role : userRoleOf(userId);
    const db = openGuestDb();
    const before = grantsOf("user", userId).filter((grant) => REPLACE_RESOURCE_TYPES.includes(grant.resourceType));
    const beforeKeys = new Set(before.map((grant) => grant.resourceType + ":" + grant.resourceId));
    try {
      tx(db, () => {
        db.prepare(
          "DELETE FROM grants WHERE principal_type = 'user' AND principal_id = ?"
          + " AND resource_type IN ('agent','project','feature','task')",
        ).run(userId);
        for (const scope of parsed) {
          createGrant({ resourceType: "agent", resourceId: scope.agentId, principalType: "user", principalId: userId, role });
          createGrant({ resourceType: "project", resourceId: scope.agentId + "/" + scope.projectId, principalType: "user", principalId: userId, role });
          if (scope.featureId !== undefined) {
            createGrant({ resourceType: "feature", resourceId: scope.agentId + "/" + scope.projectId + "/" + scope.featureId, principalType: "user", principalId: userId, role });
            if (scope.taskId !== undefined) {
              createGrant({ resourceType: "task", resourceId: scope.agentId + "/" + scope.projectId + "/" + scope.featureId + "/" + scope.taskId, principalType: "user", principalId: userId, role });
            }
          }
        }
      });
    } catch (error) {
      void log.error("guest", "patchScopes", "替换用户授权失败（已回滚）", {
        details: { userId, message: error instanceof Error ? error.message : String(error) },
      });
      const fail = json(guestError("invalid_request", "替换授权失败（未做任何变更）", 400));
      return c.json(fail.body, 400);
    }
    const after = grantsOf("user", userId).filter((grant) => REPLACE_RESOURCE_TYPES.includes(grant.resourceType));
    const afterKeys = new Set(after.map((grant) => grant.resourceType + ":" + grant.resourceId));
    let added = 0;
    let removed = 0;
    for (const key of afterKeys) if (!beforeKeys.has(key)) added += 1;
    for (const key of beforeKeys) if (!afterKeys.has(key)) removed += 1;
    recordAudit({
      action: "user_scopes_updated", userId, inviteId: target.inviteId,
      detail: "agents=+" + String(added) + "/-" + String(removed) + " role=" + role,
    });
    return c.json({ ok: true, scopes: await describeScopes(await userScopesOf(userId)), role });
  });

  /*
   * 用户级 PATCH 房间（0073 · B3，owner-only）：**全量替换**该用户的 room_members。
   * 走 addRoomMember / removeMember（不直接写表）；逐房校验存在性；diff 审计只写数量。
   */
  app.patch("/api/guest/users/:id/rooms", async (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const userId = c.req.param("id") ?? "";
    const target = readUser(userId);
    if (target === undefined) { const error = json(guestError("user_not_found", "找不到这个访客用户", 404)); return c.json(error.body, 404); }
    const body = await readJsonBody(c);
    if (body === undefined || body.rooms === undefined || !Array.isArray(body.rooms)
        || body.rooms.some((item) => typeof item !== "string")) {
      const error = json(guestError("invalid_request", "需要 rooms 字符串数组（空数组 = 退出全部房间）", 400));
      return c.json(error.body, 400);
    }
    const wanted = [...new Set((body.rooms as string[]).map((item) => item.trim()).filter((item) => item !== ""))];
    for (const roomId of wanted) {
      if (readRoom(roomId) === undefined) {
        const error = json(guestError("invalid_request", "房间不存在：" + roomId, 400));
        return c.json(error.body, 400);
      }
    }
    const currentRooms = roomIdsOfPrincipal("user", userId);
    let added = 0;
    let removed = 0;
    for (const roomId of wanted) {
      if (!currentRooms.includes(roomId)) {
        const result = await addRoomMember({ roomId, principalType: "user", principalId: userId });
        if (result.ok) added += 1;
      }
    }
    for (const roomId of currentRooms) {
      if (!wanted.includes(roomId)) {
        removeMember({ roomId, principalType: "user", principalId: userId });
        removed += 1;
      }
    }
    recordAudit({
      action: "user_rooms_updated", userId, inviteId: target.inviteId,
      detail: "rooms=+" + String(added) + "/-" + String(removed),
    });
    return c.json({ ok: true, rooms: wanted });
  });

  app.get("/api/guest/invites", (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    return c.json({ items: listInvites().map(adminInvite) });
  });

  app.post("/api/guest/invites", async (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const body = await readJsonBody(c);
    if (body === undefined) { const error = json(guestError("invalid_request", "请求体无效", 400)); return c.json(error.body, error.status); }
    // 房间码的 HTTP 唯一入口是 /api/rooms/:id/share（0033）：roomId 出现在这里必须显式拒绝，
    // 不能静默忽略（忽略会让房主以为建了房间码实际建了普通码——错误可见，backend 2.9）。
    if (body.roomId !== undefined) {
      const error = json(guestError("invalid_request", "房间邀请码请用 POST /api/rooms/:id/share（两者互斥）", 400));
      return c.json(error.body, error.status);
    }
    const scopes: InviteScope[] | undefined = parseScopes(body.allowed);
    if (scopes === undefined) {
      const error = json(guestError("invalid_request", "allowed 需为 [{agentId, projectId, featureId?, taskId?}]", 400));
      return c.json(error.body, error.status);
    }
    const scopeIssue = await validateScopes(scopes);
    if (scopeIssue !== undefined) { const error = json(scopeIssue); return c.json(error.body, error.status); }
    const maxUsesRaw = body.maxUses;
    if (maxUsesRaw !== undefined && maxUsesRaw !== null && typeof maxUsesRaw !== "number") {
      const error = json(guestError("invalid_request", "maxUses 需为数字或 null", 400));
      return c.json(error.body, error.status);
    }
    if (body.name !== undefined && body.name !== null && typeof body.name !== "string") {
      const error = json(guestError("invalid_request", "name 需为字符串", 400));
      return c.json(error.body, error.status);
    }
    const created = createInvite({
      allowed: scopes,
      ...(str(body.note) !== undefined ? { note: str(body.note) as string } : {}),
      ...(str(body.name) !== undefined ? { name: str(body.name) as string } : {}),
      ...(str(body.expiresAt) !== undefined ? { expiresAt: str(body.expiresAt) as string } : {}),
      ...(typeof maxUsesRaw === "number" ? { maxUses: maxUsesRaw } : {}),
      ...(typeof body.autoReply === "boolean" ? { autoReply: body.autoReply } : {}),
      ...(typeof body.requireApproval === "boolean" ? { requireApproval: body.requireApproval } : {}),
      ...(body.role === "viewer" || body.role === "editor" || body.role === "runner" ? { role: body.role } : {}),
    });
    if (body.role !== undefined && body.role !== "viewer" && body.role !== "editor" && body.role !== "runner") {
      const error = json(guestError("invalid_request", "role 只能是 viewer / editor / runner", 400));
      return c.json(error.body, error.status);
    }
    if (isGuestError(created)) { const error = json(created); return c.json(error.body, error.status); }
    recordAudit({ action: "invite_created", inviteId: created.id });
    return c.json(adminInvite(created), 201);
  });

  app.patch("/api/guest/invites/:id", async (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const id = c.req.param("id");
    const body = await readJsonBody(c);
    if (body === undefined) { const error = json(guestError("invalid_request", "请求体无效", 400)); return c.json(error.body, error.status); }
    let scopes: InviteScope[] | undefined;
    if (body.allowed !== undefined) {
      const parsed = parseScopes(body.allowed);
      if (parsed === undefined) {
        const error = json(guestError("invalid_request", "allowed 需为 [{agentId, projectId, featureId?, taskId?}]", 400));
        return c.json(error.body, error.status);
      }
      const scopeIssue = await validateScopes(parsed);
      if (scopeIssue !== undefined) { const error = json(scopeIssue); return c.json(error.body, error.status); }
      scopes = parsed;
    }
    if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
      const error = json(guestError("invalid_request", "note 需为字符串或 null", 400));
      return c.json(error.body, error.status);
    }
    if (body.name !== undefined && body.name !== null && typeof body.name !== "string") {
      const error = json(guestError("invalid_request", "name 需为字符串或 null", 400));
      return c.json(error.body, error.status);
    }
    if (body.maxUses !== undefined && body.maxUses !== null && typeof body.maxUses !== "number") {
      const error = json(guestError("invalid_request", "maxUses 需为数字或 null", 400));
      return c.json(error.body, error.status);
    }
    const updated = updateInvite(id, {
      ...(body.note === null || typeof body.note === "string" ? { note: body.note } : {}),
      ...(body.name === null || typeof body.name === "string" ? { name: body.name } : {}),
      ...(str(body.expiresAt) !== undefined ? { expiresAt: str(body.expiresAt) as string } : {}),
      ...(body.maxUses === null || typeof body.maxUses === "number" ? { maxUses: body.maxUses } : {}),
      ...(scopes !== undefined ? { allowed: scopes } : {}),
      ...(typeof body.autoReply === "boolean" ? { autoReply: body.autoReply } : {}),
      ...(typeof body.requireApproval === "boolean" ? { requireApproval: body.requireApproval } : {}),
      ...(body.role === "viewer" || body.role === "editor" || body.role === "runner" ? { role: body.role } : {}),
    });
    if (isGuestError(updated)) { const error = json(updated); return c.json(error.body, error.status); }
    let after = updated;
    if (typeof body.revoked === "boolean" && body.revoked !== (updated.revokedAt !== undefined)) {
      const toggled = body.revoked ? revokeInvite(id) : unrevokeInvite(id);
      if (isGuestError(toggled)) { const error = json(toggled); return c.json(error.body, error.status); }
      after = toggled;
      recordAudit({ action: body.revoked ? "invite_revoked" : "invite_unrevoked", inviteId: id });
    }
    // B1：把这次实际生效的变更写成摘要（只列真给了的字段，按固定顺序，便于 grep）。
    const changed: string[] = [];
    if (body.role !== undefined) changed.push(`role=${after.role}`);
    if (body.autoReply !== undefined) changed.push(`autoReply=${after.autoReply}`);
    if (body.requireApproval !== undefined) changed.push(`requireApproval=${after.requireApproval}`);
    if (body.maxUses !== undefined) changed.push(`maxUses=${after.maxUses ?? "unlimited"}`);
    if (body.expiresAt !== undefined) changed.push(`expiresAt=${after.expiresAt}`);
    if (body.note !== undefined) changed.push("note=edited");
    if (body.name !== undefined) changed.push(`name=${body.name === null || body.name === "" ? "cleared" : "edited"}`);
    if (body.allowed !== undefined) changed.push(`allowed=${after.allowed.length}`);
    recordAudit({ action: "invite_updated", inviteId: id, ...(changed.length > 0 ? { detail: changed.join(" ") } : {}) });
    return c.json(adminInvite(after));
  });

  /** 契约 §7：删除 = 撤销（不物理删行：审计与用户归属还要能反查）。 */
  app.delete("/api/guest/invites/:id", (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const revoked = revokeInvite(c.req.param("id"));
    if (isGuestError(revoked)) { const error = json(revoked); return c.json(error.body, error.status); }
    recordAudit({ action: "invite_revoked", inviteId: revoked.id });
    return c.json(adminInvite(revoked));
  });

  app.post("/api/guest/invites/:id/rotate", (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const rotated = rotateInvite(c.req.param("id"));
    if (isGuestError(rotated)) { const error = json(rotated); return c.json(error.body, error.status); }
    recordAudit({ action: "invite_rotated", inviteId: rotated.id });
    return c.json(adminInvite(rotated));
  });

  app.post("/api/guest/invites/:id/revoke", (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const revoked = revokeInvite(c.req.param("id"));
    if (isGuestError(revoked)) { const error = json(revoked); return c.json(error.body, error.status); }
    recordAudit({ action: "invite_revoked", inviteId: revoked.id });
    return c.json(adminInvite(revoked));
  });

  app.get("/api/guest/invites/:id/users", (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const id = c.req.param("id");
    if (readInvite(id) === undefined) {
      const error = json(guestError("invite_not_found", "找不到这个邀请码", 404));
      return c.json(error.body, error.status);
    }
    return c.json({ items: listUsersOfInvite(id).map((user) => ({ ...publicUser(user), hasLoginCode: hasOpenLoginCode(user.id) })) });
  });

  /**
   * 主人段的全量用户列表（前端设置页 `guest-admin.tsx` 的 `listUsers()` 就调它）。
   *
   * 之前只有 `/invites/:id/users`，于是前端这个请求命中 SPA 回退 → **200 + HTML** → `response.json()` 抛错
   * → `Promise.all([listInvites(), listUsers()])` 整体 reject → 整页「连不上服务器」。
   *
   * `?invite=<id>` 缺省 = 全部；**未知 invite 返回空数组**（不是 404）：它是一次列表过滤，不是一个资源定位。
   */
  app.get("/api/guest/users", async (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const inviteId = c.req.query("invite");
    const users = listGuestUsers(inviteId === undefined || inviteId === "" ? undefined : String(inviteId));
    /*
     * 0076 · B4：每行补 scopes/role/rooms——**两个 PATCH 的读面**（写得进也要看得见）。
     * 三者全部复用既有实现（userScopesOf 是 0073 的唯一转换层、userRoleOf 从 grants 最弱、
     * roomIdsOfPrincipal 读 room_members），不在路由里再拼；用户几十量级，逐用户两次读可接受，
     * 不造缓存/新表（rooms 的 room_members 表本身就是索引，无全表扫描）。
     */
    const items = [];
    for (const user of users) {
      items.push({
        ...publicUser(user),
        inviteId: user.inviteId,
        scopes: await userScopesOf(user.id),
        role: userRoleOf(user.id),
        rooms: roomIdsOfPrincipal("user", user.id),
      });
    }
    return c.json({ items });
  });

  app.post("/api/guest/users/:id/disable", (c) => setStatusRoute(c, "disabled"));
  app.post("/api/guest/users/:id/enable", (c) => setStatusRoute(c, "active"));

  /** 契约 §1 的 `requireApproval` 出口：把 pending 用户转为 active（§7 未列，缺了它 pending 用户永远进不来）。 */
  app.post("/api/guest/users/:id/approve", (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const approved = approveUser(c.req.param("id"));
    if (isGuestError(approved)) { const error = json(approved); return c.json(error.body, error.status); }
    recordAudit({ action: "user_approved", userId: approved.id, inviteId: approved.inviteId });
    return c.json(publicUser(approved));
  });

  /**
   * 延长访客 token 有效期（0059）：`{days}` 正整数，把该用户**当前有效**的 token 到期改成
   * `max(now, 原到期) + days 天`（逐条，同一事务）。实现在 `tokens.ts` 的 `extendUserTokens` ——
   * Agent 工具 `lifeos_guest_extend_token` 调的就是同一个函数（不是第二份）。
   *
   * owner-only：本域在授权表里是 `guest-scoped`（处理器自判），所以靠 `requireOwner` 守（访客 Bearer → 403）。
   * 不改邀请码：`verifyToken` 只看 token 自身到期（tokens.ts 头注）。
   */
  app.post("/api/guest/users/:id/extend-token", async (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const body = await readJsonBody(c);
    const result = extendUserTokens(c.req.param("id") ?? "", body?.days);
    if (isGuestError(result)) { const error = json(result); return c.json(error.body, error.status); }
    recordAudit({
      action: "token_extended", userId: result.userId, inviteId: result.inviteId, detail: `days=${String(body?.days)}`,
    });
    return c.json({ userId: result.userId, expiresAt: result.expiresAt, tokens: result.tokens });
  });

  /** 主人生成一次性登录码：明文**只在这里出现一次**。 */
  app.post("/api/guest/users/:id/login-code", (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const user = readUser(c.req.param("id"));
    if (user === undefined) {
      const error = json(guestError("user_not_found", "找不到这个访客用户", 404));
      return c.json(error.body, error.status);
    }
    if (user.status === "disabled") {
      const error = json(guestError("user_disabled", "用户已禁用，先恢复再生成登录码", 409));
      return c.json(error.body, error.status);
    }
    const issued = issueLoginCode(user.id);
    recordAudit({ action: "login_code_issued", userId: user.id, inviteId: user.inviteId });
    return c.json({ code: issued.code, expiresAt: issued.expiresAt });
  });

  /**
   * 审计（D3）：`?limit=&offset=&invite=&action=&userId=`，返回 `{ items, total }`。
   *
   * 形状按前端 P3 的需要裁剪到六列（id/action/userId/inviteId/sessionId/createdAt）+ `total`；
   * `invite` 与 `inviteId` 两个参数名都收（历史调用点用的是后者）。
   */
  app.get("/api/guest/audit", (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const limitRaw = Number(c.req.query("limit"));
    const offsetRaw = Number(c.req.query("offset"));
    const inviteParam = c.req.query("invite") ?? c.req.query("inviteId");
    const filter = {
      ...(c.req.query("userId") !== undefined ? { userId: String(c.req.query("userId")) } : {}),
      ...(inviteParam !== undefined ? { inviteId: String(inviteParam) } : {}),
      ...(c.req.query("action") !== undefined ? { action: String(c.req.query("action")) } : {}),
      ...(c.req.query("agent") !== undefined ? { agentId: String(c.req.query("agent")) } : {}),
    };
    const items = listAudit({
      ...filter,
      ...(Number.isFinite(limitRaw) && limitRaw > 0 ? { limit: limitRaw } : {}),
      ...(Number.isFinite(offsetRaw) && offsetRaw > 0 ? { offset: offsetRaw } : {}),
    }).map((entry) => ({
      id: entry.id,
      action: entry.action,
      userId: entry.userId ?? null,
      inviteId: entry.inviteId ?? null,
      agentId: entry.agentId ?? null,
      sessionId: entry.sessionId ?? null,
      createdAt: entry.createdAt,
      // B1：变更摘要（`enabled=true` / `role=runner` …）。前端不再展示，留给 CLI 与以后。
      detail: entry.detail ?? null,
    }));
    return c.json({ items, total: countAudit(filter) });
  });

  // —— 审批（M3，契约 §4）：待批准列表 / 批准（可改稿）/ 拒绝 ——
  //
  // 全部在主人段（本机、无鉴权，与其余 `/api/guest/*` 管理接口同一档）。
  // **改稿只改 projection**（`guest_replies.text`），不回写 session 文件 —— 会话文件仍是唯一事实源。

  app.get("/api/guest/replies", (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const wanted = parseReplyState(c.req.query("state"));
    if (wanted === "invalid") {
      const error = json(guestError("invalid_request", "state 只能是 pending / approved / rejected / failed / all", 400));
      return c.json(error.body, error.status);
    }
    const limitRaw = Number(c.req.query("limit"));
    const replies = listRepliesForOwner({
      // `?state=` 缺省 = pending（主人打开"待批准"就是这个意图）；`state=all` 表示不筛。
      ...(wanted !== undefined ? { state: wanted } : {}),
      ...(c.req.query("session") !== undefined ? { sessionId: String(c.req.query("session")) } : {}),
      ...(c.req.query("user") !== undefined ? { userId: String(c.req.query("user")) } : {}),
      ...(c.req.query("invite") !== undefined ? { inviteId: String(c.req.query("invite")) } : {}),
      ...(Number.isFinite(limitRaw) && limitRaw > 0 ? { limit: limitRaw } : {}),
    });
    return c.json({ items: replies.map((reply) => withGuestContext(reply)) });
  });

  app.post("/api/guest/replies/:id/approve", async (c) => decideReplyRoute(c, "approved"));
  app.post("/api/guest/replies/:id/reject", async (c) => decideReplyRoute(c, "rejected"));

  // —— Agent 对外开关（契约 §1/§7：allowed 必须引用已开放 Agent）——
  app.put("/api/agents/:id/external", async (c) => {
    const owner = requireOwner(c);
    if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
    const id = c.req.param("id");
    const agent = await readAgent(id);
    if (agent === undefined) {
      const error = problem("agent_not_found", "找不到这个 Agent", 404);
      return c.json(error.body, error.status);
    }
    const body = await readJsonBody(c);
    if (body === undefined || typeof body.enabled !== "boolean") {
      const error = problem("invalid_request", "需要 enabled: boolean", 400);
      return c.json(error.body, error.status);
    }
    const updated = { ...agent, external: { enabled: body.enabled } };
    await writeAgent(updated);
    // B1：记下"开成了什么"——否则事后只看得到"调整过对外"，看不到是开还是关。
    recordAudit({ action: "agent_external_changed", agentId: id, detail: `enabled=${body.enabled}` });
    // 跨 Agent 的配置变更 → 广播（api 2.6：写层闭环，不靠轮询）。
    broadcast({ type: "agents_changed" });
    return c.json(updated);
  });
}

/** 某个主体自己的会话（按 `owner_principal`，D2 起读侧以它为准）。 */
function mySessionLinks(ownerPrincipal: string | undefined): GuestSessionLink[] {
  if (ownerPrincipal === undefined) return [];
  return listGuestSessionLinks().filter((link) => (link.ownerPrincipal ?? `user:${link.userId}`) === ownerPrincipal);
}

/** 访客自己的列表：按索引顺序（最后活跃倒序）出行；还没落盘的会话跳过（不造空行）。 */
function rowsInOrder(links: readonly GuestSessionLink[], rows: Awaited<ReturnType<typeof rowsOfLinks>>) {
  return links.flatMap((link) => {
    const row = rows.get(link.sessionId);
    return row === undefined ? [] : [row];
  });
}

/** 主人视角的关联信息（谁、哪个邀请码带来的）。 */
function guestOf(link: GuestSessionLink) {
  // `username` 是主人侧「访客」组里那行用户名的唯一来源：只带了 userId 的话界面是空白（演示实例实测）。
  // 读不到给 `null`，不回落到 id、也不猜（与 `withGuestContext()` 同一纪律）。
  const username = readUser(link.userId)?.username ?? null;
  return {
    userId: link.userId,
    username,
    inviteId: link.inviteId,
    ...(link.featureId !== undefined ? { featureId: link.featureId } : {}),
    ...(link.taskId !== undefined ? { taskId: link.taskId } : {}),
    createdAt: link.createdAt,
    lastActiveAt: link.lastActiveAt,
  };
}

/**
 * `?state=` 解析：缺省 pending；`all` = 不筛；其余必须是投影的四个状态之一。
 * 非法值回 `"invalid"`（路由转 400）—— 静默当成 pending 会让"我筛 approved 却看到待批准"没法解释。
 */
function parseReplyState(raw: string | undefined): GuestReplyState | "invalid" | undefined {
  if (raw === undefined || raw === "pending") return "pending";
  if (raw === "all") return undefined;
  return raw === "approved" || raw === "rejected" || raw === "failed" ? raw : "invalid";
}

/**
 * 审批/拒绝共用的外壳：解析 `{text?}` → `decideReply()` → 回包 + 审计。
 * 两条路由只差一个决策值（与 disable/enable 同一手法，避免两份分支）。
 */
async function decideReplyRoute(c: Context, decision: "approved" | "rejected") {
  const body = await readJsonBody(c);
  if (body !== undefined && body.text !== undefined && typeof body.text !== "string") {
    const error = json(guestError("invalid_request", "text 需为字符串（省略 = 不改稿）", 400));
    return c.json(error.body, error.status);
  }
  const decided = decideReply(c.req.param("id") ?? "", decision, {
    ...(typeof body?.text === "string" ? { text: body.text } : {}),
    by: "owner",
  });
  if (isGuestError(decided)) { const error = json(decided); return c.json(error.body, error.status); }
  const link = readGuestSessionLink(decided.sessionId);
  recordAudit({
    action: decision === "approved" ? "reply_approved" : "reply_rejected",
    ...(link !== undefined ? { userId: link.userId, inviteId: link.inviteId } : {}),
    sessionId: decided.sessionId,
  });
  return c.json(withGuestContext(decided));
}

/**
 * 一条投影 + 谁/哪个码（主人界面要显示"张三 通过「给张三」"）。
 * 归属取 `guest_sessions` 索引；索引缺失（会话被删）时只给 id，不编名字。
 */
function withGuestContext(reply: GuestReply) {
  const link = readGuestSessionLink(reply.sessionId);
  const user = link === undefined ? undefined : readUser(link.userId);
  const invite = link === undefined ? undefined : readInvite(link.inviteId);
  return {
    id: reply.id,
    sessionId: reply.sessionId,
    text: reply.text,
    state: reply.state,
    createdAt: reply.createdAt,
    ...(reply.approvedAt !== undefined ? { approvedAt: reply.approvedAt } : {}),
    ...(reply.approvedBy !== undefined ? { approvedBy: reply.approvedBy } : {}),
    user: link === undefined ? null : { id: link.userId, username: user?.username ?? link.userId },
    invite: link === undefined ? null : { id: link.inviteId, note: invite?.note ?? null },
  };
}

/**
 * 主人段守卫（D2）：只有"主人"能调管理接口。
 *
 * 为什么在 D2 补：身份闸门放行 `guest` 之后，管理接口若不判角色，访客就能自己建邀请码/看全部用户。
 * 任务书只点名四个**列表**接口，但"能看的列表"与"能改的管理"必须同一档，否则等于留后门。
 */
/** PATCH scopes 时会被**替换**的资源类型（session/tool 是会话绑定，保留）。 */
const REPLACE_RESOURCE_TYPES: readonly ResourceType[] = ["agent", "project", "feature", "task"];

function requireOwner(c: Context): { ok: true; principal: Principal } | { ok: false; error: GuestError } {
  const principal = resolvePrincipal(c);
  if (isOwnerPrincipal(principal)) return { ok: true, principal };
  return { ok: false, error: guestError("forbidden", "只有主人可以访问这个接口", 403) };
}

/** disable/enable 共用的外壳（两条路由只差一个状态值）。 */
function setStatusRoute(c: Context, status: "active" | "disabled") {
  const owner = requireOwner(c);
  if (!owner.ok) { const error = json(owner.error); return c.json(error.body, error.status); }
  const result = setUserStatus(c.req.param("id") ?? "", status);
  if (isGuestError(result)) { const error = json(result); return c.json(error.body, error.status); }
  recordAudit({ action: status === "disabled" ? "user_disabled" : "user_enabled", userId: result.id, inviteId: result.inviteId });
  return c.json(publicUser(result));
}
