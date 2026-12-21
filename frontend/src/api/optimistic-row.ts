/**
 * 新会话行的**乐观插入**（T2 · 范围 5）——纯函数，无 IO。
 *
 * ## 为什么要乐观
 *
 * 发送首条消息时，前端先 `POST …/sessions` 建会话，再发消息；行要等一次 `/groups`
 * （88 KB / 一次隧道往返 0.73–0.88 s）才会出现。用户的感受是"我按了发送，列表没反应"。
 *
 * 行本身是**可立即知道的事实**（会话 id 刚由服务端返回、项目是当前选中的），
 * 所以先插进去；服务端行到达后按 sessionId 覆盖（同一形状 `SessionRow`，`api.md` 2.7）。
 *
 * ## 三条纪律
 *
 * 1. **不伪造服务端字段**：counts 全 0、activity idle、task/peer 为 null —— 这些是"还没有"
 *    的如实表达，不是猜。title 取用户刚发的首条消息（与服务端 `titleFromFirstMessage`
 *    同一截断口径：压一行、raw ≤60、display ≤50；服务端会再削一次无区分度的引导语，
 *    到达后覆盖）。
 * 2. **30 s 过期**：服务端列表一直没有这条会话（创建失败/被别处删）时，乐观行到点消失并
 *    触发一次重取——不在界面上留下永远不会落地的幽灵行（`frontend/code.md` 2.32：
 *    不写会被推翻的结论，但"刚发生的用户动作"不是结论，是事实）。
 * 3. **合并只认 sessionId**：服务端行到达即从乐观集合移除；顺序以服务端为准。
 */

import type { Group, SessionItem } from "../hooks/types";

/** 乐观行在列表里最多活多久（ms）。超过它仍未在服务端行里出现，就当它不存在。 */
export const OPTIMISTIC_TTL_MS = 30_000;

/** 与服务端 `titleFromFirstMessage()` 同口径的截断（`src/session-title.ts`）。 */
export const TITLE_RAW_MAX = 60;
/** 与服务端 `displayTitleOf()` 同口径的显示截断（`src/row-activity.ts`）。 */
export const TITLE_DISPLAY_MAX = 50;

export type OptimisticEntry = { row: SessionItem; expiresAt: number };

/** 首条消息 → 行标题（压一行、去首尾、按服务端两位上限截断）。 */
export function optimisticTitleOf(text: string): { raw: string; display: string } {
  const oneLine = text.replace(/\s+/g, " ").trim();
  const raw = oneLine.length > TITLE_RAW_MAX ? oneLine.slice(0, TITLE_RAW_MAX) : oneLine;
  const display = raw.length > TITLE_DISPLAY_MAX ? raw.slice(0, TITLE_DISPLAY_MAX) : raw;
  return { raw, display };
}

export type OptimisticRowInput = {
  sessionId: string;
  /** 会话的属主（行的 `agentId`）。 */
  agentId: string;
  project: { id: string; name: string; icon?: string };
  /** 首条消息正文（标题来源）。 */
  text: string;
  /** 这一行插入的时刻（ISO 字符串；`time.lastActivityAt` 用它，排序立刻到最前）。 */
  at: string;
  /**
   * 参与者事实（Task 0082）：乐观行的首条消息作者（用户发起）+ 属主。
   * 调用点知道 profile/agent 实体时给出（与会话行头同一份事实）；缺省空数组（服务端行到达后整体替换）。
   */
  participants?: SessionItem["participants"];
};

/**
 * 造一条与服务端 `SessionRow` 同形的行。
 *
 * `counts.total = 0` 是事实（服务端还没有落盘消息），不是占位；
 * 服务端行到达后会被整体替换（含真实 counts）。
 */
