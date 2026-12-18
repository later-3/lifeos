/**
 * 访客（场景一 · M1）的**唯一调用面**：设置·对外/访客 与 `/g/:code` 都只走这里。
 *
 * ## 它管什么
 *
 * - 契约 §1/§2/§7 的字段与路径（只写一份；后端改名时只改这里）；
 * - 契约 §8 的错误码 → 中文可行动文案（错误文案是设计内容，不是技术细节，规范 §7）；
 * - 后端未就绪时的 **mock 自动降级**（2026-12-09 实测后端还没有 `/api/guest/*`）。
 *
 * ## 模式怎么定（三种入口，顺序即优先级）
 *
 * 1. `localStorage["lifeos.guest.api"] = "real"` / `"mock"`：强制（排障与截图用）；
 * 2. **探测一次** `GET /api/guest/invite/__probe__`：按契约 §8，任何无效码必回
 *    `401 {code:"invite_invalid"}` —— 拿到它 = 后端就绪；404（路由不存在）/HTML/网络错误 = 未就绪；
 * 3. 未就绪 → mock（`guest-mock.ts`）。界面在设置页与访客页脚各显示「演示数据」标记，
 *    不做"看起来是真的"的假象（规范 §7：状态必须可见）。
 *
 * ## 为什么不用"失败就重试 mock"
 *
 * 逐请求降级会让**同一屏一半真实一半 mock**；一次探测定模式，之后所有调用走同一条路。
 *
 * ## 纪律
 *
 * - 页面组件不许自己 `fetch("/api/guest/...")`（一个形状一处实现，api.md 2.7）；
 * - mock 只照契约实现，不补契约里没有的字段语义（`userCount/sessionCount` 例外，见类型注）。
 */
import { rememberGuestNames } from "./guest-names.ts";

/* ── 类型（契约 §1/§2/§7）────────────────────────────────────────────── */

/** 邀请码允许的范围。无 `featureId/taskId` = 该 Agent 在该 project 的默认任务（f-default）。 */
export type GuestScope = {
  agentId: string;
  projectId: string;
  featureId?: string;
  taskId?: string;
};

/** 邀请码角色（后端口径）：决定注册时落到 grant 的角色，从而决定可用工具集。 */
export type GuestInviteRole = "viewer" | "runner" | "editor";

/** 邀请码有效期快捷档（非系统限制，后端接受任意 ISO）：表单快捷入口；
 * guest-admin 邀请码表单与房间分享卡片（0018）共用这一份，不写第二份。 */
export const EXPIRY_CHOICES = [7, 30, 90] as const;

/** 角色 → 人读名与工具集说明（工具集照 `src/authorize/tool.ts` 的 viewer/runner/editor）。 */
export const INVITE_ROLE_INFO: Record<GuestInviteRole, { label: string; tools: string }> = {
  viewer: { label: "只读", tools: "read / grep / find / ls" },
  runner: { label: "可运行", tools: "只读 + bash" },
  editor: { label: "可编辑", tools: "只读 + bash + write / edit" },
};

export type GuestInvite = {
  id: string;
  /** 12 位大写字母+数字（去掉 I/L/O/U/0/1）；主人要复制，所以明文返回。 */
  code: string;
  note?: string;
  /** 组名（0071 · T4c）：只用于显示；未命名 → undefined（前端按 `name ?? note ?? "未命名组"` 回退）。 */
  name?: string;
  allowed: GuestScope[];
  /** 0055：邀请码包含的房（[{roomId}]；主人视角只有 id，名字由前端用 /api/rooms 映射）。 */
  rooms?: Array<{ roomId: string }>;
  readOnly: boolean;
  autoReply: boolean;
  requireApproval: boolean;
  expiresAt: string;
  /** 空 = 不限。 */
  maxUses?: number;
  uses: number;
  /** 角色（后端默认 viewer；存量码没有这个字段 → 按 viewer）。 */
  role?: GuestInviteRole;
  /** 0033 房间邀请：该码绑定的房间 id（普通码没有 → 前端探测后不进房间视图）。 */
  roomId?: string;
  rotatedAt?: string;
  revokedAt?: string;
  createdAt: string;
  /**
   * 列表行需要的两个聚合（契约 §9「用户数/会话数」）。
   * **契约 §7 没写字段名** —— 这是前端与后端的口径约定；后端若换名，只改本文件与 mock。
   */
  userCount?: number;
  sessionCount?: number;
};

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

/**
 * 主人列表里的一行用户（0041 · B4，D1 拍板形状一字不差）：基本字段 + **用户自己的授权事实**。
 *
 * - `scopes`/`role` 是 **grants 的投影**（0073：权限在人不在码），不是他那个邀请码的默认值；
 * - `rooms` 是房间 id 数组（成员事实源）；邀请码上的 `rooms`（`{roomId}` 对象数组）是入场券默认值，两者不同形；
 * - 访客侧端点（register/login/me）的 `user` **不带**这三个字段——只有 owner 列表下发，所以类型分开。
 */
