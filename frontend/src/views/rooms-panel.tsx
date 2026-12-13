/**
 * 房间列表（R1 · F1）：左栏「房间」入口点进来后，第 2 列显示的那一列。
 *
 * ## 它是谁的一层
 *
 * 只做**列表**：标题 + 成员头像堆叠 + 未读数 + 最后一条时间（任务书 46）。
 * 点行 = 选中；F2 的房间视图由本文件底部的 portal 挂进聊天列（见 `room-view.tsx` 头注：
 * 首屏只剩 ~109 B，视图整块必须待在 lazy chunk 里，主 chunk 只留挂点）。
 *
 * ## 为什么连"取数"也在这一块
 *
 * 首屏预算是硬约束（任务书 §不做：≤230000 B），而改动前只剩 782 B 余量。
 * `api/rooms.ts`（类型 + 读接口 + 失败语义）整体住在**懒加载 chunk** 里：
 * 只有点了「房间」才下载它、才发 `/api/rooms`。列表的计数/未读由这里通过 `onSummary`
 * 回传给左栏（入口绿点与列头计数需要，它们是主 chunk 里的 8 个数字）。
 *
 * ## 单一源头（lead.md §2.9）
 *
 * - 行的结构走 `Row variant="two-line"`（与 `SessionRow` 同一份实现，不复制样式）；
 * - 头像只有 `AgentAvatar` / `UserAvatar` 两个组件（本文件不画任何头像底板/首字母）；
 * - 时间用 `api/relative-time.ts` 的 `timeAgo`（会话行同一份），未读数字用 `UnreadBadge`；
 * - 空/加载/失败三态走 `listSurfaceOf`（与两列列表同一套判定，不发明"加载中"的第二种说法）。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { loadRoomList, type RoomItem, type RoomMember, type RoomMessage } from "../api/rooms";
import { applyReadCursor, applyRoomMessage } from "../api/room-unread";
import { listSurfaceOf } from "../api/boot-state";
import { failureTextOf, type LoadFailure } from "../api/fetch-timeout";
import { timeAgo } from "../api/relative-time";
import { logger } from "../api/logger";
import { avatarOverlapOffset } from "../api/avatar-style";
import { IconButton, Row, UnreadBadge } from "../design/ui";
import { ListSkeleton } from "../design/skeleton";
import { AppIcon } from "../design/icons";
import { AgentAvatar, type AgentAvatarSpec } from "./agent-avatar";
import { UserAvatar, type UserProfile } from "./user-avatar";
import { PanelEmpty } from "./groups-panel";
import { RoomViewPortal, type RoomLiveEvents } from "./room-view";

/** 画成员头像需要的最小 Agent 形状（App 的 `agents` 列表直接满足）。 */
export type RoomAgent = { id: string; name: string; avatar?: AgentAvatarSpec };

/** 回传给左栏的摘要（主 chunk 只需要这几个数字：入口绿点 + 列头计数）。 */
export type RoomsSummary = { ready: boolean; count: number; unread: number; failed: boolean };

export type RoomsPanelProps = {
  /** 每次 +1 = 重新取一次（进入房间模式 / 列头刷新 / 失败重试）。 */
  reloadToken: number;
  onSummary: (summary: RoomsSummary) => void;
  selectedRoomId?: string;
  onSelect: (roomId: string | undefined) => void;
  agents: RoomAgent[];
  profile?: UserProfile;
  /** App 的那一条事件通道（房间视图订阅 room_message / room_turn；不新开连接）。 */
  liveEvents: RoomLiveEvents;
};

/**
 * 成员头像堆叠：最多 3 个（人/Agent 混排）+「+N」。
 *
 * 头像**只调** `AgentAvatar` / `UserAvatar`（任务书硬约束）；叠放偏移用
 * `avatarOverlapOffset`（与 `ParticipantToken` 同一份几何，不另写 0.6 这种数）。
 *
 * 用户成员：R1 只有房主本人一个用户（后端 owner-only），所以「user 成员」就是当前档案；
 * 不拿 `principalId` 去比 `profile.id` —— 后端 room_members 存的是登录用户表的 id（`u-…`），
 * 与档案实体 id（`users/<id>/user.json`）不是同一套命名空间。R2 有多用户时会有 principal 目录，
 * 那时在这里接（一处）。
 *
 * 装饰性：整组 `aria-hidden`，行里「N 位成员」的文字才是读屏要念的信息。
 */
