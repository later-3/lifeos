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
import type { Transport } from "./transport.ts";
import { GuestFailure, type GuestOwnerSessionRow } from "./guest.ts";
import { listGuestRooms } from "./guest-rooms.ts";
import { logger } from "./logger.ts";
import { transportOf } from "./transport.ts";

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
   * 该访客所在的**全部房间**（0040 · T6b 多房间：成员判，`listGuestRooms()`；判据是「我是不是成员」
   * ——room_members 表（0032 过滤），不是「码还有效吗」：撤码后已入房成员重登仍要能进房）。
   * **降序**（最新在前）：后端 `ORDER BY created_at, id` **升序**（src/rooms/store.ts:282，items[0]
   * 是最老的）——不能直接取第一条，这里显式降序排。空数组 = 未入房 / 取数失败（降级，不阻塞左栏）。
   */
  rooms: Array<{ id: string; title: string }>;
};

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
    // T2 · 0061：访客会话的属主都是 AI（人的实体先只做 owner），这里显式给 ai。
    entityKind: "ai",
    // 参与者事实（Task 0082）：访客会话 = 访客发起 ↔ 属主 agent；username 缺 → userId（guest.ts 同一回落）。
    participants: ([
      { kind: "guest", id: row.guest?.userId ?? "", name: row.guest?.username ?? row.guest?.userId ?? "" },
      { kind: "agent", id: row.agentId, name: row.agentId },
    ] as SessionRow["participants"]).filter((participant) => participant.id !== ""),
  };
}

/** 拉一次访客的左栏（助手 + 各自的项目/会话）+ 房间坐标（R2-125 改按成员判）。
 *
 * `transport` 可注入（Task 0079 · UT）：不传 = `transportOf(principal)`（生产路径不变）。
 * UT 用 fake transport 断言调用次数 / 映射 / 失败 reject / 空不 reject，不起浏览器。
 */
export async function loadGuestWorkspace(principal: Principal, transport?: Transport): Promise<GuestWorkspace> {
  const t = transport ?? transportOf(principal);
  const [scopesBody, sessionsBody, roomItems] = await Promise.all([
    t.fetchJson<{ items?: ScopeRow[] }>("/scopes"),
    t.fetchJson<{ items?: GuestOwnerSessionRow[] }>("/sessions"),
    // 房间是加菜不是主食（M1 教训：Promise.all 一条未实现端点把访客首页整体打挂）：
    // 取数失败降级空列表（→ room=null，留在会话视图），不弹错、不拖垮 scopes/sessions。
    principal.kind === "guest"
      ? listGuestRooms().catch((error: unknown) => {
          logger.warn("guest-workspace", "房间列表取数失败，本次装配不带房间", {
            code: error instanceof GuestFailure ? error.code : "request_failed",
            ...(error instanceof GuestFailure ? { status: error.status } : {}),
          });
          return [];
        })
      : Promise.resolve([]),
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
  // 排序方向知识（R2-125 → 0040）：后端升序、前端降序（最新在前）——切换器与默认进的顺序都吃这份。
  const rooms = [...roomItems].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { agents, groupsByAgent, rooms };
}