export function optimisticRowOf(input: OptimisticRowInput): SessionItem {
  return {
    sessionId: input.sessionId,
    agentId: input.agentId,
    title: optimisticTitleOf(input.text),
    project: { id: input.project.id, name: input.project.name, ...(input.project.icon !== undefined ? { icon: input.project.icon } : {}) },
    task: null,
    peer: null,
    // 参与者事实（Task 0082）：调用点给真实实体时带上；空数组 = 还没有解析到实体，不编。
    participants: input.participants ?? [],
    counts: { user: 0, assistant: 0, toolResult: 0, system: 0, total: 0 },
    time: { createdAt: input.at, lastActivityAt: input.at, fileModifiedAt: input.at },
    activity: { state: "idle" },
    isDefault: false,
  };
}

/** 把一行插进它所属项目组的队首；组不存在就新建一个（`isDefault` 不猜）。 */
export function insertRow(groups: readonly Group[], row: SessionItem): Group[] {
  const index = groups.findIndex((group) => group.project.id === row.project.id);
  if (index === -1) {
    return [{ project: { id: row.project.id, name: row.project.name, isDefault: false }, sessions: [row] }, ...groups];
  }
  return groups.map((group, at) => {
    if (at !== index) return group;
    if (group.sessions.some((item) => item.sessionId === row.sessionId)) return group;
    return { ...group, sessions: [row, ...group.sessions] };
  });
}

/** 回滚：把这一行从列表里移除。 */
export function removeRow(groups: readonly Group[], sessionId: string): Group[] {
  return groups.map((group) => {
    if (!group.sessions.some((item) => item.sessionId === sessionId)) return group;
    return { ...group, sessions: group.sessions.filter((item) => item.sessionId !== sessionId) };
  });
}

/**
 * 服务端列表到达时的合并：以服务端为准，但**未被确认的乐观行继续保留**（到过期为止）。
 *
 * 为什么不能直接用服务端结果覆盖：创建会话与首条消息是两次请求，`/groups` 可能在这之间
 * 返回（还没包含这条会话）——直接用服务端结果会把刚插入的行抹掉，用户又看到"没反应"。
 *
 * @returns 合并后的列表 + 仍然存活的乐观条目（已确认/已过期的从集合里消失）
 */
export function mergeServerRows(input: {
  /** 当前 Agent：乐观条目按行的 `agentId` 过滤，A 的新会话不会画到 B 的列表上。 */
  agentId: string;
  server: readonly Group[];
  optimistic: ReadonlyMap<string, OptimisticEntry>;
  now: number;
}): { groups: Group[]; optimistic: Map<string, OptimisticEntry> } {
  const surviving = new Map<string, OptimisticEntry>();
  let merged: Group[] = input.server.map((group) => ({ ...group, sessions: [...group.sessions] }));
  for (const [sessionId, entry] of input.optimistic) {
    // 不是这个 Agent 的行（切 Agent 时留在 map 里的旧条目）：不进列表，也不保留
    if (entry.row.agentId !== input.agentId) continue;
    const serverRow = input.server
      .flatMap((group) => group.sessions)
      .find((item) => item.sessionId === sessionId);
    if (serverRow !== undefined) {
      /*
       * 服务端行已到，但**标题与计数都还是空的**（会话刚建、首条消息还没落盘）：
       * 它只证明"会话存在"，不证明"它叫什么"。此时保留乐观行（标题是用户刚发的正文），
       * 等下一次列表/命名广播给它标题——否则标题会在用户眼前闪成空白。
       */
      if (serverRow.title.display !== "" || serverRow.counts.total > 0) continue;
      merged = removeRow(merged, sessionId);
    }
    // 过期：不再假装它还在（下一次列表重取会给出真相）
    if (input.now > entry.expiresAt) continue;
    /*
     * 服务端列表里**没有这个项目**：不新建一个组去承载它——项目是否存在是服务端事实，
     * 前端不替它造一个（`boot-state.ts` 的同一条：不写会被推翻的结论）。
     */
    if (!input.server.some((group) => group.project.id === entry.row.project.id)) continue;
    surviving.set(sessionId, entry);
    merged = insertRow(merged, entry.row);
  }
  return { groups: merged, optimistic: surviving };
}
