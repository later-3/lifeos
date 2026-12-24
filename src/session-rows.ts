// 会话列表的"一行"对象（任务 0005）：SessionRow 的**唯一实现**。
//
// 为什么单独一个模块：现状行对象在两个 HTTP 端点里各拼一次
// （`src/server.ts` 的 `/api/agents/:id/sessions` 与 `/projects/:pid/sessions`），
// 已经漂移出形状不一致（一处 `peer` 是字符串、一处是对象）。本模块是唯一实现，所有入口都调它。
//
// 设计依据（详见任务 0005 的 `02-design.md` / `05-basis.md` / `06-references.md`）：
// - 不为展示新增存储：标题只有会话文件一份（`display` 是同源派生）、Task 名来自 `task.md`、
//   项目名/图标来自 `project.json`；
// - 时间拆 `createdAt / firstMessageAt / lastMessageAt / lastActivityAt / fileModifiedAt`；
//   `lastActivityAt` 用于排序与分组，`fileModifiedAt`（mtime）**禁止**用于显示与排序；
// - 四态优先级只在 `rowActivityOf()` 一处（`src/row-activity.ts`，纯函数、前后端共用）；
// - `counts` 分项取代单一 `messages`（pi-web `lib/session-stats.ts:4-15` 同口径）；
// - `lastMessageAt` 只认 user/assistant（照 pi-web `activityTimeOf()`，toolResult 是内部过程）。
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { resolveHome } from "./home.ts";
import { guestOwnedSessionIds } from "./guest/session-ids.ts";
import { classifyFailure, type FailureKind } from "./failure.ts";
import { readGlobalProject } from "./project-registry.ts";
import { listTasks, localDateOfIso } from "./tasks.ts";
import { agentKindOf, listEntities, readAgent } from "./agents.ts";
import { runningOf } from "./session-runtime.ts";
import { sessionViewsOf } from "./session-views.ts";
import { findSessionFile, pendingSessions, projectIdOfSession } from "./agent-host.ts";
import { PEER_ENTRY } from "./peer.ts";
import { displayTitleOf, rowActivityOf, type RowActivity } from "./row-activity.ts";
import { DEFAULT_FEATURE_ID, createFeatureTitleReader } from "./feature.ts";
import { ACTIVE_SCOPE_ENTRY } from "./session-scope.ts";
import { TURN_ORIGIN_ENTRY, parseOrigin, type StoredOrigin, type TurnOrigin } from "./turn-origin.ts";
import { childLinksOf, type ChildLink } from "./child-link.ts";
import { ROOM_SESSION_ENTRY } from "./rooms/session-entry.ts";
import { readTaskGroupId } from "./group.ts";

export type { RowActivity, RowPhase } from "./row-activity.ts";

export type RowAvatar = { kind?: string; file?: string; revision?: number };
export type RowTitle = { raw: string; display: string };
export type RowProject = { id: string; name: string; icon?: string };
export type RowTask = {
  id: string;
  title: string;
  status: string;
  type: string;
  /**
   * 这个 Task 属于哪个 feature（协议 §3.7 四元组）。
   *
   * 来源：会话自己的 `lifeos_active_scope` 优先（那是"这条会话在做什么"的事实），
   * 没有就退回 Task 目录所属的 feature（`TaskSummary.featureId`），再没有就是 `f-default`。
   * 前端用它决定显示哪个人读名（`featureTitle`，读不到回落 id；`f-default` 显示「默认」）。
   */
  featureId: string;
  /**
   * feature 的**人读名称**（共享层 `feature.json` 的 `title`；Task 0009）。
   *
   * 读不到（manifest 缺失 / 标题为空）→ **缺席**（不是空串）：前端据此回落显示 `featureId`，
   * **不编名字**。`f-default` 恒缺席 —— 它的显示名是前端的常量「默认」。
   */
  featureTitle?: string;
  /**
   * 这个 Task 的小组归属（0006c4）：来自该 Task 文档目录的 `group.json`（`readTaskGroupId`，事实源；
   * **不读索引**）。无组 / 损坏 / 读失败 → **缺席**（不落键，不是空串/null）——前端靠它判「整块不显示」。
   */
  groupId?: string;
};
export type RowPeer = { kind: "agent"; id: string; name: string; avatar?: RowAvatar };
/**
 * 参与者（Task 0082）：会话行头叠头像的身份事实，**后端是唯一产出**，前端只渲染。
 *
 * 为什么在行对象上而不是让前端 join：peer 本来就是后端 join 的（同一职责）；
 * `/api/entities` 是 owner-only，前端 join 在访客态直接失效。
 * kind 是**渲染通道**不是哲学身份：
 * - `"agent"`：实体在 `agents/<id>/`（含 human 实体，entityKind:"human"；头像端点同为 /api/agents/:id/avatar）；
 * - `"user"`：用户本人（users/<id>/，头像端点 /api/profile/avatar）；
 * - `"guest"`：外部访客（无档案，渲染首字母；聊天区 authorKind 已有同一先例）。
 */
export type RowParticipant = { kind: "agent" | "user" | "guest"; id: string; name: string; avatar?: RowAvatar };
export type RowCounts = { user: number; assistant: number; toolResult: number; system: number; total: number };

export type RowTime = {
  createdAt: string;
  firstMessageAt?: string;
  /** 最后一条 **user 或 assistant** 的时间（不含 toolResult）。 */
  lastMessageAt?: string;
  /** 排序/分组/日历都用它 = `lastMessageAt ?? createdAt ?? fileModifiedAt`。 */
  lastActivityAt: string;
  /** 文件 mtime：**禁止用于显示与排序**，只给排障。 */
  fileModifiedAt: string;
};

export type SessionRow = {
  sessionId: string;
  /**
   * 这条会话的**属主 Agent**（会话文件在谁名下）。
   *
   * 为什么必须有（reviewer 第 5 轮 P0）：前端打开一行用的是
   * `GET /api/agents/{agent}/sessions/{id}`，而跨 Agent 子行的会话不在当前 Agent 的目录里 ——
   * 不带属主就是“看得见、点不开”（实测 34 个列表里 26 条外来行，22 条按当前 Agent 取不到）。
   * 它不是 `peer`：peer 是“对端”，这是“归谁”。
   */
  agentId: string;
  title: RowTitle;
  project: RowProject;
  task: RowTask | null;
  peer: RowPeer | null;
  /**
   * 父会话（Task 0005 · P1-2）：这条会话是"被派活开出来的"时，指向派活方的会话。
   *
   * 判据见 `scanSessionFile()` 的注释：取**第 1 轮的 origin**，且必须 agent 发起、
   * 不是回执、带非空 `initiatorSessionId`。用户自己开的会话永远是 undefined。
   * 缺省（而不是 null）= 没有父，与 `task: null` 的"显式缺失"语义不同 ——
   * 前端 `treeOf()` 只需要"有没父"，没有“父不存在”这回事。
   */
  parentSessionId?: string;
  /**
   * 这条边指向的子会话**取不到**（文件被删 / Agent 被归档）时的一句话原因（Task 0005 · 跨 Agent 子树）。
   *
   * 为什么不直接不返回这一行：父会话里明明登记着一条边，界面上却什么都没有 ——
   * 用户只会以为"功能坏了"。architect 的护栏四：不可达是**可显示结局**，不隐藏、不报错。
   * 降级行只保证 `sessionId` 与 `parentSessionId` 可用，其余字段是空值（不编内容）。
   */
  unreachable?: string;
  counts: RowCounts;
  time: RowTime;
  activity: RowActivity;
  isDefault: boolean;
  /**
   * 会话属主实体的种类（T2 · 0061）：`ai` = 助手，`human` = 人。
   *
   * 为什么在行上而不是让前端自己 join `/api/entities`：列表是按 `agentId` 打开的，
   * 人实体不在 `listAgents()` 里；没有这个字段，UI 只能靠 id 前缀猜（T4 的可区分标识）。
   * 恒下发（服务端在读侧从 `agent.json` 的 `kind` 派生，缺省 ai）；类型可选只为兼容旧夹具构造点。
   */
  entityKind?: "ai" | "human";
  /**
   * 参与者（Task 0082）：行头叠头像的身份事实，**后端唯一产出、前端只渲染**。
   *
   * 组成（唯一实现在本文件的 `participantsOf()`）：属主恒在；对手方来自
   * 每一轮 `lifeos_turn_origin`（排除回执轮与 schedule 唤醒轮）；老会话没有 origin 事实
   * → 回落 peer；两者都无 → 只给属主，**不编第二个身份**。
   * 顺序 = 第一轮发起方在前、属主在后（派活子行读起来是一条方向链；用户会话与现状“用户在左”一致）。
   */
  participants: RowParticipant[];
};

