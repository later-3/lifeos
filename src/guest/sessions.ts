// 访客会话（契约 §3，M2a）：创建 / 列表 / 详情 + 主人侧全部访客会话。
//
// 事实与纪律：
// - **访客会话就是普通 Life OS session**（不另造消息模型）：本文件只做三件事——
//   校验 scope、按 scope 建普通会话、把归属写进 `guest_sessions` 索引（列表/归属用）。
// - 工具白名单**只读四件**（`read/grep/find/ls`）：通过 `createSession(..., toolNames)` 在**会话级**收窄，
//   不动全局工具集（否则主人在同一进程里的普通会话也会被削）。
// - 归属检查只有一处：`assertGuestCanAccess()`；别人的会话一律 404 `session_not_found`（不泄露存在性）。
// - 行对象复用 `sessionRowsWithChildren`（api 2.7：一个对象一处组装），不在这里另拼一份。
import { readAgent } from "../agents.ts";
import { createSession, getSession } from "../agent-host.ts";
import { cwdOfProject } from "../projects.ts";
import { sessionRowsWithChildren, type SessionRow } from "../session-rows.ts";
import { setSessionScope } from "../session-scope.ts";
import { nowIso, openGuestDb, text } from "./db.ts";
import { guestError, type GuestError } from "./errors.ts";
import { agentIsExternal, isScopeAllowed, type InviteScope } from "./scope.ts";
import { canSee, toolNamesForRole } from "../authorize/index.ts";
import type { TokenSession } from "./tokens.ts";

/** 会话里标记"这条会话属于哪个访客"的 custom entry（契约 §3 第 3 步）。 */
export const GUEST_SESSION_ENTRY = "lifeos_guest";
/**
 * `viewer` 角色的工具集（D2 起**按 grant 角色下发**，不再是 #96 的"临时全开"）。
 *
 * 实现在 `src/authorize/tool.ts` 的 `TOOL_SETS` / `toolNamesForRole()`；
 * 这个常量保留为"viewer 的别名"，给读代码的人一个稳定出口（`toolNamesForRole("viewer")` 与它同值）。
 */
export const GUEST_TOOL_NAMES = ["read", "grep", "find", "ls"] as const;

export type GuestSessionLink = {
  sessionId: string;
  userId: string;
  inviteId: string;
  agentId: string;
  projectId: string;
  featureId?: string;
  taskId?: string;
  createdAt: string;
  lastActiveAt: string;
  /** 这条会话归谁（`user:<id>` / `owner:local`）。读侧以它为准，`userId` 退化为索引列。 */
  ownerPrincipal?: string;
};

function toLink(row: Record<string, unknown>): GuestSessionLink | undefined {
  const sessionId = text(row, "session_id");
  const userId = text(row, "user_id");
  const inviteId = text(row, "invite_id");
  const agentId = text(row, "agent_id");
  const projectId = text(row, "project_id");
  const createdAt = text(row, "created_at");
  const lastActiveAt = text(row, "last_active_at");
  if (sessionId === undefined || userId === undefined || inviteId === undefined) return undefined;
  if (agentId === undefined || projectId === undefined || createdAt === undefined || lastActiveAt === undefined) return undefined;
  const featureId = text(row, "feature_id");
  const taskId = text(row, "task_id");
  const ownerPrincipal = text(row, "owner_principal");
  return {
    sessionId, userId, inviteId, agentId, projectId,
    ...(ownerPrincipal !== undefined ? { ownerPrincipal } : {}),
    ...(featureId !== undefined ? { featureId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    createdAt, lastActiveAt,
  };
}

export function readGuestSessionLink(sessionId: string): GuestSessionLink | undefined {
  const row = openGuestDb().prepare("SELECT * FROM guest_sessions WHERE session_id = ?").get(sessionId);
  return row === undefined ? undefined : toLink(row);
}

/**
 * 所有访客拥有的会话 id（D10：普通列表排除用）。
 *
 * 为什么存在：访客会话是**真实 Pi 会话**，全量扫描天然扫得到；而归属只登记在 `guest_sessions`
 * 索引里（读侧以它为准）——不排除的话，同一条对话会在普通列表和「访客」组各出现一次。
 *
 * 为什么集合由调用侧注入而不是本模块直接滤：行组装在 `session-rows.ts`，它被本模块 import
 * （依赖方向 guest → session-rows），反向 import 会成环。所以这里只查表，调用方
 * （`server.ts` 的 `rowsOf`、`workbench.ts` 的 `dayIndex`）把集合递给
 * `ordinarySessionsOf()` / `SessionRowsOptions.guestOwnedSessionIds`。
 */
export function guestOwnedSessionIds(): Set<string> {
  const rows = openGuestDb().prepare("SELECT session_id FROM guest_sessions").all();
  const out = new Set<string>();
  for (const row of rows as Array<Record<string, unknown>>) {
    const id = text(row, "session_id");
    if (id !== undefined) out.add(id);
  }
  return out;
}

export type GuestSessionFilter = { userId?: string; inviteId?: string; agentId?: string };

/** 索引行（主人侧过滤也走这里；`limit` 不设 —— 访客会话是"一个人的几十条"级别，先不造分页）。 */
export function listGuestSessionLinks(filter: GuestSessionFilter = {}): GuestSessionLink[] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.userId !== undefined) { where.push("user_id = ?"); args.push(filter.userId); }
  if (filter.inviteId !== undefined) { where.push("invite_id = ?"); args.push(filter.inviteId); }
  if (filter.agentId !== undefined) { where.push("agent_id = ?"); args.push(filter.agentId); }
  const sql = `SELECT * FROM guest_sessions${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY last_active_at DESC`;
  return openGuestDb().prepare(sql).all(...args).flatMap((row) => {
    const link = toLink(row);
    return link === undefined ? [] : [link];
  });
}

