/**
 * 房间未读（R1 · F4）的纯规则：未读数 = 末条 seq − 用户已读游标；推进后**就地**更新该行。
 *
 * 为什么单独一个文件、且不 import 任何东西：这三条规则同时被「列表装载」「POST /read 回包」
 * 「别的房间来消息」三条链路使用，任一处口径漂移都会变成“徽标多 1 / 清零后又复活”，
 * 而界面上一眼看不出来。放在无 IO 的模块里，规则可以被穷举测试（`test/room-unread.test.mjs`），
 * 组件只负责调用与渲染。
 */

/** 计算未读需要的最小行形状（`RoomItem` 满足它；测试不必构造 HTTP 层）。 */
export type RoomUnreadRow = {
  room: { id: string };
  lastMessage?: { seq: number };
  /** 行上用的用户已读游标（缺失 = 0）。 */
  readSeq: number;
  unread: number;
  unreadKnown: boolean;
};

/**
 * 未读数 = 末条 seq − 已读游标。游标缺失按 0（首访 = 全未读，这是真话）。
 * 一处实现：行装载、已读回包、新消息事件都走它。
 */
export function unreadOf(lastSeq: number, readSeq: number): number {
  return Math.max(0, lastSeq - Math.max(0, readSeq));
}

/**
 * 推进成功后就地更新该行：只动目标行，只前进不回退（乱序回包不会把未读重新变多）。
 * 不重拉列表 —— 服务端返回的 readSeq 就是实际值。
 */
export function applyReadCursor<T extends RoomUnreadRow>(items: T[], roomId: string, readSeq: number): T[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.room.id !== roomId) return item;
    const seq = Math.max(item.readSeq, Math.max(0, readSeq));
    if (seq === item.readSeq) return item;
    changed = true;
    return { ...item, readSeq: seq, unread: unreadOf(item.lastMessage?.seq ?? 0, seq) };
  });
  return changed ? next : items;
}

/**
 * 别的房间来了新消息（当前打开的这间由 RoomView 推进已读，不走这里）：
 * 末条前移，未读跟着 末条 seq − 游标 变多。读失败（`unreadKnown=false`）的行不因此变成「已知」。
 */
export function applyRoomMessage<T extends RoomUnreadRow>(
  items: T[], roomId: string, message: { seq: number; createdAt: string },
): T[] {
  let changed = false;
  const next = items.map((item) => {
    if (item.room.id !== roomId) return item;
    if (message.seq <= (item.lastMessage?.seq ?? 0)) return item;
    changed = true;
    // 事件里带的就是服务端落库的整条消息（seq/createdAt 都有）；字段已由 T 约束，只是补上 lastMessage。
    return { ...item, lastMessage: message, unread: unreadOf(message.seq, item.readSeq) } as T;
  });
  return changed ? next : items;
}