type RawEntry = {
  type?: string; id?: string; name?: string; timestamp?: string; customType?: string;
  message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
  data?: { taskId?: unknown; peerAgentId?: unknown; featureId?: unknown; projectId?: unknown; kind?: unknown; receipt?: unknown; initiatorSessionId?: unknown; roomId?: unknown };
};

export type ScannedSession = {
  sessionId: string;
  rawTitle: string;
  counts: RowCounts;
  createdAt?: string;
  firstMessageAt?: string;
  lastMessageAt?: string;
  fileModifiedAt: string;
  activeTaskId?: string;
  /** 会话自己的 feature 指针（来自 `lifeos_active_scope`；老会话没有）。 */
  activeFeatureId?: string;
  /** 父会话 id（判据见 `scanSessionFile()`）；用户自己开的会话没有。 */
  parentSessionId?: string;
  /** 这个会话**登记过的**子会话边（`lifeos_child_link` + 旧 `lifeos_peer_call` 两代合并）。 */
  childLinks?: ChildLink[];
  peerAgentId?: string;
  /**
   * 每一轮**对手方**的去重清单（Task 0082，保序；空 = 没有任何 origin 事实的老会话）。
   *
   * 为什么在扫描时收：participants 是「这条会话里真实说过话的一方」，事实只存在于
   * origin 条目里；同一趙扫描顺手收（不额外读盘）。排除规则见 `otherSidesOfOrigin()`。
   */
  otherSides?: Array<{ kind: "agent" | "user" | "guest"; id: string; name?: string }>;
  /**
   * 房间内的 agent_session（R1-B4）：会话文件里带 `lifeos_room` custom entry（写侧是
   * `rooms/scheduler.ts` 首跑建会话时写入）。它是**事实**不是展示决定——
   * 列表取数处用它隐藏（`ordinarySessionsOf`），数据保留（按 id 精确取仍可达，R4 房间视图消费）。
   * 缺省 = 不是房间会话（与老扫描结果/内存草稿兼容）。
   */
  roomId?: string;
  failure?: { kind: FailureKind; detail: string; at?: string };
  /**
   * 这个会话里**用户发过消息**的本地日期（`/api/days` 的归日依据；契约 §3）。
   *
   * 为什么是 `role=user` 而不是"消息"也不是 mtime：
   *  - mtime 会被 `model_change` / `thinking_level_change` 这类非消息条目刷新 —— 实测按 mtime 归日多报 5 倍；
   *  - 只有 assistant 的会话（失败回合、只有系统提示）不构成"那天有对话"。
   * `at` = 那天**第一条**用户消息的时间戳（真实时刻，不编）。
   * 升序；只在有用户消息时有内容。
   */
  userDays: Array<{ date: string; at: string }>;
};

const emptyCounts = (): RowCounts => ({ user: 0, assistant: 0, toolResult: 0, system: 0, total: 0 });

/** 一轮的对手方（Task 0082）：kind + id 去重键；`kind:"user"` 的 id 在组装时才解析（profile），这里用空串占位。 */
type OtherSide = { kind: "agent" | "user" | "guest"; id: string; name?: string };

/**
 * 一条 origin 的对手方 → 收进清单（去重保序；纯函数）。
 *
 * 规则（02-design）：
 * - `user` → 用户实体（id 组装时用 profile 填，空串占位去重——会话里用户侧恒只有一人）；
 * - `agent` → 该 agentId；**`receipt:true` 的轮排除**（回执是“路过”，Task 0057）；
 * - `guest` → 该访客（userId + username）；
 * - `schedule` → **排除**（唤醒源不是对话方，T1：模型侧也不把它当用户/Agent）；
 * - `batch` → 递归收 `origins`（这一批里真实说过话的人；内层排除规则同上）。
 */
function otherSidesOfOrigin(origin: TurnOrigin, out: OtherSide[]): void {
  const push = (side: OtherSide): void => {
    if (out.some((existing) => existing.kind === side.kind && existing.id === side.id)) return;
    out.push(side);
  };
  if (origin.kind === "user") {
    push({ kind: "user", id: "" });
    return;
  }
  if (origin.kind === "guest") {
    push({ kind: "guest", id: origin.userId, ...(origin.username !== undefined ? { name: origin.username } : {}) });
    return;
  }
  if (origin.kind === "agent") {
    if (origin.receipt === true) return;
    push({ kind: "agent", id: origin.agentId, ...(origin.name !== undefined ? { name: origin.name } : {}) });
    return;
  }
  if (origin.kind === "batch") {
    for (const inner of origin.origins) otherSidesOfOrigin(inner, out);
  }
  // schedule：唤醒源不是对话方，不收（设计规则 + turn-origin.ts 的 T1 注释）。
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => ((part as { type?: string; text?: string }).type === "text" ? [(part as { text?: string }).text ?? ""] : []))
    .join("");
}

/** 扫一个会话文件 → 事实（不含任何展示决定）。 */
/**
 * 扫描结果的 fingerprint 缓存（Task 0005 · P8-6）。
 *
 * ## 为什么需要
 *
 * 实测（69 个会话文件 / 58.9MB）：
 *   · 全读文件 **156ms**
 *   · 只 `stat` **1ms**     ← 150 倍差
 * 而列表请求、`/tasks`、聚合都会走到扫描。不缓存 → 每次 156ms；缓存命中 → 1ms。
 *
 * ## 为什么用 size:mtimeMs 做指纹
 *
 * 照 pi-web `lib/session-reader.ts:528-578`（注释："The fingerprint (size + mtimeMs)
 * invalidates on external appends (TUI writes)"）。会话文件是 **append-only**：
 * 追加必然改变 size；大小相同但内容变了的情况在这个格式下不存在（除非原地改写，
 * 那时 mtime 也会变）。两个都进指纹，是为了同时挡住"同大小改写"。
 *
 * ## 边界
 *
 * 只缓存**小结果对象**（ScannedSession 是几十个字段的纯数据），不缓存文件内容。
 * 条目数按文件数自然有界（一个项目的会话数），不需要 LRU —— 项目会话是几十到几百级。
 */
type CacheEntry = { fingerprint: string; value: ScannedSession };
const scanCache = new Map<string, CacheEntry>();

/** 测试用：清空缓存（避免用例之间互相影响）。 */
export function clearSessionScanCache(): void {
  scanCache.clear();
}

