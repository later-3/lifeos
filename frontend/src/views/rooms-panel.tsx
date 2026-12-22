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
 *
 * ## 新建房间（R1 · F5）
 *
 * 列头「＋」的**挂点**在主 chunk（`GroupsColumnHeader` 里的 `data-rooms-header` 空 span），
 * 按钮本身由本文件 `createPortal` 进去——与 F2 的 `data-chat-column` 同一手法，
 * 主 chunk 只多一个空 span（首屏 ≤230000 B，F2 时只剩 ~60 B 余量）。
 * 表单面板 `RoomCreatePanel` 也住在本文件的 lazy chunk 里：标题 + 多选 Agent（App 的 `agents`，
 * 即 `GET /api/agents`）→ `POST /api/rooms` → **就地插行并选中**（不整页刷新）。
 * 空标题不发请求；失败（400/403）在面板内行内报错，不关面板、不丢输入。
 */
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoom, loadRoomList, loadRoomSessions, type RoomItem, type RoomMember, type RoomMessage, type RoomRecord, type RoomSessionItem } from "../api/rooms";
import { applyReadCursor, applyRoomMessage } from "../api/room-unread";
import { listSurfaceOf } from "../api/boot-state";
import { failureLogOf, failureTextOf, type LoadFailure } from "../api/fetch-timeout";
import { timeAgo } from "../api/relative-time";
import { logger } from "../api/logger";
import { avatarOverlapOffset } from "../api/avatar-style";
import { IconButton, Button, Field, MicroButton, Row, ToggleChip, UnreadBadge, controlClass } from "../design/ui";
import { ROW_LEADING_WIDTH } from "../design/layout";
import { Modal } from "../design/overlay";
import { ListSkeleton } from "../design/skeleton";
import { AppIcon } from "../design/icons";
import { AgentAvatar, type AgentAvatarSpec } from "./agent-avatar";
import { UserAvatar, type UserProfile } from "./user-avatar";
import { PanelEmpty } from "./groups-panel";
import { ROOM_GROUP_LABEL, groupIdOf } from "../api/group-mark";
import { RoomViewPortal, type RoomLiveEvents } from "./room-view";
import { RoomSessionsList } from "./room-sessions-list";