export type GuestOwnerUser = GuestUser & {
  scopes: GuestScope[];
  role: GuestInviteRole;
  rooms: string[];
};

/** `GET /api/guest/me`：访客自己 + 他能看到的邀请码元信息（不含别的用户）。 */
export type GuestMe = {
  user: GuestUser;
  invite: { id: string; note?: string; expiresAt: string; autoReply?: boolean };
};

/** `GET /api/guest/scopes` 的一行：只给标签，不给别的用户/码。 */
export type GuestScopeView = {
  agentId: string;
  projectId: string;
  featureId?: string;
  taskId?: string;
  /** 后端给的展示名（Agent · Project · 任务）。缺省时用下面三个名字字段拼（M2c 的 label 项）。 */
  label?: string;
  agentName?: string;
  projectName?: string;
  taskTitle?: string;
};

/**
 * 范围/会话行的人话标签：`Agent 名 · 项目名`（有任务再加 ` · 任务`）。
 *
 * M1 曾直接显示 `agentId · projectId`（真后端 `/scopes` 只给 id 与名字字段，没有 `label`）；
 * M2c 按拍板改成这里拼。名字缺失才回退成 id——**不猜、不空**。
 */
export function scopeLabelOf(scope: Pick<GuestScopeView, "agentId" | "projectId" | "label" | "agentName" | "projectName" | "taskTitle">): string {
  if (typeof scope.label === "string" && scope.label !== "") return scope.label;
  const agent = scope.agentName ?? scope.agentId;
  const project = scope.projectName ?? scope.projectId;
  return scope.taskTitle !== undefined && scope.taskTitle !== ""
    ? `${agent} · ${project} · ${scope.taskTitle}`
    : `${agent} · ${project}`;
}

/**
 * 访客自己的会话行（M2c）。
 *
 * shape 与主界面的会话行同源（`sessionId` + `title`），另带它的范围坐标：
 * 列表要显示"这条对话在哪个 Agent/项目里"，而访客只能看自己的。
 */
/**
 * 会话标题：与普通 session row 同一个形状（`src/session-rows.ts:35` 的 `RowTitle`）。
 * 主人 UI 一直用 `display`，访客侧曾把它当字符串渲染 → 刷新页面时 React #31（2026-12-09 P1 抓到）。
 */
export type GuestSessionTitle = { raw: string; display: string };

/** 标题的文字形态：`display` → `raw` → 兜底（三处渲染共用，不再各自 ?? "对话"）。 */
export function sessionTitleText(title: GuestSessionTitle | undefined, fallback = "对话"): string {
  const display = title?.display?.trim() ?? "";
  if (display !== "") return display;
  const raw = title?.raw?.trim() ?? "";
  return raw !== "" ? raw : fallback;
}

export type GuestSessionRow = {
  sessionId: string;
  title?: GuestSessionTitle;
  agentId?: string;
  projectId?: string;
  featureId?: string;
  taskId?: string;
  createdAt?: string;
  updatedAt?: string;
};

/**
 * 一条消息（M2b 对齐的 shape）：`{id, role, text, at}`。
 * 访客侧只会有 user 与 **approved** 的 assistant（契约 §4：pending 不下发）。
 */
/** 工具条目（B3b）：**没有 `role`**，靠 `kind:"tool"` 区分；`argsSummary` ≤80 字符，**无输出正文**。 */
export type GuestToolItem = {
  kind: "tool";
  id: string;
  name: string;
  status?: "ok" | "error";
  argsSummary?: string;
  at: string;
};

export type GuestTextItem = {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: string;
  /**
   * 只出现在 assistant 行上：`failed` = Agent 处理失败（契约 §4）。
   * 它不是"等待主人处理"——界面要显示失败提示，并**停止 pending 轮询**。
   */
  state?: "failed";
};

/** `messages` 的一条：文本（user/assistant）或工具条目（B3b），按时间序混排。 */
export type GuestMessage = GuestTextItem | GuestToolItem;

/** `POST /messages` 的 202：消息已受理，回复进审批闸门（pending / autoReply 直接 approved）。 */
export type GuestSendResult = {
  messageId: string;
  state: "pending" | "approved" | "failed";
};

export type CreateInviteInput = {
  note?: string;
  role?: GuestInviteRole;
  allowed: GuestScope[];
  /** 0055/0034：邀请码包含的房（PATCH 可增删；后端 mergeRooms 兼容旧 roomId）。 */
  rooms?: Array<{ roomId: string }>;
  /** ISO 时间串；空 = 30 天后（契约 §11）。 */
  expiresAt?: string;
  maxUses?: number;
  autoReply?: boolean;
  requireApproval?: boolean;
};