async function scanSessionFile(path: string): Promise<ScannedSession | undefined> {  // 先 stat：命中缓存时省掉 readFile（这是全部收益的来源）
  const info = await stat(path).catch(() => undefined);
  const fingerprint = info === undefined ? undefined : `${info.size}:${info.mtimeMs}`;
  if (fingerprint !== undefined) {
    const cached = scanCache.get(path);
    if (cached !== undefined && cached.fingerprint === fingerprint) return cached.value;
  }
  const content = await readFile(path, "utf8").catch(() => undefined);
  if (content === undefined) {
    // 文件读不到（被删/权限）：**清掉缓存**，否则会一直返回幽灵行。
    // 这是 T23 测出来的：缓存按路径存，文件消失时没人负责删它。
    scanCache.delete(path);
    return undefined;
  }
  const lines = content.split("\n").filter((line) => line.trim() !== "");
  let sessionId = "";
  let displayName = "";
  let firstUserText = "";
  /*
   * 新旧两种作用域指针（Task 0005 · P1-1）。
   *
   * 旧：`lifeos_active_task`（只有 taskId，2026-11 之前的会话）。
   * 新：`lifeos_active_scope`（projectId + featureId + taskId，一条原子写；协议 §7）。
   *
   * **新指针优先**：两者同时在时以新为准（旧的那条是兼容残留）。只读旧指针的后果
   * 实测过：会话文件里写着 `f-5x5c34tk4m3g / 0004`，列表行的 `task` 却是 `null`
   * —— 因为新会话根本不写旧那种条目了。
   */
  let legacyTaskId: string | undefined;
  let scopeTaskId: string | undefined;
  let scopeFeatureId: string | undefined;
  let peerAgentId: string | undefined;
  let createdAt: string | undefined;
  let firstMessageAt: string | undefined;
  let lastMessageAt: string | undefined;
  const counts = emptyCounts();
  // 用户发过消息的本地日期 → 那天第一条用户消息的时间戳（`/api/days` 的唯一归日依据）。
  const userDayAt = new Map<string, string>();
  // 失败态：只有"最后一条 assistant 以 error 结束"才算（历史失败不盖当前状态）。
  let failing: { kind: FailureKind; detail: string; at?: string } | undefined;
  /*
   * 父会话判定（Task 0005 · P1-2）：只取**第 1 轮的 origin**。
   *
   * ## 为什么必须是第 1 轮（实测：309 个真实会话）
   *
   * 取"最后一条非回执 origin"会造出 **2 个真环**：一条会话第 1 轮是用户发起的，
   * 后来被 9 个 Agent 派过活 —— 最后一条 origin 是某个子会话的派活，于是父 = 子，
   * 而子会话的父又是它 → 环。取第 1 轮 → **0 环**。
   *
   * ## 为什么第 1 轮是 user 就不能挂父
   *
   * 用户自己开的会话不是"被派活开出来的"。给它挂一个后面才出现的派活方，
   * 会让这条会话在树里跑到别人下面去 —— 而它本来就是树根。
   *
   * ## 为什么要排除 `receipt: true`
   *
   * 回执那一轮的发起方是"派活给我的人"，但**那一轮是路过**（Task 0057）；
   * 会话本身不是它开出来的。
   */
  let firstTurnOrigin: TurnOrigin | undefined;
  let sawFirstUserMessage = false;
  // 每一轮对手方（Task 0082）：去重保序，规则见 `otherSidesOfOrigin()`。
  const otherSides: Array<{ kind: "agent" | "user" | "guest"; id: string; name?: string }> = [];
  /*
   * 子会话边（Task 0005 · 跨 Agent 子树）：扫到就记下，循环结束后统一解析。
   *
   * 为什么在扫描时就收：组装行时**只读父会话自己的文件**就够了 —— 不扫别的 Agent 的目录
   * （护栏一/三）。缓存按指纹失效，派活写入新边后文件大小变化 → 自然重扫。
   */
  const childLinkEntries: Array<{ type?: unknown; customType?: unknown; data?: unknown }> = [];
  let roomSessionOf: string | undefined;

  for (const line of lines) {
    let entry: RawEntry;
    try { entry = JSON.parse(line) as RawEntry; } catch { continue; /* 坏行跳过，不补造 */ }

    if (entry.type === "session" && typeof entry.id === "string") {
      sessionId = entry.id;
      if (typeof entry.timestamp === "string") createdAt = entry.timestamp;
      continue;
    }
    if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim() !== "") {
      displayName = entry.name;
      continue;
    }
    if (entry.type === "custom") {
      if (entry.customType === "lifeos_child_link" || entry.customType === "lifeos_peer_call") {
        childLinkEntries.push({ type: entry.type, customType: entry.customType, data: entry.data });
      }
      if (entry.customType === "lifeos_active_task" && typeof entry.data?.taskId === "string") legacyTaskId = entry.data.taskId;
      if (entry.customType === ACTIVE_SCOPE_ENTRY) {
        // 读侧只取出这三个字段能对上的部分；形状不对不猜（与 `parseOrigin` 同一纪律）。
        const taskId = typeof entry.data?.taskId === "string" ? entry.data.taskId.trim() : "";
        const featureId = typeof entry.data?.featureId === "string" ? entry.data.featureId.trim() : "";
        if (taskId !== "") scopeTaskId = taskId;
        if (featureId !== "") scopeFeatureId = featureId;
      }
      /*
       * 父会话：只记**首条 user 消息之前**的那条 origin（= 第 1 轮的发起方）。
       * 已经见过 user 消息就不再覆盖 —— 那是后来的第 N 轮，与“这条会话是谁开的”无关。
       */
      if (entry.customType === TURN_ORIGIN_ENTRY && !sawFirstUserMessage) {
        const parsed = parseOrigin(entry.data as StoredOrigin | undefined);
        if (parsed !== undefined) firstTurnOrigin = parsed;
      }
      /*
       * 参与者（Task 0082）：另起一段收**全部** origin 的对手方（去重保序，见 otherSidesOfOrigin）。
       *
       * 为什么不复用上面的 firstTurnOrigin：那只覆盖第 1 轮，遇到“用户先开会话、
       * 后来又被别的 Agent 派过活”就漏；也不改它的 `!sawFirstUserMessage` 判据 ——
       * 父会话/会话树（parentSessionId）依赖它（test/session-rows-subtree.test.mjs 是它的锁）。
       */
      if (entry.customType === TURN_ORIGIN_ENTRY) {
        const parsed = parseOrigin(entry.data as StoredOrigin | undefined);
        if (parsed !== undefined) otherSidesOfOrigin(parsed, otherSides);
      }
      if (entry.customType === PEER_ENTRY && typeof entry.data?.peerAgentId === "string") peerAgentId = entry.data.peerAgentId;
      // 房间内的 agent_session（R1-B4）：扫到就记 roomId。形状不对不猜（与 active_scope 同一纪律）。
      if (entry.customType === ROOM_SESSION_ENTRY && typeof entry.data?.roomId === "string" && entry.data.roomId !== "") {
        roomSessionOf = entry.data.roomId;
      }
      continue;
    }
    if (entry.type !== "message") continue;

    const role = entry.message?.role;
    if (role === "user") sawFirstUserMessage = true;
    if (role === "user") counts.user += 1;
    else if (role === "assistant") counts.assistant += 1;
    else if (role === "toolResult") counts.toolResult += 1;
    else if (role === "system") counts.system += 1;
    counts.total += 1;

    const at = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
    if (at !== undefined) {
      firstMessageAt ??= at;
      // 只有 user / assistant 算"对话活动"（pi-web activityTimeOf 同口径）
      if (role === "user" || role === "assistant") lastMessageAt = at;
    }
    if (role === "user" && firstUserText === "") firstUserText = textOfContent(entry.message?.content);
    if (role === "user" && at !== undefined) {
      const day = localDateOfIso(at);
      if (day !== undefined && !userDayAt.has(day)) userDayAt.set(day, at);
    }

    if (role === "assistant") {
      const stopReason = entry.message?.stopReason;
      const errorMessage = typeof entry.message?.errorMessage === "string" ? entry.message.errorMessage.trim() : "";
      if (stopReason === "error") {
        const kind = classifyFailure({ stopReason: "error", ...(errorMessage !== "" ? { errorMessage } : {}), hasContent: false }) ?? "unknown";
        failing = { kind, detail: errorMessage, ...(at !== undefined ? { at } : {}) };
      } else {
        failing = undefined;   // 成功的 assistant 覆盖之前的失败
      }
    } else if (role === "user") {
      failing = undefined;     // 用户又发了新消息：上一条失败不再代表"现在"
    }
  }
  if (sessionId === "") return undefined;
  /*
   * 两个指针的合并（P1-1）：新 `active_scope` 优先，旧 `active_task` 作兼容回落。
   *
   * 只在最后合并、不在循环里"谁后写谁赢"：两者是**不同代际**的同一个事实，
   * 按行号先后排序会把"新会话里恰好残留一条旧条目"判错。代际优先才是对的。
   */
  const activeTaskId = scopeTaskId ?? legacyTaskId;
  // featureId：新 scope 里有就用它；老会话没有 → 不给（行对象上落到 Task 自己的 feature，再没有就是 f-default）。
  const activeFeatureId = scopeFeatureId;
  /*
   * 父会话（P1-2）：只看第 1 轮 origin，且必须 agent 发起・非回执・带非空 initiatorSessionId。
   * `parseOrigin` 已经把空串的 initiatorSessionId 滤掉了，这里只再挡 kind 与 receipt。
   */
  const parentSessionId = firstTurnOrigin?.kind === "agent"
    && firstTurnOrigin.receipt !== true
    && firstTurnOrigin.initiatorSessionId !== undefined
    ? firstTurnOrigin.initiatorSessionId
    : undefined;
  const scanned: ScannedSession = {
    sessionId,
    rawTitle: displayName !== "" ? displayName : firstUserText,
    counts,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(firstMessageAt !== undefined ? { firstMessageAt } : {}),
    ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
    fileModifiedAt: (info?.mtime ?? new Date(0)).toISOString(),
    userDays: [...userDayAt.entries()].map(([date, at]) => ({ date, at })).sort((a, b) => (a.date < b.date ? -1 : 1)),
    ...(activeTaskId !== undefined ? { activeTaskId } : {}),
    ...(activeFeatureId !== undefined ? { activeFeatureId } : {}),
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
    /*
     * 子边（Task 0007）：收边时把**自己的父**一并传进去 —— "父不可能是子"
     * （回执写的 `lifeos_peer_call` 指向派活方，方向反了）。存量条目没有 `direction`，
     * 只靠这一条能消除它们；`parentSessionId` 在 `:333` 已算出，同一函数内顺序天然满足。
     */
    ...(childLinkEntries.length > 0
      ? { childLinks: childLinksOf(childLinkEntries, { ...(parentSessionId !== undefined ? { ownParentSessionId: parentSessionId } : {}) }) }
      : {}),
    ...(peerAgentId !== undefined ? { peerAgentId } : {}),
    // 参与者事实（Task 0082）：有 origin 事实才带；老会话缺失 = 组装时走 peer 回落。
    ...(otherSides.length > 0 ? { otherSides } : {}),
    ...(roomSessionOf !== undefined ? { roomId: roomSessionOf } : {}),
    ...(failing !== undefined ? { failure: failing } : {}),
  };
  // 写缓存：指纹用**读之前**那次 stat（读的过程中文件被追加的话，下次 stat 会不匹配，自然重扫）
  if (fingerprint !== undefined) scanCache.set(path, { fingerprint, value: scanned });
  return scanned;
}