/** 唯一写入口（`createGuestSession` 与 devhome 访客种子共用；模块外可 import，不要另写 INSERT）。 */
export function insertLink(link: GuestSessionLink): void {
  openGuestDb().prepare(
    `INSERT INTO guest_sessions(session_id, user_id, invite_id, agent_id, project_id, feature_id, task_id, created_at, last_active_at, owner_principal)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    link.sessionId, link.userId, link.inviteId, link.agentId, link.projectId,
    link.featureId ?? null, link.taskId ?? null, link.createdAt, link.lastActiveAt,
    link.ownerPrincipal ?? `user:${link.userId}`,
  );
}

/**
 * 归属检查（**唯一一处**）：会话必须是这个访客的，且它的 scope 现在仍在邀请码的 `allowed` 内。
 * 任何一种不满足都回 404 —— 不区分"不存在"与"不是你的"（契约 §8：不泄露存在性）。
 */
export function assertGuestCanAccess(session: TokenSession, sessionId: string): GuestSessionLink | GuestError {
  const link = readGuestSessionLink(sessionId);
  if (link === undefined) return guestError("session_not_found", "找不到这个会话", 404);
  // 归属判定走 `canSee`（唯一入口）：自己的会话才放行，别人的一律 404（不泄露存在性）。
  const verdict = canSee(
    { kind: "guest", userId: session.user.id, inviteId: session.invite.id, username: session.user.username },
    "read",
    { type: "session", sessionId: link.sessionId, agentId: link.agentId, ...(link.ownerPrincipal !== undefined ? { ownerPrincipal: link.ownerPrincipal } : {}) },
  );
  if (!verdict.allowed) return guestError("session_not_found", "找不到这个会话", 404);
  const allowed = isScopeAllowed(session.invite.allowed, {
    agentId: link.agentId,
    projectId: link.projectId,
    ...(link.featureId !== undefined ? { featureId: link.featureId } : {}),
    ...(link.taskId !== undefined ? { taskId: link.taskId } : {}),
  });
  if (!allowed) return guestError("session_not_found", "找不到这个会话", 404);
  return link;
}

/** 索引行 → 行对象（复用 `sessionRowsWithChildren`，按 agent×project 分组一次取）。 */
export async function rowsOfLinks(links: readonly GuestSessionLink[]): Promise<Map<string, SessionRow>> {
  const groups = new Map<string, { agentId: string; projectId: string; ids: string[] }>();
  for (const link of links) {
    const key = `${link.agentId}\u0000${link.projectId}`;
    const group = groups.get(key) ?? { agentId: link.agentId, projectId: link.projectId, ids: [] };
    group.ids.push(link.sessionId);
    groups.set(key, group);
  }
  const wanted = new Set(links.map((link) => link.sessionId));
  const out = new Map<string, SessionRow>();
  for (const group of groups.values()) {
    for (const row of await sessionRowsWithChildren(group.agentId, group.projectId, { ids: group.ids })) {
      // 只要这几条自己的会话：跨 Agent 子行不是访客的东西（M2a 不展开子树）。
      if (wanted.has(row.sessionId)) out.set(row.sessionId, row);
    }
  }
  return out;
}

/** 索引里的最后活跃时间（M2b 发消息时更新；M2a 只在创建时写一次）。 */
export function touchGuestSession(sessionId: string, at: string = nowIso()): void {
  openGuestDb().prepare("UPDATE guest_sessions SET last_active_at = ? WHERE session_id = ?").run(at, sessionId);
}

/**
 * 建一条访客会话。
 *
 * 顺序按契约 §3：`validateScope` → `createSession` → `setSessionScope` → custom entry → `guest_sessions`。
 * 默认 task 不用显式写 scope：`createSession` 已经落了 `f-default + 该项目的默认 task`；
 * 只有 allowed 指定了 feature/task 时才覆盖一次。
 */
export async function createGuestSession(
  session: TokenSession,
  want: InviteScope,
): Promise<{ link: GuestSessionLink; row: SessionRow | undefined } | GuestError> {
  if (!isScopeAllowed(session.invite.allowed, want)) {
    return guestError("scope_forbidden", "这个范围没有开放给当前邀请码", 403);
  }
  const agent = await readAgent(want.agentId);
  if (agent === undefined || agent.archivedAt !== undefined || !agentIsExternal(agent)) {
    // Agent 已归档或对外开关被关掉：即时生效（不清理已有邀请码，但不再放行新会话）。
    return guestError("scope_forbidden", "这个 Agent 当前未开放外部访问", 403);
  }
  const cwd = await cwdOfProject(want.agentId, want.projectId);
  if (!cwd.ok) return guestError("scope_forbidden", cwd.message, 403);

  /*
   * 工具：**临时全开**（2026-12-10 用户拍板，演示期"能读就读，能写就写"）。
   * 原来这里传 `GUEST_TOOL_NAMES`（只读四件）；收回时把第 4 个参数加回来即可，常量与说明都还在。
   */
  /*
   * 工具：**按角色**下发（D2）。`viewer` = 只读四件，`editor` = +write/edit。
   * 这取代了 #96 的临时全开 —— "默认只读、按码开放写" 才是正确做法。
   */
  const role = session.invite.role;
  const sessionId = await createSession(want.agentId, cwd.cwd, want.projectId, toolNamesForRole(role));
  const state = await getSession(want.agentId, sessionId);
  if (state === undefined) return guestError("session_create_failed", "会话创建后读不到（已记录日志）", 500);

  if (want.featureId !== undefined) {
    const verdict = await setSessionScope(
      state.session.sessionManager,
      { projectId: want.projectId, featureId: want.featureId, taskId: want.taskId ?? "" },
      want.agentId,
    );
    if (!verdict.ok) return guestError("invalid_request", verdict.message, 400);
  }

  // 归属标记写进会话本身（主人打开这条会话时能看到它是谁带来的；`guest_sessions` 只是索引）。
  state.session.sessionManager.appendCustomEntry(GUEST_SESSION_ENTRY, {
    inviteId: session.invite.id,
    userId: session.user.id,
  });

  const at = nowIso();
  const link: GuestSessionLink = {
    sessionId,
    userId: session.user.id,
    inviteId: session.invite.id,
    agentId: want.agentId,
    projectId: want.projectId,
    ownerPrincipal: `user:${session.user.id}`,
    ...(want.featureId !== undefined ? { featureId: want.featureId } : {}),
    ...(want.taskId !== undefined ? { taskId: want.taskId } : {}),
    createdAt: at,
    lastActiveAt: at,
  };
  insertLink(link);

  // 会话文件在首条消息之前还没落盘 → 行组装不到。**不编一条假行**（标题/计数不该凭空造），
  // 由调用方按 `row: null` 处理（前端先显示"新会话"空态，M2b 发消息后就有真行了）。
  const rows = await rowsOfLinks([link]);
  return { link, row: rows.get(sessionId) };
}

/**
 * 幂等回填 `guest_sessions.owner_principal`（reviewer M2）。
 *
 * 现场：0006 那个库 163 行里有 6 行 NULL —— 那些会话**列表可见、详情 404**
 * （读侧以 `owner_principal` 为准，NULL 就等于"谁都不是"）。
 *
 * 判据：只补 `NULL` 或空串的行，按 `user_id` 推成 `user:<userId>`（这是唯一能推出来的事实）；
 * 已有值一律不动（不覆盖主人手工改过的归属），所以重复启动不会重复写。
 */
export function backfillOwnerPrincipal(): { rows: number } {
  const db = openGuestDb();
  const stale = db.prepare(
    "SELECT session_id, user_id FROM guest_sessions WHERE owner_principal IS NULL OR owner_principal = ''",
  ).all();
  let rows = 0;
  for (const row of stale) {
    const sessionId = text(row, "session_id");
    const userId = text(row, "user_id");
    if (sessionId === undefined || userId === undefined) continue;
    db.prepare("UPDATE guest_sessions SET owner_principal = ? WHERE session_id = ?")
      .run(`user:${userId}`, sessionId);
    rows += 1;
  }
  return { rows };
}