/** 画成员头像需要的最小 Agent 形状（App 的 `agents` 列表直接满足）。 */
export type RoomAgent = { id: string; name: string; avatar?: AgentAvatarSpec; /** 0033 建房 projectId 的兑底来源：agent 的默认项目。 */ defaultProjectId?: string };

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
  /**
   * 左栏当前选中的项目（0033 建房 projectId 的首选来源：房间挂在哪个项目下与左栏一致）。
   * undefined 或 "workspace"（家目录项目，无路径）时退回第一个选中 agent 的 defaultProjectId。
   */
  selectedProjectId?: string;
  /**
   * 管理能力位（R2·W4 · 0019 方案 D）：App 从 /api/me capabilities 原样下传，房间面板不自算。
   * R2 语义 = 「本机主人/登录 owner」（principal 级）；房间级粒度待 R3+（见 room-view canAdmin 注释）。
   */
  canAdmin: boolean;
  /** App 的那一条事件通道（房间视图订阅 room_message / room_turn；不新开连接）。 */
  liveEvents: RoomLiveEvents;
  /**
   * 打开一条会话（R3-P3 · 0032）：私聊/房间会话列表点击后，宿主切出房间模式、
   * 复用现有会话视图（App 的 openSession）——本 chunk 不造第二个会话页。
   */
  onOpenSession: (agentId: string, sessionId: string) => void;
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
function RoomRow({ item, selected, onSelect, agents, profile, leading }: {
  item: RoomItem; selected: boolean; onSelect: () => void; agents: RoomAgent[]; profile?: UserProfile;
  /** 行首槽（0037 · 3f）：展开子树的开关（SessionTreeToggle 同位同语言）；不传 = 不渲染。 */
  leading?: ReactNode;
}) {
  const { room } = item;
  /*
   * 时间：末条 → `timeAgo`（与会话行同一份）；没有末条 = 空房，写「还没有消息」。
   * 旧 2N 路径的「时间取不到」（行级读取失败）已随补充读删除（110b）：单请求后
   * 读不到就是整列失败，走列表顶部的失败横幅，行上不再有第三种说法（frontend 2.32）。
   */
  const time = item.lastMessage !== undefined ? timeAgo(item.lastMessage.createdAt) : "还没有消息";
  /*
   * 小组的讨论室（0006c2）：列表行也要看得出「这个房是小组的」，否则得进房才知道。
   * 判据 = `groupIdOf(room)`（与房间头、任务侧同一份）；缺字段/空串 → 整段不出现（不写「（无）」）。
   * 不碰 `RoomMembersToken`：行上的头像堆叠是房间成员，与组不同源（任务书 §2 行 4）。
   */
  const groupId = groupIdOf(room);
  return (
    <Row
      variant="two-line"
      testId={`room-row-${room.id}`}
      selected={selected}
      onClick={onSelect}
      title={room.title}
      titleLead={<AppIcon name="users" size={14} />}
      leading={leading}
      participants={<RoomMembersToken members={room.members} agents={agents} profile={profile} />}
      meta={<>{room.members.length} 位成员{groupId !== undefined && (
        <>
          <span> · </span>
          <span data-testid={`room-group-${room.id}`} data-group-id={groupId}
            title={`这个房间是小组的讨论室（${groupId}）；小组成员见该 Task 目录的 group.json`}
            className="rounded-control bg-wash-chip px-1 text-micro text-ink-700">{ROOM_GROUP_LABEL}</span>
        </>
      )} · {time}</>}
      /* 未读徽标（R3-P3）：两个数**分开显示、不相加**（单位不同：条数 vs 会话数，store.ts:300）。
       * 0 不显示；aria/title 各自说明（「公屏 N 条未读」「私聊 M 个会话」）。
       * `unreadKnown === false`（未知）不显示数字 —— 未知 ≠ 0（#110a 起后端恒 true，非活分支）。 */
      /* 未读徽标（R3-P3）：两个数**分开显示、不相加**（单位不同：条数 vs 会话数，store.ts:300）。
       * 0 不显示；aria/title 各自说明（「公屏 N 条未读」「私聊 M 个会话」）。
       * `unreadKnown === false`（未知）不显示数字 —— 未知 ≠ 0（#110a 起后端恒 true，非活分支）。 */
      status={item.unreadKnown && (item.unread > 0 || item.dmUnread > 0)
        ? <span className="flex items-center gap-1" data-testid={`room-unread-${room.id}`}>
            {item.unread > 0 && <UnreadBadge count={item.unread} label={`${room.title}：公屏 ${item.unread} 条未读`} />}
            {item.dmUnread > 0 && <UnreadBadge count={item.dmUnread} label={`${room.title}：私聊 ${item.dmUnread} 个会话`} />}
          </span>
        : undefined} />
  );
}

/**
 * 房间会话展开开关（0037 · 3f）：chevron 放行首槽（与会话树 toggle 同位同语言，0008 用户拍板的导航语义），
 * `stopPropagation` 挡住 Row 的主点击区（可点击容器内不放可点击元素，规范 2.25）。
 * 不带计数：子树数要拉了才知道，不预取。
 */
function RoomTreeToggle({ expanded, onToggle, testId }: {
  expanded: boolean; onToggle: () => void; testId: string;
}) {
  const label = `${expanded ? "收起" : "展开"}房间会话`;
  return (
    <MicroButton tone="nav" data-testid={testId}
      aria-expanded={expanded} aria-label={label} title={label}
      onClick={(event) => { event.stopPropagation(); onToggle(); }}
      className="flex h-7 w-full items-center justify-center">
      <AppIcon name={expanded ? "chevron-down" : "chevron-right"} size={12} aria-hidden="true" />
    </MicroButton>
  );
}

/**
 * 房间会话展开子树（0037 · 3f）：房间行下挂该房的会话（公屏只房主可见 + 私聊，后端裁）。
 * 取数面 = `GET /api/rooms/:id/sessions`（RoomSessionItem，0051 契约；不用 SessionRow.roomId，
 * 3e 已取消）。行渲染与抽屉同源（RoomSessionsList）；本组件只管展开态的加载/失败/空。
 * 行 testid 前缀 `room-tree-session-`：与抽屉可能同屏，不重号。
 */
