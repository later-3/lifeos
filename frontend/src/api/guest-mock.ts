/**
 * 访客段的 **mock 实现**（后端 M1 未就绪期间让前端可以走通全链路）。
 *
 * ## 依据
 *
 * 只照 `15-scenario1-contract.md` 实现：§1（邀请码字段）、§2（注册/登录/token/一次性码）、
 * §7（本次用到的 14 个端点）、§8（错误码与状态）。**不扩展契约语义**。
 *
 * ## 它是什么 / 不是什么
 *
 * - 是：同一套路径与响应形状的本地实现，落 `localStorage`（刷新不丢），让"建码 → 注册 →
 *   换设备登录 → 禁用即时失效"这些**流程**今天就能走查与截图；
 * - 不是：安全实现。token 存 localStorage（真实实现是 httpOnly cookie）、登录码明文在本地、
 *   限流只是内存计数。这些差异都是 mock 的边界，**不能**当成真实实现的行为依据。
 *
 * ## 何时被调用
 *
 * 只在 `guest.ts` 判定为 mock 模式时（后端 `/api/guest/*` 不存在）。后端就绪后本文件不参与运行。
 *
 * ## 种子（首次运行时有，清 localStorage 可复原）
 *
 * | 码 | 备注 | 状态 |
 * |---|---|---|
 * | `K7QM9XPW4TRZ` | 小明（前端组） | 生效中，已用 1/10 |
 * | `BRXW2NQK8MVT` | 已停用的合作方 | 已撤销 |
 *
 * 三个用户：`小明`（active）、`老张`（disabled）、`待批访客`（pending）。
 * 它们只是**演示数据**，界面必须显示「演示数据」标记。
 */

import type { GuestInvite, GuestInviteRole, GuestOwnerUser, GuestScope, GuestSessionTitle, GuestUser } from "./guest";
import { readGuestNames } from "./guest-names.ts";

/** 契约 §1：12 位、去掉易混字符（I/L/O/U/0/1）。 */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const CODE_LENGTH = 12;
const STORE_KEY = "lifeos.guest.mock.v1";
const NAMES_KEY = "lifeos.guest.names.v1";
/** 契约 §11：邀请码默认 30 天、登录码 10 分钟。 */
const INVITE_DAYS = 30;
const LOGIN_CODE_MINUTES = 10;
/** 契约 §8：注册/登录 10 次/10 分钟/邀请码；登录码 5 次/10 分钟。 */
const ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const ATTEMPT_LIMIT = 10;
const CODE_ATTEMPT_LIMIT = 5;
const LATENCY_MS = 90;

/** 一条 mock 消息：assistant 带 `state`（契约 §4：pending 不下发，approved 才可见）。 */
type MockMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: string;
  state?: "pending" | "approved" | "failed";
  /** 演示用：到这个时刻自动变 approved（真实实现是主人点批准，M2c 没有审批 UI）。 */
  approveAt?: number;
};

type MockSession = {
  sessionId: string;
  userId: string;
  agentId: string;
  projectId: string;
  featureId?: string;
  taskId?: string;
  title: GuestSessionTitle;
  createdAt: string;
  updatedAt: string;
  messages: MockMessage[];
};

type MockLoginCode = {
  userId: string;
  code: string;
  expiresAt: string;
  usedAt?: string;
  attempts: number;
};

/** 0020：mock 的一条房间消息（形状对齐后端 `RoomMessage`；mock 不解析 @，mentions 恒空）。 */
type MockRoomMessage = {
  id: string;
  roomId: string;
  seq: number;
  authorType: "user" | "agent";
  authorId: string;
  text: string;
  createdAt: string;
  state: string;
};

/** 0020：mock 的一间房（演示用：访客凭 cookie 作成员；权限比真实后端粗，不能当真实行为依据）。 */
type MockRoom = {
  id: string;
  title: string;
  ownerUserId: string;
  speakMode: string;
  createdAt: string;
  members: Array<{ principalType: "user" | "agent"; principalId: string; role: "owner" | "member"; displayName?: string }>;
  messages: MockRoomMessage[];
  readSeq: Record<string, number>;
};

type MockState = {
  invites: GuestInvite[];
  users: MockUser[];
  loginCodes: MockLoginCode[];
  /** 已签发的 token（支持"换设备"：多枚并存，登出只撤当前这枚）。 */
  tokens: Array<{ token: string; userId: string; expiresAt: string }>;
  /** 模拟浏览器里那枚 cookie。 */
  session?: string;
  /** 注册/登录尝试（按邀请码计）。 */
  attempts: Array<{ inviteId: string; at: number; kind: "register" | "login" }>;
  /** 访客会话（M2c）。 */
  sessions: MockSession[];
  /** 0020：演示房间（旧 localStorage 无此字段 → 空数组，探测无 roomId，行为同现状）。 */
  rooms: MockRoom[];
  seq: number;
};

const now = () => Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const days = (count: number) => iso(now() + count * 24 * 60 * 60 * 1000);
const minutes = (count: number) => iso(now() + count * 60 * 1000);