/**
 * 一次 `listTasks` 建的 Task 索引（Task 0066）：
 *
 * - `byKey`：`featureId\0taskId` → 摘要（精确命中，优先用）；
 * - `byId`：`taskId` → 名单（用于“没给 featureId 时是否唯一”的判断）。
 *
 * 为什么不能只按 id 索引：Task ID **只在 feature 内唯一**（协议 §3.7）。
 * 实测 coder 有两条 `0034`、frontend-developer 有 `0001`–`0009` 两套；
 * 只按 id 会让一行的 task 标题/feature 名取到**另一个 feature 的同号 task**。
 */
export type TaskIndex = {
  byKey: Map<string, RowTask>;
  byId: Map<string, RowTask[]>;
  /** task → 它的文档目录（`TaskSummary.docPath`；行组装读 `group.json` 用，按 RowTask 对象键避免 feature 覆盖错配） */
  docPaths: Map<RowTask, string>;
};

async function taskIndexOf(agentId: string, projectId: string): Promise<TaskIndex> {
  /*
   * Task 0010（docs/07 §2）：**人没有 Task**——人不建 daily Task，所以这里不查盘，
   * 直接给空索引（行的 task 标题/feature 名保持 null）。判据与 `createSession` 同一处（实体 kind）。
   */
  const owner = await readAgent(agentId).catch(() => undefined);
  if (owner !== undefined && agentKindOf(owner) === "human") return { byKey: new Map(), byId: new Map(), docPaths: new Map() };
  const tasks = await listTasks({ agentId, projectId }).catch(() => []);
  const byKey = new Map<string, RowTask>();
  const byId = new Map<string, RowTask[]>();
  const docPaths = new Map<RowTask, string>();
  for (const task of tasks) {
    const row: RowTask = { id: task.id, title: task.title, status: task.status, type: task.type, featureId: task.featureId };
    byKey.set(`${task.featureId}\u0000${task.id}`, row);
    byId.set(task.id, [...(byId.get(task.id) ?? []), row]);
    docPaths.set(row, task.docPath);
  }
  return { byKey, byId, docPaths };
}

/** 按（会话自己的 featureId + taskId）取 Task；同号且无 featureId / 命中多条 → `null`（**不猜**）。 */
export function taskEntryOf(index: TaskIndex, taskId: string, featureId: string | undefined): RowTask | null {
  if (featureId !== undefined) {
    const hit = index.byKey.get(`${featureId}\u0000${taskId}`);
    if (hit !== undefined) return hit;
  }
  const candidates = index.byId.get(taskId) ?? [];
  return candidates.length === 1 ? candidates[0] ?? null : null;
}

/**
 * 本趟行组装内的 task → groupId 读取器（0006c4）：同一 task 多行只读一次 `group.json`。
 * per-task memo **只活这一趟**，不是跨请求缓存层（协议 §3.13：先测再谈缓存）；
 * 缺文件 / 损坏 / 读失败 → undefined（`readTaskGroupId` 收敛，不抛）。
 */
function createTaskGroupIdReader(index: TaskIndex): (task: RowTask) => Promise<string | undefined> {
  const memo = new Map<RowTask, string | undefined>();
  return async (task) => {
    if (memo.has(task)) return memo.get(task);
    const docPath = index.docPaths.get(task);
    const groupId = docPath !== undefined ? await readTaskGroupId(docPath) : undefined;
    memo.set(task, groupId);
    return groupId;
  };
}

/** 项目身份：`project.json` 的 `name` 优先，`basename(path)` 兜底（pi-web `projectDisplayName()` 同逻辑）。 */
async function projectOf(projectId: string): Promise<RowProject | undefined> {
  const manifest = await readGlobalProject(projectId).catch(() => undefined);
  if (manifest === undefined) return undefined;
  const fallback = (manifest.path ?? "").split(/[\\/]/).filter((part) => part !== "").at(-1) ?? manifest.id;
  const name = manifest.name.trim() !== "" ? manifest.name : fallback;
  const icon = (manifest as { icon?: unknown }).icon;
  return {
    id: manifest.id,
    name,
    ...(typeof icon === "string" && icon.trim() !== "" ? { icon: icon.trim() } : {}),
  };
}

/** 对端 Agent：同批会话的对端通常只有 1–2 个，读一次后缓存。 */
async function peerOf(peerAgentId: string, cache: Map<string, RowPeer>): Promise<RowPeer> {
  const cached = cache.get(peerAgentId);
  if (cached !== undefined) return cached;
  const def = await readAgent(peerAgentId).catch(() => undefined);
  const avatar = (def as { avatar?: RowAvatar } | undefined)?.avatar;
  const peer: RowPeer = {
    kind: "agent",
    id: peerAgentId,
    name: def?.name ?? peerAgentId,   // 对端被删/归档：有 id 就是信息，不编名字
    ...(avatar !== undefined ? { avatar } : {}),
  };
  cache.set(peerAgentId, peer);
  return peer;
}

export type SessionRowsOptions = {
  now?: number;
  defaultSessionId?: string;
  /**
   * 只组装这几条会话（Task 0005 · 跨 Agent 子树）。
   *
   * 为什么要有：跨 Agent 的子会话散在**别的 Agent 的目录**里。护栏三要求"只读指定 sessionId 的文件，
   * 不列它的目录内容" —— 所以不能调 `scanProject(对方)`，只能按 id 定位。
   * 定位走 `findSessionFile()`（`agent-host.ts`）：它按 mtime 选主文件，同一 id 多文件时不会读到旧那份。
   */
  ids?: readonly string[];
  /**
   * 访客拥有的会话 id（D10）：普通列表排除它们（「访客」组才是这些会话的位置）。
   *
   * R2.2-136 起这是**显式覆盖**，不是必传参：不传时全量分支自动取 `guestOwnedSessionIds()`
   * （`guest/session-ids.ts`，只依赖 db.ts——它被本模块 import 不成环，`guest/sessions.ts` 则不行）。
   * 只作用于**全量扫描分支**——`ids` 精确取不受它影响（点名要就给，与 B4 房间会话同一纪律：
   * 访客详情、跨 Agent 子行、R4 视图都走那条路）。
   */
  guestOwnedSessionIds?: ReadonlySet<string>;
};

/**
 * 组装某一项目下的所有行。
 *
 * 事实来源（每个都只有一处）：
 * - 会话事实 = 会话文件（`sessions/*.jsonl`）+ 文件 mtime（**只**用于 `fileModifiedAt`）
 * - 运行态 = `session-runtime`（`startedAt`）
 * - 未读 = `session-views`（`completedAt > viewedAt`）
 * - Task 名 = `tasks/<NNNN>/task.md`（一次 `listTasks` 建映射）
 * - 项目名/图标 = `projects/<id>/project.json`
 * - 对端 = `agents/<id>/agent.json`
 */
/**
 * 扫一个项目的所有会话文件（**一遍 IO**）。
 *
 * 为什么单独提出来（Task 0005 · P6）：`/tasks` 原来对每个 Task 各调一次
 * `sessionsOfTask()`，N 个 Task 就是 N 遍全扫（实测 26 个会话 × 4 个 Task）。
 * 现在两处共用这一遍扫描 —— 与 `sessionRowsOf` 同源，就不会出现
 * "列表里算的和 /tasks 里算的不一样"。
 */
