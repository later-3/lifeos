/**
 * 访客的左栏数据（B2）：把 guest 端点映射成**主人同一套** `Agent / Group / SessionRow`。
 *
 * ## 它做什么
 *
 * - 助手列表 ← `GET /api/guest/scopes`（`{agentId, agentName, projectId, projectName}`）；
 *   同一 `agentId` 的多个 project **聚成一个助手行**——主人是"助手 → 项目 → 会话"三层，访客也必须是三层；
 * - 会话列表 ← `GET /api/guest/sessions`（真形状见 `GuestOwnerSessionRow`：`title/time/project/counts`），
 *   映射成 `SessionRow`（与主人同一个行对象，`SessionRow` 组件不用改一行）。
 *
 * ## 纪律
 *
 * - 名字只用 scope 里的 `agentName/projectName`，**不猜**（不拿 id 当名字、不用 `guestNameOf` 兜底）；
 * - 所有请求经 `transportOf(principal)`（B1 搭的骨架），访客永远不碰 `/api/*` 主人端点；
 * - 映射是纯数据整形：不排序、不改时间语义（排序交给列表既有逻辑）。
 */
import type { RowActivity } from "../../../src/row-activity.ts";
import type { SessionRow } from "../../../src/session-rows.ts";
import type { Agent, Group, Project } from "../hooks/types";
import type { Principal } from "../principal";
import { guestAuth, type GuestOwnerSessionRow } from "./guest";
import { transportOf } from "./transport";

/** `/api/guest/scopes` 的一行（真形状）。 */
type ScopeRow = {
  agentId: string;
  agentName?: string;
  projectId: string;
  projectName?: string;
};

export type GuestWorkspace = {
  agents: Agent[];
  /** agentId → 该助手的项目分组（每组带自己的会话行）。 */
  groupsByAgent: Record<string, Group[]>;
  /**
   * 0020 房间邀请：该码对应的房间坐标（探测 invite 得来；null = 普通码/未入房/探测失败）。
   * 探测在**已登录**上下文里发，roomId 存在 = 已是成员（0033 注册/借道登录即入房），
   * 不另判 alreadyMember —— 那个字段是给未登录的入口页用的。
   */
  room: { id: string; title: string } | null;
};

/**
 * invite → 房间坐标的进程内缓存：roomId 在会话期不变，对账（revalidateNow）反复调
 * `loadGuestWorkspace` 时不重复发探测；**失败不缓存**（撤销/网络抖动下次再试）。
 */
const inviteRoomCache = new Map<string, { id: string; title: string } | null>();

async function probeInviteRoom(inviteCode: string): Promise<{ id: string; title: string } | null> {
  const cached = inviteRoomCache.get(inviteCode);
  if (cached !== undefined) return cached;
  const invite = await guestAuth.invite(inviteCode);
  const room = typeof invite.roomId === "string" && invite.roomId !== ""
    ? { id: invite.roomId, title: invite.roomTitle ?? "房间" }
    : null;
  inviteRoomCache.set(inviteCode, room);
  return room;
}

/** 真 guest 会话行 → 主人 `SessionRow`（缺的字段给空值，不编内容）。 */
export function sessionRowOf(row: GuestOwnerSessionRow): SessionRow {
  const time = row.time ?? {};
  const createdAt = time.createdAt ?? new Date(0).toISOString();
  const lastActivityAt = time.lastActivityAt ?? time.lastMessageAt ?? createdAt;
  return {
    sessionId: row.sessionId,
    agentId: row.agentId,
    title: row.title ?? { raw: "", display: "" },
    project: { id: row.project?.id ?? "", name: row.project?.name ?? "" },
    task: null,
    peer: null,
    counts: row.counts ?? { user: 0, assistant: 0, toolResult: 0, system: 0, total: 0 },
    time: {
      createdAt,
      ...(time.firstMessageAt !== undefined ? { firstMessageAt: time.firstMessageAt } : {}),
      ...(time.lastMessageAt !== undefined ? { lastMessageAt: time.lastMessageAt } : {}),
      lastActivityAt,
      fileModifiedAt: time.fileModifiedAt ?? lastActivityAt,
    },
    activity: (row.activity ?? { state: "idle" }) as RowActivity,
    isDefault: row.isDefault === true,
  };
}

/** 拉一次访客的左栏（助手 + 各自的项目/会话）+ 房间探测（0020）。 */
export async function loadGuestWorkspace(principal: Principal): Promise<GuestWorkspace> {
  const transport = transportOf(principal);
  const inviteCode = principal.kind === "guest" ? principal.inviteCode : "";
  const [scopesBody, sessionsBody, room] = await Promise.all([
    transport.fetchJson<{ items?: ScopeRow[] }>("/scopes"),
    transport.fetchJson<{ items?: GuestOwnerSessionRow[] }>("/sessions"),
    // 探测失败不拖垮左栏：房间是加菜，1:1 是主食（撤销码/网络抖动 → room=null，留在会话视图）。
    inviteCode === "" ? Promise.resolve(null) : probeInviteRoom(inviteCode).catch(() => null),
  ]);
  const scopes = scopesBody.items ?? [];
  const rows = sessionsBody.items ?? [];

  const agents: Agent[] = [];
  const groupsByAgent: Record<string, Group[]> = {};
  for (const scope of scopes) {
    if (!agents.some((agent) => agent.id === scope.agentId)) {
      agents.push({ id: scope.agentId, name: scope.agentName ?? scope.agentId });
    }
    const project: Project = {
      id: scope.projectId,
      name: scope.projectName ?? scope.projectId,
      isDefault: false,
    };
    const sessions = rows
      .filter((row) => row.agentId === scope.agentId && row.project?.id === scope.projectId)
      .map(sessionRowOf);
    (groupsByAgent[scope.agentId] ??= []).push({ project, sessions });
  }
  return { agents, groupsByAgent, room };
}
