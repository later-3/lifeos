// 运行事实 store（协议 P1·1.4 / specs 2.10：呈现层不得直接消费原始事件流）。
// 纯函数：事件 → 每个会话的 {running, unread, queue, lastTurn}；三态列表、状态条、未来的通知都只是它的消费者。
// 语义（用户拍板 2026-10-24）：运行中 = 呼吸点；完成未读 = 消失前的绿点（成为焦点即清）；已读 = 时间。
import { authorOfMessage, type MessageSpeaker } from "./user-message.ts";

export type TurnStateMini = "running" | "done" | "error";
export type TurnFact = { turnId: string; state: TurnStateMini; at: number };
/**
 * 队列项的来源。与后端 `QueueOrigin`（= `TurnOrigin`）的**可存储值**同形
 * （`user` / `guest` / `agent` / `schedule`，Task T3 · f-97foptuixy5f 补上 schedule）。
 *
 * 直接复用 `MessageSpeaker`（消息署名）而不另立联合：两者回答的是同一个问题——“这条是谁说的”；
 * 两套形状就会两套回落（api 2.7 同一个对象一处实现）。`batch` 不在队列里（下发时才合成）。
 */
export type QueueOriginLite = MessageSpeaker;

/**
 * 排队项（E 阶段）：**服务端是唯一事实源**（`state/queued/`）。
 * 前端这里只留"渲染用得到的四个字段"，由 `queue_changed` 整体替换。
 */
export type QueueItem = {
  id: string;
  text: string;
  from: QueueOriginLite;
  createdAt: string;
  /** 随消息排队的图片（前端用 `data:` URL 直接显示；下发后落盘转引用行）。 */
  images?: Array<{ data: string; mimeType: string }>;
};

export type RunFacts = {
  /** snapshot.running[]：进程内所有在跑会话的会话 id 集 */
  snapRunning: string[];
  /** 每会话最近一次 turn 事实 */
  lastTurn: Record<string, TurnFact | undefined>;
  /** 完成未读：回合 done/error 但该会话不是当时的焦点 */
  unread: Record<string, true | undefined>;
  /**
   * 排队区：**服务端推送的整体快照**（`queue_changed`）。
   *
   * 为什么不再由前端本地累加：队列要能刷新可见、能单条改删调序、能被"继续发送"触发，
   * 这些都必须以服务端那份为准；前端自己记一份必然与它漂移
   * （specs/code/api/api.md 2.7「同一个对象只有一个形状、一处实现」）。
   */
  queue: Record<string, QueueItem[] | undefined>;
  /** 会话归属（任务 0008）：状态映射要用它做 Session → Project → Agent 的聚合 */
  meta: Record<string, { agentId: string; projectId?: string | undefined } | undefined>;
  /**
   * 每会话**本轮开始的壁钟时刻**（ms，Task 0015 · P3）。
   *
   * 为什么要有：状态条要显示"这一轮已经跑了多久"，而这个秒数不能由组件重新挂载起算——
   * 切会话再切回来就从 0 重数（同一个回合两个数字）。服务端一直在 `running[].startedAt` 里
   * 给这个事实（`src/session-runtime.ts:6` 的 `RunSnapshot`），只是以前没被前端留下。
   * 只从"服务端说在跑"的三条路写入：快照、`/api/runtime` 对账、running 事件。
   */
  startedAt: Record<string, number | undefined>;
};

export const emptyRunFacts = (): RunFacts => ({ snapRunning: [], lastTurn: {}, unread: {}, queue: {}, meta: {}, startedAt: {} });

/** 记一次"本轮开始时刻"（只接受合法日期；非法就当没有）。 */
function withStartedAt(startedAt: RunFacts["startedAt"], sessionId: string, iso: string | undefined): RunFacts["startedAt"] {
  if (iso === undefined) return startedAt;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return startedAt;
  if (startedAt[sessionId] === ms) return startedAt;
  return { ...startedAt, [sessionId]: ms };
}

/** 把事件/快照里带的归属写进 meta（只补全，不清空：归属一旦知道就一直有效）。 */
function withMeta(meta: RunFacts["meta"], sessionId: string | undefined, agentId: string | undefined, projectId: string | undefined): RunFacts["meta"] {
  if (sessionId === undefined || sessionId === "" || agentId === undefined || agentId === "") return meta;
  const current = meta[sessionId];
  if (current !== undefined && current.agentId === agentId && (projectId === undefined || current.projectId === projectId)) return meta;
  return { ...meta, [sessionId]: { agentId, ...(projectId !== undefined ? { projectId } : current?.projectId !== undefined ? { projectId: current.projectId } : {}) } };
}

export type RunStreamEvent =
  | { sessionId?: string; agentId?: string; projectId?: string; type: "turn"; turnId: string; state: TurnStateMini }
  | { type: "snapshot"; running: { sessionId: string }[] };

