// 通知中心（E2）的纯函数层：列表 + 未读派生。
//
// 为什么单独一个模块而不是塞进 App：通知的"哪条未读 / 有多少未读 / 点了之后怎么变"
// 都是可穷举的判定；写在组件里只能靠人眼验（testing 2.13：状态派生必须穷举）。
/**
 * 通知（E2）。**类型定义在这里，不在组件里** —— 纯函数层不能依赖组件层
 * （否则 `notice-state` 一旦被 import，`notices-panel` 的 React 依赖也跟着进来）。
 */
export type Notice = {
  id: string;
  at: string;
  kind: string;
  sessionId?: string;
  projectId?: string;
  text: string;
  read: boolean;
};

export type NoticeState = {
  /** 每个 Agent 一份（A 的通知不出现在 B；与队列同一条"按归属分开"的纪律）。 */
  byAgent: Record<string, Notice[] | undefined>;
  unread: Record<string, number | undefined>;
};

export const emptyNoticeState = (): NoticeState => ({ byAgent: {}, unread: {} });

/** 整体替换（服务端推的是整体快照，不是增量）。 */
export function applyNotices(state: NoticeState, agentId: string, items: Notice[], unread: number): NoticeState {
  if (agentId === "") return state;
  if (items.length === 0) {
    if (state.byAgent[agentId] === undefined && (state.unread[agentId] ?? 0) === 0) return state;
    const byAgent = { ...state.byAgent };
    delete byAgent[agentId];
    return { ...state, byAgent, unread: { ...state.unread, [agentId]: unread } };
  }
  return { ...state, byAgent: { ...state.byAgent, [agentId]: items }, unread: { ...state.unread, [agentId]: unread } };
}

/** 该 Agent 的未读数（没有 = 0）。 */
export function unreadOf(state: NoticeState, agentId: string | undefined): number {
  if (agentId === undefined || agentId === "") return 0;
  return state.unread[agentId] ?? 0;
}

/**
 * 点某条通知之后：本地只把**那一条**标已读并减一个未读。
 *
 * 为什么不重新取整份：用户点开一条是最频繁的动作，重取整份要多一次往返，
 * 而"这条已读"这件事本地就能算准（点的那一条必然是未读的；已读的点它不该减）。
 * 服务端随后会推 `notices_changed` 校准 —— 本地这一步只是让手感立刻跟上。
 */
export function markOneRead(state: NoticeState, agentId: string, noticeId: string): NoticeState {
  const items = state.byAgent[agentId];
  if (items === undefined) return state;
  const target = items.find((item) => item.id === noticeId);
  if (target === undefined || target.read) return state;
  const next = items.map((item) => (item.id === noticeId ? { ...item, read: true } : item));
  const unread = Math.max(0, (state.unread[agentId] ?? 0) - 1);
  return { ...state, byAgent: { ...state.byAgent, [agentId]: next }, unread: { ...state.unread, [agentId]: unread } };
}

/** 全部标已读（本地即时版；服务端会推校准）。 */
export function markAllRead(state: NoticeState, agentId: string): NoticeState {
  const items = state.byAgent[agentId];
  if (items === undefined) return state;
  if ((state.unread[agentId] ?? 0) === 0) return state;
  return {
    ...state,
    byAgent: { ...state.byAgent, [agentId]: items.map((item) => (item.read ? item : { ...item, read: true })) },
    unread: { ...state.unread, [agentId]: 0 },
  };
}
