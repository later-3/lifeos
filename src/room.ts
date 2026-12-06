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
import { appendFile, mkdir, readdir, readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { writeTextAtomic } from "./atomic-file.ts";
import { readAgent, listAgents } from "./agents.ts";
import { sessionExists, getSession } from "./agent-host.ts";
import { listAgentProjects, bindProject } from "./projects.ts";
import { readGlobalProject } from "./project-registry.ts";
import { resolveHome } from "./home.ts";
import { readProfile } from "./profile.ts";
import { log } from "./logging.ts";
import { isSafeSegment } from "./safe-segment.ts";

// 判据搬到了 safe-segment.ts（它不该经 room.ts 把 agent-host 拖进加载链）。
// 这里 re-export：既有调用方与测试的 import 路径不变。
export { isSafeSegment };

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
  /** `root` = 根会话；`ask` / `send` / `delegate` = 由工具产生；`manual` = 手动关联。 */
  via: "root" | "ask" | "send" | "manual" | "delegate";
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
  /**
   * 房间的 supervisor（负责协调调度的那个 Agent id），建房时由用户（或建房者）指定。
   *
   * 它是**登记，不是机制**：不 @ 的消息路由到 supervisor 这件事在提示词层做（Task 0049），
   * 本模块只保证"写了就能读回"。缺席 = 这个房间没有 supervisor；与 `host`（建房者，
   * members 里的 role）是两个概念，不互相推导。查询用 `supervisorOf()`，不直接摸字段。
   */
  supervisorAgentId?: string;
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
  | "host_already_left"
  /** `attach_session` 的入参 session 不存在（P7-b）。与 `root_session_not_found` 分开：
   *  一个是"当根那条不存在"，一个是"要关联的那条不存在"，报错要能行动（api.md 2.3）。 */
  | "session_not_found";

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
      if (item.via !== "root" && item.via !== "ask" && item.via !== "send" && item.via !== "manual" && item.via !== "delegate") return undefined;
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
      // 可选字段与 `addedBy` / `peerAgentId` 同一手法：合法文本才带，否则当"没有这个字段"
      // ——**不**把整份房间判成坏文件（supervisor 值坏了不应该让房间读不到）。
      ...(isText(raw.supervisorAgentId) ? { supervisorAgentId: raw.supervisorAgentId } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 这个房间的 supervisor（协调调度的那个 Agent id）。
 *
 * 为什么不直接摸 `room.supervisorAgentId`：给上层（提示词/路由）一个稳定的查询口——
 * 字段将来若升级成对象（如带指定人与时间），只改这一处。没有指定时返回
 * undefined（"这个房间没有 supervisor"，是正常状态，不是错误）。
 */
export function supervisorOf(room: Room): string | undefined {
  return room.supervisorAgentId;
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
/* ───────────────── session → room 反查（带进程内缓存） ───────────────── */

/**
 * 反查缓存：key = `${home}\u0000${agentId}\u0000${sessionId}`，值 = 命中的房间（按加入时间新→旧）。
 *
 * 为什么现在才加（P7-a 时明确说"不加"，`todo/` 第 2 条）：P7-a 的反查是**偶发调用**
 * （只有显式查房间时）；P7-b 的 T-F2 让它变成**每次 `ask`/`send` 都走**的热路径。
 * 实测依据（reviewer 0005 · P7-a §5.2）：600 个 room / 20 个项目时，最坏未命中 31ms、
 * 命中第一个项目 2.4ms —— 不加缓存就落到每个回合上。
 *
 * 键里**必须**带 `home`：测试与引导会切 `LIFEOS_HOME`，只按 agent+session 记会让两个家串味。
 * 这不是预防性设计 —— `agent-host.ts` 的 `stateKey()` 正是同一个坑，2026-11-26 的 P2 实测过
 * 一次（`agents` 的键是 `${home}\u0000${agentId}`，第一版把裸 agentId 传进 `isRunning()`，
 * 于是永远查不到，T-A5 直接红）。
 *
 * **不做容量上限**：条目数 = "这个进程里被反查过的 session 数"，每个值是一个小数组。
 * 没有实测到规模问题就不加限制（协议 §3.13：禁止自创约束）。
 */
const roomOfSessionCache = new Map<string, Room[]>();

const roomCacheKey = (agentId: string, sessionId: string): string =>
  `${resolveHome()}\u0000${agentId}\u0000${sessionId}`;

/**
 * 让某条 session 的反查记忆失效 —— **按 sessionId 全清**，不只清"刚被写的那一格"。
 *
 * 为什么不按 `(agentId, sessionId)` 精确删（reviewer 0005 · P7-b 的 P1-1，实测过）：
 * 失效的充分性要求"被写的 key == 被读的 key"，而这只在"自己关联自己的会话"时成立。
 * 两条真实的错法：
 * - `lifeos_room_attach_session` **支持传别人的 agentId**（工具描述里就写着）；
 * - P0-1 修好之后，自动关联写的 `agentId` 是**目标 Agent**，而反查用的是**发起方**的 key —— 更不一致。
 * 于是"先用 A 的会话查一次空 → 由 B 关联进房间 → A 再查"会给**永久**的错答案
 * （没有 TTL、没有淘汰）。
 *
 * 为什么可以全清而不怕性能：会话归属是**会话自身的属性**，与从谁的视角查无关；
 * 而"某个 sessionId 的缓存条目"最多 1–2 条（key 里的 agentId 只有 owner 与对端两种取值）。
 * 全清一个 sessionId 的少量条目，与"清全表"（所有 session）完全不是一个量级。
 */
export function forgetRoomOfSession(sessionId: string): void {
  const suffix = `\u0000${sessionId}`;
  for (const key of roomOfSessionCache.keys()) {
    if (key.endsWith(suffix)) roomOfSessionCache.delete(key);
  }
}

/** 测试用：清空反查缓存（家目录在同一个进程内被换掉时）。 */
export function clearRoomOfSessionCache(): void {
  roomOfSessionCache.clear();
}

/**
 * 一条 session 属于**哪些**房间（按"它加入那个房间的时间"新→旧）。
 *
 * 为什么返回数组而不是一条（P7-b §2.1）：用户裁决"一个 session 可以属于多个 room"，
 * 所以命中多条是正常状态，不是异常。取哪一条由调用方定（`ask`/`send` 取最近那条）。
 */
export async function roomsOfSession(agentId: string, sessionId: string): Promise<Room[]> {
  const key = roomCacheKey(agentId, sessionId);
  const cached = roomOfSessionCache.get(key);
  if (cached !== undefined) return cached;

  const projects = await readdir(join(resolveHome(), "projects"), { withFileTypes: true }).catch(() => []);
  const hits: Array<{ room: Room; addedAt: string }> = [];
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const rooms = await listRooms(project.name);
    for (const room of rooms) {
      const hit = room.sessions.find((s) => s.agentId === agentId && s.sessionId === sessionId);
      if (hit !== undefined) hits.push({ room, addedAt: hit.addedAt });
    }
  }
  // 新→旧；`addedAt` 缺失时（坏数据）排最后，不让它冒充"最近的"
  hits.sort((a, b) => (b.addedAt ?? "").localeCompare(a.addedAt ?? ""));
  const result = hits.map((hit) => hit.room);
  roomOfSessionCache.set(key, result);
  return result;
}

/**
 * 这条 session 属于哪个房间（P7-a 起就有的反查；P7-b 加了缓存）。
 *
 * 命中多条时返回**最近加入**的那条；要全部命中用 `roomsOfSession()`。
 */
export async function roomOfSession(agentId: string, sessionId: string): Promise<Room | undefined> {
  return (await roomsOfSession(agentId, sessionId))[0];
}

/* ────────────────────────── 建房 ────────────────────────── */

export type CreateRoomInput = {
  title: string;
  projectId: string;
  /** 至少一个（含调用者自己）。 */
  members: string[];
  /** 省略 = 用 `caller.sessionId`。 */
  rootSessionId?: string;
  /** 省略/空白 = 不登记 supervisor（room.json 不留空键）。 */
  supervisorAgentId?: string;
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
  // supervisor 只登记不校验：不查"必须是成员"——成员集合建房后可变，登记层不猜
  // （Task 0049 02-design 的取舍）；调度在提示词层，它拿到房外 id 是自己的输入问题。
  const supervisor = input.supervisorAgentId?.trim();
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
    // 只在有值时写（D2）：room.json 不出现 "supervisorAgentId": undefined / "" 这样的空键。
    ...(supervisor ? { supervisorAgentId: supervisor } : {}),
  };

  await persistRoom(room);
  // 新房间的 root 那条 session 现在属于它了（P7-b）：缓存里可能有"它不属于任何房间"的旧结果。
  forgetRoomOfSession(room.root.sessionId);
  /*
   * 房间公告（Task 0002 · P1，缺陷 1 修复）：向 root session 追加一条 assistant 公告消息。
   * 两个职责：① Pi 只在会话含 user/assistant message 时创建文件（`_hasConversation()`，
   * session-manager.js:801-803）——没有这条，root session 只在内存，重启即废；
   * ② 它是房间时间线的"创始消息"（ds-bot notice 行同款语义）。
   * 放在 persistRoom 之后：room.json 已落盘，公告失败不产生孤儿房间，也不回滚建房。
   */
  await appendRootAnnouncement(room);
  return { ok: true, room };
}

/**
 * 公告正文（纯函数，穷举用例见 test/room-root-persist.test.mjs）：
 * `[房间由 <host 显示名> 创建，成员：<a、b、c>]`（ds-bot notice 行同款：方括号 + 事实）。
 */
export function rootAnnouncementBody(hostLabel: string, memberLabels: readonly string[]): string {
  return `[房间由 ${hostLabel} 创建，成员：${memberLabels.join("、")}]`;
}

/**
 * 向 root session 写公告（缺陷 1 修复的落盘动作）。
 *
 * - assistant role 的理由：user role 会被 LLM 当作用户输入（上下文污染 + 前端渲染成用户气泡）；
 *   assistant 在 LLM 看来是"我自己开场说过房间公告"——恰好是理想的房间背景上下文。
 * - 合成消息的 api/provider/model/usage 是**零值占位**：它不是模型输出（没有真实模型调用），
 *   usage 零值对统计无污染；读侧（convertToLlm/渲染）只消费 content 文本。
 * - 任何失败 log.error 不抛（backend 2.9：错误可见；建房已成功，公告缺失可容忍但必须留痕）。
 * - root 不在内存也不在磁盘（理论上只发生在异常时序）：同样 error 留痕，不静默。
 */
async function appendRootAnnouncement(room: Room): Promise<void> {
  try {
    const host = await readAgent(room.createdBy.id);
    if (host === undefined) {
      // 建房前已逐个校验成员存在（member_not_found），走到这里说明数据被并发改了：不编公告
      void log.warn("room", "appendRootAnnouncement", "host 读取不到，公告未写入", { details: { roomId: room.id, hostId: room.createdBy.id } });
      return;
    }
    const labels: string[] = [];
    for (const member of room.members) {
      const agent = await readAgent(member.agentId);
      labels.push(agent?.name ?? member.agentId);
    }
    const body = rootAnnouncementBody(host.name, labels);
    const loaded = await getSession(room.root.agentId, room.root.sessionId, undefined);
    if (loaded === undefined) {
      void log.error("room", "appendRootAnnouncement", "root session 无法装载，公告未写入（root 将不落盘）", {
        details: { roomId: room.id, agentId: room.root.agentId, sessionId: room.root.sessionId },
      });
      return;
    }
    /*
     * root session 的展示名 = 房间标题（Task 0002 返工补遗，用户看截图第一眼就是列表行）。
     * 只在**没有名字时**写（appendSessionInfo 是追加制、最新一条生效——
     * 工具路径的 root 是调用者既有会话，已有自己的名字，不得覆盖）。
     */
    if (loaded.session.sessionManager.getSessionName() === undefined) {
      loaded.session.sessionManager.appendSessionInfo(room.title);
    }
    const announcement: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: body }],
      api: "lifeos",
      provider: "lifeos",
      model: "room-notice",
      stopReason: "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      timestamp: Date.now(),
    };
    loaded.session.sessionManager.appendMessage(announcement);
  } catch (error: unknown) {
    void log.error("room", "appendRootAnnouncement", "公告写入失败（root 可能不落盘）", {
      details: { roomId: room.id, message: error instanceof Error ? error.message : String(error) },
    });
  }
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

