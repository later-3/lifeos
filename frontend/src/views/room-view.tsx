/**
 * 房间视图（R1 · F2）：成员条 + 时间线 + 输入（@ 补全）+ 状态 + 实时。
 *
 * ## 它挂在哪、为什么是 portal
 *
 * 首屏预算只剩 ~109 B（`scripts/check-bundle-size.mjs` 上限 230000 B），而房间列表与房间视图
 * 都是**点了才需要**的东西。F1 已经把列表放进 lazy chunk（`views/rooms-panel.tsx`）；
 * 本文件也被它静态 import，于是整个房间视图同样只在该 chunk 里。
 *
 * 主 chunk 只留两个挂点：聊天列上的 `[data-chat-column]` 与 `liveEvents` 的传入。
 * `RoomViewPortal` 把视图 portal 进聊天列（`absolute inset-0` 覆盖 header/main/footer）：
 * 不进首屏、不卸载背后的会话（切回来滚动位置还在）、手机上也自然是一整屏。
 *
 * ## 单一源头（任务书硬约束）
 *
 * - 消息正文走 `MessageView`（同一份 Markdown/代码块/复制/失败渲染），本文件不写第二份；
 * - 头像只用 `AgentAvatar` / `UserAvatar`；时间用 `relativeTime`（既有实现）；
 * - 输入框复用 `Composer`（@ 浮层、键盘 ↑↓/Enter/Esc、草稿、输入历史都是既有实现）。
 *
 * ## 只读 `room_messages`
 *
 * `agent_session` 里的注入文本（`composeBatch` 合成的那条）**不进这里**：房间视图只渲染
 * 服务端投影回 `room_messages` 的行（B2 的投影），时间线因此与刷新后完全一致。
 *
 * ## 实时
 *
 * 订阅 App 已有的那一条事件通道（`liveEvents`，不新开轮询/连接）：
 * - `room_message` → 按 id 去重合并（POST 回包与事件常常同时到达）；
 * - `room_turn`   → 排队/在跑/失败的行内状态；终态后再读一次 `state` 校准排队位次。
 *
 * ## 已读（R1 · F4）
 *
 * 人在这间房里 = 看到的消息就该标已读：进房（装载完成）、窗口重新聚焦（`focus` /
 * `visibilitychange→visible`）、在房里收到 `room_message` 时调 `POST /api/rooms/:id/read {seq}`，
 * `seq` 取当前已知最大消息 seq。成功后把**服务端返回的实际游标**回传宿主，就地更新房间行；
 * 失败静默（未读不是关键路径，不弹 toast、不打断时间线）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { failureTextOf, type LoadFailure } from "../api/fetch-timeout";
import { logger } from "../api/logger";
import { relativeTime } from "../api/relative-time";
import {
  applyRoomTurn, loadEarlierMessages, loadRoomState, loadRoomThread, memberDisplayNameOf, memberOpFailureTextOf, mentionChipsOf, mentionDisplayOf,
  mergeRoomMessages, presenceOf, sendFailureTextOf, sendRoomMessage, type RoomPresence,
} from "../api/room-view";
import type { RoomMember, RoomMessage, RoomRecord } from "../api/rooms";
import { addRoomMember, createRoomDm, loadRoomSessions, markRoomRead, removeRoomMember } from "../api/rooms";
import { Button, EmptyState, IconButton, MicroButton } from "../design/ui";
import { MessageSkeleton } from "../design/skeleton";
import { AppIcon } from "../design/icons";
import { LAYER_CLASS } from "../design/surface";
import { ROOM_GROUP_LABEL, groupIdOf } from "../api/group-mark";
import { MessageView } from "./Message";
import { RoomMembersDrawer } from "./room-members-drawer";
import { RoomMembersStack } from "./room-members-stack";
import { RoomSessionsDrawer } from "./room-sessions-drawer";
import { RoomShareCard } from "./room-share-card";
import { AgentAvatar, type AgentAvatarSpec } from "./agent-avatar";
import { UserAvatar, type UserProfile } from "./user-avatar";
import { Composer, type ComposerCommand, type ComposerHandle } from "./Composer";
import { useIsMobile } from "../use-mobile";

/** 宿主（App / 房间列表）能拿到的 Agent 最小形状。 */
export type RoomViewAgent = { id: string; name: string; avatar?: AgentAvatarSpec };

