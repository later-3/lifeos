/**
 * 主界面左栏的「访客」组（场景一 M2d）：`项目 → 访客 → 用户 → 会话`。
 *
 * ## 它回答什么
 *
 * 主人打开自己的主界面时，除了自己的会话，还要能回答"外面的人在我这儿聊了什么"：
 * **当前 Agent 被开放给了哪些访客**（152：按已注册用户列，没会话也显示「还没开始」）、
 * 各自最近一次是什么时候、点进去能看到完整对话（含工具）。
 *
 * ## 数据从哪来 / 不是从哪来（152 改）
 *
 * - **owner API**：`guestOwner.sessions({ agentId })` → `GET /api/guest/sessions?agent=…`
 *   （本地主人、无 guest cookie；后端按 agent 过滤，切 Agent 只看自己的）；
 * - **已注册用户与邀请码**：`guestApi.listUsers()` / `guestApi.listInvites()`，前端 join 归属：
 *   用户的 `invite.allowed` 含当前 Agent，**或**该用户已有本 Agent 的会话（兜住 allowed 改过/码删了的）；
 * - **不用** 访客侧的 `guestAuth`：那条路带 cookie 过滤到"我自己"，而且会触发 mock 模式探测
 *   （主人界面永远不该落到"演示数据"——这也是 sessions 失败时不用 users/invites 结果的原因：
 *   admin 段走 mock 探测，后端未就绪会返回演示数据）。
 *
 * ## 与 M2c 访客侧的分工
 *
 * 这里只做"看/进"：不提供回复框、不做审批、不做未读（M3/M4）。点一条会话走的是
 * **现有普通 session 视图**（`onOpen` 交给 App 的 `openSession`），不新造消息渲染。
 *
 * ## 不显示邀请码明文（契约 §9）
 *
 * 行里只有访客用户名与"哪条会话"；邀请码是主人的管理数据，归设置·访客（M1）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { guestApi, guestErrorText, guestOwner, sessionTitleText, type GuestInvite, type GuestOwnerSessionRow, type GuestReply, type GuestUser, type GuestUserStatus } from "../api/guest";
import { guestNameOf } from "../api/guest-names";
import { relativeTime } from "../api/relative-time";
import { AppIcon } from "../design/icons";
import { Button, ClickableRow, Label, Skeleton, controlClass } from "../design/ui";
import { useToast } from "../design/toast";

/** 一天的桶：今天 / 昨天 / 具体日期（用本地时区，与列表的"最近"同一口径）。 */
function dayKeyOf(value: string | undefined): string {
  if (value === undefined) return "unknown";
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) return "unknown";
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfDay = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
  const days = Math.round((startOfToday - startOfDay) / (24 * 60 * 60 * 1000));
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  return `day:${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
}

function dayLabelOf(key: string): string {
  if (key === "today") return "今天";
  if (key === "yesterday") return "昨天";
  if (key === "unknown") return "时间未知";
  const [, date] = key.split("day:");
  return date ?? key;
}

function sessionTimeOf(row: GuestOwnerSessionRow): string | undefined {
  return row.time?.lastActivityAt ?? row.time?.lastMessageAt ?? row.time?.createdAt;
}

/** 访客的显示名：后端 `guest.username`（coder 0007 在补）→ `userId` → 「访客」。 */
function guestNameOfRow(row: GuestOwnerSessionRow): string {
  const username = row.guest.username?.trim() ?? "";
  if (username !== "") return username;
  return row.guest.userId !== "" ? row.guest.userId : "访客";
}

type UserGroup = {
  userId: string;
  username: string;
  /** 注册表里的状态（active/pending/disabled）；幽灵会话用户（注册表无行）没有 → 无点。 */
  status?: GuestUserStatus;
  rows: GuestOwnerSessionRow[];
  latest: string | undefined;
};

export function GuestOwnerGroup({ agentId, onOpen }: {
  /** 当前 Agent（这个左栏属于谁）：过滤与归属判据都跟着它走（152）。undefined = Agent 未就绪，先不拉。 */
  agentId: string | undefined;
  /** 打开现有普通 session 视图（App 的 openSession）。 */
  onOpen: (agentId: string, sessionId: string) => void;
}) {
  const toast = useToast();
  const [rows, setRows] = useState<GuestOwnerSessionRow[]>();
  const [registeredUsers, setRegisteredUsers] = useState<GuestUser[]>();
  const [invites, setInvites] = useState<GuestInvite[]>();
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(true);
  const [openUsers, setOpenUsers] = useState<Record<string, boolean>>({});

  /* ── 待批准（M3）── */
  const [replies, setReplies] = useState<GuestReply[]>();
  const [replyError, setReplyError] = useState<string>();
  const [expandedReply, setExpandedReply] = useState<string>();
  /** 每一行的草稿：预填原稿，改过就发改后的文字（"批准原文"忽略它）。 */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyReply, setBusyReply] = useState<string>();

  /**
   * 拉数据。`silent` = 后台重拉（focus/可见/轮询）：
   * - **不闪骨架**（各 state 仍是上一次的值，渲染分支不变）；
   * - **失败不清内容**（上一次的数据留着，不把主人的列表换成空/错误条——那正是"以为没人来"的误判源）。
   *
   * 三路并行（152）：会话（后端已按 agent 过滤）+ 全量已注册用户 + 全量邀请码，前端 join 归属。
   * users/invites 失败不设错误条：归属退化成"只按会话"，主功能不受损。
   */
  const load = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true;
    if (agentId === undefined) return;
    if (!silent) setError(undefined);
    // 三路并行（152）：会话（后端已按 agent 过滤）+ 全量已注册用户 + 全量邀请码，前端 join 归属。
    const [sessions, users, inviteList] = await Promise.allSettled([
      guestOwner.sessions({ agentId }),
      guestApi.listUsers(),
      guestApi.listInvites(),
    ]);
    if (sessions.status === "rejected") {
      // 用户/邀请码只在会话这条路成功时才采用：admin 段走 mock 探测，后端未就绪时会返回
      // 演示数据——主人界面永不显示假访客（组件头注释的既有纪律）。silent 失败保留旧数据。
      if (!silent) { setRows([]); setError(guestErrorText(sessions.reason)); }
      return;
    }
    setRows(sessions.value);
    if (silent) setError(undefined);
    // users/invites 失败不设错误条：归属退化成"只按会话"，主功能不受损。
    if (users.status === "fulfilled") setRegisteredUsers(users.value);
    if (inviteList.status === "fulfilled") setInvites(inviteList.value);
  }, [agentId]);

  const loadReplies = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true;
    if (!silent) setReplyError(undefined);
    try {
      const items = await guestOwner.replies({ state: "pending" });
      // 最新的在上（服务端顺序不保证；列表语义是"刚来的先看"）。
      setReplies([...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      if (silent) setReplyError(undefined);
    } catch (cause) {
      if (silent) return;
      setReplies([]);
      setReplyError(guestErrorText(cause));
    }
  }, []);

  useEffect(() => { void load(); void loadReplies(); }, [load, loadReplies]);

  /**
   * 换 Agent：旧 rows 是别的 Agent 的访客，先清（闪骨架可接受——左栏整体都在换）。
   * users/invites 是全量表、不随 Agent 变，保留复用；归属由 useMemo 按 agentId 重算。
   */
  useEffect(() => {
    setRows(undefined);
  }, [agentId]);

  /**
   * 访客在另一台设备上新建会话/发消息时，主界面**没有任何事件**（后端不广播）。
   * 这条链路以前只在挂载时拉一次 → 主人开着页面就一直看不到，以为"访客没来"（2026-12-09 演示卡住）。
   * 现在三个触发点，全部只在**页面可见**时重拉：
   *  - 切回本页（`visibilitychange`）/ 窗口获得焦点（`focus`）；
   *  - 组展开时每 10 秒一次；收起就停（不空转）。
   */
  useEffect(() => {
    const refresh = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      void load({ silent: true });
      void loadReplies({ silent: true });
    };
    const onVisibility = () => { refresh(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", refresh);
    };
  }, [load, loadReplies]);

  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void load({ silent: true });
      void loadReplies({ silent: true });
    }, 10_000);
    return () => clearInterval(timer);
  }, [open, load, loadReplies]);

  const decide = useCallback(async (reply: GuestReply, action: "approve" | "reject", text?: string) => {
    setBusyReply(reply.id);
    try {
      if (action === "approve") await guestOwner.approve(reply.id, text);
      else await guestOwner.reject(reply.id, text);
      // 乐观：从待批准列表里移除（服务端返回同形，计数随之变）；失败再拉回来。
      setReplies((list) => (list ?? []).filter((item) => item.id !== reply.id));
      setExpandedReply(undefined);
      setDrafts((current) => { const next = { ...current }; delete next[reply.id]; return next; });
      toast(action === "approve" ? "已批准：访客现在能看到这条回复" : "已拒绝", "success");
      void loadReplies();
    } catch (cause) {
      // 失败：保留 textarea 里的文字（不清草稿、不收起行），只报错。
      toast(guestErrorText(cause), "error");
    } finally {
      setBusyReply(undefined);
    }
  }, [loadReplies, toast]);

  /**
   * 按「当前 Agent 被开放给的用户」分组（152）：
   * - 有会话的来自 rows（后端已按 agent 过滤，天然满足判据 B"在本 Agent 有会话"）；
   * - 没会话但 invite 命中的从注册表补进来（0 条，「还没开始」）——判据 A（allowed 含本 Agent 的邀请码 id）；
   * - 用户名以注册表为权威（rows 里的 `guest.username` 可能缺，coder 0007 在补）。
   * 用户之间按"最近活跃"倒序；无会话的排最后（之间按用户名）。
   */
  const users = useMemo<UserGroup[]>(() => {
    const allowedIds = new Set<string>();
    for (const invite of invites ?? []) {
      if (invite.allowed.some((scope) => scope.agentId === agentId)) allowedIds.add(invite.id);
    }
    const byUser = new Map<string, UserGroup>();
    for (const row of rows ?? []) {
      const current = byUser.get(row.guest.userId) ?? { userId: row.guest.userId, username: guestNameOfRow(row), rows: [], latest: undefined };
      current.rows.push(row);
      const at = sessionTimeOf(row);
      if (at !== undefined && (current.latest === undefined || at > current.latest)) current.latest = at;
      byUser.set(row.guest.userId, current);
    }
    for (const user of registeredUsers ?? []) {
      const current = byUser.get(user.id);
      if (current !== undefined) {
        current.username = user.username;
        current.status = user.status;
        continue;
      }
      if (!allowedIds.has(user.inviteId)) continue;
      byUser.set(user.id, { userId: user.id, username: user.username, status: user.status, rows: [], latest: undefined });
    }
    /**
     * status 过滤（2026-12-15 architect 拍板）：列 active + pending，不列 disabled
     * （禁用的人不占左栏，设置→对外·访客里看全量）。在聚合后过滤：disabled 但有会话的用户
     * 也已在 byUser 里被注册表覆盖了 status，这里统一拦住；幽灵用户（注册表无行，status
     * undefined）保守显示。pending 行带「待批准」标记（他注册了还没被批，房主该看见）。
     */
    const list = [...byUser.values()].filter((user) => user.status !== "disabled");
    for (const user of list) {
      user.rows.sort((a, b) => (sessionTimeOf(b) ?? "").localeCompare(sessionTimeOf(a) ?? ""));
    }
    // undefined（无会话）经 `?? ""` 自然排在倒序末尾，不需要显式分支。
    list.sort((a, b) => (b.latest ?? "").localeCompare(a.latest ?? ""));
    return list;
  }, [rows, registeredUsers, invites, agentId]);

  /** 待批准只显示当前 Agent 的：reply 挂在会话上，会话不在本 Agent 的 rows 里就不属于这（152，否则验收 1/6 破功）。 */
  const agentReplies = useMemo(() => {
    if (replies === undefined || rows === undefined) return [];
    const sessionIds = new Set(rows.map((row) => row.sessionId));
    return replies.filter((reply) => sessionIds.has(reply.sessionId));
  }, [replies, rows]);

  /* ── 头部计数 = 过滤后的访客人数（组内容按用户列，计数与内容一致——152 前是会话数）。 ── */
  const total = users.length;

  /*
   * G10（收口 T2）：**没用过这个功能的人不该看到一个空的「访客」组**（152：判据改成
   * 过滤后用户数为 0——本 Agent 一个被开放给的人都没有，组就不渲染，即使别的 Agent 有）。
   * 只有"确认加载完 + 确实 0 人 + 没有错误"才整组不渲染；
   * 加载中仍给骨架（用户知道这里在查），出错仍给错误条（这是需要处理的事）。
   */
  if (
    users.length === 0 && rows !== undefined && error === undefined
    && replies !== undefined && agentReplies.length === 0 && replyError === undefined
  ) return null;

  return (
    <div data-testid="guest-owner-group" className="mt-1 border-t border-line pt-2">
      <ClickableRow shape="row" aria-expanded={open} data-testid="guest-owner-header"
        onClick={() => setOpen((value) => !value)}
        className="h-8 px-1 text-nav-muted hover:text-ink-900">
        <span className="flex w-7 shrink-0 justify-center">
          <AppIcon name={open ? "chevron-down" : "chevron-right"} size={14} />
        </span>
        <span className="min-w-0 flex-1 truncate text-meta font-semibold">访客</span>
        {rows !== undefined && <span className="shrink-0 tabular-nums text-micro">{total}</span>}
      </ClickableRow>

      {open && (
        <div className="flex flex-col gap-1 pb-1">
          {/*
            * 待批准（M3）：主人自己的「访客」组里最需要处理的一块，放在会话列表之前。
            * 没有待批准就整块不渲染（与 G10 同一原则：没用到的功能不占位置）。
            */}
          {replyError !== undefined && (
            <div data-testid="guest-reply-error" role="alert"
              className="mx-1 my-1 flex items-start gap-2 rounded-panel bg-danger-soft px-2 py-1.5 text-micro text-danger">
              <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">{replyError}</span>
              <Button size="sm" onClick={() => { void loadReplies(); }}>重试</Button>
            </div>
          )}
          {replies !== undefined && agentReplies.length > 0 && (
            <div data-testid="guest-pending-replies" className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2 px-1 pt-1">
                <Label>待批准</Label>
                <span className="text-micro tabular-nums text-nav-muted" data-testid="guest-pending-count">{agentReplies.length}</span>
              </div>
              {agentReplies.map((reply) => {
                const expanded = expandedReply === reply.id;
                const draft = drafts[reply.id] ?? reply.text;
                const busy = busyReply === reply.id;
                return (
                  <div key={reply.id} data-testid="guest-reply-row" data-reply-id={reply.id}>
                    <ClickableRow shape="row" aria-expanded={expanded}
                      onClick={() => setExpandedReply(expanded ? undefined : reply.id)}
                      className="min-h-11 px-1 py-1 sm:min-h-8">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body text-ink-900">
                          {reply.user?.username ?? "访客"}
                          {reply.invite?.note !== undefined && reply.invite?.note !== null && reply.invite.note !== ""
                            ? ` · ${reply.invite.note}` : ""}
                          {" · "}{relativeTime(reply.createdAt)}
                        </span>
                        {/* 原稿 2 行截断；展开后给完整 textarea */}
                        <span className="line-clamp-2 block text-micro text-nav-muted">{reply.text}</span>
                      </span>
                      <AppIcon name={expanded ? "chevron-down" : "chevron-right"} size={12} className="shrink-0 text-ink-300" />
                    </ClickableRow>

                    {expanded && (
                      <div className="flex flex-col gap-2 px-1 pb-2 pt-1">
                        <textarea data-testid="guest-reply-draft" aria-label="要发给访客的回复" rows={3}
                          value={draft} disabled={busy}
                          onChange={(event) => {
                            // 先取值再更新：`event.currentTarget` 在 updater 里已经是 null（合成事件被回收）。
                            const value = event.currentTarget.value;
                            setDrafts((current) => ({ ...current, [reply.id]: value }));
                          }}
                          className={`${controlClass} min-h-20 resize-y py-1.5 text-meta`} />
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button size="sm" variant="primary" data-testid="guest-approve-edited" disabled={busy}
                            onClick={() => { void decide(reply, "approve", draft.trim()); }}>
                            批准
                          </Button>
                          <Button size="sm" data-testid="guest-approve-original" disabled={busy}
                            onClick={() => { void decide(reply, "approve"); }}>
                            批准原文
                          </Button>
                          <Button size="sm" variant="ghost-danger" data-testid="guest-reject" disabled={busy}
                            onClick={() => { void decide(reply, "reject"); }}>
                            拒绝
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {rows === undefined && <Skeleton rows={2} />}
          {error !== undefined && (
            <div data-testid="guest-owner-error" role="alert"
              className="mx-1 my-1 flex items-start gap-2 rounded-panel bg-danger-soft px-2 py-1.5 text-micro text-danger">
              <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">{error}</span>
              <Button size="sm" onClick={() => { void load(); }}>重试</Button>
            </div>
          )}
          {users.map((user) => {
            const expanded = openUsers[user.userId] === true;
            const hasSessions = user.rows.length > 0;
            return (
              <div key={user.userId} data-testid="guest-owner-user" data-user-id={user.userId}>
                <ClickableRow shape="row"
                  /* 没会话的用户行不可展开（没有内容可看），也不显示展开箭头（152）。 */
                  aria-expanded={hasSessions ? expanded : undefined}
                  onClick={hasSessions ? () => setOpenUsers((current) => ({ ...current, [user.userId]: !expanded })) : undefined}
                  className="h-11 px-1 sm:h-9">
                  <span className="flex w-7 shrink-0 justify-center">
                    {hasSessions ? <AppIcon name={expanded ? "chevron-down" : "chevron-right"} size={14} /> : null}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-body text-ink-900">{user.username}</span>
                  {/* 用户行只给三样：用户名 / 会话数 / 状态（2026-12-15 用户追加：不要邀请码 id 与可访问范围，
                      时间在展开后的会话行里已有）。「太丑」的审查口径：行右不出现第二段文字。 */}
                  <span className="flex shrink-0 items-center gap-1.5 text-micro text-nav-muted">
                    {user.status === "pending"
                      /* pending：注册了还没批，房主该看见（architect 拍板）；比 muted 深一档但不吵。 */
                      ? <span className="text-ink-700">待批准</span>
                      : hasSessions ? `${user.rows.length} 条` : "还没开始"}
                  </span>
                </ClickableRow>

                {expanded && hasSessions && (
                  <div className="flex flex-col gap-0.5 pl-6">
                    {user.rows.map((row, index) => {
                      const key = dayKeyOf(sessionTimeOf(row));
                      const previous = index === 0 ? undefined : dayKeyOf(sessionTimeOf(user.rows[index - 1]));
                      return (
                        <div key={row.sessionId}>
                          {key !== previous && <div className="px-1 pt-1"><Label>{dayLabelOf(key)}</Label></div>}
                          <ClickableRow shape="row" data-testid="guest-owner-session" onClick={() => onOpen(row.agentId, row.sessionId)}
                            className="min-h-11 px-1 py-1 sm:min-h-8">
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-body text-ink-900">{sessionTitleText(row.title, "还没有消息")}</span>
                              <span className="block truncate text-micro text-nav-muted">
                                {guestNameOf(row.agentId)} · {row.project.name} · {relativeTime(sessionTimeOf(row))}
                              </span>
                            </span>
                            <AppIcon name="chevron-right" size={12} className="shrink-0 text-ink-300" />
                          </ClickableRow>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