export function RoomMembersToken({ members, agents, profile, size = 16, max = 3 }: {
  members: RoomMember[];
  agents: RoomAgent[];
  profile?: UserProfile;
  size?: number;
  max?: number;
}) {
  const nodeOf = (member: RoomMember): ReactNode | undefined => {
    if (member.principalType === "user") {
      return profile === undefined ? undefined : <UserAvatar profile={profile} size={size} />;
    }
    const agent = agents.find((item) => item.id === member.principalId);
    return (
      <AgentAvatar id={member.principalId} name={agent?.name ?? member.displayName ?? member.principalId}
        {...(agent?.avatar !== undefined ? { avatar: agent.avatar } : {})} size={size} />
    );
  };
  const renderable = members
    .map((member) => nodeOf(member))
    .filter((node): node is ReactNode => node !== undefined);
  const picked = renderable.slice(0, max);
  if (picked.length === 0) return null;
  const overflow = members.length - picked.length;
  const gap = avatarOverlapOffset(size);
  /*
   * 叠放几何（与 ParticipantToken 同源）：
   * - 每张左移 `gap`；下一张盖住上一张的右边 —— 用 ring（列底色）切一刀，两层不会糊成一团；
   * - `+N` 是**胶囊**不是圆：两位数（+12）也放得下；最小宽度 = 头像直径。
   */
  // 胶囊宽：`+` 与每位数字各约 7px（11px tabular）+ 左右内边距 8；至少与头像同宽。
  const chipWidth = overflow > 0 ? Math.max(size, 8 + (String(overflow).length + 1) * 7) : 0;
  const width = (picked.length - 1) * gap + size + (overflow > 0 ? gap - size + chipWidth : 0);
  return (
    <span data-testid="room-members-stack" className="relative block shrink-0" style={{ width, height: size }} aria-hidden="true">
      {picked.map((node, index) => (
        <span key={index} data-testid="room-member-avatar" className="absolute top-0 rounded-full ring-2 ring-nav-bg" style={{ left: index * gap }}>
          {node}
        </span>
      ))}
      {overflow > 0 && (
        <span data-testid="room-member-more"
          className="absolute top-0 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-wash-chip px-1 text-micro font-medium leading-none tabular-nums text-nav-muted ring-2 ring-nav-bg"
          style={{ left: picked.length * gap, height: size, minWidth: chipWidth }}>
          +{overflow}
        </span>
      )}
    </span>
  );
}

/** 房间行：`Row` 的双行形态（与 `SessionRow` 同一份实现），只换内容。 */
function RoomRow({ item, selected, onSelect, agents, profile }: {
  item: RoomItem; selected: boolean; onSelect: () => void; agents: RoomAgent[]; profile?: UserProfile;
}) {
  const { room } = item;
  /*
   * 时间：末条 → `timeAgo`（与会话行同一份）；没有末条 = 空房，写「还没有消息」。
   * 旧 2N 路径的「时间取不到」（行级读取失败）已随补充读删除（110b）：单请求后
   * 读不到就是整列失败，走列表顶部的失败横幅，行上不再有第三种说法（frontend 2.32）。
   */
  const time = item.lastMessage !== undefined ? timeAgo(item.lastMessage.createdAt) : "还没有消息";
  return (
    <Row
      variant="two-line"
      testId={`room-row-${room.id}`}
      selected={selected}
      onClick={onSelect}
      title={room.title}
      titleLead={<AppIcon name="users" size={14} />}
      participants={<RoomMembersToken members={room.members} agents={agents} profile={profile} />}
      meta={<>{room.members.length} 位成员 · {time}</>}
      /* 未读徽标：`unreadKnown === false`（未知）不显示数字 —— 未知 ≠ 0。
       * #110a 起后端恒 true，这是将来后端可能回 false 留的出口（不是活分支）。 */
      status={item.unreadKnown && item.unread > 0
        ? <UnreadBadge count={item.unread} label={`${room.title}：${item.unread} 条未读`} />
        : undefined} />
  );
}