/** 与 `PeerPanel` 同一个事件面（App 现有的那一条通道）。 */
export type RoomLiveEvents = { subscribe: (listener: (event: unknown) => void) => () => void };

export type RoomViewProps = {
  roomId: string;
  agents: RoomViewAgent[];
  profile?: UserProfile;
  /**
   * 成员管理判据（R2·W4 · 0019 方案 D）：/api/me capabilities 的 canAdmin，App → RoomsPanel 原样下传。
   *
   * 判据来源 = `capabilitiesOf`（src/authorize/index.ts:55-63）：anonymous-local / 登录 owner → true，
   * guest / 非 owner 用户 → false；/api/me 对 anonymous-local 也下发 capabilities（src/server.ts:328-334）。
   * **不比 id**：`profile.id`（家目录档案，名字派生，src/profile.ts:113-119）与 `ownerUserId`
   * （identity 用户 `u-*`，src/identity.ts:167-187）是两套 id 空间，比了恒 false（案例 C453）。
   *
   * **反转条件（architect 2026-12-14 拍板，别让它变成第二个「结构性恒真」）**：canAdmin 是
   * **principal 级**，不是房间级——R2 里房间只有 owner 能建，所以「canAdmin = 本房主人」成立；
   * R3+ 多用户/多房主一到，owner 对所有房都 true 就变粗，必须换成房间级判据
   * （房间响应带 viewer 视角字段，或 room-scoped capability）。
   */
  canAdmin: boolean;
  liveEvents: RoomLiveEvents;
  /** 已读推进成功：宿主（房间列表）用服务端返回的实际游标就地更新那一行（F4）。 */
  onRead?: (roomId: string, readSeq: number) => void;
  /** 返回房间列表（清掉选中；列表还在同一列里，不销毁）。 */
  onClose: () => void;
  /**
   * 打开一条会话（R3-P3 · 0032）：私聊/房间会话列表点击后宿主复用现有会话视图
   * （App 的 openSession，切出房间模式），本组件不造第二个会话页。
   */
  onOpenSession: (agentId: string, sessionId: string) => void;
};

/** 房间输入框没有斜杠命令（命令是**会话**的能力，房间 R1 没有）。 */
const NO_COMMANDS: readonly ComposerCommand[] = [];
/** 房间不写附件（R1：只发文本；附件属于会话 composer）。 */
const NO_ATTACHMENTS = [] as const;
const NO_COMMENT_REFS = [] as const;

const AVATAR_SIZE = 20;

type RoomTurnEvent = { agentId: string; triggerSeq: number; state: string };
type RoomEvent = { type?: string; roomId?: string; message?: RoomMessage; turn?: RoomTurnEvent };

/**
 * portal 外壳：把视图放进聊天列（`[data-chat-column]`）。
 *
 * 为什么用 DOM 查询而不是 App 传 ref：传 ref 要在主 chunk 里多写一个 ref + 一个 prop，
 * 而主 chunk 只剩 ~109 B —— 查询本身只在这一个组件里发生一次（`useLayoutEffect`），
 * 目标是 App 渲染的稳定挂点，不是"猜一个类名"。
 */
export function RoomViewPortal(props: RoomViewProps) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setHost(document.querySelector<HTMLElement>("[data-chat-column]"));
  }, []);
  if (host === null) return null;
  return createPortal(<RoomView {...props} />, host);
}