function randomCode(): string {
  const bytes = new Uint8Array(CODE_LENGTH);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 6 位数字登录码；避开全 0（人是照着念的）。 */
function randomLoginCode(): string {
  const number = 100000 + (Math.floor(Math.random() * 899999));
  return String(number);
}

/* ── 名字缓存（mock 的 `label` 要用；真实后端自己给 label）──────────────── */

/**
 * 演示用的名字兜底：只让 mock 的标签说人话。
 * 真实后端自己给 `label`，不读这里；这里也不假装成"系统里真的叫这个"（界面对此有「演示数据」标记）。
 */
const DEFAULT_NAMES: Record<string, string> = {
  lifeosagent: "Life OS Agent",
  coder: "后端开发",
  "frontend-developer": "前端开发",
  architect: "架构",
  lifeos: "lifeos",
  workspace: "workspace",
};

export function guestMockNames(): Record<string, string> {
  try { return { ...DEFAULT_NAMES, ...readGuestNames() }; } catch { return { ...DEFAULT_NAMES }; }
}

const nameOf = (id: string): string => guestMockNames()[id] ?? id;

/**
 * mock 用户 = 对外形状 + 可选快照（scopes/role/rooms，0041 · B4）。
 * 对外（register/login/me 等）只回 GuestUser 形状；owner 列表经 ownerUserOf 下发三字段。
 */
type MockUser = GuestUser & { scopes?: GuestScope[]; role?: GuestInviteRole; rooms?: string[] };

/**
 * owner 列表行的用户授权事实（0041 · B4 · D1）：`scopes`/`role`/`rooms` 三字段。
 *
 * mock 语义：用户创建时从邀请码复制快照（对齐真后端 0073「注册时把 invite.allowed 逐条落 grants」）；
 * 存量无快照的旧数据（更早版本 localStorage）在这里兜底从码补， rooms 从 room.members 反查（成员事实源）。
 * 之后的 PATCH 全量替换只改用户自身快照，**改码不影响已注册用户**（这正是 B4 要在界面上兑现的行为）。
 */
function ownerUserOf(state: MockState, user: MockUser): GuestOwnerUser {
  const invite = state.invites.find((entry) => entry.id === user.inviteId);
  return {
    ...user,
    scopes: user.scopes !== undefined
      ? user.scopes.map((scope) => ({ ...scope }))
      : (invite?.allowed ?? []).map((scope) => ({ ...scope })),
    role: user.role ?? invite?.role ?? "viewer",
    rooms: user.rooms ?? state.rooms
      .filter((room) => room.members.some((entry) => entry.principalType === "user" && entry.principalId === user.id))
      .map((room) => room.id),
  };
}

/* ── 状态 ─────────────────────────────────────────────────────────── */

function seed(): MockState {
  const inviteId = "inv_demo1";
  const revokedId = "inv_demo2";
  const allowed: GuestScope[] = [{ agentId: "lifeosagent", projectId: "workspace" }];
  return {
    invites: [
      {
        id: inviteId, code: "K7QM9XPW4TRZ", note: "小明（前端组）", allowed,
        readOnly: true, autoReply: false, requireApproval: false, role: "viewer",
        expiresAt: days(INVITE_DAYS), maxUses: 10, uses: 3, createdAt: iso(now() - 2 * 24 * 60 * 60 * 1000),
        userCount: 3, sessionCount: 0,
        roomId: "room_demo",
      },
      {
        id: revokedId, code: "BRXW2NQK8MVT", note: "已停用的合作方", allowed,
        readOnly: true, autoReply: false, requireApproval: true, role: "viewer",
        expiresAt: days(7), uses: 0, createdAt: iso(now() - 12 * 24 * 60 * 60 * 1000),
        revokedAt: iso(now() - 2 * 24 * 60 * 60 * 1000), rotatedAt: iso(now() - 5 * 24 * 60 * 60 * 1000),
        userCount: 0, sessionCount: 0,
      },
    ],
    users: [
      {
        id: "usr_demo1", inviteId, username: "小明", email: "ming@example.com", status: "active",
        createdAt: iso(now() - 2 * 24 * 60 * 60 * 1000), lastSeenAt: iso(now() - 2 * 60 * 60 * 1000),
        // 0073：注册时把码的默认值一次性复制给用户（快照）；之后改码不影响这里（0041 · B4 要兑现的行为）。
        scopes: allowed.map((scope) => ({ ...scope })),
        role: "viewer",
        rooms: ["room_demo"],
      },
      {
        id: "usr_demo2", inviteId, username: "老张", email: "zhang@example.com", status: "disabled",
        createdAt: iso(now() - 5 * 24 * 60 * 60 * 1000), lastSeenAt: iso(now() - 4 * 24 * 60 * 60 * 1000),
        disabledAt: iso(now() - 3 * 24 * 60 * 60 * 1000),
        scopes: allowed.map((scope) => ({ ...scope })),
        role: "viewer",
        rooms: [],
      },
      {
        id: "usr_demo3", inviteId, username: "待批访客", email: "pending@example.com", status: "pending",
        createdAt: iso(now() - 6 * 60 * 60 * 1000),
        scopes: allowed.map((scope) => ({ ...scope })),
        role: "viewer",
        rooms: [],
      },
    ],
    loginCodes: [],
    tokens: [],
    attempts: [],
    sessions: [
      {
        sessionId: "gs_demo1", userId: "usr_demo1", agentId: "lifeosagent", projectId: "workspace",
        title: { raw: "帮我看看这个项目怎么开始", display: "帮我看看这个项目怎么开始" },
        createdAt: iso(now() - 26 * 60 * 60 * 1000), updatedAt: iso(now() - 2 * 60 * 60 * 1000),
        messages: [
          { id: "gm_1", role: "user", text: "这个项目从哪开始看？", at: iso(now() - 26 * 60 * 60 * 1000) },
          { id: "gm_2", role: "assistant", state: "approved", text: "先从 `README.md` 和 `docs/` 看起；目录说明在每个子目录的 `AGENTS.md` 里。", at: iso(now() - 2 * 60 * 60 * 1000) },
        ],
      },
    ],
    rooms: [
      {
        id: "room_demo", title: "前端组同步", ownerUserId: "usr_owner_demo", speakMode: "all",
        createdAt: iso(now() - 3 * 24 * 60 * 60 * 1000),
        members: [
          { principalType: "user", principalId: "usr_owner_demo", role: "owner", displayName: "房主" },
          { principalType: "agent", principalId: "lifeosagent", role: "member", displayName: "Life OS Agent" },
          { principalType: "user", principalId: "usr_demo1", role: "member", displayName: "小明" },
        ],
        messages: [
          { id: "rm_1", roomId: "room_demo", seq: 1, authorType: "user", authorId: "usr_owner_demo",
            text: "欢迎来到房间：这里说的话所有人都能看到，@ 谁谁才会回。", createdAt: iso(now() - 26 * 60 * 60 * 1000), state: "logged" },
          { id: "rm_2", roomId: "room_demo", seq: 2, authorType: "agent", authorId: "lifeosagent",
            text: "收到，我在房间里待命。", createdAt: iso(now() - 25 * 60 * 60 * 1000), state: "logged" },
        ],
        readSeq: {},
      },
    ],
    seq: 10,
  };
}

function load(): MockState {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as Partial<MockState>;
      if (Array.isArray(parsed.invites) && Array.isArray(parsed.users)) {
        return {
          invites: parsed.invites, users: parsed.users as MockUser[],
          loginCodes: parsed.loginCodes ?? [], tokens: parsed.tokens ?? [],
          ...(parsed.session !== undefined ? { session: parsed.session } : {}),
          attempts: parsed.attempts ?? [], sessions: parsed.sessions ?? [], rooms: parsed.rooms ?? [], seq: parsed.seq ?? 100,
        };
      }
    }
  } catch { /* 坏数据：重新播种 */ }
  const fresh = seed();
  save(fresh);
  return fresh;
}

