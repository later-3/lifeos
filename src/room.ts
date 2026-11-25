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
import { join, resolve, sep } from "node:path";
import { writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { writeTextAtomic } from "./atomic-file.ts";
import { readAgent, listAgents } from "./agents.ts";
import { sessionExists } from "./agent-host.ts";
import { listAgentProjects, bindProject } from "./projects.ts";
import { readGlobalProject } from "./project-registry.ts";
import { resolveHome } from "./home.ts";
import { readProfile } from "./profile.ts";
import { log } from "./logging.ts";

/**
 * 房间目录所在层：共享 project（`<home>/projects/<projectId>/rooms/`）。workspace 同一套。
 *
 * ⚠️ **调用前必须已过 `safeSegment()`**：这两个参数都来自模型，直接拼进路径就能读/写到
 * 别的 project，甚至到家目录之外（reviewer 0005 · P7-a 的 P0 实测）。
 */
const roomsRoot = (projectId: string): string => join(resolveHome(), "projects", projectId, "rooms");
const roomDir = (projectId: string, roomId: string): string => join(roomsRoot(projectId), roomId);
const roomFile = (projectId: string, roomId: string): string => join(roomDir(projectId, roomId), "room.json");

/* ────────────────────────── 路径边界 ────────────────────────── */

/**
 * 路径片段的白名单：只认"一个正常的目录名"。
 *
 * 为什么必须有这一条（`api.md` 2.5 与 `fs.ts` 是同一个判据来源）：`projectId` / `roomId` 都是
 * **模型参数**，而它们直接进 `join()`。没有这道判据时，`projectId = "../../outside/manifest"`
 * 能让建房把 `rooms/<id>/`（room.json + AGENTS.md + log.md）**建到家目录之外**
 * （reviewer 0005 · P7-a 实测，我也独立复现过）。
 *
 * 为什么不用"能读到 project.json"当合法性判据：`../../x/manifest` 恰好也能读到 ——
 * 那是"路径恰好指向一个存在的目录"，不是"这个 id 合法"。
 *
 * 为什么带点号但仍挡 `..`：历史目录名里可能有 `.`（如 `0019-probe-repo`），
 * 但 `..` 是唯一能让 join 跑出父目录的片段 —— 单独挡它。
 */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 这个片段能不能安全地当一级目录名（不含 `/`、不含 `..`、不以点开头）。 */
export function isSafeSegment(value: string): boolean {
  return SAFE_SEGMENT.test(value) && !value.includes("..") && !value.startsWith(".");
}

/**
 * 把 `projectId` / `roomId` 校成安全片段。
 *
 * 白名单挡"形态不对"；`assertWithinProjects` 再挡"形态对但拼出来跑偏"（字符串层面）。
 * 两道都留着，与 `fs.ts` 的 `guardWithinRoots` 同一手法。
 */
function safeSegment(kind: "projectId" | "roomId", value: string): { ok: true; value: string } | RoomError {
  const trimmed = value.trim();
  if (!isSafeSegment(trimmed)) {
    return {
      ok: false,
      code: "invalid_request",
      message: `${kind} "${value}" 不是合法的 id（只允许字母数字与 . _ -，且不能以点开头、不能含 ..）`,
    };
  }
  return { ok: true, value: trimmed };
}

/** 拼完之后再断言"仍在家目录的 projects/ 之下"。
 *
 * ⚠️ **本函数只防字符串穿越，不含软链**（reviewer 0005 · P7-a r2 的 P2-B）：
 * `resolve()` 只做字符串规范化，一个 `projects/linked -> <家目录外>` 的软链会让它以为路径还在里面。
 * 原来这行注释写的是"防软链"，但代码做不到 —— 承诺与实现不一致，已改成事实。
 *
 * 为何暂不补 `realpath`：要补就得对 `projects/<projectId>` 做（它一定已存在），
 * 而触发软链需要"用户或别的程序已经在 projects/ 下放了软链 + 还伪造了同名 project.json"，
 * 模型侧造不出（`ln` 在 `write-guard` 的 `WRITE_COMMANDS` 里，实测 `ln -s` 被拦）。
 * 真要做的话是独立一条（与其他 "`lifeos_*` 纳入写边界" 同属一类），见 `todo/todo.md`。
 */
function assertWithinProjects(path: string): boolean {
  const base = resolve(join(resolveHome(), "projects"));
  const target = resolve(path);
  return target === base || target.startsWith(base + sep);
}

/**
 * 严格的列表校验：不是数组 → `undefined`；**任意一个元素**形状不对 → 也 `undefined`。
 *
 * 调用方（`readRoom`）用 `undefined` 表示"这份 room.json 当坏文件"。
 * 空数组是合法的（`[]` 可能真的没有元素）。
 */
function strictList<T>(value: unknown, parse: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: T[] = [];
  for (const item of value) {
    const parsed = parse(item);
    if (parsed === undefined) return undefined;
    out.push(parsed);
  }
  return out;
}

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
  /**
   * 这条 session 的**对端**（只有 ask/send 产生的会话有）。
   *
   * 为什么存在（reviewer 0005 · P7-a 的 P1-1）：`room_sessions` 声称"只返回与该 Agent 相关的"，
   * 而"相关"的判据就是"它自己 owner 的，或被 peer 关系指向的"。判据要一个能查的事实，
   * 而这个事实在会话文件里（`lifeos_peer` 标记），不在 room.json 里 ——
   * 两个选择：每次扫会话文件，或**关联时记一份**。选后者（P7-b 的 T8 反正会把 `ask`/`send` 的
   * 结果落进房间，那时对端恰好已知，记下来是零成本的）。
   *
   * 义意：`peerAgentId = X` 读作"这条会话的对端是 X"（与 `peer.ts` 的 `PeerMarker.peerAgentId` 同义）。
   */
  peerAgentId?: string;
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

/** 读一条 room；坏文件/字段缺失时返回 undefined（不抛，调用方决定怎么报）。
 *
 * 三个入参校验合计一件事：**读也不能跑出边界**。`projectId`/`roomId` 是模型参数，
 * 不加白名单时 `roomId = "../../secretproj/rooms/<id>"` 能读到别的 project 的房间
 * （reviewer 0005 · P7-a 实测）。
 */
export async function readRoom(projectId: string, roomId: string): Promise<Room | undefined> {
  const safeProject = safeSegment("projectId", projectId);
  if (!safeProject.ok) return undefined;
  const safeRoom = safeSegment("roomId", roomId);
  if (!safeRoom.ok) return undefined;
  const path = roomFile(safeProject.value, safeRoom.value);
  if (!assertWithinProjects(path)) return undefined;
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    const raw = JSON.parse(text) as Partial<Room>;
    if (typeof raw.id !== "string" || typeof raw.projectId !== "string") return undefined;
    /*
     * `root` / `members` / `participants` / `sessions` / `createdBy` **逐元素** 校验
     * （reviewer 0005 · P7-a r2 的 P2-A）。
     *
     * 为什么不能只 `Array.isArray` 就收：手写一个 `members: [{foo:1}, null, "x"]`
     * （`root` 合法）→ `readRoom` 放行 → `room_members` 在 `m.agentId` 上抛
     * `Cannot read properties of null`。与 P2-2 是同一类："坏文件返回 undefined、不抛"
     * 覆盖的是**整个对象**，不是某一个字段。任何一个元素形状不对，整份就当坏文件
     * （宁可"这个房间读不到"，也不让它把一个 TypeError 扔到工具层）。
     */
    const root = raw.root as { agentId?: unknown; sessionId?: unknown } | undefined;
    if (typeof root?.agentId !== "string" || root.agentId === "" || typeof root.sessionId !== "string" || root.sessionId === "") {
      return undefined;
    }
    const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
    const memberOf = (value: unknown): RoomMember | undefined => {
      if (typeof value !== "object" || value === null) return undefined;
      const item = value as { agentId?: unknown; role?: unknown; joinedAt?: unknown };
      if (!isText(item.agentId) || (item.role !== "host" && item.role !== "participant")) return undefined;
      return { agentId: item.agentId, role: item.role, joinedAt: typeof item.joinedAt === "string" ? item.joinedAt : "" };
    };
    const sessionOf = (value: unknown): RoomSession | undefined => {
      if (typeof value !== "object" || value === null) return undefined;
      const item = value as Record<string, unknown>;
      if (!isText(item.agentId) || !isText(item.sessionId)) return undefined;
      if (item.via !== "root" && item.via !== "ask" && item.via !== "send" && item.via !== "manual") return undefined;
      return {
        agentId: item.agentId,
        sessionId: item.sessionId,
        via: item.via,
        addedAt: typeof item.addedAt === "string" ? item.addedAt : "",
        ...(isText(item.addedBy) ? { addedBy: item.addedBy } : {}),
        ...(isText(item.peerAgentId) ? { peerAgentId: item.peerAgentId } : {}),
      };
    };
    const participantOf = (value: unknown): RoomParticipant | undefined => {
      if (typeof value !== "object" || value === null) return undefined;
      const item = value as { kind?: unknown; id?: unknown };
      if ((item.kind !== "user" && item.kind !== "agent") || !isText(item.id)) return undefined;
      return { kind: item.kind, id: item.id };
    };

    const members = strictList(raw.members, memberOf);
    const sessions = strictList(raw.sessions, sessionOf);
    const participants = strictList(raw.participants, participantOf);
    if (members === undefined || sessions === undefined || participants === undefined) return undefined;
    const createdBy = participantOf(raw.createdBy);
    if (createdBy === undefined) return undefined;

    return {
      id: raw.id,
      title: typeof raw.title === "string" ? raw.title : "",
      projectId: raw.projectId,
      root: { agentId: root.agentId, sessionId: root.sessionId },
      members,
      sessions,
      participants,
      createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
      createdBy,
    };
  } catch {
    return undefined;
  }
}