/** 事件折叠（immutable）：turn / snapshot 两类；其他事件不产生运行事实。 */
export function applyRunEvent(facts: RunFacts, event: RunStreamEvent, now: number, focusSessionId?: string): RunFacts {
  if (event.type === "snapshot") {
    const snap = event.running.map((entry) => entry.sessionId);
    return { ...facts, snapRunning: [...new Set(snap)] };
  }
  if (event.type === "turn" && typeof event.sessionId === "string" && event.sessionId !== "") {
    const sid = event.sessionId;
    const lastTurn: Record<string, TurnFact | undefined> = { ...facts.lastTurn, [sid]: { turnId: event.turnId, state: event.state, at: now } };
    const unread: Record<string, true | undefined> = { ...facts.unread };
    if ((event.state === "done" || event.state === "error") && sid !== focusSessionId) unread[sid] = true;
    const meta = withMeta(facts.meta, sid, event.agentId, event.projectId);
    /*
     * 回合收尾**不再顺手清队列**：队列的下一条会被服务端自动发出去（E-7），
     * 那之后队列仍然非空（还剩几条）。清不清由服务端 `queue_changed` 说了算 ——
     * 前端凭"这一轮结束了"猜一次，会让用户看到队列先消失再出现。
     */
    /*
     * 终态必须把该会话从 snapRunning 里摘掉（Task 0029）。
     *
     * snapRunning 只在连接建立/重连的 snapshot 与 30s 对账时整体替换 ——
     * 页面加载时回合在跑的会话，终态事件到达后若不清，`isRunning = snapRunning ∪ lastTurn`
     * 两个条件一真即真 → 打断/完成后 isRunning 恒真（最长 30s），QueueBar 因此不渲染
     * 「继续发送」按钮（queue-panel 只在 !running 时出）—— 而打断的队列永远不会自动发，
     * 用户在等一个不会来的自动发送（2026-12-04 用户实测「没有办法手动发送」）。
     * 快照仲裁不受影响：snapshot 仍整体替换（T7f 兜底语义不变）。
     */
    if (event.state !== "running" && facts.snapRunning.includes(sid)) {
      return { ...facts, snapRunning: facts.snapRunning.filter((running) => running !== sid), lastTurn, unread, meta };
    }
    return { ...facts, lastTurn, unread, meta };
  }
  return facts;
}

/** 会话在跑 = 快照里在 OR 最近 turn 事实还是 running（事件更快、快照兜底）。 */
export function isRunning(facts: RunFacts, sessionId?: string): boolean {
  if (sessionId === undefined || sessionId === "") return false;
  if (facts.snapRunning.includes(sessionId)) return true;
  return facts.lastTurn[sessionId]?.state === "running";
}

/**
 * 正在工作的成员集（Task 0002 · P3，成员条状态点的数据源）：全局在跑会话的 agentId 去重集。
 *
 * **派生而非另存**（frontend 2.5 会话级状态只派生自事实）：snapRunning + meta 已是单一事实源
 * （快照/对账/turn 事件三条路都经 withMeta 写归属），再加一份 agentId 集必然漂移。
 * 语义取 ds-bot "Still at work"（`ds-bot@5af851b groups.js:3093`）：成员"工作中" =
 * 它**任何**会话在跑（不区分是哪条——"正在干活"这件事本身就是状态）。
 * 归属未知（meta 缺）的会话不计入：宁可少一个点，不猜（frontend 2.32 同一立场）。
 */
export function runningAgentsOf(facts: RunFacts): string[] {
  const agents = new Set<string>();
  for (const sessionId of facts.snapRunning) {
    const agentId = facts.meta[sessionId]?.agentId;
    if (agentId !== undefined && agentId !== "") agents.add(agentId);
  }
  return [...agents];
}

/** 该会话有没有"完成未读"。 */
export function hasUnread(facts: RunFacts, sessionId?: string): boolean {
  if (sessionId === undefined) return false;
  return facts.unread[sessionId] === true;
}

/** 成为焦点即清未读（immutable）。 */
export function markViewed(facts: RunFacts, sessionId: string): RunFacts {
  if (facts.unread[sessionId] !== true) return facts;
  const unread = { ...facts.unread };
  delete unread[sessionId];
  return { ...facts, unread };
}

/**
 * 排队区整体替换（`queue_changed` 与 `GET …/queue` 两条路都调它）。
 *
 * **整体快照而不是增量**：队列就几条，增量要额外维护版本号与丢失重放；
 * 服务端发的也是整体（`src/events.ts` 的 `queue_changed`）。
 * 空数组 → 清掉该会话的槽（不留一个恒空的 key）。
 */
export function applyQueueSnapshot(facts: RunFacts, sessionId: string, items: QueueItem[]): RunFacts {
  if (items.length === 0) {
    if (facts.queue[sessionId] === undefined) return facts;
    const queue = { ...facts.queue };
    delete queue[sessionId];
    return { ...facts, queue };
  }
  return { ...facts, queue: { ...facts.queue, [sessionId]: items } };
}