function save(state: MockState): void {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch { /* 隐私模式：仅本页有效 */ }
}

/** 测试与"恢复演示数据"用：清空 mock 状态。 */
export function resetGuestMock(): void {
  try { localStorage.removeItem(STORE_KEY); } catch { /* ignore */ }
}

/* ── 响应工具 ─────────────────────────────────────────────────────── */

type Reply = { status: number; body: unknown };
const ok = (body: unknown = {}): Reply => ({ status: 200, body });
/**
 * 错误信封必须与真实后端同一形状（契约 v1.3）：`{error:{code,message}}`。
 * 一份形状两种实现——前端 `request()` 只解析这一种。
 */
const fail = (status: number, code: string): Reply => ({ status, body: { error: { code } } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const norm = (value: string) => value.trim().toLowerCase();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function inviteUsable(invite: GuestInvite): boolean {
  if (invite.revokedAt !== undefined) return false;
  if (new Date(invite.expiresAt).getTime() <= now()) return false;
  if (invite.maxUses !== undefined && invite.uses >= invite.maxUses) return false;
  return true;
}

function refreshCounts(state: MockState): void {
  for (const invite of state.invites) {
    invite.userCount = state.users.filter((user) => user.inviteId === invite.id).length;
    // M1 没有会话表：会话数恒 0（M2 接上后由后端给真值）。
    invite.sessionCount = invite.sessionCount ?? 0;
  }
}

function tooManyAttempts(state: MockState, inviteId: string, kind: "register" | "login"): boolean {
  const since = now() - ATTEMPT_WINDOW_MS;
  state.attempts = state.attempts.filter((entry) => entry.at > since);
  const count = state.attempts.filter((entry) => entry.inviteId === inviteId && entry.kind === kind).length;
  return count >= ATTEMPT_LIMIT;
}

function recordAttempt(state: MockState, inviteId: string, kind: "register" | "login"): void {
  state.attempts.push({ inviteId, kind, at: now() });
}

function issueToken(state: MockState, userId: string, invite: GuestInvite): void {
  const token = randomToken();
  const expiresAt = new Date(Math.min(
    now() + 30 * 24 * 60 * 60 * 1000,
    new Date(invite.expiresAt).getTime(),
  )).toISOString();
  state.tokens = state.tokens.filter((entry) => entry.userId !== userId || new Date(entry.expiresAt).getTime() > now());
  state.tokens.push({ token, userId, expiresAt });
  state.session = token;
}

function meOf(state: MockState, user: GuestUser): { user: GuestUser; invite: { id: string; note?: string; expiresAt: string; autoReply?: boolean } } {
  const invite = state.invites.find((entry) => entry.id === user.inviteId);
  return {
    user,
    invite: {
      id: invite?.id ?? user.inviteId,
      ...(invite?.note !== undefined ? { note: invite.note } : {}),
      expiresAt: invite?.expiresAt ?? days(INVITE_DAYS),
      autoReply: invite?.autoReply ?? false,
    },
  };
}

function currentUser(state: MockState): MockUser | undefined {
  if (state.session === undefined) return undefined;
  const token = state.tokens.find((entry) => entry.token === state.session);
  if (token === undefined) return undefined;
  if (new Date(token.expiresAt).getTime() <= now()) return undefined;
  return state.users.find((user) => user.id === token.userId);
}

function labelOf(scope: GuestScope): string {
  const parts = [nameOf(scope.agentId), nameOf(scope.projectId)];
  if (scope.taskId !== undefined) parts.push(nameOf(scope.taskId));
  return parts.join(" · ");
}

/* ── 路由 ─────────────────────────────────────────────────────────── */

export async function guestMockRequest(path: string, method: string, body?: unknown): Promise<Reply> {
  await sleep(LATENCY_MS);
  const state = load();
  refreshCounts(state);
  const reply = route(state, path, method, body);
  save(state);
  return reply;
}

function route(state: MockState, path: string, method: string, body?: unknown): Reply {
  const url = new URL(path, "http://mock.local");
  const segments = url.pathname.replace(/^\/+/, "").split("/");

  /* 访客段：/api/guest/... */
  if (segments[0] === "api" && segments[1] === "guest") {
    const rest = segments.slice(2);

    if (rest[0] === "invite" && rest.length === 2 && method === "GET") {
      const invite = state.invites.find((entry) => entry.code === rest[1]);
      if (invite === undefined || !inviteUsable(invite)) return fail(401, "invite_invalid");
      // 0033 房间邀请：带 cookie 且已登录 → alreadyMember + roomId/roomTitle（前端据此直接进房）。
      // mock 的成员判定简化为「已登录且同一邀请码」（真实后端查 room_members）。
      const me = currentUser(state);
      const member = me !== undefined && me.inviteId === invite.id && invite.roomId !== undefined;
      const room = invite.roomId !== undefined ? state.rooms.find((entry) => entry.id === invite.roomId) : undefined;
      return ok({
        note: invite.note,
        expiresAt: invite.expiresAt,
        requireApproval: invite.requireApproval,
        ...(invite.roomId !== undefined ? { alreadyMember: member, roomId: invite.roomId, roomTitle: room?.title ?? null } : {}),
      });
    }

    if (rest[0] === "register" && method === "POST") {
      const input = body as { code?: unknown; username?: unknown; email?: unknown } | undefined;
      const code = typeof input?.code === "string" ? input.code : "";
      const username = typeof input?.username === "string" ? input.username.trim() : "";
      const email = typeof input?.email === "string" ? input.email.trim() : "";
      if (username === "" || !EMAIL_RE.test(email)) return fail(400, "invalid_request");
      const invite = state.invites.find((entry) => entry.code === code);
      if (invite === undefined || !inviteUsable(invite)) return fail(401, "invite_invalid");
      if (tooManyAttempts(state, invite.id, "register")) return fail(429, "rate_limited");
      recordAttempt(state, invite.id, "register");
      const duplicate = state.users.some((user) => user.inviteId === invite.id
        && (norm(user.username) === norm(username) || norm(user.email) === norm(email)));
      if (duplicate) return fail(409, "user_exists");
      // 0037 同形：同名禁入是房间不变量（真后端 assertRoomNameAvailable），注册是第三个写入口 ——
      // 候选名 vs 现有成员 displayName 撞名 → 同款 409 user_exists（替身同形，testing 2.28）。
      const roomOfInvite = invite.roomId !== undefined ? state.rooms.find((entry) => entry.id === invite.roomId) : undefined;
      if (roomOfInvite !== undefined && roomOfInvite.members.some((entry) => entry.displayName === username)) {
        return fail(409, "user_exists");
      }
      // 字面量标注必填快照（赋给 MockUser[] 兼容）；rooms 必填让下面的 push 不用非空断言。
      const user: GuestUser & { scopes: GuestScope[]; role: GuestInviteRole; rooms: string[] } = {
        id: `usr_${state.seq++}`, inviteId: invite.id, username, email,
        status: invite.requireApproval ? "pending" : "active",
        createdAt: iso(now()), lastSeenAt: iso(now()),
        // 0073：注册时把码的默认值一次性复制给用户（之后改码不影响已注册用户）。
        scopes: invite.allowed.map((scope) => ({ ...scope })),
        role: invite.role ?? "viewer",
        rooms: [],
      };
      state.users.push(user);
      // R2-125：房间邀请注册即入房（对齐真后端 src/guest/users.ts:200-201 的 upsertMember）——
      // workspace 房间坐标改按成员判（裸列表查 members），mock 不补这条，新注册访客在 mock 里拿不到房。
      // 0041：入房名单 = 房卡多条（invite.rooms）∪ 旧单房（roomId）；同名入 user.rooms 快照。
      const roomIds = [...new Set([
        ...(invite.rooms ?? []).map((entry) => entry.roomId),
        ...(invite.roomId !== undefined ? [invite.roomId] : []),
      ])];
      for (const roomId of roomIds) {
        const room = state.rooms.find((entry) => entry.id === roomId);
        if (room !== undefined && !room.members.some((entry) => entry.principalType === "user" && entry.principalId === user.id)) {
          room.members.push({ principalType: "user", principalId: user.id, role: "member", displayName: user.username });
          user.rooms.push(roomId);
        }
      }
      invite.uses += 1;
      issueToken(state, user.id, invite);
      return ok(meOf(state, user));
    }

    if (rest[0] === "login" && method === "POST") {
      const input = body as { code?: unknown; username?: unknown; email?: unknown; oneTimeCode?: unknown } | undefined;
      const code = typeof input?.code === "string" ? input.code : "";
      const username = typeof input?.username === "string" ? input.username.trim() : "";
      const email = typeof input?.email === "string" ? input.email.trim() : "";
      const loginCode = typeof input?.oneTimeCode === "string" ? input.oneTimeCode.replace(/\s+/g, "") : "";
      const invite = state.invites.find((entry) => entry.code === code);
      if (invite === undefined || !inviteUsable(invite)) return fail(401, "invite_invalid");
      if (tooManyAttempts(state, invite.id, "login")) return fail(429, "rate_limited");
      recordAttempt(state, invite.id, "login");
      // 契约 §2：用户名 + 邮箱必须与系统当前记录一致（改邮箱后用新邮箱登录）。
      const user = state.users.find((entry) => entry.inviteId === invite.id
        && norm(entry.username) === norm(username) && norm(entry.email) === norm(email));
      if (user === undefined) return fail(401, "invalid_credentials");
      if (user.status === "disabled") return fail(403, "user_disabled");
      const pending = state.loginCodes.filter((entry) => entry.userId === user.id).sort((a, b) => b.expiresAt.localeCompare(a.expiresAt))[0];
      if (!/^\d{6}$/.test(loginCode)) return fail(401, "invalid_credentials");
      if (pending === undefined || pending.usedAt !== undefined || new Date(pending.expiresAt).getTime() <= now()
        || pending.code !== loginCode) {
        const recent = state.loginCodes.find((entry) => entry.userId === user.id && entry.usedAt === undefined);
        if (recent !== undefined) {
          recent.attempts += 1;
          if (recent.attempts >= CODE_ATTEMPT_LIMIT) return fail(429, "rate_limited");
        }
        return fail(401, "invalid_credentials");
      }
      pending.usedAt = iso(now());
      user.lastSeenAt = iso(now());
      issueToken(state, user.id, invite);
      return ok(meOf(state, user));
    }

    if (rest[0] === "logout" && method === "POST") {
      if (state.session !== undefined) {
        state.tokens = state.tokens.filter((entry) => entry.token !== state.session);
        state.session = undefined;
      }
      return ok();
    }

    if (rest[0] === "me") {
      const user = currentUser(state);
      if (user === undefined) return fail(401, "invalid_credentials");
      if (user.status === "disabled") return fail(403, "user_disabled");
      if (method === "GET") {
        user.lastSeenAt = iso(now());
        return ok(meOf(state, user));
      }
      if (method === "PATCH") {
        const input = body as { email?: unknown } | undefined;
        const email = typeof input?.email === "string" ? input.email.trim() : "";
        if (!EMAIL_RE.test(email)) return fail(400, "invalid_request");
        const duplicate = state.users.some((entry) => entry.inviteId === user.inviteId
          && entry.id !== user.id && norm(entry.email) === norm(email));
        if (duplicate) return fail(409, "user_exists");
        user.email = email;
        return ok(meOf(state, user));
      }
    }

    if (rest[0] === "scopes" && method === "GET") {
      const user = currentUser(state);
      if (user === undefined) return fail(401, "invalid_credentials");
      const invite = state.invites.find((entry) => entry.id === user.inviteId);
      const items = (invite?.allowed ?? []).map((scope) => ({
        ...scope,
        label: labelOf(scope),
      }));
      return ok({ items });
    }

    if (rest[0] === "sessions") {
      const user = currentUser(state);
      if (user === undefined) return fail(401, "invalid_credentials");

      /** 到点自动批准（演示用：真实实现是主人点批准；契约 §4 的可见性闸门形状不变）。 */
      const approveDue = (session: MockSession) => {
        for (const message of session.messages) {
          if (message.state === "pending" && message.approveAt !== undefined && message.approveAt <= now()) {
            message.state = "approved";
          }
        }
      };
      const rowOf = (session: MockSession) => ({
        sessionId: session.sessionId, title: session.title,
        ...(session.agentId !== "" ? { agentId: session.agentId } : {}),
        projectId: session.projectId,
        ...(session.featureId !== undefined ? { featureId: session.featureId } : {}),
        ...(session.taskId !== undefined ? { taskId: session.taskId } : {}),
        createdAt: session.createdAt, updatedAt: session.updatedAt,
      });

      if (rest.length === 1 && method === "GET") {
        const rows = state.sessions
          .filter((session) => session.userId === user.id)
          .map((session) => { approveDue(session); return rowOf(session); })
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return ok({ items: rows });
      }

      if (rest.length === 1 && method === "POST") {
        const input = (body ?? {}) as { agentId?: unknown; projectId?: unknown; featureId?: unknown; taskId?: unknown };
        const invite = state.invites.find((entry) => entry.id === user.inviteId);
        const allowed = invite?.allowed ?? [];
        const scopeOk = allowed.some((scope) => scope.agentId === input.agentId && scope.projectId === input.projectId);
        if (!scopeOk) return fail(403, "scope_forbidden");
        const session: MockSession = {
          sessionId: `gs_${state.seq++}`, userId: user.id,
          agentId: String(input.agentId), projectId: String(input.projectId),
          ...(typeof input.featureId === "string" ? { featureId: input.featureId } : {}),
          ...(typeof input.taskId === "string" ? { taskId: input.taskId } : {}),
          title: { raw: "新对话", display: "新对话" }, createdAt: iso(now()), updatedAt: iso(now()), messages: [],
        };
        state.sessions.push(session);
        return ok(rowOf(session));
      }

      if (rest.length === 3 && rest[2] === "messages") {
        const session = state.sessions.find((entry) => entry.sessionId === rest[1] && entry.userId === user.id);
        if (session === undefined) return fail(404, "session_not_found");
        approveDue(session);
        if (method === "GET") {
          // 契约 §4：只下发自己的 user 消息 + **已批准**的回复（pending 不可见）。
          const items = session.messages
            // failed 行要下发（契约 §4：访客看得到"处理失败"），pending 仍不下发。
            .filter((message) => message.role === "user" || message.state === "approved" || message.state === "failed")
            .map((message) => ({
              id: message.id, role: message.role, text: message.text, at: message.at,
              // 失败标记必须随行下发（M2c）：界面据此显示失败提示并停掉 pending 轮询。
              ...(message.state === "failed" ? { state: "failed" as const } : {}),
            }));
          return ok({ items });
        }
        if (method === "POST") {
          const input = body as { text?: unknown } | undefined;
          const text = typeof input?.text === "string" ? input.text.trim() : "";
          if (text === "") return fail(400, "invalid_request");
          const invite = state.invites.find((entry) => entry.id === user.inviteId);
          const autoReply = invite?.autoReply === true;
          const userMessage: MockMessage = { id: `gm_${state.seq++}`, role: "user", text, at: iso(now()) };
          /*
           * 演示用失败用例（M2c 的 failed 覆盖）：文本里带「失败」→ Agent 处理失败。
           * 真实实现里 failed 由 Agent 运行失败产生（契约 §4），跟文本无关。
           */
          if (text.includes("失败")) {
            const failed: MockMessage = {
              id: `gm_${state.seq++}`, role: "assistant", state: "failed",
              text: "处理失败，请稍后再试", at: iso(now()),
            };
            session.messages.push(userMessage, failed);
            session.updatedAt = iso(now());
            return { status: 202, body: { messageId: userMessage.id, state: "failed" } };
          }
          const reply: MockMessage = {
            id: `gm_${state.seq++}`, role: "assistant", at: iso(now()),
            text: `（演示回复）收到「${text.slice(0, 40)}」。${autoReply ? "" : "主人批准后你才会看到这句。"}`,
            state: autoReply ? "approved" : "pending",
            ...(autoReply ? {} : { approveAt: now() + 6000 }),
          };
          session.messages.push(userMessage, reply);
          session.updatedAt = iso(now());
          return { status: 202, body: { messageId: userMessage.id, state: autoReply ? "approved" : "pending" } };
        }
      }
    }

    /* ── 管理段 ── */
    if (rest[0] === "invites") {
      if (rest.length === 1 && method === "GET") {
        return ok({ items: [...state.invites].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
      }
      if (rest.length === 1 && method === "POST") {
        const input = (body ?? {}) as {
          note?: unknown; allowed?: unknown; expiresAt?: unknown; maxUses?: unknown;
          autoReply?: unknown; requireApproval?: unknown; role?: unknown;
        };
        const allowed = Array.isArray(input.allowed)
          ? input.allowed.filter((entry): entry is GuestScope => {
            const scope = entry as Partial<GuestScope>;
            return typeof scope?.agentId === "string" && typeof scope?.projectId === "string";
          })
          : [];
        if (allowed.length === 0) return fail(400, "invalid_request");
        const role = input.role === "runner" || input.role === "editor" ? input.role : "viewer";
        const invite: GuestInvite = {
          id: `inv_${state.seq++}`,
          code: randomCode(),
          role,
          ...(typeof input.note === "string" && input.note.trim() !== "" ? { note: input.note.trim() } : {}),
          allowed,
          readOnly: true,
          autoReply: input.autoReply === true,
          requireApproval: input.requireApproval === true,
          expiresAt: typeof input.expiresAt === "string" && input.expiresAt !== "" ? input.expiresAt : days(INVITE_DAYS),
          ...(typeof input.maxUses === "number" && Number.isFinite(input.maxUses) ? { maxUses: Math.max(1, Math.trunc(input.maxUses)) } : {}),
          uses: 0,
          createdAt: iso(now()),
          userCount: 0,
          sessionCount: 0,
        };
        state.invites.push(invite);
        return ok(invite);
      }
      const id = rest[1];
      const invite = state.invites.find((entry) => entry.id === id);
      if (invite === undefined) return fail(404, "invalid_request");

      if (rest.length === 2 && method === "PATCH") {
        const input = (body ?? {}) as {
          note?: unknown; allowed?: unknown; expiresAt?: unknown; maxUses?: unknown;
          autoReply?: unknown; requireApproval?: unknown; role?: unknown;
        };
        if (input.role === "viewer" || input.role === "runner" || input.role === "editor") invite.role = input.role;
        if (typeof input.note === "string") invite.note = input.note.trim() === "" ? undefined : input.note.trim();
        if (Array.isArray(input.allowed)) {
          invite.allowed = input.allowed.filter((entry): entry is GuestScope => {
            const scope = entry as Partial<GuestScope>;
            return typeof scope?.agentId === "string" && typeof scope?.projectId === "string";
          });
        }
        if (typeof input.expiresAt === "string" && input.expiresAt !== "") invite.expiresAt = input.expiresAt;
        if (input.maxUses === undefined || input.maxUses === null) delete invite.maxUses;
        else if (typeof input.maxUses === "number") invite.maxUses = Math.max(1, Math.trunc(input.maxUses));
        if (typeof input.autoReply === "boolean") invite.autoReply = input.autoReply;
        if (typeof input.requireApproval === "boolean") invite.requireApproval = input.requireApproval;
        return ok(invite);
      }
      if (rest.length === 2 && method === "DELETE") {
        state.invites = state.invites.filter((entry) => entry.id !== id);
        state.users = state.users.filter((entry) => entry.inviteId !== id);
        return ok();
      }
      if (rest.length === 3 && rest[2] === "rotate" && method === "POST") {
        invite.code = randomCode();
        invite.rotatedAt = iso(now());
        invite.revokedAt = undefined;
        return ok(invite);
      }
      if (rest.length === 3 && rest[2] === "revoke" && method === "POST") {
        invite.revokedAt = iso(now());
        return ok(invite);
      }
      if (rest.length === 3 && rest[2] === "users" && method === "GET") {
        return ok({ items: state.users.filter((entry) => entry.inviteId === id) });
      }
      return fail(404, "invalid_request");
    }

    if (rest[0] === "users") {
      if (rest.length === 1 && method === "GET") {
        const inviteFilter = url.searchParams.get("invite");
        const items = (inviteFilter === null
          ? state.users
          : state.users.filter((entry) => entry.inviteId === inviteFilter))
          .map((user) => ownerUserOf(state, user));
        return ok({ items });
      }
      const id = rest[1];
      const user = state.users.find((entry) => entry.id === id);
      if (user === undefined) return fail(404, "invalid_request");
      // 0041 · B4 · PATCH scopes（对齐真后端 routes.ts:585 语义）：全量替换；空数组 = 收回全部；role 全行同值。
      if (rest.length === 3 && rest[2] === "scopes" && method === "PATCH") {
        const input = body as { scopes?: unknown; role?: unknown } | undefined;
        const raw = input?.scopes;
        if (!Array.isArray(raw)) return fail(400, "invalid_request");
        const parsed: GuestScope[] = [];
        for (const entry of raw) {
          const item = entry as { agentId?: unknown; projectId?: unknown; featureId?: unknown; taskId?: unknown };
          if (typeof item?.agentId !== "string" || item.agentId === ""
            || typeof item?.projectId !== "string" || item.projectId === "") {
            return fail(400, "invalid_request");
          }
          parsed.push({
            agentId: item.agentId, projectId: item.projectId,
            ...(typeof item.featureId === "string" && item.featureId !== "" ? { featureId: item.featureId } : {}),
            ...(typeof item.taskId === "string" && item.taskId !== "" ? { taskId: item.taskId } : {}),
          });
        }
        const role: GuestInviteRole = input?.role === "viewer" || input?.role === "editor" || input?.role === "runner"
          ? input.role
          : ownerUserOf(state, user).role;
        const stored = user;
        stored.scopes = parsed.map((scope) => ({ ...scope }));
        stored.role = role;
        return ok({ ok: true, scopes: stored.scopes.map((scope) => ({ ...scope })), role });
      }
      // 0041 · B4 · PATCH rooms（对齐真后端 routes.ts:650 语义）：全量替换成员；空数组 = 退出全部；逐房校验存在性。
      if (rest.length === 3 && rest[2] === "rooms" && method === "PATCH") {
        const input = body as { rooms?: unknown } | undefined;
        const raw = input?.rooms;
        if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
          return fail(400, "invalid_request");
        }
        const wanted = [...new Set((raw as string[]).map((item) => item.trim()).filter((item) => item !== ""))];
        for (const roomId of wanted) {
          if (state.rooms.every((room) => room.id !== roomId)) return fail(400, "invalid_request");
        }
        const stored = user;
        const current = stored.rooms ?? ownerUserOf(state, user).rooms;
        for (const roomId of wanted) {
          if (current.includes(roomId)) continue;
          const room = state.rooms.find((entry) => entry.id === roomId);
          if (room !== undefined && !room.members.some((entry) => entry.principalType === "user" && entry.principalId === user.id)) {
            room.members.push({ principalType: "user", principalId: user.id, role: "member", displayName: user.username });
          }
        }
        for (const roomId of current) {
          if (wanted.includes(roomId)) continue;
          const room = state.rooms.find((entry) => entry.id === roomId);
          if (room !== undefined) {
            room.members = room.members.filter((entry) => !(entry.principalType === "user" && entry.principalId === user.id));
          }
        }
        stored.rooms = wanted;
        return ok({ ok: true, rooms: wanted });
      }
      if (rest.length === 3 && (rest[2] === "disable" || rest[2] === "enable") && method === "POST") {
        if (rest[2] === "disable") {
          user.status = "disabled";
          user.disabledAt = iso(now());
          // 契约 §2：disabled 立即让 token 失效。
          state.tokens = state.tokens.filter((entry) => entry.userId !== user.id);
          if (state.session !== undefined && state.tokens.every((entry) => entry.token !== state.session)) {
            state.session = undefined;
          }
        } else {
          user.status = "active";
          delete user.disabledAt;
        }
        return ok(user);
      }
      if (rest.length === 3 && rest[2] === "login-code" && method === "POST") {
        // 旧的未用码作废（同一时刻只该有一枚有效，避免"两个都能用"的直觉冲突）。
        for (const entry of state.loginCodes) {
          if (entry.userId === user.id && entry.usedAt === undefined) entry.usedAt = iso(now());
        }
        const loginCode: MockLoginCode = {
          userId: user.id, code: randomLoginCode(), expiresAt: minutes(LOGIN_CODE_MINUTES), attempts: 0,
        };
        state.loginCodes.push(loginCode);
        return ok({ code: loginCode.code, expiresAt: loginCode.expiresAt });
      }
    }

    return fail(404, "invalid_request");
  }

  /* 房间段（0020）：/api/rooms/... —— 后端已把六条放进 PRINCIPAL_SCOPED，访客凭 cookie 可通；
   * mock 只实现访客用到的五条（R2-125 补第五条：裸列表），权限简化为「房内成员」
   * （真实后端 roomVisibleFilter 查 room_members）。 */
  if (segments[0] === "api" && segments[1] === "rooms") {
    const rest = segments.slice(2);
    const me = currentUser(state);
    // R2-125：裸列表（GET /api/rooms，无 id）—— workspace 房间坐标的新来源（成员判，不是码判）。
    // 未登录 → 空列表（真端点对未登录回 403，但 workspace 只在已登录时才调这里，mock 按空列表降级）。
    if (rest.length === 0 && method === "GET") {
      const items = me === undefined ? [] : state.rooms
        .filter((room) => room.members.some((entry) => entry.principalType === "user" && entry.principalId === me.id))
        .map((room) => ({ id: room.id, title: room.title, createdAt: room.createdAt }));
      return ok({ items });
    }
    const room = state.rooms.find((entry) => entry.id === rest[0]);
    if (room === undefined || me === undefined
      || !room.members.some((entry) => entry.principalType === "user" && entry.principalId === me.id)) {
      return fail(404, "room_not_found");
    }

    if (rest.length === 1 && method === "GET") {
      return ok({ room });
    }
    if (rest.length === 2 && rest[1] === "messages" && method === "GET") {
      return ok({ items: [...room.messages].sort((a, b) => a.seq - b.seq) });
    }
    if (rest.length === 2 && rest[1] === "messages" && method === "POST") {
      const input = (body ?? {}) as { text?: unknown };
      if (typeof input.text !== "string" || input.text.trim() === "") return fail(400, "invalid_request");
      const seq = (room.messages.at(-1)?.seq ?? 0) + 1;
      const message = {
        id: `rm_${state.seq++}`, roomId: room.id, seq, authorType: "user" as const, authorId: me.id,
        text: input.text, createdAt: iso(now()), state: "logged",
        mentions: { agents: [], users: [], all: false, unknown: [] },
      };
      room.messages.push(message);
      return { status: 201, body: { message } };
    }
    if (rest.length === 2 && rest[1] === "read" && method === "POST") {
      const input = (body ?? {}) as { seq?: unknown };
      const seq = typeof input.seq === "number" && Number.isFinite(input.seq) ? input.seq : 0;
      room.readSeq[me.id] = Math.max(room.readSeq[me.id] ?? 0, seq);
      return ok({ cursor: { consumerType: "user", consumerId: me.id, readSeq: room.readSeq[me.id] } });
    }
    return fail(404, "invalid_request");
  }

  /* Agent 对外开关：PUT /api/agents/:id/external */
  if (segments[0] === "api" && segments[1] === "agents" && segments[3] === "external" && method === "PUT") {
    const agentId = decodeURIComponent(segments[2] ?? "");
    const input = body as { enabled?: unknown } | undefined;
    if (agentId !== "") {
      // mock 没有 agent.json 可写：开关值落在本地旁路表里（与名字缓存同理）。
      const key = `external:${agentId}`;
      const next = { ...currentExternal(), [key]: input?.enabled === true ? "true" : "false" };
      try { localStorage.setItem(EXTERNAL_KEY, JSON.stringify(next)); } catch { /* 隐私模式 */ }
    }
    return ok({ enabled: input?.enabled === true });
  }

  return fail(404, "invalid_request");
}

/* ── 对外开关（mock 侧）────────────────────────────────────────────── */

const EXTERNAL_KEY = "lifeos.guest.mock.external.v1";

function currentExternal(): Record<string, string> {
  try {
    const raw = localStorage.getItem(EXTERNAL_KEY);
    return raw === null ? {} : (JSON.parse(raw) as Record<string, string>);
  } catch { return {}; }
}

/** 读 mock 侧的对外开关（管理页在没有真实 `agent.external` 字段时用它显示）。 */
export function guestMockExternal(agentId: string): boolean | undefined {
  const value = currentExternal()[`external:${agentId}`];
  return value === "true" ? true : value === "false" ? false : undefined;
}

/* ── 范围选择器的离线兜底（只在 mock 模式下、真实接口不可用时用）──────── */

/** mock 模式下没有后端时的 Agent 兜底（否则设置页一个 Agent 都没有，邀请码建不出来）。 */
export function guestMockAgents(): Array<{ id: string; name: string }> {
  return [
    { id: "lifeosagent", name: DEFAULT_NAMES.lifeosagent ?? "Life OS Agent" },
    { id: "frontend-developer", name: DEFAULT_NAMES["frontend-developer"] ?? "前端开发" },
  ];
}

/** 下拉里至少能选到一个项目——否则 mock 模式下的邀请码建不出来（演示会卡死）。 */
export function guestMockScopeProjects(): Array<{ id: string; name: string }> {
  return [{ id: "lifeos", name: "lifeos" }, { id: "workspace", name: "workspace" }];
}

export function guestMockScopeTasks(projectId: string): Array<{ id: string; title: string; featureId: string; isDefault: boolean }> {
  return [
    { id: "0001", title: "默认", featureId: "f-default", isDefault: true },
    { id: "0002", title: `场景一 M1（${projectId}）`, featureId: "f-bhbk56tf7gmx", isDefault: false },
  ];
}
