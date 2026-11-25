// 房间（Room）：上层管理/展示概念，**不碰 session 的内容**（Task 0034 · P7-a）。
//
// ## 两层的关系（`08-房间模型.md` §1）
//
// - **Session 是底层**：对话全部发生在 session 里，room 不产生任何消息；
// - **Room 是上层**：谁参与、根在哪、关联了哪些 session、跑过什么。
//
// 所以本模块只做三件事：**存/读 room.json**、**校验**、**反查**（session → room）。
//
// ## 三条硬约束（用户裁决）
//
// 1. **room 记 session，session 不记 room** —— 不改 session 格式，老数据零影响。
// 2. **room 不管 task** —— `room.json` 里没有 `taskId` 字段（task 归 session 的 `lifeos_active_task`）。
// 3. **`projectId` 创建时固定、此后不可改** —— 要换 project 就新建一个 room。
//
// ## 为什么 ID 是不透明的随机串（`09-P7参考核对.md` §2）
//
// mattermost（UUID→z-base-32）、Rocket.Chat（不透明 `_id`）、zulip（自增 int + 独立 name）
// 三家都**把 ID 与展示名分离**，没有一家把标题拼进 ID。
// 我们在 `task` 那边已经付过"标题进目录名"的代价（重名/非法字符/改标题后不一致），不重复。
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { writeTextAtomic } from "./atomic-file.ts";
import { readAgent, listAgents } from "./agents.ts";
import { sessionExists } from "./agent-host.ts";
import { listAgentProjects, bindProject } from "./projects.ts";
import { readGlobalProject } from "./project-registry.ts";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";

/** 房间目录所在层：共享 project（`~/.lifeos/projects/<projectId>/rooms/`）。workspace 同一套。 */
const roomsRoot = (projectId: string): string => join(resolveHome(), "projects", projectId, "rooms");
const roomDir = (projectId: string, roomId: string): string => join(roomsRoot(projectId), roomId);
const roomFile = (projectId: string, roomId: string): string => join(roomDir(projectId, roomId), "room.json");

/* ────────────────────────── ID ────────────────────────── */

/**
 * z-base-32 字母表（mattermost 用的同一个：`server/public/model/utils.go:402`）。
 *
 * 为什么不用 hex：这个字母表去掉了容易看错的字符（`0/o`、`1/l`、`2/z` 的取舍），
 * 手抄或读日志时认错风险低。这是 mattermost 选它的理由，同样适用我们。
 */
const ZBASE32 = "ybndrfg8ejkmcpqxot1uwisza345h769";

/** 12 字符 × 5 bit ≈ 60 bit 熵。100 万个 room 的碰撞概率 ≈ 4e-7（生日界），够用且目录名短。 */
const ROOM_ID_CHARS = 12;

/** 生成房间 id：`r-` + z-base-32 的 12 字符（例 `r-k8m2vx4qa9bd`）。 */
export function newRoomId(): string {
  const bytes = randomBytes(ROOM_ID_CHARS);
  let out = "";
  for (let i = 0; i < ROOM_ID_CHARS; i += 1) out += ZBASE32[bytes[i]! % ZBASE32.length];
  return `r-${out}`;
}

/* ────────────────────────── 数据结构 ────────────────────────── */

/**
 * 参与者：**数组**，不是"用户 + Agent"两个字段（`08-房间模型.md` §10）。
 *
 * 现在只有一个 user；将来多用户不用改结构。这是有意不为"单用户"写死。
 */
export type RoomParticipant =
  | { kind: "user"; id: string }
  | { kind: "agent"; id: string };

export type RoomMember = {
  agentId: string;
  /** `host` = 建房者（主 Agent，提示词里的角色，不是代码里的 supervisor）；其余是 `participant`。 */
  role: "host" | "participant";
  joinedAt: string;
};

/** room 关联的一条 session。`via` 说明它是怎么进来的。 */
export type RoomSession = {
  agentId: string;
  sessionId: string;
  /** `root` = 根会话；`ask` / `send` = 由工具产生；`manual` = 手动关联。 */
  via: "root" | "ask" | "send" | "manual";
  addedAt: string;
  /** 谁把它带进来的（Agent id）。root 时等于 root 的 agentId。 */
  addedBy?: string;
};

