/**
 * 客侧房间视图（R2·W3.5 · Task 0020）：访客用房间链接进来后，看同一份公共日志并发言。
 *
 * ## 零补丁同构（本文件的硬纪律）
 *
 * - 时间线行与主人房间视图同构：`MessageView`（唯一渲染）+ `relativeTime`（唯一时间格式）
 *   + `AgentAvatar`/`UserAvatar`（唯一头像）+ `mentionChipsOf`/`mergeRoomMessages`（同一份纯函数，
 *   全部 import 自 `room-view-lib` / 既有组件——本文件不写第二套渲染/排序/去重）；
 * - 输入区就是主人的 `Composer`（guest-conversation 同款 props 组合，访客无命令/无检视/无附件）；
 * - 请求只走 `api/guest-rooms.ts`（rooms 端点经 `request()` 的同一套错误信封与 mock 分流）。
 *
 * ## 刻意不做（owner 专属 / R3 边界）
 *
 * 无成员管理、无分享卡片、无"加载更早"分页（首屏窗口 50 条，够访客上下文；
 * 主人侧的分页留给主人视图）。3c（0069）后访客也**看不到公屏 session**——
 * 房间会话抽屉里只有自己的私聊，公屏只房主可见（后端裁，前端只渲染拿到的）。
 * 私聊入口（0037）：成员抽屉只对 agent 行给「私聊」，人↔人是 #191，不在这里预埋。
 *
 * ## 成员可见性（0026 · R2.1-134）
 *
 * 0020 的「无 @补全 UI」取舍撤销（R2 承诺是 member 能看能说**能 @ Agent**）：@ 补全候选与
 * 只读成员面板的数据都来自已拉到的 `detail.members`（不新增请求）；补全逻辑仍只有 `Composer`
 * 一份（这里只喂数据，主人 room-view 同参同形）；成员面板走 `RoomMembersDrawer` 只读形态——
 * 不传 agentOptions/onAddAgents/onRemove，管理控件结构性不存在（不传 props = 不渲染，非 disabled 冒充）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { guestAuth, guestErrorText } from "../api/guest";
import {
  createGuestRoomDm, loadGuestRoomDetail, loadGuestRoomMessages, loadGuestRoomSessions, markGuestRoomRead, memberNameMapOf, sendGuestRoomMessage,
} from "../api/guest-rooms";
import { RoomSessionsDrawer } from "./room-sessions-drawer";
import { isRoomFrame, type GuestFrame, type GuestLiveStore } from "../api/guest-live";
import { mergeRoomMessages, mentionChipsOf, mentionDisplayOf } from "../api/room-view-lib";
import { relativeTime } from "../api/relative-time";
import type { RoomMember, RoomMessage } from "../api/rooms";
import type { Principal } from "../principal";
import { AppIcon } from "../design/icons";
import { Button, EmptyState, IconButton, MicroButton, Skeleton, Spinner } from "../design/ui";
import { useToast } from "../design/toast";
import { Composer, type ComposerHandle } from "./Composer";
import { RoomMembersDrawer } from "./room-members-drawer";
import { RoomMembersStack } from "./room-members-stack";
import { MessageView } from "./Message";
import { AgentAvatar } from "./agent-avatar";
import { UserAvatar } from "./user-avatar";
import { useIsMobile } from "../use-mobile";

/** 访客侧头像尺寸：与 guest-conversation 同档（22），不自造尺寸体系。 */
const AVATAR_SIZE = 22;