export function RoomsPanel({ reloadToken, onSummary, selectedRoomId, onSelect, agents, profile, liveEvents }: RoomsPanelProps) {
  /** `undefined` = 还没加载过（不是"没有房间"）。 */
  const [items, setItems] = useState<RoomItem[] | undefined>(undefined);
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState<LoadFailure | undefined>();
  /** 内部重试计数（失败横幅上的「重新加载」）。 */
  const [retry, setRetry] = useState(0);
  /*
   * `onSummary` 是 App 里的内联箭头（每次渲染都是新引用）：放进依赖会让"渲染 → 依赖变 →
   * 重新取数"死循环。用 ref 保留最新一份，effect 只依赖 `reloadToken` / `retry`。
   */
  const summaryRef = useRef(onSummary);
  summaryRef.current = onSummary;

  useEffect(() => {
    let cancelled = false;
    // 内容优先：已有行时不画骨架（listSurfaceOf 的判定不变）；没行时才回到加载态。
    setReady(false);
    setFailure(undefined);
    void loadRoomList().then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        logger.error("load", `加载失败：${result.failure.label}`, {
          kind: result.failure.kind, status: result.failure.status, detail: result.failure.detail, ms: result.failure.ms,
        });
        setFailure(result.failure);
        setReady(true);
        return;
      }
      setItems(result.value);
      setReady(true);
    });
    return () => { cancelled = true; };
  }, [reloadToken, retry]);

  /*
   * 左栏只吃这几个数字（入口绿点 / 列头计数）：**行变了就重算一次**。
   * 未读推进（F4）与别的房间来新消息都只改 `items`，不重拉列表 —— 汇总跟在这里，
   * 不在各个更新点手算（一处实现）。
   */
  useEffect(() => {
    if (!ready) return;
    if (failure !== undefined || items === undefined) {
      summaryRef.current({ ready: true, count: 0, unread: 0, failed: failure !== undefined });
      return;
    }
    const unread = items.reduce((sum, item) => sum + (item.unreadKnown ? item.unread : 0), 0);
    summaryRef.current({ ready: true, count: items.length, unread, failed: false });
  }, [items, ready, failure]);

  /**
   * F4：房间视图推进已读成功后，**就地**更新那一行（服务端返回的实际游标）。
   * 不重新 `loadRoomList()` —— 一次已读推进不值得全列表 2N 条读请求。
   */
  const onRead = useCallback((roomId: string, readSeq: number) => {
    setItems((previous) => previous === undefined ? previous : applyReadCursor(previous, roomId, readSeq));
  }, []);

  /*
   * 别的房间来了新消息：那行未读 +1（末条 seq 前移 − 游标）。
   * **当前打开的这间**不在这里加：RoomView 会调 `POST /read`，读到就标读（F4）。
   * 同一事件通道，不新开连接。
   */
  useEffect(() => liveEvents.subscribe((raw) => {
    const event = raw as { type?: string; message?: RoomMessage };
    if (event.type !== "room_message" || event.message === undefined) return;
    const message = event.message;
    if (message.roomId === selectedRoomId) return;
    setItems((previous) => previous === undefined ? previous : applyRoomMessage(previous, message.roomId, message));
  }), [liveEvents, selectedRoomId]);

  const list = items ?? [];
  const surface = listSurfaceOf({ ready, count: list.length, failed: failure !== undefined });
  return (
    <>
      <div className="space-y-0.5" data-testid="rooms-list" data-surface={surface}>
        {surface === "loading" && <ListSkeleton rows={4} />}
        {/*
          失败：与两列列表同一形态（role=alert + 原因 + 重试）。
          有内容时它只是提示（内容优先）；没内容时它就是这一列的唯一线索。
        */}
        {failure !== undefined && surface !== "loading" && (
          <div data-testid="rooms-load-error" role="alert"
            className="mx-2 mb-1 flex items-start gap-2 rounded-panel bg-danger-soft px-2 py-1.5 text-micro text-danger">
            <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">{failureTextOf(failure)}</span>
            <IconButton label="重新加载房间" size="sm" onClick={() => setRetry((value) => value + 1)} className="text-danger">
              <AppIcon name="refresh" size={12} />
            </IconButton>
          </div>
        )}
        {surface === "empty" && (
          <PanelEmpty title="还没有房间" hint="房间会把人和多个 Agent 聚在同一个话题里。" />
        )}
        {surface === "ready" && list.map((item) => (
          <RoomRow key={item.room.id} item={item} selected={item.room.id === selectedRoomId}
            onSelect={() => onSelect(item.room.id)} agents={agents} profile={profile} />
        ))}
      </div>
        {/* 房间视图整块在 lazy chunk 里（本文件被 lazy import）；portal 进聊天列，覆盖 header/main/footer。 */}
        {selectedRoomId !== undefined && (
          <RoomViewPortal key={selectedRoomId} roomId={selectedRoomId} agents={agents}
            {...(profile !== undefined ? { profile } : {})} liveEvents={liveEvents} onRead={onRead} onClose={() => onSelect(undefined)} />
        )}
    </>
  );
}