export type Room = {
  id: string;
  title: string;
  /** **创建时固定，不可改**（用户裁决：要换 project 就新建一个 room）。 */
  projectId: string;
  /** 根 session：只有一条。换它只是改这个字段，旧 session 一字不动。 */
  root: { agentId: string; sessionId: string };
  members: RoomMember[];
  sessions: RoomSession[];
  participants: RoomParticipant[];
  createdAt: string;
  createdBy: RoomParticipant;
};

/* ────────────────────────── 错误 ────────────────────────── */

export type RoomErrorCode =
  | "room_not_found"
  | "invalid_request"
  | "project_not_found"
  | "member_not_found"
  | "member_archived"
  | "member_project_unbindable"
  | "root_session_not_found"
  | "root_not_member"
  | "host_already_left";

export type RoomError = { ok: false; code: RoomErrorCode; message: string };

/* ────────────────────────── 读 ────────────────────────── */

/** 读一条 room；坏文件/字段缺失时返回 undefined（不抛，调用方决定怎么报）。 */
export async function readRoom(projectId: string, roomId: string): Promise<Room | undefined> {
  const text = await readFile(roomFile(projectId, roomId), "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    const raw = JSON.parse(text) as Partial<Room>;
    if (typeof raw.id !== "string" || typeof raw.projectId !== "string") return undefined;
    return {
      id: raw.id,
      title: typeof raw.title === "string" ? raw.title : "",
      projectId: raw.projectId,
      root: raw.root as Room["root"],
      members: Array.isArray(raw.members) ? raw.members : [],
      sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
      participants: Array.isArray(raw.participants) ? raw.participants : [],
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
      createdBy: (raw.createdBy ?? { kind: "agent", id: "" }) as RoomParticipant,
    };
  } catch {
    return undefined;
  }
}

/** 列出某个 project 下所有 room（扫目录；按 createdAt 升序，稳定）。 */
export async function listRooms(projectId: string): Promise<Room[]> {
  const entries = await readdir(roomsRoot(projectId), { withFileTypes: true }).catch(() => []);
  const rooms: Room[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const room = await readRoom(projectId, entry.name);
    if (room !== undefined) rooms.push(room);
  }
  return rooms.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/* ────────────────────────── 反查 ────────────────────────── */

/**
 * 反查：一条 session 属于哪个 room（`08-房间模型.md` §3：room 记 session，所以只能扫 room）。
 *
 * 为什么扫全部：room 数量远少于 session（一个 project 通常个位数）。
 * 如果将来 room 到几百个再加反向索引 —— 现在加索引是过度设计，且索引要维护同步。
 *
 * 同名 sessionId 理论上可能在不同 Agent 下重号（UUID 实际不会），所以用 `(agentId, sessionId)` 配对。
 */
export async function roomOfSession(agentId: string, sessionId: string): Promise<Room | undefined> {
  const projects = await readdir(join(resolveHome(), "projects"), { withFileTypes: true }).catch(() => []);
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const rooms = await listRooms(project.name);
    for (const room of rooms) {
      if (room.sessions.some((s) => s.agentId === agentId && s.sessionId === sessionId)) return room;
    }
  }
  return undefined;
}

/* ────────────────────────── 建房 ────────────────────────── */

export type CreateRoomInput = {
  title: string;
  projectId: string;
  /** 至少一个（含调用者自己）。 */
  members: string[];
  /** 省略 = 用 `caller.sessionId`。 */
  rootSessionId?: string;
  caller: { agentId: string; sessionId?: string; userId?: string };
};

/**
 * 建房间（`phases/P7-a-建房与查询.md` §4 T1）。
 *
 * 顺序很重要：**先校验完再落盘**，避免落一半留下脏目录。
 */