/** 服务端明确说某会话不在跑时，清掉残留的 running 事实（切回会话/后台回合结束后）。 */
export function settleStopped(facts: RunFacts, sessionId: string | undefined, now: number): RunFacts {
  if (sessionId === undefined || sessionId === "") return facts;
  const previous = facts.lastTurn[sessionId];
  if (previous === undefined || previous.state !== "running") return facts;
  return { ...facts, lastTurn: { ...facts.lastTurn, [sessionId]: { ...previous, state: "done", at: now } } };
}

/**
 * 快照（任务 0007）：服务端的运行集合与未读是真相，整体替换本地事实。
 * 断线期间已经结束的回合，本地残留的 running 必须清掉（否则会永远显示"运行中"）。
 */
export function applySnapshotFacts(
  facts: RunFacts,
  snapshot: {
    running: Array<{ sessionId: string; agentId?: string; projectId?: string; startedAt?: string }>;
    unread: Array<{ sessionId: string; agentId?: string; projectId?: string }>;
  },
  now: number,
): RunFacts {
  const withRunning = applyRunningFacts(facts, snapshot.running, now);
  let meta = withRunning.meta;
  for (const entry of snapshot.unread) meta = withMeta(meta, entry.sessionId, entry.agentId, entry.projectId);
  const unread: Record<string, true | undefined> = {};
  for (const entry of snapshot.unread) unread[entry.sessionId] = true;
  return { ...withRunning, unread, meta };
}

/**
 * 只对账"运行中"事实（不发快照的连接也能用）。
 *
 * 为什么需要：`done` 事件可能被漏掉——标签页在后台被节流、连接处于半开、
 * 或者客户端自己的乱序守卫把它丢掉；这些情况下 SSE 心跳仍然正常，
 * 看门狗不会重连，绿点就永远亮着（2026-10-26 实测：回合 09:50 已完成，10:14 还在闪）。
 * 服务端持有事实，所以定期拿 `/api/runtime` 对账一次即可收敛，且不碰未读与归属。
 */
export function applyRunningFacts(
  facts: RunFacts,
  running: Array<{ sessionId: string; agentId?: string; projectId?: string; startedAt?: string }>,
  now: number,
): RunFacts {
  let meta = facts.meta;
  let startedAt = facts.startedAt;
  for (const entry of running) {
    meta = withMeta(meta, entry.sessionId, entry.agentId, entry.projectId);
    startedAt = withStartedAt(startedAt, entry.sessionId, entry.startedAt);
  }
  const runningIds = [...new Set(running.map((entry) => entry.sessionId))];
  const lastTurn: Record<string, TurnFact | undefined> = { ...facts.lastTurn };
  for (const [sessionId, fact] of Object.entries(lastTurn)) {
    if (fact?.state === "running" && !runningIds.includes(sessionId)) lastTurn[sessionId] = { ...fact, state: "done", at: now };
  }
  return { ...facts, snapRunning: runningIds, lastTurn, meta, startedAt };
}

/** 本轮开始时刻（ms）；没有就不给（调用方回落到自己的基准）。 */
export function startedAtOf(facts: RunFacts, sessionId?: string): number | undefined {
  if (sessionId === undefined || sessionId === "") return undefined;
  return facts.startedAt[sessionId];
}

/** 批量写入会话归属（列表加载、事件携带时）：只补全，不清空。 */
export function rememberMeta(
  facts: RunFacts,
  entries: Array<{ sessionId: string; agentId: string; projectId?: string | undefined }>,
): RunFacts {
  let meta = facts.meta;
  for (const entry of entries) meta = withMeta(meta, entry.sessionId, entry.agentId, entry.projectId);
  return meta === facts.meta ? facts : { ...facts, meta };
}

/**
 * 队列项来源的显示名 + 动作规则（Task T3 · f-97foptuixy5f）。
 *
 * 显示名**复用 `authorOfMessage`**（消息署名同一条链路）：`user` 显示「我」（以空 id 的查看者
 * 表示“当前用户”，不读档案）、`agent` 显示名字、`schedule` 显示「定时任务 S1」；未识别 kind
 * 返回 undefined → 这里显式写「未知来源」，**不回落成「我」**（旧实现正是这样冒充用户的）。
 *
 * 定时任务的项不可编辑 / 不可立即发送：那条文字不是用户写的，改它或提前发它都是在伪造来源；
 * 用户仍可删除（= 取消这条提醒）与调序（= 控制执行顺序）。
 */
export function queueOriginLabel(from: MessageSpeaker): string {
  return authorOfMessage(undefined, from, { id: "", name: "我" }, true)?.name ?? "未知来源";
}

/** 这条排队项能不能就地编辑 / 立即发送（两个动作同一个判据：来源不是定时任务）。 */
export function queueItemEditable(from: MessageSpeaker): boolean {
  return from.kind !== "schedule";
}