/* ── 错误 ─────────────────────────────────────────────────────────── */

/** 契约 §8 的错误信封：`{ code, message }` + HTTP 状态。 */
export class GuestFailure extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "GuestFailure";
    this.code = code;
    this.status = status;
  }
}

/**
 * 错误码 → 用户能照着做的事（规范 §7：说"发生了什么 + 怎么恢复"）。
 * 措辞刻意**不区分**「码无效 / 过期 / 撤销」三种原因（契约 §9：对访客只说"链接不可用"，
 * 不泄露这条码曾经存在过）。
 */
export const GUEST_ERROR_COPY: Record<string, string> = {
  invite_invalid: "这个链接不可用：邀请码无效、已过期或已被撤销。请向邀请你的人要一个新链接。",
  user_exists: "这个邀请码里已经有相同的用户名或邮箱。换一个，或者直接用登录码登录。",
  invalid_credentials: "用户名、邮箱或登录码对不上。登录码 10 分钟内有效，且只能用一次。",
  user_disabled: "你的账号已被停用，请联系邀请你的人。",
  user_pending: "还在等主人批准，稍后再打开这个页面。",
  scope_forbidden: "这个范围不在邀请码允许的范围内。",
  session_not_found: "这条对话不存在，或者不属于你。",
  rate_limited: "尝试太频繁了，等 10 分钟再试；或者让主人重新生成一个登录码。",
  invalid_request: "填写的内容不合要求：检查用户名（1–32 字）与邮箱格式。",
  network: "连不上服务器。检查网络后再试。",
};

export function guestErrorText(cause: unknown): string {
  if (cause instanceof GuestFailure) {
    // 服务端给了人话就用它（如审批的「这条回复已经处理过了」）；只有 message 缺省/等于码时才走错误码文案。
    if (cause.message !== "" && cause.message !== cause.code) return cause.message;
    return GUEST_ERROR_COPY[cause.code] ?? `操作失败（${cause.code}）。稍后再试。`;
  }
  if (cause instanceof TypeError) return GUEST_ERROR_COPY.network ?? "连不上服务器。检查网络后再试。";
  return cause instanceof Error ? cause.message : String(cause);
}

export function guestErrorCode(cause: unknown): string | undefined {
  return cause instanceof GuestFailure ? cause.code : undefined;
}

/* ── 校验（与契约 §2 同一口径，前端只做即时提示；最终判定在服务端）──────── */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function isEmail(value: string): boolean {
  return EMAIL_RE.test(value.trim());
}

/** 用户名：去首尾空格后 1–32 字；不做字符集限制（契约只要求必填 + 码内唯一）。 */
export function usernameProblem(value: string): string | undefined {
  const name = value.trim();
  if (name === "") return "用户名不能为空";
  if ([...name].length > 32) return "用户名最多 32 个字";
  return undefined;
}

export function emailProblem(value: string): string | undefined {
  if (value.trim() === "") return "邮箱不能为空";
  if (!isEmail(value)) return "邮箱格式不对，像 name@example.com 这样";
  return undefined;
}

/** 6 位数字（契约 §2：一次性登录码）。 */
export function oneTimeCodeProblem(value: string): string | undefined {
  const code = value.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(code)) return "登录码是 6 位数字";
  return undefined;
}

/**
 * 本机回环地址：从这些 origin 复制的链接**别人打不开**（主人的机器 vs 访客的手机）。
 * 判断放在 host 上（`127.0.0.1` / `localhost` / `::1` / `[::1]`）。
 */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch { return false; }
}

/**
 * 生成访客链接（契约 §1：`/g/<code>`）——**纯函数**，便于测试。
 *
 * 规则：origin 是本机回环 **且** 有局域网地址时 → 换成第一个 LAN 地址（端口沿用当前 origin 的端口）；
 * 否则用原 origin（已经是对外可用的地址，或拿不到 LAN 地址时不编一个假的）。
 */
export function guestLinkOf(input: { code: string; origin: string; lanList: readonly string[] }): string {
  const base = input.origin.replace(/\/$/, "");
  if (!isLoopbackOrigin(base)) return `${base}/g/${input.code}`;
  const lan = input.lanList.map((entry) => entry.trim()).filter((entry) => entry !== "")[0];
  if (lan === undefined) return `${base}/g/${input.code}`;
  let port = "";
  try { port = new URL(base).port; } catch { port = ""; }
  return `http://${lan}${port === "" ? "" : `:${port}`}/g/${input.code}`;
}

/** 浏览器里的现成封装（设置页用）：LAN 地址由调用方先取好，避免复制时再等一次请求。 */
export function inviteLink(code: string | null | undefined, lanList: readonly string[] = []): string {
  if (typeof code !== "string" || code === "") return "—";   // 防御：null 透传不许抛
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return guestLinkOf({ code, origin, lanList });
}