export async function createRoom(input: CreateRoomInput): Promise<{ ok: true; room: Room } | RoomError> {
  const title = input.title.trim();
  if (title === "") return { ok: false, code: "invalid_request", message: "房间标题不能为空" };

  const projectId = input.projectId.trim();
  if (projectId === "") return { ok: false, code: "invalid_request", message: "必须指定 projectId（创建后不可更改）" };
  // workspace 是内置共享 project（`project.json` 只有 id 与名称），也允许建房。
  const project = projectId === "workspace" ? { id: "workspace" } : await readGlobalProject(projectId);
  if (project === undefined) {
    return { ok: false, code: "project_not_found", message: `找不到项目 "${projectId}"（room 的 project 创建后不可更改，请先确认项目存在）` };
  }

  // 成员去重 + 必须含调用者自己
  const memberIds = [...new Set([input.caller.agentId, ...input.members.map((id) => id.trim()).filter((id) => id !== "")])];
  if (memberIds.length < 2) {
    return { ok: false, code: "invalid_request", message: "房间至少要包含两个参与者（调用者 + 至少一个其他 Agent）" };
  }
  for (const agentId of memberIds) {
    const agent = await readAgent(agentId);
    if (agent === undefined) return { ok: false, code: "member_not_found", message: `找不到 Agent "${agentId}"` };
    if (agent.archivedAt !== undefined) return { ok: false, code: "member_archived", message: `Agent "${agentId}" 已归档，不能加入房间` };
  }

  // 成员的项目绑定（`08-房间模型.md` §9.2）：缺就绑到同一目录；绑不上要报清是谁。
  for (const agentId of memberIds) {
    const bound = await ensureMemberProject(agentId, projectId);
    if (!bound.ok) return bound;
  }

  // root session 校验（§9.2）：省略 = 调用者当前 session；给了就要存在、且属于某个成员。
  const rootAgentId = input.caller.agentId;
  const rootSessionId = input.rootSessionId ?? input.caller.sessionId;
  if (rootSessionId === undefined || rootSessionId.trim() === "") {
    return { ok: false, code: "invalid_request", message: "调用方没有当前 session，且未提供 rootSessionId" };
  }
  const rootOwner = await findSessionOwner(memberIds, rootSessionId.trim());
  if (rootOwner === undefined) {
    return {
      ok: false,
      code: "root_session_not_found",
      message: `找不到 session "${rootSessionId}"（不在成员 ${memberIds.join(" / ")} 名下）`,
    };
  }

  const now = new Date().toISOString();
  const roomId = newRoomId();
  const room: Room = {
    id: roomId,
    title,
    projectId,
    root: { agentId: rootOwner, sessionId: rootSessionId.trim() },
    members: memberIds.map((agentId) => ({
      agentId,
      role: agentId === input.caller.agentId ? "host" : "participant",
      joinedAt: now,
    })),
    sessions: [{ agentId: rootOwner, sessionId: rootSessionId.trim(), via: "root", addedAt: now, addedBy: input.caller.agentId }],
    participants: [
      ...(input.caller.userId !== undefined ? [{ kind: "user" as const, id: input.caller.userId }] : []),
      ...memberIds.map((agentId) => ({ kind: "agent" as const, id: agentId })),
    ],
    createdAt: now,
    createdBy: { kind: "agent", id: input.caller.agentId },
  };

  await persistRoom(room);
  return { ok: true, room };
}

/**
 * 落盘：room.json + 目录说明 + log.md（`08-房间模型.md` §2.4）。
 *
 * - `room.json` 用 `writeTextAtomic`（tmp+rename，写到一半崩溃不留半截）；
 * - `AGENTS.md` / `log.md` 用 create-only（**不覆盖**已有内容 —— 那是用户/Agent 写的记录）。
 */
async function persistRoom(room: Room): Promise<void> {
  const dir = roomDir(room.projectId, room.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeTextAtomic(roomFile(room.projectId, room.id), JSON.stringify(room, null, 2) + "\n");
  await writeIfMissing(join(dir, "AGENTS.md"), roomNotes(room));
  await writeIfMissing(join(dir, "log.md"), `# ${room.title} · 房间日志\n\n> 这个房间发生过什么。只追加，不改写历史。\n\n- ${new Date().toISOString()} 建房（host: ${room.createdBy.kind === "agent" ? room.createdBy.id : room.createdBy.id}，成员 ${room.members.length} 个）\n`);
}

async function writeIfMissing(path: string, content: string): Promise<void> {
  await writeFile(path, content, { encoding: "utf8", mode: 0o600, flag: "wx" }).catch(() => { /* 已存在：不覆盖 */ });
}

/** 房间目录的说明文件（协议 §5.2：建目录即写说明）。文字随 room 内容变，所以不取 skeleton 模板。 */
function roomNotes(room: Room): string {
  return `# 房间：${room.title}

> 角色：房间目录　类型：说明　状态：现行
> 房间是**上层管理与展示概念**，对话本身发生在各自的 session 里（\`08-房间模型.md\` §1）。

## 这是什么

- 一个房间 = 一组参与者 + 一个根 session + 若干关联 session；
- **房间不产生任何消息**，它只回答"谁参与、根在哪、关联了哪些 session"；
- 房间的 \`projectId\` 是**创建时固定**的（要换就新建本房间）。

## 里面有什么

| 文件 | 是什么 |
|---|---|
| \`room.json\` | 唯一事实源：根 session、成员、关联的 session、参与者 |
| \`log.md\` | 这个房间发生过什么（只追加） |

## 当前内容

- 房间 id：\`${room.id}\`
- 项目：\`${room.projectId}\`
- 根 session：\`${room.root.agentId}\` / \`${room.root.sessionId}\`
- 成员：${room.members.map((m) => `\`${m.agentId}\`(${m.role})`).join("、")}
- 已关联 session：${room.sessions.length} 条