function RoomSessionsTree({ item, expanded, state, onRetry, onOpenSession, ownerNameOf }: {
  item: RoomItem;
  expanded: boolean;
  state: { status: "loading" } | { status: "failed"; message: string } | { status: "ready"; items: RoomSessionItem[] } | undefined;
  onRetry: () => void;
  onOpenSession: (agentId: string, sessionId: string) => void;
  ownerNameOf: (ownerPrincipal: string | undefined) => string;
}) {
  if (!expanded) return null;
  return (
    <div data-testid={`room-tree-${item.room.id}`}
      className="flex flex-col gap-0.5 pb-1.5"
      style={{ paddingLeft: ROW_LEADING_WIDTH }}>
      {state === undefined || state.status === "loading" ? (
        <p className="px-2 py-1 text-micro text-nav-muted" role="status">正在读取会话列表…</p>
      ) : state.status === "failed" ? (
        <div role="alert" className="flex items-start gap-2 px-2 py-1 text-micro text-danger">
          <span className="min-w-0 flex-1">{state.message}</span>
          <MicroButton onClick={onRetry}>重试</MicroButton>
        </div>
      ) : state.items.length === 0 ? (
        <p className="px-2 py-1 text-micro text-nav-muted">还没有会话。</p>
      ) : (
        <RoomSessionsList items={state.items} ownerNameOf={ownerNameOf}
          onOpen={(agentId, sessionId) => onOpenSession(agentId, sessionId)}
          rowTestIdPrefix="room-tree-session-" />
      )}
    </div>
  );
}

/** 建房失败的界面文案：服务端信封的 `message` 是具体原因（空标题/未知 Agent/重名），优先原样展示。 */
function createErrorTextOf(failure: LoadFailure): string {
  if (failure.kind === "timeout") return "创建超时：后端没有响应，稍后再试。";
  if (failure.kind === "network") return "创建失败：连不上后端（网络中断或服务未运行）。";
  if (failure.status === 403) return "创建失败：只有主人能建房间。";
  if (failure.message !== undefined && failure.message !== "") return `创建失败：${failure.message}`;
  return `创建失败（HTTP ${failure.status ?? "?"}）`;
}

/**
 * 建房面板（R1 · F5）：标题 + 多选 Agent → `POST /api/rooms`。
 *
 * 只组装既有 primitive：`Modal`（焦点陷阱/Esc/遮罩）、`Field` + `controlClass`（输入外观）、
 * `ToggleChip`（aria-pressed 多选片）、`AgentAvatar`（不新画头像）、`Button`。
 * 失败不关面板、不丢输入：状态全在本组件里，只有成功才回调 `onCreated`。
 */