/**
 * 12 位码的阅读分组：`ABCD-EFGH-JK23`（只影响显示，复制/请求用原文）。
 * 非字符串（null/undefined，后端对"与码无关的动作"写 null）→ `—`：纯函数不抛。
 */
export function groupCode(code: string | null | undefined): string {
  if (typeof code !== "string" || code === "") return "—";
  const raw = code.replace(/-/g, "");
  return raw.replace(/(.{4})(?=.)/g, "$1-");
}

/* ── 模式判定 ─────────────────────────────────────────────────────── */

export type GuestMode = "real" | "mock";

const FORCE_KEY = "lifeos.guest.api";
const PROBE_CODE = "__probe__";
let mode: GuestMode | undefined;
let probing: Promise<GuestMode> | undefined;

export function forcedGuestMode(): GuestMode | undefined {
  try {
    const value = localStorage.getItem(FORCE_KEY);
    return value === "real" || value === "mock" ? value : undefined;
  } catch { return undefined; }
}

/** 已经确定的模式（还没发过请求时为 undefined；界面据此决定是否画「演示数据」）。 */
export function guestModeNow(): GuestMode | undefined {
  return mode ?? forcedGuestMode();
}

async function resolveMode(): Promise<GuestMode> {
  const forced = forcedGuestMode();
  if (forced !== undefined) return (mode = forced);
  if (mode !== undefined) return mode;
  if (probing !== undefined) return probing;
  probing = (async () => {
    try {
      const response = await fetch(`/api/guest/invite/${PROBE_CODE}`, { credentials: "same-origin" });
      const body = (await response.json().catch(() => undefined)) as { valid?: unknown } | undefined;
      /*
       * 契约 v1.3 §7/§8：公开端点 `GET /api/guest/invite/:code` **恒 200**，用 `{valid, reason}`
       * 表达有效/无效（无效码不再回 401 —— 401 `invite_invalid` 只留给注册/登录）。
       * 判据因此是"200 且 `valid` 是布尔"；拿到 HTML/404/网络错误 = 后端没起。
       */
      mode = response.status === 200 && typeof body?.valid === "boolean" ? "real" : "mock";
    } catch {
      mode = "mock";
    }
    return mode;
  })();
  return probing;
}

/* ── 请求 ─────────────────────────────────────────────────────────── */

type RawResponse = { status: number; body: unknown };

/**
 * 一次性 JSON 请求。成功返回 body；非 2xx 抛 `GuestFailure`（带契约 code）。
 *
 * `credentials: "same-origin"` 是**必备项**：访客身份是 httpOnly cookie（契约 §2），
 * 不带它跨站点部署时 cookie 不会被发送。
 */
/**
 * 访客段的唯一请求出口（错误信封 / GuestFailure / mock 分流都在这里）。
 * 0020 起导出给 `api/guest-rooms.ts` 复用：rooms 端点不在访客段下，但错误语义与 mock 分流必须同一套
 * （api.md 2.7：一个形状一处实现）。调用方传**全路径**（如 `/api/rooms/:id/messages`），本层不加前缀。
 */
export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const chosen = await resolveMode();
  const method = (init.method ?? "GET").toUpperCase();
  const body = init.body === undefined ? undefined : JSON.parse(String(init.body)) as unknown;
  let raw: RawResponse;
  if (chosen === "mock") {
    // 动态取 mock：它只服务"后端未就绪"，不该进主人应用的首屏 chunk（首屏预算见 check-bundle-size）。
    const mock = await import("./guest-mock");
    raw = await mock.guestMockRequest(path, method, body);
  } else {
    const response = await fetch(path, {
      ...init,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
    });
    const parsed = (await response.json().catch(() => undefined)) as unknown;
    raw = { status: response.status, body: parsed };
  }
  if (raw.status >= 200 && raw.status < 300) return raw.body as T;
  /*
   * 错误信封（契约 v1.3 §8 / `specs/code/api/api.md` 2.1）：`{error:{code,message}}`。
   * mock 也发这个形状（`guest-mock.ts` 的 `fail()`）——**一份形状**，两种实现。
   */
  const envelope = raw.body as { error?: { code?: unknown; message?: unknown } } | undefined;
  const code = typeof envelope?.error?.code === "string" ? envelope.error.code : "request_failed";
  const message = typeof envelope?.error?.message === "string" ? envelope.error.message : GUEST_ERROR_COPY[code] ?? code;
  throw new GuestFailure(code, message, raw.status);
}

const json = (value: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(value) });
const patch = (value: unknown): RequestInit => ({ method: "PATCH", body: JSON.stringify(value) });
const del = (): RequestInit => ({ method: "DELETE" });

/* ── 主人管理段（契约 §7 管理表）────────────────────────────────────── */

export type LoginCode = { code: string; expiresAt: string };

