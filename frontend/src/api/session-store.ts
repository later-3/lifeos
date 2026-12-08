/**
 * 会话尾窗的**持久化缓存**（T2）——纯逻辑，无 IO。
 *
 * ## 为什么需要
 *
 * 内存缓存（`message-cache.ts`）只在一次页面生命周期里有效：PWA 重启、刷新、被系统杀掉后
 * 全部清空。手机经隧道每请求 0.73–0.88 s（architect 实测），冷启动又是 agents → groups → session
 * 串行，于是"打开就是骨架，2 秒后才见内容"。
 *
 * IndexedDB 把**最近打开过的会话首屏窗口**留下来：下次冷启动先画它（1–5 ms），网络回来再覆盖。
 *
 * ## 键为什么必须含 agent + project + session
 *
 * - `agentId`：同一个 sessionId 在两个 Agent 下是不同的事实（`frontend/code.md` 2.12）。
 * - `projectId`：会话属于一个项目；把项目写进键，跨项目同名 id 不会互串
 *   （现实中 id 是 uuid，但"不会发生"不是可以依赖的前提）。
 * - `sessionId`：本条记录是谁的。
 *
 * 读取时用 `[agentId, sessionId]` 索引取候选、再按 `projectId` 过滤——这样"不知道会话属于哪个项目"
 * （从通知/URL 直接打开）也能命中，而**已知项目不同时绝不采用**。
 *
 * ## 失效策略（三条，各有判据）
 *
 * 1. **版本**：`schemaVersion` 与代码常量不等 → 视为未命中并被删除。Message 形状变了就提升常量，
 *    不写迁移——缓存可重建，不承担数据责任。
 * 2. **时间**：`TAIL_TTL_MS`（72 h）。内存缓存 600 s 省的是"切会话"；持久化省的是"重启手机"，
 *    两者尺度不同（见 `message-cache.ts` 的注释）。
 * 3. **条数**：`TAIL_MAX` 条（按 `at` 淘汰最旧）。手机抽屉一屏约 8 行，12 条 ≈ 0.6–0.9 MB。
 *
 * 四条都只描述"能不能用"，不做 IO：读侧把它们拼起来（`chooseTail`），写侧用 `pruneKeysOf` 清理。
 */

import type { Message } from "../views/Message";
import type { CachedMeta } from "../message-cache";

/** 记录形状的版本：Message / 字段语义变化时提升它，旧记录自然失效。 */
export const TAIL_SCHEMA_VERSION = 1;

/**
 * 持久化条目的存活上限：72 小时。
 *
 * 依据：手机上"隔天再打开"是最常见的一次重启；超过 3 天的会话基本是换了任务，
 * 重取是应该的。TTL 只决定"要不要先画"，内容正确性由命中后的后台对账保证。
 */
export const TAIL_TTL_MS = 72 * 60 * 60 * 1000;

/** 最多留多少条会话首屏窗口（按 `at` 淘汰最旧）。 */
export const TAIL_MAX = 12;

/** groups 快照的存活上限：与尾窗同档（列表比正文更廉价，但旧项目的行不该无限期留着）。 */
export const GROUPS_TTL_MS = 72 * 60 * 60 * 1000;

export type PersistedTail = {
  /** 主键：`agentId\0projectId\0sessionId`（见文件头注）。 */
  key: string;
  schemaVersion: number;
  agentId: string;
  /** 写入时若还不知道会话属于哪个项目，就是 undefined（读取时按"未知"处理，不冒充）。 */
  projectId?: string;
  sessionId: string;
  /** 写入时刻（ms）：TTL 与淘汰都用它。 */
  at: number;
  messages: Message[];
  meta?: CachedMeta;
  total?: number;
  tailStart?: number;
  hasOlder?: boolean;
  olderCursor?: string;
};

export type PersistedGroups = {
  agentId: string;
  schemaVersion: number;
  at: number;
  /** `Group[]`（形状由后端定义）。这里用 unknown 保持本模块不依赖 UI 类型。 */
  groups: unknown[];
};

/** 复合键。NUL 分隔：id 里不可能出现，`projectId` 缺失时中间段为空。 */
export function tailKeyOf(agentId: string, projectId: string | undefined, sessionId: string): string {
  return `${agentId}\u0000${projectId ?? ""}\u0000${sessionId}`;
}

export type TailQuery = {
  agentId: string;
  sessionId: string;
  /** 已知会话所属项目时传：已知且与记录不同 → 不采用。 */
  projectId?: string;
  now?: number;
  ttlMs?: number;
  version?: number;
};