function RoomCreatePanel({ agents, selectedProjectId, onClose, onCreated }: {
  agents: RoomAgent[];
  /** 左栏当前选中项目（0033 建房 projectId 首选）；undefined/"workspace" 时退 agent 的 defaultProjectId。 */
  selectedProjectId?: string;
  onClose: () => void;
  onCreated: (room: RoomRecord) => void;
}) {
  const [title, setTitle] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<LoadFailure | undefined>();
  const titleRef = useRef<HTMLInputElement>(null);
  const trimmed = title.trim();

  const toggle = (id: string) => setPicked((previous) => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // 空标题**不发请求**（验收 3）：按钮已 disabled，这里再兜一层回车/程序化提交。
    if (busy || trimmed === "") return;
    // projectId（0033 · P0 回归修复）：0050 起后端必填，缺了直接 400。
    // 首选左栏当前选中项目；undefined/"workspace"（家目录项目，无路径）退第一个选中 agent 的默认项目。
    const firstPicked = agents.find((agent) => picked.has(agent.id));
    const projectId = selectedProjectId !== undefined && selectedProjectId !== "workspace"
      ? selectedProjectId
      : firstPicked?.defaultProjectId;
    if (projectId === undefined || projectId === "") {
      // 都拿不到 → 表单**可见错误**，不静默提交（发了也是 400）。
      setFailure({ kind: "http", status: 400, label: "room-create", ms: 0,
        message: "选不到项目：先在左栏选一个项目，或在上方勾选一个带默认项目的 Agent。" });
      return;
    }
    setBusy(true);
    setFailure(undefined);
    const result = await createRoom({ title: trimmed, agentIds: [...picked], projectId });
    setBusy(false);
    if (!result.ok) {
      logger.error("ui", `建房失败：${result.failure.label}`, failureLogOf(result.failure));
      setFailure(result.failure);
      return;
    }
    onCreated(result.value);
  }

  return (
    <Modal title="新建房间" onClose={onClose} width={480} initialFocus={titleRef}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>取消</Button>
          <Button variant="primary" type="submit" form="room-create-form"
            disabled={busy || trimmed === ""} data-testid="rooms-create-submit">
            {busy ? "创建中…" : "创建房间"}
          </Button>
        </>
      }>
      <form id="room-create-form" className="space-y-4" onSubmit={(event) => { void submit(event); }}>
        <Field label="房间标题">
          <input ref={titleRef} value={title} onChange={(event) => setTitle(event.currentTarget.value)}
            data-testid="rooms-create-title" autoComplete="off"
            className={`${controlClass} h-11 sm:h-9`} placeholder="例如：R1 评审" />
        </Field>
        <div className="space-y-1.5">
          <span className="block text-meta text-ink-700">选 Agent（可多选，也可以先不选）</span>
          {agents.length === 0
            ? <p className="text-micro text-ink-500">还没有 Agent——空房间也合法，之后再邀请。</p>
            : (
              <div role="group" aria-label="选择房间成员" className="flex flex-wrap gap-1.5">
                {agents.map((agent) => (
                  <ToggleChip key={agent.id} shape="card" pressed={picked.has(agent.id)} disabled={busy}
                    className="flex items-center gap-1.5" data-testid={`rooms-create-agent-${agent.id}`}
                    onClick={() => toggle(agent.id)}>
                    <AgentAvatar id={agent.id} name={agent.name}
                      {...(agent.avatar !== undefined ? { avatar: agent.avatar } : {})} size={16} />
                    <span className="truncate">{agent.name}</span>
                  </ToggleChip>
                ))}
              </div>
            )}
        </div>
        {failure !== undefined && (
          <div role="alert" data-testid="rooms-create-error"
            className="flex items-start gap-2 rounded-control bg-danger-soft px-3 py-2 text-meta text-danger">
            <AppIcon name="info" size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1">{createErrorTextOf(failure)}</span>
          </div>
        )}
      </form>
    </Modal>
  );
}