/* ────────────────────────── 成员增删（P7-b） ────────────────────────── */

export type MemberInput = {
  projectId: string;
  roomId: string;
  /** 要加/删的那个 Agent。 */
  agentId: string;
};

/**
 * 加一个成员（`08-房间模型.md` §5.4 的 M1/M2）。
 *
 * 三条行为约束：
 * 1. **幂等**：已经在成员里就直接返回成功（协议 §2.3 create-or-return，与 `attachSession` 同一精神）；
 * 2. **不关联它已有的 session**（用户裁决 §6.2：「Agent 本来就能查自己的 session，与 room 无关」）；
 * 3. 成员没绑 room 的 project 时**绑到同一目录**（`ensureMemberProject`，与建房同一套）——
 *    这一步有永久副作用，所以放在所有纯校验**之后**（reviewer 0005 · P7-a 的 P2-4 教会的那条）。
 */
export async function addMember(input: MemberInput): Promise<{ ok: true; room: Room; added: boolean; logFailure?: string } | RoomError> {
  const safeRoom = safeSegment("roomId", input.roomId);
  if (!safeRoom.ok) return safeRoom;
  const safeProject = safeSegment("projectId", input.projectId);
  if (!safeProject.ok) return safeProject;
  const agentId = input.agentId.trim();
  if (agentId === "") return { ok: false, code: "invalid_request", message: "agentId 不能为空" };

  return await serializeRoom(safeProject.value, safeRoom.value, async () => {
    const room = await readRoom(safeProject.value, safeRoom.value);
    if (room === undefined) return { ok: false, code: "room_not_found", message: `找不到房间 "${safeRoom.value}"` };
    const agent = await readAgent(agentId);
    if (agent === undefined) return { ok: false, code: "member_not_found", message: `找不到 Agent "${agentId}"` };
    if (agent.archivedAt !== undefined) return { ok: false, code: "member_archived", message: `Agent "${agentId}" 已归档，不能加入房间` };
    if (room.members.some((member) => member.agentId === agentId)) return { ok: true, room, added: false };

    // 有副作用的绑定放在纯校验之后
    const bound = await ensureMemberProject(agentId, safeProject.value);
    if (!bound.ok) return bound;

    const next: Room = {
      ...room,
      members: [...room.members, { agentId, role: "participant", joinedAt: new Date().toISOString() }],
    };
    await persistRoom(next);
    const logFailure = await appendRoomLog(next, `加成员 ${agentId}`);
    void log.info("room", "addMember", "成员加入房间", { details: { roomId: next.id, agentId } });
    return { ok: true, room: next, added: true, ...(logFailure !== undefined ? { logFailure } : {}) };
  });
}