export const guestApi = {
  listInvites: async (): Promise<GuestInvite[]> => {
    const body = await request<{ items?: GuestInvite[] }>("/api/guest/invites");
    return body.items ?? [];
  },

  createInvite: async (input: CreateInviteInput): Promise<GuestInvite> =>
    request<GuestInvite>("/api/guest/invites", json(input)),

  updateInvite: async (id: string, input: Partial<CreateInviteInput>): Promise<GuestInvite> =>
    request<GuestInvite>(`/api/guest/invites/${encodeURIComponent(id)}`, patch(input)),

  /** 轮换：生成新码，旧码立即失效；已有 token 保留（契约 §1）。 */
  rotateInvite: async (id: string): Promise<GuestInvite> =>
    request<GuestInvite>(`/api/guest/invites/${encodeURIComponent(id)}/rotate`, { method: "POST" }),

  /** 撤销：新注册停止；已有 token 不自动失效（契约 §1）。 */
  revokeInvite: async (id: string): Promise<GuestInvite> =>
    request<GuestInvite>(`/api/guest/invites/${encodeURIComponent(id)}/revoke`, { method: "POST" }),
  /**
   * 主人直接添加访客（0039 · T4b · 0071 契约）：`POST /api/guest/users {inviteId, username, email}`。
   * 错误（400 缺字段 / 404 invite_not_found / 409 invite_invalid 撤销·过期·用尽 / 409 user_exists）
   * 由 request() 的同一错误信封抛出，调用方行内展示。
   */
  createUser: async (input: { inviteId: string; username: string; email: string }): Promise<GuestUser> => {
    const body = await request<{ user?: GuestUser }>("/api/guest/users", {
      method: "POST",
      body: JSON.stringify(input),
    });
    if (body.user === undefined) throw new Error("响应缺少 user");
    return body.user;
  },

  deleteInvite: async (id: string): Promise<void> => {
    await request<unknown>(`/api/guest/invites/${encodeURIComponent(id)}`, del());
  },

  listUsers: async (inviteId?: string): Promise<GuestOwnerUser[]> => {
    const query = inviteId === undefined ? "" : `?invite=${encodeURIComponent(inviteId)}`;
    const body = await request<{ items?: GuestOwnerUser[] }>(`/api/guest/users${query}`);
    return body.items ?? [];
  },

  /**
   * 全量替换用户授权（0041 · B4 · 后端 0073 PATCH scopes）：空数组 = 收回全部；
   * `role` 缺省时后端保留该用户当前角色（全行同值语义在后端）。
   * 幂等（全量替换），失败可安全重试；响应回显替换后的值（保存后仍以列表重拉为准）。
   */
  updateUserScopes: async (id: string, input: { scopes: GuestScope[]; role?: GuestInviteRole }): Promise<{ ok: true; scopes: GuestScope[]; role: GuestInviteRole }> =>
    request<{ ok: true; scopes: GuestScope[]; role: GuestInviteRole }>(
      `/api/guest/users/${encodeURIComponent(id)}/scopes`, patch(input)),

  /**
   * 全量替换用户房间成员（0041 · B4 · 后端 0073 PATCH rooms）：空数组 = 退出全部房间。
   * 逐房校验存在性（不存在 400）；幂等，失败可安全重试。
   */
  updateUserRooms: async (id: string, input: { rooms: string[] }): Promise<{ ok: true; rooms: string[] }> =>
    request<{ ok: true; rooms: string[] }>(
      `/api/guest/users/${encodeURIComponent(id)}/rooms`, patch(input)),

  setUserEnabled: async (id: string, enabled: boolean): Promise<GuestUser> =>
    request<GuestUser>(`/api/guest/users/${encodeURIComponent(id)}/${enabled ? "enable" : "disable"}`, { method: "POST" }),

  /** 一次性登录码（6 位 / 10 分钟 / 一次）：只在这里返回一次，界面必须提示"只显示一次"。 */
  createLoginCode: async (id: string): Promise<LoginCode> =>
    request<LoginCode>(`/api/guest/users/${encodeURIComponent(id)}/login-code`, { method: "POST" }),

  /**
   * 本机的局域网地址（`GET /api/lan` → `{items: string[]}`）。
   * **拿不到就返回空数组**：复制链接是主流程，不能因为一次探测失败把它拦住（后端这条接口在 0007 里加）。
   */
  lanAddresses: async (): Promise<string[]> => {
    try {
      const body = await ownerRequest<{ items?: unknown }>("/api/lan");
      return Array.isArray(body.items) ? body.items.filter((item): item is string => typeof item === "string" && item !== "") : [];
    } catch { return []; }
  },

  /** Agent 对外开关（契约 §7 末行：`agent.json.external.enabled`）。 */
  setAgentExternal: async (agentId: string, enabled: boolean): Promise<{ enabled: boolean }> =>
    request<{ enabled: boolean }>(`/api/agents/${encodeURIComponent(agentId)}/external`, {
      method: "PUT", body: JSON.stringify({ enabled }),
    }),
};