/**
 * 这条记录现在能不能用。
 *
 * `projectId` 的判定是"**两边都知道才比较**"：记录里没有项目（打开时还不知道）不构成冲突，
 * 记录里有、调用方也有且不同 → 才是冲突（那时是另一个项目的同名会话，不能用）。
 */
export function isTailUsable(record: PersistedTail, query: TailQuery): boolean {
  if (record.schemaVersion !== (query.version ?? TAIL_SCHEMA_VERSION)) return false;
  if (record.agentId !== query.agentId || record.sessionId !== query.sessionId) return false;
  if (query.projectId !== undefined && record.projectId !== undefined && record.projectId !== query.projectId) return false;
  if (!Array.isArray(record.messages)) return false;
  const ttl = query.ttlMs ?? TAIL_TTL_MS;
  if ((query.now ?? Date.now()) - record.at > ttl) return false;
  return true;
}

/**
 * 从候选里选一条：先按可用性过滤，再"精确项目优先、其次最新"。
 *
 * 为什么不是"直接取第一条"：同一会话可能因为项目尚未加载而写过一条无项目记录，
 * 随后又写了带项目的记录——两份都在时，带项目的那份是更完整的事实。
 */
export function chooseTail(records: readonly PersistedTail[], query: TailQuery): PersistedTail | undefined {
  const usable = records.filter((record) => isTailUsable(record, query));
  if (usable.length === 0) return undefined;
  const exact = query.projectId === undefined ? [] : usable.filter((record) => record.projectId === query.projectId);
  const pool = exact.length > 0 ? exact : usable;
  return pool.reduce<PersistedTail | undefined>(
    (best, record) => (best === undefined || record.at > best.at ? record : best),
    undefined,
  );
}

/**
 * 该删哪些键：过期 + 超出条数上限（按 `at` 保留最新 `max` 条）。
 *
 * 纯函数：调用方拿到键列表后一次事务删掉（IDB 适配器只负责执行）。
 */
export function pruneKeysOf(
  records: readonly PersistedTail[],
  options?: { now?: number; ttlMs?: number; max?: number; version?: number },
): string[] {
  const now = options?.now ?? Date.now();
  const ttl = options?.ttlMs ?? TAIL_TTL_MS;
  const max = options?.max ?? TAIL_MAX;
  const version = options?.version ?? TAIL_SCHEMA_VERSION;
  const drop = new Set<string>();
  const alive: PersistedTail[] = [];
  for (const record of records) {
    if (record.schemaVersion !== version || now - record.at > ttl) drop.add(record.key);
    else alive.push(record);
  }
  if (alive.length > max) {
    alive.sort((a, b) => b.at - a.at);
    for (const record of alive.slice(max)) drop.add(record.key);
  }
  return [...drop];
}

/** 一条待写入的尾窗记录（`at` 由调用方给，便于测试与"同一批写入用同一时刻"）。 */
export function tailRecordOf(input: {
  agentId: string;
  projectId?: string;
  sessionId: string;
  at: number;
  messages: Message[];
  meta?: CachedMeta;
  total?: number;
  tailStart?: number;
  hasOlder?: boolean;
  olderCursor?: string;
}): PersistedTail {
  return {
    key: tailKeyOf(input.agentId, input.projectId, input.sessionId),
    schemaVersion: TAIL_SCHEMA_VERSION,
    agentId: input.agentId,
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    sessionId: input.sessionId,
    at: input.at,
    messages: input.messages,
    ...(input.meta !== undefined ? { meta: input.meta } : {}),
    ...(input.total !== undefined ? { total: input.total } : {}),
    ...(input.tailStart !== undefined ? { tailStart: input.tailStart } : {}),
    ...(input.hasOlder !== undefined ? { hasOlder: input.hasOlder } : {}),
    ...(input.olderCursor !== undefined ? { olderCursor: input.olderCursor } : {}),
  };
}

/** groups 快照现在能不能用（同一套版本 + TTL 判据）。 */
export function isGroupsUsable(
  record: PersistedGroups,
  query: { agentId: string; now?: number; ttlMs?: number; version?: number },
): boolean {
  if (record.schemaVersion !== (query.version ?? TAIL_SCHEMA_VERSION)) return false;
  if (record.agentId !== query.agentId) return false;
  if (!Array.isArray(record.groups)) return false;
  const ttl = query.ttlMs ?? GROUPS_TTL_MS;
  if ((query.now ?? Date.now()) - record.at > ttl) return false;
  return true;
}

/** 只有真的取到内容才值得写：空数组写进去只是占位，下一次仍然要等网络。 */
export function worthPersisting(messages: readonly unknown[] | undefined): boolean {
  return Array.isArray(messages) && messages.length > 0;
}