/** 列出某个 project 下所有 room（扫目录；按 createdAt 升序，稳定）。
 *
 * 当前的生产调用点只有 `roomOfSession`（反查）；工具层没直接用它 —— P7-b 的"房间列表"会。
 */
export async function listRooms(projectId: string): Promise<Room[]> {
  const safeProject = safeSegment("projectId", projectId);
  if (!safeProject.ok) return [];
  const root = roomsRoot(safeProject.value);
  if (!assertWithinProjects(root)) return [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const rooms: Room[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const room = await readRoom(safeProject.value, entry.name);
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
 * 顺序很重要（reviewer 0005 · P7-a 的 P2-4）：校验（纯判定）→ 落盘前的一切副作用（成员绑定）→ 落盘。
 * 原来的顺序把 `ensureMemberProject()`（会**真的** `bindProject`）放在 root 校验之前，
 * 于是建房失败时也留下了"成员被永久绑进这个 project"的脏副作用。
 */
export async function createRoom(input: CreateRoomInput): Promise<{ ok: true; room: Room } | RoomError> {
  const title = input.title.trim();
  if (title === "") return { ok: false, code: "invalid_request", message: "房间标题不能为空" };

  /*
   * `projectId` 是**模型参数**，先过白名单再拼路径（P0 的修法，reviewer 0005 · P7-a）。
   * 不能拿"readGlobalProject 能读到"当合法性：`../../x/manifest` 恰好也能读到。
   */
  const safeProject = safeSegment("projectId", input.projectId);
  if (!safeProject.ok) return safeProject;
  const projectId = safeProject.value;
  if (!assertWithinProjects(join(resolveHome(), "projects", projectId))) {
    return { ok: false, code: "invalid_request", message: `projectId "${input.projectId}" 跑出了家目录的 projects/ 范围` };
  }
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

  // root session 校验（§9.2）：省略 = 调用者当前 session；给了就要存在、且属于某个成员。
  const rootSessionId = (input.rootSessionId ?? input.caller.sessionId)?.trim();
  if (rootSessionId === undefined || rootSessionId === "") {
    return { ok: false, code: "invalid_request", message: "调用方没有当前 session，且未提供 rootSessionId" };
  }
  const rootOwner = await findSessionOwner(memberIds, rootSessionId);
  if (rootOwner === undefined) {
    /*
     * 区分两种失败（reviewer 0005 · P7-a 的 5.1）：本函数原来全都报 `root_session_not_found`，
     * 而 `root_not_member` 这个 code 从没被产生过 —— 阶段文档 §9.2 的表格是分开写的，实现要跟上。
     * 两种失败都不会误放行，区别只在**错误信息能不能行动**（"不存在" vs "存在但不是我们的人"）。
     */
    const existsAnywhere = await findSessionOwnerAnywhere(rootSessionId);
    if (existsAnywhere !== undefined) {
      return {
        ok: false,
        code: "root_not_member",
        message: `session "${rootSessionId}" 属于 Agent "${existsAnywhere}"，而它不在成员列表（${memberIds.join(" / ")}）里`,
      };
    }
    return {
      ok: false,
      code: "root_session_not_found",
      message: `找不到 session "${rootSessionId}"（不在成员 ${memberIds.join(" / ")} 名下）`,
    };
  }

  /*
   * 成员的项目绑定（`08-房间模型.md` §9.2）：**放在所有纯校验之后**。
   * 这一步会真的 `bindProject`（永久副作用），放在 root 校验之前的话，
   * 建房失败也会把成员永久绑进去（reviewer 0005 · P7-a 的 P2-4 实测）。
   */
  for (const agentId of memberIds) {
    const bound = await ensureMemberProject(agentId, projectId);
    if (!bound.ok) return bound;
  }

  /*
   * 用户参与者（reviewer 0005 · P7-a 的 P1-2）：`08-房间模型.md` §10.2 要求有
   * `{kind:"user"}`，但生产路径（工具）**永远不传 userId**，于是建出来的房人里只有 Agent。
   * 修法按"身份由宿主给"：`caller.userId` 给了就用，没给就读当前用户（单用户现实）。
   * **不给工具加 userId 参数** —— 那等于让模型伪造参与者。
   */
  const userId = input.caller.userId ?? (await readProfile(resolveHome())).id;

  const now = new Date().toISOString();
  const roomId = newRoomId();
  const room: Room = {
    id: roomId,
    title,
    projectId,
    root: { agentId: rootOwner, sessionId: rootSessionId },
    members: memberIds.map((agentId) => ({
      agentId,
      role: agentId === input.caller.agentId ? "host" : "participant",
      joinedAt: now,
    })),
    sessions: [{ agentId: rootOwner, sessionId: rootSessionId, via: "root", addedAt: now, addedBy: input.caller.agentId }],
    participants: [
      ...(userId !== undefined && userId !== "" ? [{ kind: "user" as const, id: userId }] : []),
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
 * - `rooms/` 这一层也要写说明（reviewer 0005 · P7-a 的 P2-3）：协议 §5.2「建目录即写说明」，
 *   而 `home:check` 已经覆盖"存在的目录都要有说明"—— 不写的话建房会把检查器从 0 错变成 1 错。
 */
async function persistRoom(room: Room): Promise<void> {
  const root = roomsRoot(room.projectId);
  const dir = roomDir(room.projectId, room.id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeIfMissing(join(root, "AGENTS.md"), roomsContainerNotes(room.projectId));
  await writeTextAtomic(roomFile(room.projectId, room.id), JSON.stringify(room, null, 2) + "\n");
  await writeIfMissing(join(dir, "AGENTS.md"), roomNotes(room));
  await writeIfMissing(join(dir, "log.md"), `# ${room.title} · 房间日志\n\n> 这个房间发生过什么。只追加，不改写历史。\n\n- ${new Date().toISOString()} 建房（host: ${room.createdBy.id}，成员 ${room.members.length} 个）\n`);
}

/** `rooms/` 容器层的说明（一个 project 一份，create-only）。 */
function roomsContainerNotes(projectId: string): string {
  return [
    "# rooms · 房间",
    "",
    "> 角色：容器目录　类型：说明　状态：现行",
    "",
    "## 背景与目的",
    "",
    "每个房间一个子目录，里面是那个房间的 room.json 与 log.md。",
    "房间是**上层管理与展示概念**：对话本身发生在各自的 session 里，房间不产生消息。",
    "",
    "## 里面有什么",
    "",
    "| 路径 | 是什么 |",
    "|---|---|",
    "| AGENTS.md | 本说明（你正在看） |",
    "| 子目录 | 一个房间：room.json（事实源）+ log.md（只追加） |",
    "",
    "## 什么时候读",
    "",
    "- 需要知道某个项目下有哪些房间 → 列本目录；",
    "- 需要知道某个房间的成员 / 根 session / 关联 session → 读对应 room.json。",
    "",
    "## 怎么用",
    "",
    "- **不要手改** room.json：用 lifeos_room_* 工具改（模型参数会先过 id 白名单）；",
    "- log.md 可以追加；",
    `- 本目录属于项目 ${projectId}。`,
    "",
  ].join("\n");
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

/**
 * 在所有**已存在的 Agent** 里找 session 的归属（不限于成员）。
 *
 * 只用来区分错误类型：这条 session 到底是不存在，还是存在但不是房间成员的人。
 * 找不到就返回 undefined（交给调用方报 `root_session_not_found`）。
 */
async function findSessionOwnerAnywhere(sessionId: string): Promise<string | undefined> {
  for (const agent of await listAgents()) {
    if (await sessionExists(agent.id, sessionId).catch(() => false)) return agent.id;
  }
  return undefined;
}

/**
 * 所有 Agent 的 id。
 *
 * 当前**没有调用点**（`createRoom` 走 `readAgent` 逐个校验，那样能同时拿到 `archivedAt`）。
 * 留着是给 P7-b 的"成员增删向导"用（一次列出可加的人）。r1 检视的 FYI-3 提醒过
 * 别把它当成漏接线 —— 这就是那句说明。
 */
export async function listKnownAgentIds(): Promise<string[]> {
  return (await listAgents()).map((agent) => agent.id);
}

/* ────────────────────── 房间内的 session 相关性 ────────────────────── */

/** 一条关联 session 与某个 Agent 的关系。 */
export type SessionRelation = "owner" | "peer" | "other";

/**
 * 这条 session 与 `who` 是什么关系（`room_sessions` 的**唯一判定处**）。
 *
 * - `owner`：它的主人就是 `who`；
 * - `peer`：它的对端是 `who`（`peerAgentId === who`，即"我发起的、或有人发起指向我"）；
 * - `other`：与本 Agent 无关（房间里与别人之间的对话）。
 *
 * 为什么之前是"假 peer"（reviewer 0005 · P7-a 的 P1-1）：
 * 旧代码写的 `others.filter((s) => s.agentId !== who)` 在 `others`（已经滤过一遍）上**恒为真**，
 * 于是房间里**所有别人的** session 都被标成 peer。工具名/描述声称"只返回与我相关的"，而实际全返回。
 *
 * `peerAgentId` 缺席时（老数据 / `manual` 关联）**不猜**：归 `other`。
 * 宁可少列一条，也不把无关的漏当成相关的。
 */
export function relationOf(session: RoomSession, who: string): SessionRelation {
  if (session.agentId === who) return "owner";
  if (typeof session.peerAgentId === "string" && session.peerAgentId !== "" && session.peerAgentId === who) return "peer";
  return "other";
}

/**
 * 把 `peerAgentId` 补到房间内的关联 session 上（读旧数据时用）。
 *
 * 用途：P7-a 之前建的房没有 `peerAgentId` 字段，那时 `room_sessions` 会把所有 peer 看成 `other`。
 * 这里给一个**只读的推算**（不改盘）：`ask`/`send` 产生的 session 自己在会话文件里记着对端，
 * 但 room 不读会话文件（那是另一个模块的职责边界）。所以这里只做"`addedBy` 的反向推断"：
 * ask 产生的 session 是 `addedBy` 发起的，所以对端 = `addedBy`。
 *
 * 这是**推断**，不是事实：`addedBy` 对 `manual` 关联也是凑巧。所以只在 `via` 是 ask/send 时用，
 * 且只在字段缺席时用（新数据已有真值）。
 */
export function inferPeerAgentId(session: RoomSession): string | undefined {
  if (typeof session.peerAgentId === "string" && session.peerAgentId !== "") return session.peerAgentId;
  if ((session.via === "ask" || session.via === "send") && typeof session.addedBy === "string" && session.addedBy !== "") {
    return session.addedBy;
  }
  return undefined;
}

/** 房间内与 `who` 相关的 session（含关系），供 `lifeos_room_sessions` 用。 */
export function sessionsRelatedTo(room: Room, who: string): Array<RoomSession & { relation: SessionRelation }> {
  const out: Array<RoomSession & { relation: SessionRelation }> = [];
  for (const session of room.sessions) {
    const peerAgentId = inferPeerAgentId(session);
    const normalized: RoomSession = peerAgentId !== undefined ? { ...session, peerAgentId } : session;
    const relation = relationOf(normalized, who);
    if (relation === "other") continue;   // 与本 Agent 无关的不返回（工具名/描述的承诺）
    out.push({ ...normalized, relation });
  }
  return out;
}

/** 把一条已存在的 session 关联进房间（P7-b 的 T6 会用；P7-a 只建 root 那一条）。 */
export async function attachSession(
  projectId: string,
  roomId: string,
  entry: { agentId: string; sessionId: string; via: RoomSession["via"]; addedBy?: string; peerAgentId?: string },
): Promise<{ ok: true; room: Room } | RoomError> {
  const safeProject = safeSegment("projectId", projectId);
  if (!safeProject.ok) return safeProject;
  const safeRoom = safeSegment("roomId", roomId);
  if (!safeRoom.ok) return safeRoom;
  /*
   * 同一房间串行（reviewer 0005 · P7-a 的 P2-1）：这是 read → 拼数组 → 整份写回，无锁。
   * 实测 20/20 轮并发丢条目、10 条并发只落 2 条 —— 而 P7-b 的 T8 会让它变成**每次 ask/send 都走**的热路径。
   * 手法与 `review-comments.ts:302-306` 同一套（进程内 chain；单机单进程足够，跨进程不在本期）。
   */
  return await serializeRoom(safeProject.value, safeRoom.value, async () => {
    const room = await readRoom(safeProject.value, safeRoom.value);
    if (room === undefined) return { ok: false, code: "room_not_found", message: `找不到房间 "${safeRoom.value}"` };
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
        ...(entry.peerAgentId !== undefined && entry.peerAgentId !== "" ? { peerAgentId: entry.peerAgentId } : {}),
      }],
    };
    await persistRoom(next);
    void log.info("room", "attachSession", "session 关联进房间", { details: { roomId: safeRoom.value, agentId: entry.agentId, sessionId: entry.sessionId } });
    return { ok: true, room: next };
  });
}

/* ──────────────────────── 同一房间串行 ──────────────────────── */

/**
 * 进程内的"同一房间串行"链（key = `projectId/roomId`）。
 *
 * 为何不做跨进程：本产品的写入口全在同一个后端进程（HTTP 与工具都在这里），
 * 跨进程并发不在本期（`review-comments.ts` 同判据）。
 */
const roomChains = new Map<string, Promise<unknown>>();

function serializeRoom<T>(projectId: string, roomId: string, work: () => Promise<T>): Promise<T> {
  const key = `${projectId}/${roomId}`;
  const prev = roomChains.get(key) ?? Promise.resolve();
  // `then(work, work)`：前一个失败也要继续跑下一个（否则一次 ENOENT 会永久卡住这个房间）
  const next = prev.then(work, work).finally(() => {
    // 最后一个人负责清理，避免 Map 无限长（房间数有界，但长跑的进程不该攒它）
    if (roomChains.get(key) === next) roomChains.delete(key);
  });
  roomChains.set(key, next);
  return next as Promise<T>;
}