export function GuestRoom({ room, principal, live, onBackToSessions, onOpenSession, onSwitchRoom }: {
  room: { id: string; title: string };
  principal: Extract<Principal, { kind: "guest" }>;
  live: GuestLiveStore;
  /** 访客点「会话」回 1:1 列表（壳把房间视图换回 GuestConversation；左栏会话列表原样保留）。 */
  onBackToSessions: () => void;
  /**
   * 打开一条会话（0033）：房间会话抽屉点击后，壳把房间视图换成 GuestConversation 打开该会话。
   * 0037 增第三参 `title`：房间私聊不在访客普通会话列表（Q3 隔离），壳的 `guestTitleOf` 查不到 →
   * 标题随开随带（抽屉点行传 `item.title`、成员抽屉私聊传成员显示名），空会话也知道在跟谁说话（A2）。
   */
  onOpenSession: (agentId: string, sessionId: string, title?: string) => void;
  /** 点房间标题开「我的房间」切换器（0040 · T6b）。>1 间才传（1 间没有可切换的对象，标题不可点）。 */
  onSwitchRoom?: () => void;
}) {
  const toast = useToast();
  const isMobile = useIsMobile();
  const composerRef = useRef<ComposerHandle>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  const alive = useRef(true);
  const [messages, setMessages] = useState<RoomMessage[]>();
  const [failure, setFailure] = useState<string>();
  const [members, setMembers] = useState<RoomMember[]>([]);
  const [membersOpen, setMembersOpen] = useState(false);
  /** 房间下会话抽屉开关（0033；3c 后只有我自己的私聊，公屏只房主可见——后端裁，0037 修订注释）。 */
  const [sessionsOpen, setSessionsOpen] = useState(false);
  /** 建私聊失败的行内提示（0037 · A-7）：403/404/网络都可读，不静默（与主人 room-view 同款形态）。 */
  const [dmError, setDmError] = useState<string | undefined>();
  const [memberNames, setMemberNames] = useState<Map<string, string>>(new Map());
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string>();
  /** 乐观条目单独存（不进 messages：POST 回包的权威 seq 才能落位，不留假 seq）。 */
  const [optimistic, setOptimistic] = useState<{ id: string; text: string; at: string }>();
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /** 已读推进（幂等：只在 seq 前进时发；失败静默——未读不是关键路径）。 */
  const lastReadSeq = useRef(0);
  const pushRead = useCallback((seq: number) => {
    if (seq <= lastReadSeq.current) return;
    lastReadSeq.current = seq;
    void markGuestRoomRead(room.id, seq).catch(() => { lastReadSeq.current = 0; });
  }, [room.id]);

  /** 进房先拉历史（架构师 ④-1：不能只靠实时帧）+ 成员显示名。 */
  const load = useCallback(async (): Promise<boolean> => {
    setFailure(undefined);
    try {
      const [items, detail] = await Promise.all([
        loadGuestRoomMessages(room.id),
        loadGuestRoomDetail(room.id).catch(() => undefined), // 详情失败不拖垮时间线：名字降级为 id
      ]);
      if (!alive.current) return false;
      setMessages(mergeRoomMessages([], items));
      if (detail !== undefined) {
        setMemberNames(memberNameMapOf(detail));
        setMembers(detail.members); // 0026：补全/只读面板/顶栏成员条同源（不新增请求）
      }
      const lastSeq = items.at(-1)?.seq ?? 0;
      if (lastSeq > 0) pushRead(lastSeq);
      return true;
    } catch (cause) {
      if (alive.current) setFailure(guestErrorText(cause));
      return false;
    }
  }, [room.id, pushRead]);

  useEffect(() => {
    setMessages(undefined);
    setMembers([]);
    setMemberNames(new Map());
    lastReadSeq.current = 0;
    void load();
  }, [load, retry]);

  /** 实时帧（第二重保护在这里判：只认当前打开的这间房——切房=换组件实例，ref 兜 props 更新）。 */
  const roomIdRef = useRef(room.id);
  roomIdRef.current = room.id;
  useEffect(() => {
    return live.subscribe((frame: GuestFrame) => {
      if (!isRoomFrame(frame) || frame.roomId !== roomIdRef.current) return;
      if (frame.type !== "room_message") return;
      const incoming = frame.message as RoomMessage | undefined;
      if (incoming === undefined || typeof incoming.id !== "string") return;
      setMessages((current) => mergeRoomMessages(current ?? [], [incoming]));
      // 自己发的消息回包也走事件（postResponse + 事件双到，mergeRoomMessages 按 id 去重），
      // 乐观条目在权威条目落位后撤掉。
      setOptimistic((current) => (current === undefined ? current : undefined));
      if (typeof incoming.seq === "number") pushRead(incoming.seq);
    });
  }, [live, pushRead]);

  /** 贴底跟随（与主人同款）：往上翻就不再抢滚动。 */
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node === null || !followTail.current) return;
    node.scrollTop = node.scrollHeight;
  }, [messages, optimistic, failure]);

  const nameOf = useCallback((authorType: "user" | "agent", authorId: string): string => {
    const known = memberNames.get(authorId);
    if (known !== undefined) return known;
    if (authorType === "user" && authorId === principal.user.id) return principal.user.username;
    return authorId; // 详情失败时的诚实降级：显示 id，不编名字
  }, [memberNames, principal.user.id, principal.user.username]);

  /** 头像唯一实现（时间线与成员面板共用，0026 抽出）：Agent=AgentAvatar、用户=UserAvatar。 */
  const avatarOfPrincipal = useCallback((type: "user" | "agent", id: string, name: string): ReactNode => {
    if (type === "agent") return <AgentAvatar id={id} name={name} size={AVATAR_SIZE} />;
    return <UserAvatar profile={{ id, name, avatar: null }} size={AVATAR_SIZE} />;
  }, []);

  const avatarOf = useCallback((message: RoomMessage): ReactNode =>
    avatarOfPrincipal(message.authorType, message.authorId, nameOf(message.authorType, message.authorId)),
  [avatarOfPrincipal, nameOf]);

  /** 成员面板行名：与作者名同一份 nameOf（displayName 优先、id 诚实降级）——名字只此一处来源。 */
  const nameOfMember = useCallback((member: RoomMember) => nameOf(member.principalType, member.principalId), [nameOf]);

  /** unknown @ 提示的前缀判据数据（0027）：与 parseMentions 同一份名字；降级态为空 = 全静默。 */
  const memberNameList = useMemo(() => members.map(nameOfMember), [members, nameOfMember]);

  /**
   * @ 补全候选（0026）：形状与主人 room-view 同一份；名字走 nameOfMember ——
   * 取后端 `displayName`，与插入正文的名字**同一份**（后端 parseMentions 才解析得到）。
   * 详情失败时为空数组：Composer 的补全整块自然关闭（判据 length > 0），placeholder 也不宣传 @。
   */
  const mentionMembers = useMemo(() => members.map((member) => ({
    agentId: member.principalId,
    name: nameOfMember(member),
    kind: member.principalType === "agent" ? "Agent" : "人",
  })), [members, nameOfMember]);

  const send = useCallback(async (raw: string) => {
    const text = raw.trim();
    if (text === "" || sending) return;
    const at = new Date().toISOString();
    setSending(true);
    setSendError(undefined);
    setOptimistic({ id: `local_${at}`, text, at });
    try {
      const message = await sendGuestRoomMessage(room.id, text);
      if (!alive.current) return;
      composerRef.current?.clear();
      composerRef.current?.clearMention(); // 与主人 send 对称：结构化选中不跨条目留悬
      setMessages((current) => mergeRoomMessages(current ?? [], [message]));
      setOptimistic(undefined); // 权威条目落位
      if (typeof message.seq === "number") pushRead(message.seq);
    } catch (cause) {
      if (!alive.current) return;
      const copy = guestErrorText(cause);
      setSendError(copy);
      toast(copy, "error");
      composerRef.current?.setText(text); // 失败回填
      setOptimistic(undefined);
    } finally {
      if (alive.current) setSending(false);
    }
  }, [room.id, sending, pushRead, toast]);

  const nameOfMention = useCallback((kind: "agent" | "user", id: string) => nameOf(kind, id), [nameOf]);

  /**
   * 建/开私聊（0037 · A-7）：成员抽屉的「私聊」只对 agent 行渲染（RoomMembersDrawer 判据），
   * 这里接 POST /dm → onOpenSession。标题传成员显示名（displayName 优先，architect 拍板：
   * 别让标题变成 uuid）；失败横幅在 header 下可读可关，不静默（403/404）。抽屉先关再开（与主人同序）。
   * 连点不加锁：后端复用判据兑底（rooms.md §16.1），与主人 startDm 同一口径。
   */
  const startDm = useCallback(async (agentId: string) => {
    setDmError(undefined);
    setMembersOpen(false);
    try {
      const { sessionId } = await createGuestRoomDm(room.id, agentId);
      // 标题传成员显示名（displayName 优先；详情降级时才回退 id，不编名字）。
      const member = members.find((entry) => entry.principalType === "agent" && entry.principalId === agentId);
      onOpenSession(agentId, sessionId, member !== undefined ? nameOfMember(member) : agentId);
    } catch (cause) {
      if (alive.current) setDmError(guestErrorText(cause));
    }
  }, [room.id, members, onOpenSession, nameOfMember]);

  const logout = useCallback(() => {
    void guestAuth.logout().finally(() => { window.location.href = `/g/${principal.inviteCode}`; });
  }, [principal.inviteCode]);

  return (
    <section data-testid="guest-room" data-room-id={room.id} className="flex h-full min-w-0 flex-1 flex-col bg-surface"
      aria-label={`房间 ${room.title}`}>
      {/* 顶部：房间名 + 只读成员入口 + 回会话 + 登出。成员条是真 button（键盘 Enter/Space 免费，
          aria-label 提供可访问名，主人成员条同款）；分享/成员管理仍是 owner 专属，访客只读。 */}
      <header className="flex min-h-11 shrink-0 items-center gap-2 border-b border-line px-4 max-sm:pt-safe">
        <IconButton label="返回会话列表" onClick={onBackToSessions} data-testid="guest-room-back">
          <AppIcon name="arrow-left" size={18} />
        </IconButton>
        <div className="min-w-0">
          {/* 房间标题旁的切换触点（0040）：>1 间时给 IconButton（design-discipline：不自绘裸 button 元素）；
              1 间没有可切换对象，标题纯文本。 */}
          <div className="flex min-w-0 items-center gap-1">
            <h2 className="min-w-0 truncate text-body font-semibold text-ink-900" data-testid="guest-room-title">{room.title}</h2>
            {onSwitchRoom !== undefined && (
              <IconButton label={`切换房间（当前：${room.title}）`} size="sm" data-testid="guest-room-switch"
                onClick={onSwitchRoom} className="shrink-0">
                <AppIcon name="chevron-down" size={12} />
              </IconButton>
            )}
          </div>
          {members.length > 0 ? (
            <p className="truncate text-micro text-ink-500" data-testid="guest-room-subtitle">房间 · {members.length} 位成员</p>
          ) : (
            // 详情没拉到（降级）：没有成员数据就不渲染成员条（0027：与 unknown 全静默一致——
            // 不一边静默一边显示空条），维持纯文本。
            <p className="truncate text-micro text-ink-500" data-testid="guest-room-subtitle">房间</p>
          )}
        </div>
        {/* 成员头像条（0027）：与主人 room-view 同款共享组件 room-members-stack；
            点击只开只读抽屉（管理入口结构性不在），降级态不渲染。 */}
        {members.length > 0 && (
          <RoomMembersStack members={members} nameOfMember={nameOfMember} avatarOf={avatarOfPrincipal}
            testId="guest-room-members" onOpen={() => setMembersOpen(true)} />
        )}
        {/* 房间下会话列表（0033 · V3-UI）：访客看公屏 + 自己的私聊（后端裁），点击打开；
            不塞访客普通会话列表（Q3 隔离，只在房间入口）。 */}
        <MicroButton className="shrink-0" data-testid="guest-room-sessions-drawer-entry"
          onClick={() => setSessionsOpen(true)}>房间会话</MicroButton>
        <Button size="sm" data-testid="guest-room-sessions" onClick={onBackToSessions}>
          <AppIcon name="message-circle" size={14} />会话
        </Button>
        <Button size="sm" data-testid="guest-room-logout" onClick={logout}>登出</Button>
      </header>

      {/* 建私聊失败的行内提示（0037 · A-7）：与主人 room-dm-error 同款形态，可读可关，不静默。 */}
      {dmError !== undefined && (
        <div role="alert" data-testid="guest-room-dm-error"
          className="mx-4 mt-2 flex items-start gap-2 rounded-panel bg-danger-soft px-2 py-1.5 text-micro text-danger">
          <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{dmError}</span>
          <IconButton label="关闭提示" size="sm" onClick={() => setDmError(undefined)} className="text-danger">
            <AppIcon name="x" size={12} />
          </IconButton>
        </div>
      )}

      <div ref={scrollRef} data-testid="guest-room-timeline"
        onScroll={(event) => {
          const node = event.currentTarget;
          followTail.current = node.scrollHeight - node.scrollTop - node.clientHeight < 60;
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-4 py-4 sm:px-6 sm:py-5">
        <div className="mx-auto flex w-full max-w-reading flex-col gap-4">
          {messages === undefined && failure === undefined && <Skeleton rows={4} />}
          {failure !== undefined && (
            <EmptyState icon={<AppIcon name="info" size={22} />} title={failure}
              hint="房间还在，数据没取到；重试一次。"
              action={<Button size="sm" data-testid="guest-room-retry" onClick={() => setRetry((value) => value + 1)}>重试</Button>} />
          )}
          {messages !== undefined && failure === undefined && messages.length === 0 && optimistic === undefined && (
            <EmptyState icon={<AppIcon name="message-circle" size={22} />} title="房间里还没有消息"
              hint="直接说吧；不 @ 就没人会回，@ 谁谁才会答。" />
          )}
          {messages !== undefined && failure === undefined && (
            <>
              {messages.map((message) => (
                <RoomMessageRow key={message.id} message={message} avatarOf={avatarOf}
                  name={nameOf(message.authorType, message.authorId)} nameOfMention={nameOfMention}
                  memberNames={memberNameList} />
              ))}
              {optimistic !== undefined && (
                <div data-testid="guest-room-optimistic" data-pending="true">
                  <MessageView role="user" blocks={[{ type: "text" as const, text: optimistic.text }]} busy={false}
                    align="start" at={Date.parse(optimistic.at)} authorName={principal.user.username}
                    avatar={<UserAvatar profile={{ id: principal.user.id, name: principal.user.username, avatar: null }} size={AVATAR_SIZE} />} />
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <footer className="shrink-0 px-4 pb-safe sm:px-6 sm:pb-4">
        <div className="mx-auto w-full max-w-reading">
          {sendError !== undefined && (
            <div data-testid="guest-room-send-error" role="alert"
              className="mb-1 flex items-start gap-2 rounded-panel bg-danger-soft px-3 py-2 text-micro text-danger ring-1 ring-danger/30">
              <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">{sendError}</span>
              <IconButton label="关闭提示" size="sm" onClick={() => setSendError(undefined)} className="text-danger">
                <AppIcon name="x" size={12} />
              </IconButton>
            </div>
          )}
          {sending && (
            <div data-testid="guest-room-sending" className="mb-1 flex items-center gap-2 text-micro text-ink-500">
              <Spinner size={12} />正在发送…
            </div>
          )}
          <Composer
            ref={composerRef}
            draftKey={`guest-room:${room.id}`}
            commands={[]}
            history={[]}
            historyScope={`guest-room:${room.id}`}
            onSend={() => { void send(composerRef.current?.getText() ?? ""); }}
            onAbort={() => { /* 访客没有"打断"能力 */ }}
            onStop={() => { /* 同上 */ }}
            onCommandDisabled={() => { /* 访客没有命令面板里的命令 */ }}
            onPickImages={() => toast("房间消息暂不支持图片附件", "error")}
            attachments={[]}
            onRemoveAttachment={() => { /* 没有附件可移除 */ }}
            commentRefs={[]}
            onRemoveCommentRef={() => { /* 访客没有检视评论 */ }}
            mentionMembers={mentionMembers}
            busy={sending}
            isMobile={isMobile}
            showAttachButton={true}
            canWrite={true}
            draftMode={false}
            canSendWithoutText={false}
            projectSelected={true}
            placeholder={members.length > 0 ? "发消息 · @ 提到成员" : "发消息 · Enter 发送 · Shift+Enter 换行"}
            onComposingChange={() => { /* 全局 Esc 打断对访客无意义 */ }}
          />
        </div>
      </footer>

      {/* 只读成员面板（0026）：只传四个只读 props —— 不传 agentOptions/onAddAgents/onRemove，
          面板内「添加成员」区块与「移出」按钮结构性不渲染（room-members-drawer canManage 判据）。
          0037：onDmAgent 接通（A-7）——面板只对 agent 行渲染「私聊」，user/房主行结构性无入口。 */}
      {membersOpen && (
        <RoomMembersDrawer members={members} nameOfMember={nameOfMember} avatarOf={avatarOfPrincipal}
          onClose={() => setMembersOpen(false)}
          onDmAgent={(agentId) => { void startDm(agentId); }} />
      )}
      {sessionsOpen && (
        <RoomSessionsDrawer roomId={room.id}
          load={loadGuestRoomSessions}
          emptyHint="还没有你的会话。从成员条点一个 Agent 开私聊。"
          ownerNameOf={(ownerPrincipal) => {
            // 访客视角：自己的私聊 ownerPrincipal = user:<我的 id>；后端已裁到只剩自己的，其他形态兜底「成员」。
            if (ownerPrincipal === `user:${principal.user.id}`) return principal.user.username;
            if (ownerPrincipal === "owner:local") return "房主";
            return ownerPrincipal ?? "成员";
          }}
          onOpen={(agentId, sessionId, title) => { setSessionsOpen(false); onOpenSession(agentId, sessionId, title); }}
          onClose={() => setSessionsOpen(false)} />
      )}
    </section>
  );
}

/** 一条房间消息：与主人 room-view 的 RoomMessageRow 同构（正文 MessageView、芯片 mentionChipsOf、时间 relativeTime）。 */
function RoomMessageRow({ message, avatarOf, name, nameOfMention, memberNames }: {
  message: RoomMessage;
  avatarOf: (message: RoomMessage) => ReactNode;
  name: string;
  nameOfMention: (kind: "agent" | "user", id: string) => string;
  /** unknown @ 前缀判据的数据（0027）：成员显示名集合，宿主 useMemo 一次，逐行传入。 */
  memberNames: readonly string[];
}) {
  // unknown 提示只对用户消息展示且只提「像打错」的词（与主人 room-view 同调 mentionDisplayOf，
  // 判据一处实现）；「@了你」这类非前缀词静默（0027）。
  const { chips, unknown } = mentionDisplayOf(
    message,
    mentionChipsOf(message.mentions, nameOfMention),
    message.mentions?.unknown ?? [],
    memberNames,
  );
  const at = Date.parse(message.createdAt);
  const blocks = message.text === "" ? [] : [{ type: "text" as const, text: message.text }];
  return (
    <div data-testid="guest-room-message" data-seq={message.seq} data-author-type={message.authorType}
      data-author-id={message.authorId} title={relativeTime(message.createdAt)}>
      <MessageView role={message.authorType === "agent" ? "assistant" : "user"} blocks={blocks} busy={false}
        align="start" authorName={name}
        {...(Number.isFinite(at) ? { at } : {})}
        {...(avatarOf(message) !== undefined ? { avatar: avatarOf(message) } : {})} />
      {message.state === "no_text" && (
        <p className="mt-1 text-micro text-ink-500">（这一轮没有文本回复，只调了工具）</p>
      )}
      {chips.length > 0 && (
        <div className="mt-1 flex flex-wrap items-center gap-1" data-testid="guest-room-mention-chips">
          {chips.map((chip, index) => (
            <span key={`${chip.kind}:${chip.id ?? chip.name}:${index}`} data-mention-kind={chip.kind}
              className={`rounded-inner px-1.5 py-0.5 text-micro ${chip.kind === "unknown" ? "bg-danger-soft text-danger" : "bg-wash-chip text-ink-700"}`}>
              {chip.kind === "all" ? "@全体成员" : `@${chip.name}`}
            </span>
          ))}
        </div>
      )}
      {unknown.length > 0 && (
        <p data-testid="guest-room-unknown-mention" className="mt-0.5 text-micro text-danger">
          没有叫 {unknown.map((word) => `「${word}」`).join("、")} 的成员
        </p>
      )}
    </div>
  );
}