/**
 * 删一个成员（`08-房间模型.md` §5.4 的 M3/M4）。
 *
 * 两条硬约束（都是用户原话）：
 * 1. **`sessions[]` 一条都不动** ——「删除了一个上层概念里面的东西，为什么要动底层 session 的东西？」
 *    （M4：被删成员之前产生的 session 仍在房间里，历史不改写）；
 * 2. **host 不能删** —— host 是房间的锚，删了就没有主 Agent；要换就新建房间或换 root。
 */
export async function removeMember(input: MemberInput): Promise<{ ok: true; room: Room; logFailure?: string } | RoomError> {
  const safeRoom = safeSegment("roomId", input.roomId);
  if (!safeRoom.ok) return safeRoom;
  const safeProject = safeSegment("projectId", input.projectId);
  if (!safeProject.ok) return safeProject;
  const agentId = input.agentId.trim();
  if (agentId === "") return { ok: false, code: "invalid_request", message: "agentId 不能为空" };

  return await serializeRoom(safeProject.value, safeRoom.value, async () => {
    const room = await readRoom(safeProject.value, safeRoom.value);
    if (room === undefined) return { ok: false, code: "room_not_found", message: `找不到房间 "${safeRoom.value}"` };
    const member = room.members.find((item) => item.agentId === agentId);
    if (member === undefined) return { ok: false, code: "member_not_found", message: `Agent "${agentId}" 不在房间成员里` };
    if (member.role === "host") {
      return {
        ok: false,
        /*
         * 码用 `host_already_left` 是历史包袱（reviewer 0005 · P7-b 的 FYI）：它的语义更像
         * "host 已经离开了"，而这里是"不能删 host"。**message 以人读为准**（那段话是对的）；
         * 码留在原处是因为它已经被测试与工具层引用，改名会牵动调用方 —— 登记在 P7-c 的文案表里
         * 单独处理（那时才会按 code 出文案）。
         */
        code: "host_already_left",
        message: `"${agentId}" 是这个房间的 host（主 Agent），不能从成员里删掉 —— 要换主持方请新建房间`,
      };
    }

    const next: Room = { ...room, members: room.members.filter((item) => item.agentId !== agentId) };
    await persistRoom(next);
    const logFailure = await appendRoomLog(next, `移除成员 ${agentId}（它的 session 保留在房间里）`);
    void log.info("room", "removeMember", "成员离开房间", { details: { roomId: next.id, agentId } });
    return { ok: true, room: next, ...(logFailure !== undefined ? { logFailure } : {}) };
  });
}