export function RoomsPanel({ reloadToken, onSummary, selectedRoomId, onSelect, agents, profile, canAdmin, liveEvents, onOpenSession, selectedProjectId }: RoomsPanelProps) {
  /** `undefined` = 还没加载过（不是"没有房间"）。 */
  const [items, setItems] = useState<RoomItem[] | undefined>(undefined);
  const [ready, setReady] = useState(false);
  const [failure, setFailure] = useState<LoadFailure | undefined>();
  /** 建房面板开/关（F5）。入口：列头「＋」（portal 到主 chunk 的挂点）与空态按钮。 */
  const [createOpen, setCreateOpen] = useState(false);
  /** `data-rooms-header` 挂点：列头在主 chunk，按钮在本 lazy chunk（与 F2 的 chat-column 同一手法）。 */
  const [headerHost, setHeaderHost] = useState<HTMLElement | null>(null);
  useEffect(() => { setHeaderHost(document.querySelector<HTMLElement>("[data-rooms-header]")); }, []);
  /** 内部重试计数（失败横幅上的「重新加载」）。 */
  const [retry, setRetry] = useState(0);
  /*
   * 3f 挂树（0037）：展开的房间集合（默认全折，不持久化——低价值状态）+ 每房子树状态
   * （点开才拉，面板存活期缓存；失败行内重试；loading 时不重发——缓存语义）。
   */
  const [expandedRooms, setExpandedRooms] = useState<ReadonlySet<string>>(() => new Set());
  const [roomTrees, setRoomTrees] = useState<Record<string,
    { status: "loading" } | { status: "failed"; message: string } | { status: "ready"; items: RoomSessionItem[] }>>({});
  const fetchRoomTree = useCallback((roomId: string) => {
    const current = roomTrees[roomId];
    if (current !== undefined && current.status !== "failed") return; // ready/loading 不重拉（缓存语义）
    // 请求发在 updater 外：updater 必须纯（StrictMode 双调不双发请求）。
    setRoomTrees((latest) => ({ ...latest, [roomId]: { status: "loading" } }));
    void loadRoomSessions(roomId).then((result) => {
      setRoomTrees((latest) => ({
        ...latest,
        [roomId]: result.ok
          ? { status: "ready", items: result.value }
          : { status: "failed", message: failureTextOf(result.failure) },
      }));
    });
  }, [roomTrees]);
  const toggleRoomTree = useCallback((roomId: string) => {
    setExpandedRooms((previous) => {
      const next = new Set(previous);
      if (next.has(roomId)) next.delete(roomId); else next.add(roomId);
      return next;
    });
    fetchRoomTree(roomId);
  }, [fetchRoomTree]);
  /** 子树属主名解析：owner:local → 房主档案名；user:<id> → 该房成员 displayName（列表自带，不新增请求）。 */
  const treeOwnerNameOf = useCallback((item: RoomItem) => (ownerPrincipal: string | undefined): string => {
    if (ownerPrincipal === undefined || ownerPrincipal === "owner:local") return profile?.name ?? "房主";
    const [, userId] = ownerPrincipal.split(":");
    const member = item.room.members.find((entry) => entry.principalType === "user" && entry.principalId === userId);
    return member?.displayName ?? userId ?? ownerPrincipal;
  }, [profile]);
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

  /**
   * F5：建房成功 → **就地插行并选中**（不整页刷新），关闭面板，再后台对账一次。
   *
   * 为什么还要对账：列表的首读可能是在建房**之前**发出的（拿到的是旧快照）。
   * 对账走 `retry` 同一条 effect（旧请求会被 `cancelled` 守卫丢弃），内容优先下用户看不到闪烁。
   */
  const onCreated = useCallback((room: RoomRecord) => {
    const item: RoomItem = { room, readSeq: 0, unread: 0, dmUnread: 0, unreadKnown: true };
    setItems((previous) => [item, ...(previous ?? []).filter((existing) => existing.room.id !== room.id)]);
    setCreateOpen(false);
    onSelect(room.id);
    setRetry((value) => value + 1);
  }, [onSelect]);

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
          <PanelEmpty title="还没有房间" hint="房间会把人和多个 Agent 聚在同一个话题里。"
            action={<Button size="sm" variant="primary" onClick={() => setCreateOpen(true)} data-testid="rooms-empty-create">
              <AppIcon name="plus" size={14} />新建房间
            </Button>} />
        )}
        {surface === "ready" && list.map((item) => (
          <Fragment key={item.room.id}>
            <RoomRow item={item} selected={item.room.id === selectedRoomId}
              onSelect={() => onSelect(item.room.id)} agents={agents} profile={profile}
              leading={<RoomTreeToggle expanded={expandedRooms.has(item.room.id)}
                onToggle={() => toggleRoomTree(item.room.id)} testId={`room-tree-toggle-${item.room.id}`} />} />
            <RoomSessionsTree item={item} expanded={expandedRooms.has(item.room.id)}
              state={roomTrees[item.room.id]}
              onRetry={() => fetchRoomTree(item.room.id)}
              onOpenSession={onOpenSession}
              ownerNameOf={treeOwnerNameOf(item)} />
          </Fragment>
        ))}
      </div>
        {/* 房间视图整块在 lazy chunk 里（本文件被 lazy import）；portal 进聊天列，覆盖 header/main/footer。 */}
        {selectedRoomId !== undefined && (
          <RoomViewPortal key={selectedRoomId} roomId={selectedRoomId} agents={agents}
            {...(profile !== undefined ? { profile } : {})} canAdmin={canAdmin} liveEvents={liveEvents} onRead={onRead} onClose={() => onSelect(undefined)}
            onOpenSession={onOpenSession} />
        )}
        {/* 建房面板（F5）：入口在列头（本组件 portal 进去）与空态，实现只此一份。 */}
        {createOpen && (
          <RoomCreatePanel agents={agents} selectedProjectId={selectedProjectId} onClose={() => setCreateOpen(false)} onCreated={onCreated} />
        )}
        {/* 列头「＋」：与会话列表里项目旁的「＋」同一语言（IconButton + plus），挂到主 chunk 的挂点。 */}
        {headerHost !== null && createPortal(
          <IconButton size="sm" label="新建房间" onClick={() => setCreateOpen(true)} data-testid="rooms-create">
            <AppIcon name="plus" size={14} />
          </IconButton>,
          headerHost,
        )}
    </>
  );
}