/* ── 主人段（本地主人视角：没有 guest cookie，也不做 mock 探测）──────────── */

/**
 * 主人侧的一行访客会话（M2a 的 owner API）：会话行 + 它的访客归属。
 *
 * `GET /api/guest/sessions`（本地主人，支持 `?user/?invite/?agent`）——
 * 这是**主人视角**，与访客的 `guestAuth.sessions()` 是两个调用面：
 * 后者按 cookie 过滤到"我自己"，前者回答"所有人"。
 */
/**
 * 主人段 `GET /api/guest/sessions` 的一行——**照真 API 抄**（2026-12-09 从 43135 实例 curl 到）：
 *
 * ```json
 * { "sessionId": "...", "agentId": "lifeosagent",
 *   "title": { "raw": "hi", "display": "hi" },
 *   "project": { "id": "workspace", "name": "workspace" },
 *   "task": {...}, "peer": null,
 *   "counts": { "user": 1, ... },
 *   "time": { "createdAt": "...", "lastMessageAt": "...", "lastActivityAt": "...", ... },
 *   "activity": { "state": "idle" }, "isDefault": false,
 *   "guest": { "userId": "gu-...", "inviteId": "gi-...", "username": "xxx" } }
 * ```
 *
 * 它是**普通 session row + guest 关联**：时间在 `time.*` 里、项目在 `project.*` 里，**没有**顶层
 * `projectId/createdAt/lastActiveAt`。C4 同款教训（mock 形状 ≠ 真 API）：mock/测试夹具必须照抄这段，
 * 不要再自己编扁平字段。
 */
export type GuestOwnerSessionRow = {
  sessionId: string;
  title?: GuestSessionTitle;
  agentId: string;
  project: { id: string; name: string };
  time?: {
    createdAt?: string;
    firstMessageAt?: string;
    lastMessageAt?: string;
    lastActivityAt?: string;
    fileModifiedAt?: string;
  };
  task?: unknown | null;
  peer?: unknown | null;
  counts?: { user: number; assistant: number; toolResult: number; system: number; total: number };
  activity?: { state: string };
  isDefault?: boolean;
  guest: {
    userId: string;
    inviteId: string;
    createdAt?: string;
    lastActiveAt?: string;
    /** coder `0007` 正在补；缺的时候调用方回退成 `userId` 或「访客」，不要崩。 */
    username?: string;
  };
};

async function ownerRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    ...(init.body === undefined ? {} : { headers: { "Content-Type": "application/json", ...(init.headers ?? {}) } }),
  });
  const body = (await response.json().catch(() => undefined)) as unknown;
  if (response.ok) return body as T;
  const envelope = body as { error?: { code?: unknown; message?: unknown } } | undefined;
  const code = typeof envelope?.error?.code === "string" ? envelope.error.code : "request_failed";
  // 服务端给了人话就用它（审批这种"具体原因"比通用文案有用）；没给才回退错误码文案。
  const message = typeof envelope?.error?.message === "string" && envelope.error.message !== ""
    ? envelope.error.message
    : GUEST_ERROR_COPY[code] ?? code;
  throw new GuestFailure(code, message, response.status);
}

/**
 * 一条待处理/已处理的访客回复（M3 审批）。
 *
 * 后端形状（coder 0010）：`{id, sessionId, text, state, createdAt, approvedAt?, approvedBy?,
 * user:{id,username}|null, invite:{id,note}|null}`。**只认这一份**；字段若差 1–2 个，改这里的映射，不重写组件。
 */
export type GuestReplyState = "pending" | "approved" | "rejected" | "failed";

export type GuestReply = {
  id: string;
  sessionId: string;
  /** 原稿/改稿后的正文（批准时服务端存的投影）。 */
  text: string;
  state: GuestReplyState;
  createdAt: string;
  approvedAt?: string;
  approvedBy?: string;
  user: { id: string; username: string } | null;
  invite: { id: string; note?: string | null } | null;
};