export async function scanProject(agentId: string, projectId: string): Promise<ScannedSession[]> {
  const dir = join(resolveHome(), "agents", agentId, "projects", projectId, "sessions");
  const names = await readdir(dir).catch(() => [] as string[]);
  // 并行扫描：逐个 await 会让 69 个文件的 IO 完全串行（实测串行 156ms vs 并行读 133ms，
  // 缓存命中后差距更明显，因为每次都只是并行的 stat）。
  const scanned = (await Promise.all(
    names.filter((name) => name.endsWith(".jsonl")).map((name) => scanSessionFile(join(dir, name))),
  )).filter((item): item is ScannedSession => item !== undefined);
  // 未落盘的会话（Pi 延迟写文件）：字段与落盘会话**同源同形**——现状只给 title/updatedAt/messages，
  // 导致刚建的新会话在 Task 列是空的（01 §3 第 7 条）。
  const fileIds = new Set(scanned.map((item) => item.sessionId));
  for (const pending of pendingSessions(agentId)) {
    if (pending.projectId !== projectId || fileIds.has(pending.sessionId)) continue;
    if (pending.name === undefined || pending.name === "") continue;   // 草稿不进列表
    scanned.push(pendingScanOf(pending));
  }
  return scanned;
}

/**
 * 未落盘会话 → 扫描结果（**唯一实现**：全项目扫描与"按 id 精确取"共用）。
 *
 * 为什么必须共用：Pi 延迟写文件直到**第一条用户消息**（`session-manager.d.ts:257-260`：
 * setup entries 只留在内存）。于是"刚建、还没发消息"的会话只存在于内存里。
 * 两条装载路径各写一份，就会出现"全项目列表里有它、按 id 取却没有"——
 * 场景一 M2a 实测：访客建完会话，`GET /guest/sessions` 空、`GET /guest/sessions/:id` 404。
 *
 * `allowDraft`：全项目扫描时草稿不进列表（既有产品规则）；按 id 精确取时**放行**，
 * 因为调用方已经点名要这一条（访客刚点"新建"就该能打开它）。
 */
function pendingScanOf(pending: ReturnType<typeof pendingSessions>[number]): ScannedSession {
  // 计数取内存会话的真实角色分布（与落盘后同一口径）。
  // 注意一个**真实但正确**的情形：模型不可用时，`prompt` 立刻失败，内存会话里没有消息条目，
  // 而标题已经写进 sessionManager 的名字 —— 于是出现"有标题、counts 全 0"。
  // 这不是缺失语义错误：当时的真实事实就是"还没有成功发出任何消息条目"。
  // （2026-11-03 在开发实例实测到；落盘后 counts 会由文件扫描给出真实值。）
  const counts = pending.counts;
  return {
    sessionId: pending.sessionId,
    rawTitle: pending.name ?? "",
    counts: counts !== undefined
      ? { ...counts, total: counts.user + counts.assistant + counts.toolResult + counts.system }
      : emptyCounts(),
    createdAt: pending.at,
    fileModifiedAt: pending.at,
    // 未落盘会话没有可读的 entry（也不在磁盘上）：`userDays` 恒空 —— 不编它的日期。
    userDays: [],
    // 房间标记（R1-B4）：内存会话的 custom entry 由 pendingSessions 从同一个 sessionManager 读出——
    // 与落盘文件是同一份状态，不分叉。
    ...(pending.roomId !== undefined ? { roomId: pending.roomId } : {}),
    ...(pending.taskId !== undefined ? { activeTaskId: pending.taskId } : {}),
  };
}

/**
 * 按 sessionId **精确取**若干条会话的扫描结果（Task 0005 · 跨 Agent 子树）。
 *
 * 与 `scanProject` 的区别是**读多少**：这里只读命中的那几个文件，不列对方的整个 sessions 目录内容
 * （护栏三：对 B 的数据只读）。定位走 `findSessionFile()`，它按 mtime 选主文件 ——
 * 同一 sessionId 可能有多份文件（Pi 轮转/中断残留），按文件名猜会读到旧的那份（0058 实测）。
 */
async function scanSessionsByIds(agentId: string, ids: readonly string[]): Promise<ScannedSession[]> {
  const out: ScannedSession[] = [];
  for (const id of ids) {
    const found = await findSessionFile(agentId, id).catch(() => undefined);
    if (found === undefined) continue;
    const scanned = await scanSessionFile(found.path);
    if (scanned !== undefined) out.push(scanned);
  }
  // 还没落盘的会话（Pi 延迟到第一条用户消息才写文件）：点名要的那条**放行草稿**，
  // 与全项目扫描共用 `pendingScanOf()`（同一份字段口径）。
  const wanted = new Set(ids);
  const found = new Set(out.map((item) => item.sessionId));
  for (const pending of pendingSessions(agentId)) {
    if (!wanted.has(pending.sessionId) || found.has(pending.sessionId)) continue;
    out.push(pendingScanOf(pending));
  }
  return out;
}

type RowAssembly = {
  project: RowProject;
  tasks: TaskIndex;
  /** (projectId, featureId) → 标题；**一次组装内每个 feature 只读一次**（Task 0009）。 */
  readFeatureTitle: ReturnType<typeof createFeatureTitleReader>;
  running: Map<string, { startedAt: string }>;
  unread: Map<string, { completedAt?: string; state?: string; failureKind?: string; failureDetail?: string }>;
  /** 属主实体种类（T2 · 0061）：一次组装读一次 agent.json 的 kind（缺省 ai）。 */
  entityKind: "ai" | "human";
  /**
   * 属主参与者（Task 0082）：名字/头像取自同一次 readAgent（缺名字 → id，不编）；
   * kind 恒 "agent"（渲染通道：头像在 agents/<id>/，AgentAvatar 唯一来源——含 human 实体）。
   */
  owner: RowParticipant;
  /**
   * 用户实体参与者（Task 0082；T6 · A2：改读 **human 实体**——`agents/<id>/agent.json`，不再读旧档案）。
   * 属主就是用户本人的实体（human 且 id 相同）时省——同一实体不重复第二个头像。
   */
  userParticipant: RowParticipant | undefined;
  now: number;
};

/**
 * 组装一次要用的上下文（项目 / Task 映射 / 运行态 / 未读 / 时钟）。
 *
 * 为什么抽出来：本列表与"跨 Agent 子行"共用同一份口径；不抽的话跨 Agent 那半会自己再读一遍
 * 项目与 Task 表 —— 两套口径就是下一次"两边说法不同"的来源（api 2.7）。
 */
async function assemblyOf(agentId: string, projectId: string, now: number): Promise<RowAssembly | undefined> {
  const project = await projectOf(projectId);
  if (project === undefined) return undefined;   // 项目目录异常（manifest 缺失）：不编一个 {id, name:id}
  const tasks = await taskIndexOf(agentId, projectId);
  // 属主实体（T2 · 0061 + Task 0082）：读一次 agent.json，kind 缺省 ai；名字/头像一并带出（参与者用）。
  const ownerDef = await readAgent(agentId).catch(() => undefined);
  const entityKind = agentKindOf(ownerDef ?? {});
  const ownerAvatar = (ownerDef as { avatar?: RowAvatar } | undefined)?.avatar;
  const owner: RowParticipant = { kind: "agent", id: agentId, name: ownerDef?.name ?? agentId, ...(ownerAvatar !== undefined ? { avatar: ownerAvatar } : {}) };
  // 用户实体（Task 0082；T6 · A2）：一次组装读一次 human 实体（`agents/<id>/agent.json`）；
  // 属主就是用户本人时省（同一实体不重复第二个头像）；没有 human 实体 → 省略该参与者（不编）。
  const human = (await listEntities()).find((item) => agentKindOf(item) === "human");
  const userParticipant: RowParticipant | undefined = human === undefined || (entityKind === "human" && owner.id === human.id)
    ? undefined
    : { kind: "user", id: human.id, name: human.name, ...(human.avatar !== undefined ? { avatar: human.avatar } : {}) };
  const running = new Map(runningOf(agentId).map((entry) => [entry.sessionId, entry] as const));
  const unread = new Map(
    // 未读带 `state`：失败与成功分别判断（Task 0005 · 2026-11-04）。
    // 绝不能只用 `completedAt` —— 一个会话可能失败多次后成功，那样失败会被成功覆盖。
    sessionViewsOf().unread().map((item) => [`${item.agentId}\u0000${item.sessionId}`, item] as const),
  );
  return { project, tasks, readFeatureTitle: createFeatureTitleReader(), running, unread, entityKind, owner, userParticipant, now };
}