## 怎么用

- 查房间：\`lifeos_room_get\`；查成员：\`lifeos_room_members\`；查与自己相关的 session：\`lifeos_room_sessions\`
- 本目录**不要手改** \`room.json\`（用工具改）；\`log.md\` 可以追加。
`;
}

/* ────────────────────────── 校验辅助 ────────────────────────── */

/**
 * 确保成员绑定了 room 的 project（`08-房间模型.md` §9.2）。
 *
 * 为什么必须：room 的 project 是权威 —— 成员没绑就绑到同一目录（不建孤儿目录）；
 * `workspace` 是内置 project，不需要绑定。
 */
async function ensureMemberProject(agentId: string, projectId: string): Promise<{ ok: true } | RoomError> {
  if (projectId === "workspace") return { ok: true };
  const owned = await listAgentProjects(agentId);
  if (owned.some((item) => item.id === projectId)) return { ok: true };
  const global = await readGlobalProject(projectId);
  if (global?.path === undefined) {
    return {
      ok: false,
      code: "member_project_unbindable",
      message: `项目 "${projectId}" 没有可绑定的目录路径，Agent "${agentId}" 无法加入（只有 workspace 这类内置项目的成员免绑定）`,
    };
  }
  const bound = await bindProject(agentId, global.path);
  if ("code" in bound) {
    return {
      ok: false,
      code: "member_project_unbindable",
      message: `无法把项目 "${projectId}" 绑定到 Agent "${agentId}"：${bound.message}`,
    };
  }
  return { ok: true };
}

/**
 * 在给定成员里找 session 的归属 Agent（`session_not_found` 的对立面）。
 *
 * 为什么判据是"属于某个成员"而不是"属于调用者"：创建者可以指定**别人的** session 当 root
 * （例如 A 建房，把 C↔A 设为 root）。所以只要这条 session 在某个成员名下就合法。
 */
async function findSessionOwner(memberIds: string[], sessionId: string): Promise<string | undefined> {
  for (const agentId of memberIds) {
    if (await sessionExists(agentId, sessionId).catch(() => false)) return agentId;
  }
  return undefined;
}

/** 所有 Agent 的 id（给"必须是已知 Agent"的校验用；当前 createRoom 走 readAgent 逐个校验）。 */
export async function listKnownAgentIds(): Promise<string[]> {
  return (await listAgents()).map((agent) => agent.id);
}

/** 把一条已存在的 session 关联进房间（P7-b 的 T6 会用；P7-a 只建 root 那一条）。 */
export async function attachSession(
  projectId: string,
  roomId: string,
  entry: { agentId: string; sessionId: string; via: RoomSession["via"]; addedBy?: string },
): Promise<{ ok: true; room: Room } | RoomError> {
  const room = await readRoom(projectId, roomId);
  if (room === undefined) return { ok: false, code: "room_not_found", message: `找不到房间 "${roomId}"` };
  const exists = room.sessions.some((s) => s.agentId === entry.agentId && s.sessionId === entry.sessionId);
  if (exists) return { ok: true, room };   // 幂等：重复关联不报错
  const next: Room = {
    ...room,
    sessions: [...room.sessions, {
      agentId: entry.agentId,
      sessionId: entry.sessionId,
      via: entry.via,
      addedAt: new Date().toISOString(),
      ...(entry.addedBy !== undefined ? { addedBy: entry.addedBy } : {}),
    }],
  };
  await persistRoom(next);
  void log.info("room", "attachSession", "session 关联进房间", { details: { roomId, agentId: entry.agentId, sessionId: entry.sessionId } });
  return { ok: true, room: next };
}