export const guestOwner = {
  /** 全部访客会话（不传 filter = 全部）；按 `updatedAt/lastActiveAt` 倒序由调用方决定。 */
  sessions: async (filter?: { userId?: string; inviteId?: string; agentId?: string }): Promise<GuestOwnerSessionRow[]> => {
    const query = new URLSearchParams();
    if (filter?.userId !== undefined) query.set("user", filter.userId);
    if (filter?.inviteId !== undefined) query.set("invite", filter.inviteId);
    if (filter?.agentId !== undefined) query.set("agent", filter.agentId);
    const search = query.toString() === "" ? "" : `?${query.toString()}`;
    const body = await ownerRequest<{ items?: GuestOwnerSessionRow[] }>(`/api/guest/sessions${search}`);
    return body.items ?? [];
  },

  /**
   * 访客回复（审批用）。`state=pending` = 待批准列表；不传 = `pending`（最常见的入口）。
   * 时间是服务端给的 ISO；排序由调用方按 `createdAt` 倒序（列表语义"最新的在上"）。
   */
  replies: async (filter?: {
    state?: GuestReplyState | "all";
    sessionId?: string;
    userId?: string;
    inviteId?: string;
    limit?: number;
  }): Promise<GuestReply[]> => {
    const query = new URLSearchParams();
    query.set("state", filter?.state ?? "pending");
    if (filter?.sessionId !== undefined) query.set("session", filter.sessionId);
    if (filter?.userId !== undefined) query.set("user", filter.userId);
    if (filter?.inviteId !== undefined) query.set("invite", filter.inviteId);
    if (filter?.limit !== undefined) query.set("limit", String(filter.limit));
    const body = await ownerRequest<{ items?: GuestReply[] }>(`/api/guest/replies?${query.toString()}`);
    return body.items ?? [];
  },

  /** 批准；带 `text` = 改稿（只改投影，不回写 session）。 */
  approve: async (id: string, text?: string): Promise<GuestReply> =>
    ownerRequest<GuestReply>(`/api/guest/replies/${encodeURIComponent(id)}/approve`, {
      method: "POST",
      body: JSON.stringify(text === undefined ? {} : { text }),
    }),

  /** 拒绝；`text` 可选（给访客看的说明）；不传则访客看到通用「主人未回复」。 */
  reject: async (id: string, text?: string): Promise<GuestReply> =>
    ownerRequest<GuestReply>(`/api/guest/replies/${encodeURIComponent(id)}/reject`, {
      method: "POST",
      body: JSON.stringify(text === undefined ? {} : { text }),
    }),
};

/* ── 访客段（契约 §7 访客表）────────────────────────────────────────── */

/**
 * `GET /api/guest/invite/:code` 的公开返回（契约 v1.3）：**恒 200**，
 * 用 `valid` 表达可用性；`note` 只给注册/登录后的 `/me`（公开端点不泄露主人备注的语义另说）。
 */
export type GuestInvitePublic = {
  valid?: boolean;
  reason?: string | null;
  note?: string;
  expiresAt?: string;
  requireApproval?: boolean;
  /**
   * 0033 房间邀请：带 cookie 探测时，已是本房成员 → true。
   * 公开探测（无 cookie）不返回；是否成员**只由后端判**，前端不自己推。
   * 0055 起多房间：任一间已加入即 true。
   */
  alreadyMember?: boolean;
  /** 0055：邀请码可用的 Agent（名字已查注册表；查不到给 id）。落地页清单用。 */
  agents?: Array<{ id: string; name: string; projectId: string }>;
  /** 0055：邀请码包含的房间（房被归档的条目后端已省略）。落地页清单用；空 = 纯 Agent 码。 */
  rooms?: Array<{ id: string; title: string }>;
  /** 0055 前的旧字段（= rooms[0]），只作兑底一版，不再作为判据。 */
  roomId?: string | null;
  roomTitle?: string | null;
};