/**
 * 「普通会话」列表的取数口径（R1-B4）：带 `lifeos_room` 标记的 agent_session 不进。
 *
 * 为什么在这里：房间首跑建的会话首条 user 消息是注入的批量文本——不滤，它会以普通对话的
 * 面貌出现在列表/日历里（用户会以为这是自己的一条对话）。**隐藏 ≠ 删除**：会话文件保留，
 * 按 id 精确取（`sessionRowsOf(..., { ids })`）仍可达 —— R4 的房间视图走那条路。
 * 这是过滤的**唯一实现**：列表（`loadProjectRows`）与日历（`dayIndex`）共用；
 * 渲染层（SessionRow/前端）没有 roomId 字段，写不了第二份。
 *
 * D10 追加：访客会话也从普通列表排除（`guestOwned` 参，可选）。
 * R2.2-136 起，`loadProjectRows` 的全量分支**默认自动取** `guestOwnedSessionIds()`
 * （`guest/session-ids.ts`，只依赖 db.ts，反向环不存在）；显式传参只剩"覆盖"一个用途。
 * 本函数仍保持纯过滤：给什么集合滤什么，两个调用路径（全量分支自动取、`dayIndex` 显式传）共用这一份判据。
 */
export function ordinarySessionsOf(scanned: readonly ScannedSession[], guestOwned?: ReadonlySet<string>): ScannedSession[] {
  return scanned.filter((item) => item.roomId === undefined && guestOwned?.has(item.sessionId) !== true);
}

/**
 * **一次装载**（项目 + 扫描 + 行）。
 *
 * 为什么要返回扫描结果：`sessionRowsWithChildren()` 要在本列表之外再读各会话登记的边 ——
 * 它必须用**这一遍**扫描的结果，不能自己再 `scanProject` 一次（reviewer 第 5 轮 P2-1：
 * 同一项目扫两遍，228 个会话时是白花的一份 IO）。
 */
async function loadProjectRows(
  agentId: string,
  projectId: string,
  options: SessionRowsOptions,
): Promise<{ scanned: ScannedSession[]; rows: SessionRow[] } | undefined> {
  const assembly = await assemblyOf(agentId, projectId, options.now ?? Date.now());
  if (assembly === undefined) return undefined;
  // R2.2-136：访客集合**默认自动取**，不再依赖调用方记得传——`sessionsByTask` 曾因
  // `loadProjectRows(agentId, projectId, {})` 漏传让访客会话泄进 Task 分组树。
  // 显式传参只剩"覆盖"用途（测试注入假集合 / 未来"要看全量"的调用点）。
  const scanned = options.ids !== undefined
    ? await scanSessionsByIds(agentId, options.ids)
    : ordinarySessionsOf(await scanProject(agentId, projectId), options.guestOwnedSessionIds ?? guestOwnedSessionIds());
  return { scanned, rows: await rowsOfScanned(agentId, assembly, scanned, options) };
}

/** peer 解析结果 → 参与者（渲染通道恒 agent；同一 peerCache，不产生第二处身份来源）。 */
function participantFromPeer(peer: RowPeer): RowParticipant {
  return { kind: "agent", id: peer.id, name: peer.name, ...(peer.avatar !== undefined ? { avatar: peer.avatar } : {}) };
}

/**
 * 参与者的**唯一组装实现**（Task 0082；行头叠头像的事实源，前端只渲染）。
 *
 * | 有轮次事实（otherSides） | 有 peer | participants |
 * |---|---|---|
 * | 有 | — | 第一轮发起方 + 属主（去重后可能只剩属主） |
 * | 无 | 有 | `[peer, 属主]`（peer 是“另一方”的既有事实） |
 * | 无 | 无 | `[属主]`（只画一个，**不编第二个身份**） |
 *
 * 顺序 = 第一轮发起方在前、属主在后：用户会话与现状“用户在左”一致；派活子行读成方向链。
 */