export function RoomView({ roomId, agents, profile, canAdmin, liveEvents, onRead, onClose, onOpenSession }: RoomViewProps) {
  const [room, setRoom] = useState<RoomRecord | undefined>();
  const [messages, setMessages] = useState<RoomMessage[]>([]);
  const [presence, setPresence] = useState<RoomPresence>({ pending: [], errors: {} });
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<LoadFailure | undefined>();
  const [sendError, setSendError] = useState<string | undefined>();
  const [earlierError, setEarlierError] = useState<string | undefined>();
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [retry, setRetry] = useState(0);
  /** 成员面板开关（R2·0017 只读）：点成员条展开，Esc/点遮罩关（Modal 内建）。 */
  const [membersOpen, setMembersOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  /** 房间会话列表（R3-P3 · 0032）：成员条旁「会话」入口，次要、不抡主时间线。 */
  const [sessionsOpen, setSessionsOpen] = useState(false);
  /** 建私聊失败的行内提示（顶栏下）：只在有错时出现，成功即走 onOpenSession 离开本视图。 */
  const [dmError, setDmError] = useState<string | undefined>();
  /**
   * 点 Agent 行/头像开私聊（R3-P3）：POST /dm（后端建/复用 0 消息那条）→ onOpenSession 打开。
   * 失败行内报错（403 非成员 / 404 房间没了 / 503 会话文件占用），不弹 toast。
   */
  const startDm = useCallback(async (agentId: string) => {
    setDmError(undefined);
    const result = await createRoomDm(roomId, agentId);
    if (result.ok) onOpenSession(agentId, result.value.sessionId);
    else setDmError(result.failure.message ?? "建私聊失败，稍后再试。");
  }, [roomId, onOpenSession]);
  const composerRef = useRef<ComposerHandle>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  const sending = useRef(false);
  const isMobile = useIsMobile();

  /*
   * 已读推进（F4）：`max` 是当前已知最大消息 seq（装载/事件更新），
   * 请求在飞时不叠发，最多把“请求期间又来了新消息”补一次（读到哪送到哪）。
   * `onRead` 用 ref 保留最新引用：宿主每次渲染都是新箭头，不能进依赖。
   */
  const readRef = useRef({ max: 0, inFlight: false });
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  const advanceRead = useCallback((seq?: number) => {
    const state = readRef.current;
    if (seq !== undefined) state.max = Math.max(state.max, seq);
    const send = () => {
      if (state.inFlight) return;
      const target = state.max;
      state.inFlight = true;
      void markRoomRead(roomId, target).then((result) => {
        state.inFlight = false;
        if (!result.ok) {
          // 失败静默：未读不是关键路径，不弹 toast；只留一条日志。
          logger.warn("read", "房间已读推进失败", { kind: result.failure.kind, status: result.failure.status });
          return;
        }
        onReadRef.current?.(roomId, result.value.readSeq);
        // 请求期间又有新消息（或服务端夹到了更大的实际值）→ 再推一次。
        if (state.max > result.value.readSeq) send();
      });
    };
    send();
  }, [roomId]);

  /** 把房间事实读进来（首屏 / 失败重试）。三条并发读，失败只报一次。 */
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailure(undefined);
    void loadRoomThread(roomId).then((result) => {
      if (cancelled) return;
      setLoading(false);
      if (!result.ok) {
        logger.error("load", `房间加载失败：${result.failure.label}`, {
          kind: result.failure.kind, status: result.failure.status, detail: result.failure.detail, ms: result.failure.ms,
        });
        setFailure(result.failure);
        return;
      }
      setRoom(result.value.room);
      setMessages(result.value.messages);
      setPresence(presenceOf(result.value.state));
      setHasMore(result.value.hasMore);
      // 进房即已读：装载到的最大 seq（没有消息 = 0，服务端夹值后照样落游标）。
      advanceRead(result.value.messages.reduce((max, message) => Math.max(max, message.seq), 0));
    });
    return () => { cancelled = true; };
  }, [roomId, retry, advanceRead]);

  /*
   * 窗口重新聚焦且人还在这间房（组件没卸载 = 仍是当前房间）：再推一次。
   * 两个事件都接：`focus` 管切回窗口；`visibilitychange` 管标签页从前台切回
   * （部分浏览器切标签不发 window focus）。
   */
  useEffect(() => {
    const onFocus = () => advanceRead();
    const onVisibility = () => { if (document.visibilityState === "visible") advanceRead(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [advanceRead]);

  /**
   * 只刷状态（不重取消息）：发送后 / `room_turn` 终态时。失败**不打断**时间线
   * （排队徽标是补充信息，取不到就不更新，不把"没取到"写成"没有排队"）。
   */
  const refreshState = useCallback(() => {
    void loadRoomState(roomId).then((result) => {
      if (!result.ok) {
        logger.warn("load", "房间状态刷新失败", { kind: result.failure.kind, status: result.failure.status });
        return;
      }
      setPresence((previous) => ({ ...presenceOf(result.value), errors: previous.errors }));
    });
  }, [roomId]);

  /** 成员就地刷新（0019）：加/移出成功后把 `state.members` patch 回 room，不重拉消息、不关面板。 */
  const refreshMembers = useCallback(async () => {
    const result = await loadRoomState(roomId);
    if (!result.ok) return;
    const nextMembers = result.value.members;
    setRoom((previous) => previous === undefined ? previous : { ...previous, members: nextMembers });
  }, [roomId]);

  /**
   * 添加所选 Agent（0019）：串行 POST（接口是单成员一调），任一失败把服务端 message
   * 抛给面板行内展示；前面已成功的保留（重试时它们已不在可选清单，天然幂等）。
   */
  const addAgents = useCallback(async (agentIds: string[]) => {
    for (const agentId of agentIds) {
      const result = await addRoomMember(roomId, { principalType: "agent", principalId: agentId });
      if (!result.ok) throw new Error(memberOpFailureTextOf(result.failure));
    }
    await refreshMembers();
  }, [roomId, refreshMembers]);

  /** 移出一名成员（0019）：成功后刷新 members，行就地消失；失败 message 抛给确认框内展示。 */
  const removeMemberOf = useCallback(async (member: RoomMember) => {
    const result = await removeRoomMember(roomId, member.principalType, member.principalId);
    if (!result.ok) throw new Error(memberOpFailureTextOf(result.failure));
    await refreshMembers();
  }, [roomId, refreshMembers]);

  /** 实时：同一条事件通道；只认本房间的 `room_message` / `room_turn`。 */
  useEffect(() => liveEvents.subscribe((raw) => {
    const event = raw as RoomEvent;
    if (event.roomId !== roomId) return;
    if (event.type === "room_message" && event.message !== undefined) {
      const message = event.message;
      setMessages((previous) => mergeRoomMessages(previous, [message]));
      // 人就在这间房：读到就标读，不留假未读（F4）。
      advanceRead(message.seq);
      return;
    }
    if (event.type === "room_turn" && event.turn !== undefined) {
      const turn = event.turn;
      setPresence((previous) => applyRoomTurn(previous, turn));
      if (turn.state === "done" || turn.state === "error") refreshState();
    }
  }), [liveEvents, roomId, refreshState, advanceRead]);

  // 贴底跟随（与访客/主人同一套）：往上翻过就不再抢滚动。
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node === null || !followTail.current) return;
    node.scrollTop = node.scrollHeight;
  }, [messages, presence]);

  const agentOf = useCallback((id: string): RoomViewAgent | undefined => agents.find((agent) => agent.id === id), [agents]);

  /**
   * 名字的唯一入口（成员条 / @补全 / 正文作者 / mention 芯片共用）：后端 `displayName` 优先
   * （R1·B5，与 @解析同一函数）；没下发才用宿主回落，查不到就用 id（名称是数据，不推断）。
   */
  const nameOfPrincipal = useCallback((kind: "user" | "agent", id: string): string => {
    const fallback = kind === "agent"
      ? (agentOf(id)?.name ?? id)
      : (room !== undefined && room.ownerUserId === id ? (profile?.name ?? id) : id);
    const member = room?.members.find((item) => item.principalType === kind && item.principalId === id);
    return member === undefined ? fallback : memberDisplayNameOf(member, fallback);
  }, [agentOf, profile, room]);

  const nameOfMember = useCallback((member: RoomMember): string => nameOfPrincipal(member.principalType, member.principalId), [nameOfPrincipal]);

  /** 头像：用户 = `UserAvatar`（档案未就绪就不画，不拿 Agent 头像冒充用户）。 */
  const avatarOf = useCallback((type: "user" | "agent", id: string, name: string): ReactNode => {
    if (type === "user") return profile === undefined ? undefined : <UserAvatar profile={profile} size={AVATAR_SIZE} />;
    const agent = agentOf(id);
    return <AgentAvatar id={id} name={name} {...(agent?.avatar !== undefined ? { avatar: agent.avatar } : {})} size={AVATAR_SIZE} />;
  }, [agentOf, profile]);

  /** 成员条：房主在前，其余按后端给的顺序（稳定，不按名字重排）。 */
  const members = useMemo(() => {
    const list = room?.members ?? [];
    return [...list].sort((a, b) => Number(b.role === "owner") - Number(a.role === "owner"));
  }, [room]);

  /** @ 补全的成员：人 + Agent；显示名与正文里要插入的名字**同一份**（否则后端解析不到）。 */
  const mentionMembers = useMemo(() => members.map((member) => ({
    agentId: member.principalId,
    name: nameOfMember(member),
    kind: member.principalType === "agent" ? "Agent" : "人",
  })), [members, nameOfMember]);

  /** unknown @ 提示的前缀判据数据（0027）：与 parseMentions 同一份名字（displayName 优先）。 */
  const memberNames = useMemo(() => members.map(nameOfMember), [members, nameOfMember]);

  /** 输入历史 = 本房间 user 发过的文本（最近一条在前）。 */
  const history = useMemo(() => messages.filter((message) => message.authorType === "user").map((message) => message.text).reverse(), [messages]);

  async function send() {
    const composer = composerRef.current;
    if (composer === null || sending.current) return;
    const text = composer.getText().trim();
    if (text === "") return;
    sending.current = true;
    setSendError(undefined);
    const result = await sendRoomMessage(roomId, text);
    sending.current = false;
    if (!result.ok) {
      logger.error("send", `房间发送失败：${result.failure.label}`, {
        kind: result.failure.kind, status: result.failure.status, message: result.failure.message,
      });
      setSendError(sendFailureTextOf(result.failure));
      // 失败**不吞**用户输入：原样回填（与主输入框同一条纪律）。
      composer.setText(text);
      composer.focus();
      return;
    }
    setMessages((previous) => mergeRoomMessages(previous, [result.value]));
    composer.clear();
    composer.focus();
    composer.clearMention();
    refreshState();
  }

  async function loadEarlier() {
    const first = messages[0];
    if (first === undefined || loadingEarlier) return;
    setLoadingEarlier(true);
    setEarlierError(undefined);
    const node = scrollRef.current;
    const heightBefore = node?.scrollHeight ?? 0;
    const result = await loadEarlierMessages(roomId, first.seq);
    setLoadingEarlier(false);
    if (!result.ok) {
      setEarlierError(failureTextOf(result.failure));
      return;
    }
    followTail.current = false;
    setMessages((previous) => mergeRoomMessages(previous, result.value.items));
    setHasMore(result.value.hasMore);
    // 前插后把视口钉在原处（否则正在读的那段会被顶走）。
    requestAnimationFrame(() => { if (node !== null) node.scrollTop += node.scrollHeight - heightBefore; });
  }

  const runningName = presence.running === undefined ? undefined : (agentOf(presence.running.agentId)?.name ?? presence.running.agentId);
  const pending = presence.pending.map((turn, index) => ({
    ...turn,
    position: index + 1,
    name: agentOf(turn.agentId)?.name ?? turn.agentId,
  }));
  const errors = Object.keys(presence.errors).map((agentId) => ({ agentId, name: agentOf(agentId)?.name ?? agentId }));

  /*
   * 小组的讨论室（0006c2）：`room.groupId` 非空才显示（0006c1 的列）。
   * 判据只调 `groupIdOf`（与列表行、任务侧同一份）；**不列成员**——房间成员是显式名单，
   * 与 `group.json` 不同源（任务书 §2 行 4：既有的成员渲染一指不动）。
   */
  const roomGroupId = groupIdOf(room);

  const topBar = (
    <header className="flex min-h-11 shrink-0 items-center gap-2 border-b border-line px-4 max-sm:pt-safe">
      <IconButton label="返回房间列表" onClick={onClose} data-testid="room-back">
        <AppIcon name="arrow-left" size={18} />
      </IconButton>
      <div className="min-w-0">
        <h2 className="truncate text-body font-semibold text-ink-900" data-testid="room-title">{room?.title ?? "房间"}</h2>
        <p className="truncate text-micro text-ink-500">房间 · {members.length} 位成员
          {roomGroupId !== undefined && (
            <>
              <span> · </span>
              <span data-testid="room-group" data-group-id={roomGroupId}
                title={`这个房间是小组的讨论室（${roomGroupId}）；小组成员见该 Task 目录的 group.json`}
                className="text-ink-700">{ROOM_GROUP_LABEL}</span>
            </>
          )}
        </p>
      </div>
      {/* 成员条（0017 → 0027 抽共享组件 room-members-stack，访客同款同形）：
          真 button —— 键盘 Enter/Space 免费，可访问名由组件内 aria-label 提供。
          开抽屉即刷新（R2-125 缺陷 2 / C-0010-1）：视图装载的成员快照会 stale（B 后入房），
          抽屉是「看成员」的地方，打开就取最新。与 0019 的动作后刷新同一条路径（refreshMembers，
          全量替换 members，无增量拼接；真并发也只是最后写入胜出 + 一次多余 GET）。 */}
      <RoomMembersStack members={members} nameOfMember={nameOfMember} avatarOf={avatarOf}
        testId="room-members"
        onDmAgent={(agentId) => { void startDm(agentId); }}
        onOpen={() => { setMembersOpen(true); void refreshMembers(); }} />
      {/* 房间会话列表（R3-P3 · 0032）：成员条之后、分享之前，次要入口不抡主时间线。 */}
      <MicroButton className="shrink-0" data-testid="room-sessions-entry"
        aria-label="房间会话列表" onClick={() => setSessionsOpen(true)}>会话</MicroButton>
      {/* 分享入口（0018）：成员条之后，唯一的房间分享入口。 */}
      <MicroButton tone="accent" className="shrink-0" data-testid="room-share-entry"
        aria-label="分享链接" onClick={() => setShareOpen(true)}>分享</MicroButton>
    </header>
  );

  return (
    <section data-testid="room-view" data-room-id={roomId}
      className={`absolute inset-0 ${LAYER_CLASS.drawer} flex flex-col bg-surface`}
      aria-label={room === undefined ? "房间" : `房间 ${room.title}`}>
      {topBar}
      {dmError !== undefined && (
        <div role="alert" className="mx-3 mt-2 flex items-start gap-2 rounded-panel bg-danger-soft px-2 py-1.5 text-micro text-danger"
          data-testid="room-dm-error">
          <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{dmError}</span>
          <MicroButton onClick={() => setDmError(undefined)}>知道</MicroButton>
        </div>
      )}
      {/* 即时状态（B2 的 room_turn / state）：在跑呼吸点、排队位次、上一轮失败。 */}
      {(presence.running !== undefined || pending.length > 0 || errors.length > 0) && (
        <div data-testid="room-presence" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-4 py-1 text-micro text-ink-600">
          {presence.running !== undefined && (
            <span className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-running animate-dot-breathe" data-state-dot="running" />
              {runningName} 正在回复…
            </span>
          )}
          {pending.map((turn) => (
            <span key={`${turn.agentId}:${turn.triggerSeq}`} className="text-ink-500">{turn.name} 排队中（第 {turn.position} 位）</span>
          ))}
          {errors.map((error) => (
            <span key={error.agentId} className="text-danger" data-testid={`room-turn-error-${error.agentId}`}>
              {error.name} 本轮回复失败，再 @ 它一次可重试
            </span>
          ))}
        </div>
      )}

      <div ref={scrollRef} data-testid="room-timeline"
        onScroll={(event) => {
          const node = event.currentTarget;
          followTail.current = node.scrollHeight - node.scrollTop - node.clientHeight < 60;
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-4 py-4 sm:px-6 sm:py-5">
        <div className="mx-auto flex w-full max-w-reading flex-col gap-4" data-shot-mask="room-body">
          {loading && <MessageSkeleton rows={4} />}
          {!loading && failure !== undefined && (
            <EmptyState icon={<AppIcon name="info" size={22} />} title={failureTextOf(failure)}
              hint="房间还在，数据没取到；重试一次。"
              action={<Button size="sm" data-testid="room-retry" onClick={() => setRetry((value) => value + 1)}>重试</Button>} />
          )}
          {!loading && failure === undefined && messages.length === 0 && (
            <EmptyState icon={<AppIcon name="message-circle" size={22} />} title="房间里还没有消息"
              hint="直接说吧；不 @ 就没人会回，@ 谁谁才会答。" />
          )}
          {!loading && failure === undefined && (
            <>
              {hasMore && (
                <div className="flex justify-center">
                  <Button size="sm" disabled={loadingEarlier} onClick={() => void loadEarlier()} data-testid="room-load-earlier">
                    {loadingEarlier ? "正在加载…" : "加载更早"}
                  </Button>
                </div>
              )}
              {earlierError !== undefined && <p role="alert" className="text-center text-micro text-danger">{earlierError}</p>}
              {messages.map((message) => (
                <RoomMessageRow key={message.id} message={message} avatarOf={avatarOf}
                  name={nameOfPrincipal(message.authorType, message.authorId)}
                  nameOfMention={nameOfPrincipal} memberNames={memberNames} />
              ))}
            </>
          )}
        </div>
      </div>

      <footer className="shrink-0 px-4 pb-safe sm:px-6 sm:pb-4">
        <div className="mx-auto w-full max-w-reading">
          {sendError !== undefined && (
            <div data-testid="room-send-error" role="alert"
              className="mb-1 flex items-start gap-2 rounded-panel bg-danger-soft px-3 py-2 text-micro text-danger ring-1 ring-danger/30">
              <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">{sendError}</span>
              <IconButton label="关闭提示" size="sm" onClick={() => setSendError(undefined)} className="text-danger">
                <AppIcon name="x" size={12} />
              </IconButton>
            </div>
          )}
          <Composer
            ref={composerRef}
            draftKey={`room:${roomId}`}
            commands={NO_COMMANDS}
            history={history}
            historyScope={`room:${roomId}`}
            onSend={() => void send()}
            onStop={() => undefined}
            onAbort={() => undefined}
            onCommandDisabled={() => undefined}
            onPickImages={() => undefined}
            attachments={NO_ATTACHMENTS}
            onRemoveAttachment={() => undefined}
            commentRefs={NO_COMMENT_REFS}
            onRemoveCommentRef={() => undefined}
            mentionMembers={mentionMembers}
            busy={false}
            isMobile={isMobile}
            showAttachButton={false}
            draftMode={false}
            canSendWithoutText={false}
            projectSelected
            placeholder="发消息 · @ 提到成员"
          />
        </div>
      </footer>
      {membersOpen && room !== undefined && (
        <RoomMembersDrawer members={members} nameOfMember={nameOfMember} avatarOf={avatarOf}
          onClose={() => setMembersOpen(false)}
          onDmAgent={(agentId) => { setMembersOpen(false); void startDm(agentId); }}
          {...(canAdmin ? {
            agentOptions: agents.map((agent) => ({ id: agent.id, name: agent.name })),
            onAddAgents: addAgents,
            onRemove: removeMemberOf,
          } : {})} />
      )}
      {sessionsOpen && (
        <RoomSessionsDrawer roomId={roomId}
          load={async (id) => {
            // 主人调用面：LoadResult 适配成抛错（drawer 统一接 Error）。
            const result = await loadRoomSessions(id);
            if (!result.ok) throw new Error(failureTextOf(result.failure));
            return result.value;
          }}
          ownerNameOf={(ownerPrincipal) => {
            if (ownerPrincipal === undefined || ownerPrincipal === "owner:local") return profile?.name ?? "房主";
            const [, userId] = ownerPrincipal.split(":");
            return nameOfPrincipal("user", userId ?? ownerPrincipal);
          }}
          emptyHint="还没有会话。在公屏 @ 一个 Agent 开始，或从成员条点头像开私聊。"
          onOpen={(agentId, sessionId) => { setSessionsOpen(false); onOpenSession(agentId, sessionId); }}
          onClose={() => setSessionsOpen(false)} />
      )}
      {/*
       * 分享链接（R2 · W3 · 0018）：入口只在顶栏摆一份，卡片打开才拉 GET。
       * 0018 的「非 owner 不显示是结构性的（打开本视图的恒为 owner）」已失效：R2 起成员用户走同一
       * RoomView（App 房间 tab 不分 owner/成员，rooms-panel.tsx:387；后端列表已放行成员，
       * src/rooms/routes.ts:91 roomVisibleFilter）。0019 已给成员面板加了真判据（canAdmin，
       * 见 RoomViewProps 注释）；分享入口 0019 未动（它仍在顶栏、成员视角不触发）——
       * 若后续要把分享入口也对成员隐藏/开放，用同一个 canAdmin 判据，不要再造 id 比较。
       */}
      {shareOpen && room !== undefined && (
        <RoomShareCard roomId={roomId} roomTitle={room.title} onClose={() => setShareOpen(false)} />
      )}
    </section>
  );
}

/** 一条房间消息：正文走 `MessageView`（唯一渲染），mention 芯片与其下的 unknown 提示是房间层的元信息。 */
function RoomMessageRow({ message, avatarOf, name, nameOfMention, memberNames }: {
  message: RoomMessage;
  avatarOf: (type: "user" | "agent", id: string, name: string) => ReactNode;
  name: string;
  nameOfMention: (kind: "agent" | "user", id: string) => string;
  /** unknown @ 前缀判据的数据（0027）：成员显示名集合，宿主 useMemo 一次，逐行传入。 */
  memberNames: readonly string[];
}) {
  // unknown 提示只对用户消息展示且只提「像打错」的词（判据在 mentionDisplayOf，一处实现）：
  // Agent 正文里的 @ 不派活，引用别人原话（如「@了我」）不算找这个人；
  // 「@了你」这类不是成员名前缀的词静默（0027）；已解析的真实成员芯片两种消息都保留。
  const { chips, unknown } = mentionDisplayOf(
    message,
    mentionChipsOf(message.mentions, nameOfMention),
    message.mentions?.unknown ?? [],
    memberNames,
  );
  const at = Date.parse(message.createdAt);
  const avatar = avatarOf(message.authorType, message.authorId, name);
  const blocks = message.text === "" ? [] : [{ type: "text" as const, text: message.text }];
  return (
    <div data-testid="room-message" data-seq={message.seq} data-author-type={message.authorType}
      data-author-id={message.authorId} title={relativeTime(message.createdAt)}>
      <MessageView role={message.authorType === "agent" ? "assistant" : "user"} blocks={blocks} busy={false}
        align="start" authorName={name}
        {...(Number.isFinite(at) ? { at } : {})}
        {...(avatar !== undefined ? { avatar } : {})} />
      {message.state === "no_text" && (
        <p className="mt-1 text-micro text-ink-500">（这一轮没有文本回复，只调了工具）</p>
      )}
      {chips.length > 0 && (
        <div className="mt-1 flex flex-wrap items-center gap-1" data-testid="room-mention-chips">
          {chips.map((chip, index) => (
            <span key={`${chip.kind}:${chip.id ?? chip.name}:${index}`} data-mention-kind={chip.kind}
              className={`rounded-inner px-1.5 py-0.5 text-micro ${chip.kind === "unknown" ? "bg-danger-soft text-danger" : "bg-wash-chip text-ink-700"}`}>
              {chip.kind === "all" ? "@全体成员" : `@${chip.name}`}
            </span>
          ))}
        </div>
      )}
      {unknown.length > 0 && (
        <p data-testid="room-unknown-mention" className="mt-0.5 text-micro text-danger">
          没有叫 {unknown.map((word) => `「${word}」`).join("、")} 的成员
        </p>
      )}
    </div>
  );
}