export const guestAuth = {
  /**
   * 公开：码是否可用。**不返回任何用户信息**（契约 §7）。
   *
   * v1.3 起无效码是 `200 {valid:false,reason}` 而不是 401 —— 所以"不可用"要在这里判，
   * 转成与注册/登录一致的 `invite_invalid`（同一个错误码，界面只有一套文案与分支）。
   */
  invite: async (code: string): Promise<GuestInvitePublic> => {
    const body = await request<GuestInvitePublic>(`/api/guest/invite/${encodeURIComponent(code)}`);
    if (body.valid === false) {
      throw new GuestFailure("invite_invalid", GUEST_ERROR_COPY.invite_invalid ?? "invite_invalid", 200);
    }
    return body;
  },

  register: async (code: string, username: string, email: string): Promise<GuestMe> =>
    request<GuestMe>("/api/guest/register", json({ code, username: username.trim(), email: email.trim() })),

  login: async (code: string, username: string, email: string, oneTimeCode: string): Promise<GuestMe> =>
    request<GuestMe>("/api/guest/login", json({
      code, username: username.trim(), email: email.trim(), oneTimeCode: oneTimeCode.replace(/\s+/g, ""),
    })),

  /** 已登录访客凭码补加入（0057 · 0034）：POST /api/guest/join {code}，后端幂等；成功后宿主重载身份。 */
  join: async (code: string): Promise<{ joined: { rooms: string[]; agents: string[] }; alreadyMember: boolean }> =>
    request("/api/guest/join", json({ code })),

  logout: async (): Promise<void> => {
    await request<unknown>("/api/guest/logout", { method: "POST" });
  },

  /** 浏览器带着 cookie 打开页面时用它决定落在哪一屏；401 = 没登录。 */
  me: async (): Promise<GuestMe> => request<GuestMe>("/api/guest/me"),

  updateEmail: async (email: string): Promise<GuestMe> =>
    request<GuestMe>("/api/guest/me", patch({ email: email.trim() })),

  scopes: async (): Promise<GuestScopeView[]> => {
    const body = await request<{ items?: GuestScopeView[] }>("/api/guest/scopes");
    return body.items ?? [];
  },

  sessions: async (): Promise<GuestSessionRow[]> => {
    const body = await request<{ items?: GuestSessionRow[] }>("/api/guest/sessions");
    return body.items ?? [];
  },

  /** 新建会话：scope 必须在 allowed 内（契约 §3；越界由服务端 403）。 */
  createSession: async (scope: { agentId: string; projectId: string; featureId?: string; taskId?: string }): Promise<GuestSessionRow> =>
    request<GuestSessionRow>("/api/guest/sessions", json(scope)),

  /** 自己的 + 已批准的回复（pending 不下发）。 */
  messages: async (sessionId: string): Promise<GuestMessage[]> => {
    const body = await request<{ items?: GuestMessage[] }>(`/api/guest/sessions/${encodeURIComponent(sessionId)}/messages`);
    return body.items ?? [];
  },

  /** 发送：202 `{messageId, state}`；`state=pending` = 等主人批准，`approved` = 直接可见。 */
  sendMessage: async (sessionId: string, text: string): Promise<GuestSendResult> =>
    request<GuestSendResult>(`/api/guest/sessions/${encodeURIComponent(sessionId)}/messages`, json({ text })),
};

/* ── 范围选项的数据源（既有接口，不需要新端点）───────────────────────── */

export type ScopeOptionAgent = { id: string; name: string; external: boolean };
export type ScopeOptionProject = { id: string; name: string };
export type ScopeOptionTask = { id: string; title: string; featureId: string; isDefault: boolean };

/** `GET /api/agents`：`external` 字段后端可能还没有（M1 后端同批加），缺省按 false。 */
export async function loadScopeAgents(): Promise<ScopeOptionAgent[]> {
  const response = await fetch("/api/agents", { credentials: "same-origin" });
  if (!response.ok) throw new GuestFailure("network", `读取 Agent 失败（HTTP ${response.status}）`, response.status);
  const body = (await response.json()) as { items?: Array<{ id?: unknown; name?: unknown; external?: unknown }> };
  const items = (body.items ?? []).flatMap((entry) => {
    if (typeof entry.id !== "string") return [];
    const external = typeof entry.external === "object" && entry.external !== null
      ? (entry.external as { enabled?: unknown }).enabled === true
      : false;
    return [{ id: entry.id, name: typeof entry.name === "string" ? entry.name : entry.id, external }];
  });
  rememberGuestNames(Object.fromEntries(items.map((item) => [item.id, item.name])));
  return items;
}

export async function loadScopeProjects(agentId: string): Promise<ScopeOptionProject[]> {
  const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}/projects`, { credentials: "same-origin" });
  if (!response.ok) throw new GuestFailure("network", `读取项目失败（HTTP ${response.status}）`, response.status);
  const body = (await response.json()) as { items?: Array<{ id?: unknown; name?: unknown }> };
  const items = (body.items ?? []).flatMap((entry) => (
    typeof entry.id === "string" ? [{ id: entry.id, name: typeof entry.name === "string" ? entry.name : entry.id }] : []
  ));
  rememberGuestNames(Object.fromEntries(items.map((item) => [item.id, item.name])));
  return items;
}

/** `GET /api/agents/:id/projects/:pid/tasks` → 任务（带 featureId，用来拼 allowed 的 feature/task 对）。 */
export async function loadScopeTasks(agentId: string, projectId: string): Promise<ScopeOptionTask[]> {
  const response = await fetch(
    `/api/agents/${encodeURIComponent(agentId)}/projects/${encodeURIComponent(projectId)}/tasks`,
    { credentials: "same-origin" },
  );
  if (!response.ok) throw new GuestFailure("network", `读取任务失败（HTTP ${response.status}）`, response.status);
  const body = (await response.json()) as {
    items?: Array<{ id?: unknown; title?: unknown; featureId?: unknown; isDefault?: unknown }>;
  };
  const items = (body.items ?? []).flatMap((entry) => (typeof entry.id === "string"
    ? [{
      id: entry.id,
      title: typeof entry.title === "string" ? entry.title : entry.id,
      featureId: typeof entry.featureId === "string" ? entry.featureId : "",
      isDefault: entry.isDefault === true,
    }]
    : []));
  rememberGuestNames(Object.fromEntries(items.map((item) => [item.id, item.title])));
  return items;
}