async function participantsOf(input: {
  scanned: Pick<ScannedSession, "otherSides" | "peerAgentId">;
  owner: RowParticipant;
  userParticipant: RowParticipant | undefined;
  agentOf: (agentId: string) => Promise<RowPeer>;
}): Promise<RowParticipant[]> {
  const { owner, userParticipant, agentOf } = input;
  const dedupe = (list: RowParticipant[]): RowParticipant[] => {
    const seen = new Set<string>();
    const out: RowParticipant[] = [];
    for (const participant of list) {
      const key = `${participant.kind}\u0000${participant.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(participant);
    }
    return out;
  };
  const others = input.scanned.otherSides ?? [];
  if (others.length === 0) {
    // 老数据回落：peer 是“另一方”的既有事实；两者都无 → 只属主（不编第二个身份）。
    if (input.scanned.peerAgentId === undefined) return [owner];
    return dedupe([participantFromPeer(await agentOf(input.scanned.peerAgentId)), owner]);
  }
  const resolved: RowParticipant[] = [];
  for (const side of others) {
    if (side.kind === "agent") resolved.push(participantFromPeer(await agentOf(side.id)));
    else if (side.kind === "guest") resolved.push({ kind: "guest", id: side.id, name: side.name ?? side.id });
    else if (userParticipant !== undefined) resolved.push(userParticipant);
    // userParticipant === undefined：属主就是用户本人（human 且同 id），同一实体不重复第二个头像。
  }
  if (resolved.length === 0) return [owner];
  return dedupe([resolved[0]!, owner, ...resolved.slice(1)]);
}

/** 扫描结果 → 行（唯一的行组装实现；本列表与跨 Agent 都走它）。 */
async function rowsOfScanned(
  agentId: string,
  assembly: RowAssembly,
  scanned: readonly ScannedSession[],
  options: SessionRowsOptions,
): Promise<SessionRow[]> {
  const { project, tasks, readFeatureTitle, running, unread, entityKind, owner, userParticipant, now } = assembly;
  const groupIdOf = createTaskGroupIdReader(tasks);
  const peerCache = new Map<string, RowPeer>();
  const rows: SessionRow[] = [];
  for (const item of scanned) {
    const runningEntry = running.get(item.sessionId);
    const unreadItem = unread.get(`${agentId}\u0000${item.sessionId}`);
    const taskEntry = item.activeTaskId !== undefined ? taskEntryOf(tasks, item.activeTaskId, item.activeFeatureId) : null;
    /*
     * featureId 的来源优先级（协议 §7 读侧规则）：
     *   1. 会话自己的 `lifeos_active_scope.featureId` —— "这条会话在做什么需求"的直接事实；
     *   2. 退回 Task 目录所属的 feature（`TaskSummary.featureId`，目录即归属）；
     *   3. `f-default` = 没有需求归属。
     * 第 1 条与第 2 条在正常数据上相同；不同时以会话自己的指针为准（它才是"当前在做什么"）。
     * 标题必须按**最终 featureId** 取：会话指针指向别的 feature 时，显示的是那个 feature 的名字。
     */
    const taskFeatureId = item.activeFeatureId ?? taskEntry?.featureId ?? DEFAULT_FEATURE_ID;
    const featureTitle = taskEntry !== null
      ? await readFeatureTitle(project.id, taskFeatureId)
      : undefined;
    // 0006c4：groupId 来自该 Task 的 group.json（本趟按 task 去重；无组/损坏 → 缺席，不落键）。
    const taskGroupId = taskEntry !== null ? await groupIdOf(taskEntry) : undefined;
    rows.push({
      sessionId: item.sessionId,
      /*
       * **属主 Agent**（reviewer 第 5 轮 P0）：会话文件在谁名下。
       *
       * 为什么必须暴露：前端拿 `openSession(当前 agent, sid)` 打开一行，而跨 Agent 子行的会话
       * 不在当前 Agent 的目录里 —— 不带属主就是"看得见、点不开"（实测 34 个列表里 26 条外来行，
       * 22 条按当前 Agent 取不到）。
       * 注意它**不是** `peer`：peer 是"对端"，这是"这条会话归谁"。
       */
      agentId,
      title: { raw: item.rawTitle, display: displayTitleOf(item.rawTitle) },
      project,
      /*
       * featureId 与 featureTitle 一起给：标题按上面的**最终 featureId** 取（同 feature 多行共享一次读），
       * 读不到就缺席（前端回落 id，不编名字）。
       */
      task: taskEntry !== null
        ? {
            ...taskEntry,
            featureId: taskFeatureId,
            ...(featureTitle !== undefined ? { featureTitle } : {}),
            ...(taskGroupId !== undefined ? { groupId: taskGroupId } : {}),
          }
        : null,
      peer: item.peerAgentId !== undefined ? await peerOf(item.peerAgentId, peerCache) : null,
      /*
       * 参与者（Task 0082）：事实驱动的行头叠头像身份，唯一实现在 participantsOf()。
       * 同一趟组装内对手方 agent 解析与 peer 共用 peerCache（不逐行重读）。
       */
      participants: await participantsOf({
        scanned: item,
        owner,
        userParticipant,
        agentOf: (peerAgentId) => peerOf(peerAgentId, peerCache),
      }),
      ...(item.parentSessionId !== undefined ? { parentSessionId: item.parentSessionId } : {}),
      counts: item.counts,
      time: {
        createdAt: item.createdAt ?? item.fileModifiedAt,
        ...(item.firstMessageAt !== undefined ? { firstMessageAt: item.firstMessageAt } : {}),
        ...(item.lastMessageAt !== undefined ? { lastMessageAt: item.lastMessageAt } : {}),
        lastActivityAt: item.lastMessageAt ?? item.createdAt ?? item.fileModifiedAt,
        fileModifiedAt: item.fileModifiedAt,
      },
      activity: rowActivityOf({
        ...(runningEntry !== undefined ? { runningSince: runningEntry.startedAt } : {}),
        ...(unreadItem !== undefined ? { unreadSince: unreadItem.completedAt } : {}),
        // 失败：**索引优先**。索引里"有未看的失败"时，即使会话文件最后一条是成功（`item.failure` 为空），
        // 也要显示红点 —— 否则数字说有一条失败、行上却没有，用户会找不到它。
        ...(item.failure !== undefined
          ? { failure: { kind: item.failure.kind, detail: item.failure.detail, ...(item.failure.at !== undefined ? { at: item.failure.at } : {}) } }
          : unreadItem?.state === "error"
            ? { failure: { kind: (unreadItem.failureKind ?? "unknown") as FailureKind, detail: unreadItem.failureDetail ?? "" } }
            : {}),
        now,
      }),
      isDefault: item.sessionId === options.defaultSessionId,
      entityKind,
    });
  }
  // 排序：最近活动在前（键 = `lastActivityAt`，**不是 mtime**）
  return rows.sort((a, b) => (a.time.lastActivityAt < b.time.lastActivityAt ? 1 : -1));
}

/** 组装某一项目下**本 Agent 的**行（不含跨 Agent 子会话；列表用 `sessionRowsWithChildren`）。 */
export async function sessionRowsOf(agentId: string, projectId: string, options: SessionRowsOptions = {}): Promise<SessionRow[]> {
  return (await loadProjectRows(agentId, projectId, options))?.rows ?? [];
}

/**
 * 在一份列表行之外，把**本列表里那些会话登记过的子会话**也组装进来（Task 0005 · 跨 Agent 子树）。
 *
 * ## 为什么需要
 *
 * 一个 Agent 派活给另一个 Agent，子会话建在**对方名下**。A 的列表天然看不到它，
 * 而前端的会话树只认 `parentSessionId` —— 没有行，子树在 A 那边根本不存在。
 * 真实数据：26 条父边里只有 4 条父子同 Agent，**22 条父在别的 Agent 名下**。
 *
 * ## 四条护栏（architect 定稿，逐条落到代码）
 *
 * 1. **边 = 授权**：只读**本列表里这些会话**自己登记的 `lifeos_child_link` / `lifeos_peer_call`。
 *    不做"扫全库找谁认我当父" —— 那等于任何会话都能把自己挂到别人的树上。
 *    **边界（reviewer 第 5 轮 P1-1 已裁决）**：启动回填**不受**这条限制 —— 它读的是子会话的
 *    第 1 轮 origin，而那一条**只能由派活工具写**（`parseOriginInput` 把 `initiatorSessionId`
 *    列为 HTTP 禁止字段，`src/turn-origin.ts:177/196-203`）→ 用户无法伪造，读它 = 读系统事实。
 * 2. **行组装一处实现**：跨 Agent 行走的还是 `rowsOfScanned`（经 `sessionRowsOf(..., { ids })`），
 *    没有第二份行组装。
 * 3. **对 B 的数据只读**：只按 id 定位、只读那几个文件；不写、不列它的目录内容
 *    （`findSessionFile` 的目录遍历只用于定位，那是它自己的契约）。
 * 4. **不可达是可显示结局**：文件被删 / Agent 被归档 / 项目身份不可用 → 给一条降级行
 *    （`unreachable` 说明原因），**不隐藏、不报错**；降级行也带 `agentId`（否则同样点不开）。
 *
 * ## 同 Agent 去重（4/26 条边）
 *
 * 先组本列表行，**只对"不在本列表里的"走跨 Agent 组装**，否则同一条会话会渲染两份。
 * 在列表里的那些只做一件额外的事：按边校正 `parentSessionId`（manual 挂载要生效）。
 */
export async function sessionRowsWithChildren(
  agentId: string,
  projectId: string,
  options: SessionRowsOptions = {},
): Promise<SessionRow[]> {
  const loaded = await loadProjectRows(agentId, projectId, options);
  if (loaded === undefined) return [];
  return await expandChildrenRows(loaded);
}

/**
 * 「本列表行 + 跨 Agent 子行」的唯一展开实现。
 *
 * 接收**已经装载好的**那次扫描（`loadProjectRows` 的结果）—— 本列表与 `/tasks` 的面板
 * 共用它，两者都不会为此再扫一遍本项目的目录（reviewer 第 5 轮 P2-1/P2-8）。
 */
async function expandChildrenRows(loaded: { scanned: ScannedSession[]; rows: SessionRow[] }): Promise<SessionRow[]> {
  const rows = loaded.rows;
  if (rows.length === 0) return rows;
  // **复用这一遍扫描**（reviewer 第 5 轮 P2-1）：边就在扫描结果里，不再 scanProject 第二次。
  const scanned = loaded.scanned;
  const present = new Set(rows.map((row) => row.sessionId));
  const lastActivityOf = new Map(rows.map((row) => [row.sessionId, row.time.lastActivityAt] as const));
  const projectBySession = new Map(rows.map((row) => [row.sessionId, row.project] as const));

  /** 子会话 id → 它挂在哪条父会话下（同一子被多条边指向时取第一条，后面的忽略）。 */
  const parentOf = new Map<string, string>();
  /**
   * `origin==="tool"` 的边 → 声称的父（Task 0087）：工具派活只有在**真的新建了会话**时才有资格登记子边。
   * 存量假边（把“互发消息/复用已有会话”也登记了）靠这一条不挂载。
   */
  const toolClaimOf = new Map<string, string>();
  /** 本 Agent×项目内已扫到的会话 → 它自己的父（来自子会话第 1 轮 origin）。 */
  const ownParentOf = new Map<string, string | undefined>(
    scanned.map((item) => [item.sessionId, item.parentSessionId] as const),
  );
  /** 需要跨 Agent 组装的（不在本列表里）。 */
  const groups = new Map<string, { agentId: string; projectId: string | undefined; ids: string[] }>();
  for (const item of scanned) {
    for (const link of item.childLinks ?? []) {
      if (link.sessionId === item.sessionId) continue;          // 自环：不记（挂到自己下面没有意义）
      if (parentOf.has(link.sessionId)) continue;                // 已经有边指过它：一条会话只挂一处
      /*
       * Task 0087：`origin==="tool"` 的边必须与**目标会话自己的答案**一致——
       * 目标的第一轮 origin 记的父（`parentSessionId`）就得是这条边的父。
       * 不一致 = 存量假边（发消息/复用已有会话时也登记了边），不挂载。
       * `manual`/`backfill` 不设限：那是“用户想把它显示在哪”/一次性回填，本来就可能不同于首轮 origin。
       */
      if (link.origin === "tool") {
        if (present.has(link.sessionId)) {
          const ownParent = ownParentOf.get(link.sessionId);
          if (ownParent !== item.sessionId) continue;
        } else {
          toolClaimOf.set(link.sessionId, item.sessionId);   // 跨 Agent：等子行加载后再核
        }
      }
      parentOf.set(link.sessionId, item.sessionId);
      if (present.has(link.sessionId)) continue;                 // 本列表里已有 → 只校正 parentSessionId
      const key = `${link.agentId}\u0000${link.projectId ?? ""}`;
      const group = groups.get(key) ?? { agentId: link.agentId, projectId: link.projectId, ids: [] };
      if (!group.ids.includes(link.sessionId)) group.ids.push(link.sessionId);
      groups.set(key, group);
    }
  }
  if (parentOf.size === 0) return rows;

  const children: SessionRow[] = [];
  const degraded: SessionRow[] = [];
  for (const group of groups.values()) {
    /*
     * 项目：新边自带 `projectId`（省一次反查）；旧 `lifeos_peer_call` 没有 —— 按 id 定位后反推。
     * 反推不到（文件不在）就走降级行，下面统一处理。
     */
    const childProjectId = group.projectId ?? await projectIdOfSession(group.agentId, group.ids[0] ?? "").catch(() => undefined);
    // 降级行的 project：读得到身份就用真名；读不到就退回**父行的项目**并标 `unreachable`（不拿空串冒充）。
    const childProject = childProjectId !== undefined ? await projectOf(childProjectId) : undefined;
    if (childProjectId === undefined || childProject === undefined) {
      for (const id of group.ids) {
        const fallback = projectBySession.get(parentOf.get(id) ?? "");
        degraded.push(degradedRowOf({ sessionId: id, agentId: group.agentId, project: childProject ?? fallback, parentOf, lastActivityOf }));
      }
      continue;
    }
    const childRows = await sessionRowsOf(group.agentId, childProjectId, { ids: group.ids });
    const got = new Set(childRows.map((row) => row.sessionId));
    children.push(...childRows);
    for (const id of group.ids) {
      if (!got.has(id)) degraded.push(degradedRowOf({ sessionId: id, agentId: group.agentId, project: childProject, parentOf, lastActivityOf }));
    }
  }

  /*
   * Task 0087：跨 Agent 的 `tool` 边要拿**子行自己的** `parentSessionId` 复核（上一步只能看本项目的扫描结果）。
   * 只有**读到了子行**且父不对才丢；降级行（读不到）保留，否则会与“护栏四：不隐藏”打架（S-4/S-11）。
   */
  if (toolClaimOf.size > 0) {
    const loadedById = new Map(children.filter((row) => row.unreachable === undefined).map((row) => [row.sessionId, row] as const));
    const drop = new Set<string>();
    for (const [id, claimed] of toolClaimOf) {
      const row = loadedById.get(id);
      if (row !== undefined && row.parentSessionId !== claimed) drop.add(id);
    }
    if (drop.size > 0) {
      for (const id of drop) parentOf.delete(id);
      const keep = (row: SessionRow): boolean => !drop.has(row.sessionId);
      children.splice(0, children.length, ...children.filter(keep));
      degraded.splice(0, degraded.length, ...degraded.filter(keep));
    }
  }

  /*
   * `parentSessionId` 校正：**边说了算**。
   *
   * 为什么需要：子会话自己文件里的第 1 轮 origin 回答"它是怎么被开出来的"；
   * 而 manual 挂载回答"用户想把它显示在哪"。两者在 manual 场景下不同（那条会话可能是别人开的），
   * 以边为准才能让"挂到这里"真的生效。工具派活的边与子会话自己的答案本来就一致，校正无变化。
   */
  const all = [...rows, ...children, ...degraded];
  const known = new Map(all.map((row) => [row.sessionId, row] as const));
  for (const row of all) {
    const parent = parentOf.get(row.sessionId);
    if (parent === undefined || !known.has(parent)) continue;
    // 防环：沿父链走，遇到自己就放弃这条校正（前端也有兜底，但别主动制造环）
    let cursor: string | undefined = parent;
    let cyclic = false;
    for (let hops = 0; hops < 64 && cursor !== undefined; hops += 1) {
      if (cursor === row.sessionId) { cyclic = true; break; }
      cursor = parentOf.get(cursor) ?? known.get(cursor)?.parentSessionId;
    }
    if (cyclic) continue;
    row.parentSessionId = parent;
  }
  // 排序与列表同口径（最近活动在前）：跨 Agent 行插进同一序列，前端分组时不会跳。
  return all.sort((a, b) => (a.time.lastActivityAt < b.time.lastActivityAt ? 1 : -1));
}

/**
 * 降级行：边在、子会话取不到（护栏四）。
 *
 * 只保证 `sessionId` / `agentId` / `parentSessionId` / `unreachable` 可用，
 * 标题与计数是空值 —— **不编内容**。
 * `project` 必须是一个**真形状**（`{id,name}`）：拿 `""` 冒充会让前端把它当成一个空项目名
 * （reviewer 第 5 轮 P2-6）。这里优先用子会话项目自己的身份，读不到才退回父行的项目。
 * 时间取**父会话**的最后活动时间：一条坏边跟着它的父一起排，不会因为"1970"沉到列表底部看不见。
 */
function degradedRowOf(input: {
  sessionId: string;
  agentId: string;
  project: RowProject | undefined;
  parentOf: ReadonlyMap<string, string>;
  lastActivityOf: ReadonlyMap<string, string>;
}): SessionRow {
  const { sessionId, agentId, project, parentOf, lastActivityOf } = input;
  const parent = parentOf.get(sessionId);
  const at = (parent !== undefined ? lastActivityOf.get(parent) : undefined) ?? new Date(0).toISOString();
  return {
    sessionId,
    agentId,
    title: { raw: "", display: "" },
    project: project ?? { id: "", name: "" },
    task: null,
    peer: null,
    // 降级行没有会话内容 → 参与者只给属主，且不读它的实体（读不到，name=id 不编）；前端单头像不崩（Task 0082）。
    participants: [{ kind: "agent", id: agentId, name: agentId }],
    ...(parent !== undefined ? { parentSessionId: parent } : {}),
    unreachable: `这条子会话（${agentId}）取不到：会话文件已被删除，或该 Agent 已归档`,
    counts: emptyCounts(),
    time: { createdAt: at, lastActivityAt: at, fileModifiedAt: at },
    activity: { state: "idle" },
    isDefault: false,
  };
}

/**
 * 每个 Task 下有哪些会话（**一遍扫描**，取代 N×全扫）。
 *
 * 形状对齐 `sessionsOfTask()` 的返回，因为 `/tasks` 端点就是给它消费的；
 * 但排序键改用 `lastActivityAt`（不是 mtime）—— 与列表同口径，
 * 否则"Task 里的会话顺序"和"列表里的顺序"会不一致。
 *
 * **口径统一（reviewer 第 5 轮 P2-8）**：面板与四个列表端点必须看到同一批会话 ——
 * 所以这里也把跨 Agent 子行算进来（按它们自己的 `task.id` 归组）。
 * 本列表的行仍按**指针**归组（即使 task.md 不存在也归 —— T20 的既有语义），
 * 跨 Agent 行只能按解析出来的 task 归（指针在那份文件里，没读就不猜）。
 */
export async function sessionsByTask(
  agentId: string,
  projectId: string,
): Promise<Map<string, Array<{ sessionId: string; title?: string; lastActivityAt: string; running: boolean }>>> {
  const grouped = new Map<string, Array<{ sessionId: string; title?: string; lastActivityAt: string; running: boolean }>>();
  const push = (taskId: string, item: { sessionId: string; title?: string; lastActivityAt: string; running: boolean }) => {
    const list = grouped.get(taskId) ?? [];
    list.push(item);
    grouped.set(taskId, list);
  };

  const loaded = await loadProjectRows(agentId, projectId, {});
  if (loaded === undefined) return grouped;
  const runningSet = new Set(runningOf(agentId).map((entry) => entry.sessionId));
  const own = new Set<string>();
  for (const item of loaded.scanned) {
    own.add(item.sessionId);
    if (item.activeTaskId === undefined) continue;
    push(item.activeTaskId, {
      sessionId: item.sessionId,
      ...(item.rawTitle !== "" ? { title: item.rawTitle } : {}),
      lastActivityAt: item.lastMessageAt ?? item.createdAt ?? item.fileModifiedAt,
      running: runningSet.has(item.sessionId),
    });
  }
  // 跨 Agent 子行：与列表同一批（同一个展开实现），不再自己扫一遍本项目的目录。
  for (const row of await expandChildrenRows(loaded)) {
    if (own.has(row.sessionId) || row.task === null) continue;
    push(row.task.id, {
      sessionId: row.sessionId,
      ...(row.title.raw !== "" ? { title: row.title.raw } : {}),
      lastActivityAt: row.time.lastActivityAt,
      running: row.activity.state === "running",
    });
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : -1));
  }
  return grouped;
}
