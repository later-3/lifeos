// 房间行组装（Task 0001 · P1-a）：前端"会话列表里的房间行"的唯一数据形状。
//
// ## 为什么单独一个模块
//
// api 规范 2.7（同一个对象只有一个形状、一处实现）：前端房间行要的不是一个裸 `Room`——
// 它要"最后活动时间"与"最近一条摘要"（列表展示），这两样在 `room_messages` 里。
// 组装（Room + 末条消息 → 行）只写在这里：HTTP 端点与未来的工具外壳都调它，
// 不在各自的调用点拼第二份。
//
// ## lastActivityAt 的降级语义（backend 2.9 的读侧对应）
//
// `readRoomMessagesChecked` 的 `failed`（文件在但读不了）→ `lastActivityAt: null`、
// 摘要为空——**行退回 createdAt**（前端据此排序与显示"建于"），不编一个假时间。
// ENOENT（还没有消息）是正常空，同样落 `null`，两种"没有"语义一致：行都还在，
// 只是"没有活动记录"。
import { readRoomMessagesChecked, summarizeRoomText, type RoomMessage } from "./room-messages.ts";
import { listRooms, type Room } from "./room.ts";

/** 房间行：列表展示用的投影（会话列表混排的"房间"一侧）。 */
export type RoomRow = {
  id: string;
  title: string;
  projectId: string;
  createdAt: string;
  /** 房间的 supervisor（协调调度者）；没有指定 = null（读侧用 `supervisorOf()` 的同源事实）。 */
  supervisorAgentId: string | null;
  /** 根会话：点房间行打开它（用户拍板 D3）。 */
  root: { agentId: string; sessionId: string };
  /** 成员（叠头像渲染用）；role 透传 host/participant。 */
  members: ReadonlyArray<{ agentId: string; role: "host" | "participant" }>;
  /** 最后活动时间 = room_messages 末条 `at`；没有消息或读取失败 = null（退回 createdAt）。 */
  lastActivityAt: string | null;
  /** 最近一条消息的单行摘要（`summarizeRoomText` 同一函数）；没有 = ""。 */
  lastMessagePreview: string;
};

/** 末条消息 → (lastActivityAt, preview)。纯函数，穷举测试见 test/room-rows.test.mjs。 */
export function roomActivityOf(messages: readonly RoomMessage[]): { lastActivityAt: string | null; preview: string } {
  const last = messages.length > 0 ? messages[messages.length - 1] : undefined;
  if (last === undefined) return { lastActivityAt: null, preview: "" };
  return { lastActivityAt: last.at, preview: summarizeRoomText(last.body) };
}

/** Room → RoomRow 的纯投影（消息事实由调用方给：IO 与投影分离，测试不用造文件）。 */
export function roomRowOf(room: Room, activity: { lastActivityAt: string | null; preview: string }): RoomRow {
  return {
    id: room.id,
    title: room.title,
    projectId: room.projectId,
    createdAt: room.createdAt,
    supervisorAgentId: room.supervisorAgentId ?? null,
    root: { agentId: room.root.agentId, sessionId: room.root.sessionId },
    members: room.members.map((member) => ({ agentId: member.agentId, role: member.role })),
    lastActivityAt: activity.lastActivityAt,
    lastMessagePreview: activity.preview,
  };
}

/** 组装某个 project 下**属于某个创建者 Agent**的房间行（拍板 D1：房间挂创建者 Agent × project 下）。
 *
 * 归属判据 = `root.agentId`（createRoom 保证它恒等于 host/调用者；未来 supervisor 替换也不改归属）。
 * workspace 是共享 project：不加这层过滤，host-a 建的房间会漏进所有绑定 workspace 的 agent 列表。
 */
export async function roomRowsOf(projectId: string, hostAgentId: string): Promise<RoomRow[]> {
  const rooms = await listRooms(projectId);
  const owned = rooms.filter((room) => room.root.agentId === hostAgentId);
  return Promise.all(owned.map(async (room) => {
    const read = await readRoomMessagesChecked({ projectId, roomId: room.id, limit: 1 });
    const activity = read.failed !== undefined
      ? { lastActivityAt: null, preview: "" }
      : roomActivityOf(read.messages);
    return roomRowOf(room, activity);
  }));
}