/**
 * 往房间 `log.md` 追加一行（只追加，不改写历史）。
 *
 * **失败不阻断主操作**（元数据失败 ≠ 主操作失败，api.md 2.3），但**必须回到调用方**
 * （reviewer 0005 · P7-b 的 FYI）：`log.md` 是用户明确要的东西（"房间发生过什么，只追加"），
 * 只在服务端日志里 `warn` 一句，用户与模型都看不到"这次没记上"。
 * 所以返回 `string | undefined`（失败原因），由工具层写进回执。
 */
async function appendRoomLog(room: Room, line: string): Promise<string | undefined> {
  const path = join(roomDir(room.projectId, room.id), "log.md");
  try {
    await appendFile(path, `- ${new Date().toISOString()} ${line}\n`);
    return undefined;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    void log.warn("room", "appendRoomLog", "房间日志追加失败", { details: { roomId: room.id, message } });
    return message;
  }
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
  if ((session.via === "ask" || session.via === "send" || session.via === "delegate") && typeof session.addedBy === "string" && session.addedBy !== "") {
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
): Promise<{ ok: true; room: Room; added: boolean } | RoomError> {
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
    /*
     * 幂等：重复关联不报错，但要报告`added: false`（P7-b）。
     * 为什么需要这个区分：`ask`/`send` 只在**新建**会话时自动关联，而`attachSession`幂等；
     * 没有`added`的话，调用方只能先查一遍再写（两次扫盘），或者干脆盲写。
     */
    if (exists) return { ok: true, room, added: false };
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
    /*
     * 失效反查缓存（P7-b）：不失效的话，下一次 `roomsOfSession(...)` 会从缓存里拿到
     * "这条会话不属于任何房间"的旧结果，于是**自动关联只发生一次** ——
     * 而那是本阶段最重要的行为（T-F6 锁住它）。
     *
     * **按 sessionId 全清**（不是按 (agentId, sessionId) 精确删）：见 `forgetRoomOfSession` 的注释 ——
     * 会话归属是会话自身的属性，从谁的视角查都该作废；漏清会造成"永久的错答案"。
     */
    forgetRoomOfSession(entry.sessionId);
    void log.info("room", "attachSession", "session 关联进房间", { details: { roomId: safeRoom.value, agentId: entry.agentId, sessionId: entry.sessionId } });
    return { ok: true, room: next, added: true };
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
