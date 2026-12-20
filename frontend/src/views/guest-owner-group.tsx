/**
 * 左栏「访客」组（0039 · T4b/c 重构）：按**邀请码**分组、用户维度展示（取代 #152 的按 Agent 过滤）。
 *
 * ## 数据（三路并行，全部全局）
 *
 * - `guestOwner.sessions()`：**不带 ?agent=**（0039 起组是全局的，不再随当前 Agent 裁）；
 * - `guestApi.listUsers()` / `listInvites()`：全量表；归属判据 = `user.inviteId === invite.id`（唯一判据）。
 * users/invites 失败不设错误条：归属退化成"只按会话"，主功能不受损（既有纪律保留）。
 *
 * ## 分组
 *
 * - 每个邀请码一组（含 **room-only 码**——`allowed=[]` 不影响归属，那是旧判据的坑）；组名
 *   `name ?? note ?? 「未命名组」`（**不显示 12 位码**）；已撤销的码组保留显示 + muted「已撤销」小标
 *   （用户还在，组消失会让人找不到人——architect 0039 拍板）；
 * - 码已删的用户（孤儿）落「未命名组」兜底组（只读，不丢人）；
 * - status 过滤保留：列 active + pending，disabled 去设置·访客看全量（2026-12-15 拍板）；
 * - 待批准去 agent 化：全局 pending replies（#152 的按 Agent 裁断言随 0039 作废）。
 *
 * ## 组头 hover 操作（"相当于 Agent 的设置一样"——用户原话）
 *
 * - 设置 → `onOpenInviteEdit(invite.id)`（App 打开设置→对外→邀请码并展开该码的编辑表单）；
 * - 删除 → **复用 revoke**（POST /invites/:id/revoke）：文案照实「撤销后停止新注册；已登录的人当前会话仍可用」
 *   （#145 未做，不承诺"不能再登录"）；确认后组保留、标「已撤销」。
 * 组面板仍只读（0039 拍板「编辑归设置，左栏只指路」）；0041（B4）起新增：用户行 hover「去设置」→
 * 设置·访客展开**该用户自己的**授权/角色/房间配置（权限在人不在码，改码不影响已注册用户）——
 * 左栏依旧不做任何编辑，配置表单只在设置页。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { guestApi, guestErrorText, guestOwner, sessionTitleText, type GuestInvite, type GuestOwnerSessionRow, type GuestOwnerUser, type GuestReply, type GuestUser, type GuestUserStatus } from "../api/guest";
import { guestNameOf } from "../api/guest-names";
import { relativeTime } from "../api/relative-time";
import { AppIcon } from "../design/icons";
import { Button, ClickableRow, IconButton, Label, Skeleton, controlClass } from "../design/ui";
import { ConfirmDialog } from "../design/overlay";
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
  inviteId: string;
  rows: GuestOwnerSessionRow[];
  latest: string | undefined;
  /** grants 授权面（0076 下发，0001 · A2/A3）：agents 层的**白名单事实源**——只从它推出集合再渲染。 */
  scopes: Array<{ agentId: string }>;
};

type InviteGroup = {
  /** invite.id；孤儿组（码已删）= ""。 */
  id: string;
  /** 组名：`name ?? note ?? 「未命名组」`（孤儿组恒「未命名组」）。 */
  name: string;
  /** 显示行的小标（仅已撤销码）。 */
  revoked: boolean;
  users: UserGroup[];
};

export function GuestOwnerGroup({ onOpen, onOpenInviteEdit, onOpenUserConfig }: {
  /** 打开现有普通 session 视图（App 的 openSession；行的 agentId 已随行带来，跨 Agent 可开）。 */
  onOpen: (agentId: string, sessionId: string) => void;
  /** 组头「设置」：打开设置→对外→邀请码并展开该码的编辑表单（App 侧接线）。 */
  onOpenInviteEdit?: (inviteId: string) => void;
  /**
   * 用户行「去设置」（0041 · B4 · D2）：左栏**只指路不做编辑**（维护 0039「编辑归设置」拍板）——
   * 打开设置·访客并展开该用户的配置表单。
   */
  onOpenUserConfig?: (userId: string) => void;
}) {
  const toast = useToast();
  const [rows, setRows] = useState<GuestOwnerSessionRow[]>();
  const [registeredUsers, setRegisteredUsers] = useState<GuestOwnerUser[]>();
  const [invites, setInvites] = useState<GuestInvite[]>();
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(true);
  const [openUsers, setOpenUsers] = useState<Record<string, boolean>>({});
  /**
   * agents 层的展开状态（0001 · 用户树）：key = `${userId}/${agentId}`。
   * 与 openUsers 同一语言（本地 useState，不持久化）。
   */
  const [openAgentKeys, setOpenAgentKeys] = useState<Record<string, boolean>>({});
  /** 组头「删除」的确认框（revoke 邀请码；不删用户）。 */
  const [confirmRevoke, setConfirmRevoke] = useState<GuestInvite | undefined>();
  const [revoking, setRevoking] = useState(false);

  /* ── 待批准（M3）── */
  const [replies, setReplies] = useState<GuestReply[]>();
  const [replyError, setReplyError] = useState<string>();
  const [expandedReply, setExpandedReply] = useState<string>();
  /** 每一行的草稿：预填原稿，改过就发改后的文字（"批准原文"忽略它）。 */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyReply, setBusyReply] = useState<string>();

  /** 拉数据（silent = 后台重拉：不闪骨架、失败不清内容——既有纪律）。三路并行，全部全局。 */
  const load = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true;
    if (!silent) setError(undefined);
    const [sessions, users, inviteList] = await Promise.allSettled([
      guestOwner.sessions(),
      guestApi.listUsers(),
      guestApi.listInvites(),
    ]);
    if (sessions.status === "rejected") {
      if (!silent) { setRows([]); setError(guestErrorText(sessions.reason)); }
      return;
    }
    setRows(sessions.value);
    if (silent) setError(undefined);
    if (users.status === "fulfilled") setRegisteredUsers(users.value);
    if (inviteList.status === "fulfilled") setInvites(inviteList.value);
  }, []);

  const loadReplies = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true;
    if (!silent) setReplyError(undefined);
    try {
      const items = await guestOwner.replies({ state: "pending" });
      setReplies([...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
      if (silent) setReplyError(undefined);
    } catch (cause) {
      if (silent) return;
      setReplies([]);
      setReplyError(guestErrorText(cause));
    }
  }, []);

  useEffect(() => { void load(); void loadReplies(); }, [load, loadReplies]);

  // 组展开时每 10 秒静默重拉一次；收起就停（不空转）——访客侧无广播，靠轮询兜（既有语义保留）。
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
   * 访客在另一台设备上新建会话/发消息时后端不广播 → focus / 可见时静默重拉；
   * 页面不可见时不拉（不空转）。组是全局的（0039），不再随 Agent 切换重挂。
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

  /**
   * 用户 join（rows + 注册表）：用户名以注册表为权威，会话按用户聚合、组内按最近活跃倒序。
   * **归属判据只认 `user.inviteId`**（0039 起唯一判据；allowedIds 按 agent 的旧判据已删）。
   */
  const allUsers = useMemo<UserGroup[]>(() => {
    const byUser = new Map<string, UserGroup>();
    for (const row of rows ?? []) {
      const current = byUser.get(row.guest.userId) ?? { userId: row.guest.userId, username: guestNameOfRow(row), inviteId: "", rows: [], latest: undefined, scopes: [] as Array<{ agentId: string }> };
      current.rows.push(row);
      const at = sessionTimeOf(row);
      if (at !== undefined && (current.latest === undefined || at > current.latest)) current.latest = at;
      if (current.inviteId === "" && row.guest.inviteId !== undefined && row.guest.inviteId !== "") current.inviteId = row.guest.inviteId;
      byUser.set(row.guest.userId, current);
    }
    for (const user of registeredUsers ?? []) {
      const current = byUser.get(user.id);
      if (current !== undefined) {
        current.username = user.username;
        current.status = user.status;
        if (current.inviteId === "") current.inviteId = user.inviteId;
        // grants 授权面（0076 下发）以注册表为权威：每次合并都覆盖（agents 层的白名单事实源，A2/A3）。
        current.scopes = (user.scopes ?? []).map((scope) => ({ agentId: scope.agentId }));
        continue;
      }
      byUser.set(user.id, { userId: user.id, username: user.username, status: user.status, inviteId: user.inviteId, rows: [], latest: undefined, scopes: (user.scopes ?? []).map((scope) => ({ agentId: scope.agentId })) });
    }
    // status 过滤（2026-12-15 拍板）：列 active + pending，disabled 去设置里看全量；幽灵用户保守显示。
    const list = [...byUser.values()].filter((user) => user.status !== "disabled");
    for (const user of list) {
      user.rows.sort((a, b) => (sessionTimeOf(b) ?? "").localeCompare(sessionTimeOf(a) ?? ""));
    }
    list.sort((a, b) => (b.latest ?? "").localeCompare(a.latest ?? ""));
    return list;
  }, [rows, registeredUsers]);

  /**
   * 按邀请码分组（0039）：判据 `user.inviteId === invite.id`。孤儿组（码已删）恒排最后；
   * 已撤销码的组排在未撤销之后（同组内用户次序不变）。
   */
  const inviteGroups = useMemo<InviteGroup[]>(() => {
    const groups = new Map<string, InviteGroup>();
    for (const invite of invites ?? []) {
      groups.set(invite.id, {
        id: invite.id,
        name: invite.name ?? invite.note ?? "未命名组",
        revoked: invite.revokedAt !== undefined,
        users: [],
      });
    }
    const orphan = { id: "", name: "未命名组", revoked: false, users: [] as UserGroup[] };
    for (const user of allUsers) {
      const group = groups.get(user.inviteId);
      if (group !== undefined) group.users.push(user);
      else orphan.users.push(user);
    }
    const list = [...groups.values()];
    if (orphan.users.length > 0) list.push(orphan);
    list.sort((a, b) => Number(a.revoked) - Number(b.revoked));   // 未撤销在前（稳定排序保组序）
    return list;
  }, [invites, allUsers]);

  /**
   * 待批准（0039 全局化）：**不再按会话集合裁**——旧判据是"只计当前 Agent 会话上的"（#152），
   * 组全局化后没有"当前 Agent"可言；会话已删的 pending 回复也照实显示（文本还在，主人能批/拒）。
   */
  const globalReplies = useMemo(() => replies ?? [], [replies]);

  /** 头部计数 = 过滤后的访客总人数（组内容按用户列，计数与内容一致）。 */
  const total = allUsers.length;

  /** 撤销邀请码（组头「删除」）：复用既有 revoke；不删用户——组保留、标「已撤销」。 */
  const revoke = useCallback(async (invite: GuestInvite) => {
    setRevoking(true);
    try {
      await guestApi.revokeInvite(invite.id);
      toast("已撤销：停止新注册；已登录的人当前会话仍可用", "success");
      setConfirmRevoke(undefined);
      void load({ silent: true });
    } catch (cause) {
      toast(guestErrorText(cause), "error");
    } finally {
      setRevoking(false);
    }
  }, [load, toast]);

  /*
   * G10（收口 T2）：没用过这个功能的人不该看到空的「访客」组——判据随 0039 全局化：
   * 全局用户数 0 且无待批准 → 整组不渲染；加载中仍给骨架，出错仍给错误条。
   */
  if (
    allUsers.length === 0 && rows !== undefined && error === undefined
    && replies !== undefined && globalReplies.length === 0 && replyError === undefined
  ) return null;

  /** 用户行 + 展开树（0001 · 人 → 共享 agents → 会话，只读；分组不改变用户行的内容语义）。 */
  const userRow = (user: UserGroup) => {
    const expanded = openUsers[user.userId] === true;
    const hasSessions = user.rows.length > 0;
    /*
     * agents 层 = **grants 白名单**（0001 · A2/A3）：只从 scopes 推出集合再渲染——
     * 不是「渲染全部再过滤」：后者一旦漏过滤就是越权显示。会话行再按「访客 × agent」二次过滤。
     * 数据只走一次（/api/guest/users 的 scopes + 已拉的全局会话索引），零子请求。
     */
    const agentIds = [...new Set(user.scopes.map((scope) => scope.agentId))];
    const canExpand = hasSessions || agentIds.length > 0;
    return (
      <div key={user.userId} data-testid="guest-owner-user" data-user-id={user.userId} className="group/owneruser relative">
        <ClickableRow shape="row"
          aria-expanded={canExpand ? expanded : undefined}
          onClick={canExpand ? () => setOpenUsers((current) => ({ ...current, [user.userId]: !expanded })) : undefined}
          className="h-11 px-1 sm:h-9">
          <span className="flex w-7 shrink-0 justify-center">
            {canExpand ? <AppIcon name={expanded ? "chevron-down" : "chevron-right"} size={14} /> : null}
          </span>
          <span className="min-w-0 flex-1 truncate text-body text-ink-900">{user.username}</span>
          <span className="flex shrink-0 items-center gap-1.5 text-micro text-nav-muted">
            {user.status === "pending"
              ? <span className="text-ink-700">待批准</span>
              : hasSessions ? `${user.rows.length} 条` : "还没开始"}
          </span>
        </ClickableRow>
        {/* 「去设置」（0041 · B4 · D2）：hover 显现的兄弟按钮，不在 ClickableRow 内（code.md 2.25：
            可点击容器内部不得再放可点击元素）；与组头 hover 动作同一语言（opacity + pointer-events）。 */}
        {onOpenUserConfig !== undefined && (
          <span className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center opacity-0 transition-opacity group-hover/owneruser:opacity-100 focus-within:opacity-100">
            <IconButton label={`去设置「${user.username}」的授权`} size="sm" data-testid={`guest-owner-user-config-${user.userId}`}
              onClick={() => onOpenUserConfig(user.userId)}>
              <AppIcon name="settings" size={14} />
            </IconButton>
          </span>
        )}

        {expanded && canExpand && (
          <div className="flex flex-col gap-0.5 pl-6">
            {/* agents 层（0001）：白名单（grants）→ 每个共享 agent 下挂他与它的会话（按天分组，复用现有渲染）。 */}
            {agentIds.length === 0 && (
              <p className="px-1 py-1 text-micro text-nav-muted" data-testid="guest-owner-no-agents">
                没有共享给他的 agent；他也就看不到任何会话。
              </p>
            )}
            {agentIds.map((agentId) => {
              const agentRows = user.rows.filter((row) => row.agentId === agentId);
              const agentKey = `${user.userId}/${agentId}`;
              const agentOpen = openAgentKeys[agentKey] === true;
              const agentName = guestNameOf(agentId);
              return (
                <div key={agentId} data-testid="guest-owner-agent" data-agent-id={agentId}>
                  <ClickableRow shape="row"
                    aria-expanded={agentOpen}
                    onClick={() => setOpenAgentKeys((current) => ({ ...current, [agentKey]: !agentOpen }))}
                    className="min-h-11 px-1 sm:min-h-9">
                    <span className="flex w-7 shrink-0 justify-center">
                      <AppIcon name={agentOpen ? "chevron-down" : "chevron-right"} size={14} />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-body text-ink-900">{agentName}</span>
                    <span className="shrink-0 text-micro text-nav-muted">{agentRows.length > 0 ? `${agentRows.length} 条` : ""}</span>
                  </ClickableRow>
                  {agentOpen && agentRows.length > 0 && (
                    <div className="flex flex-col gap-0.5 pl-6">
                      {agentRows.map((row, index) => {
                        const key = dayKeyOf(sessionTimeOf(row));
                        const previous = index === 0 ? undefined : dayKeyOf(sessionTimeOf(agentRows[index - 1]));
                        return (
                          <div key={row.sessionId}>
                            {key !== previous && <div className="px-1 pt-1"><Label>{dayLabelOf(key)}</Label></div>}
                            {/* 只读（0001）：点开看他与该 agent 的会话（右栏现有视图）；不新增人↔人通道（人↔人随联邦，见共享 todo 191）。 */}
                            <ClickableRow shape="row" data-testid="guest-owner-session" onClick={() => onOpen(row.agentId, row.sessionId)}
                              className="min-h-11 px-1 py-1 sm:min-h-8">
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-body text-ink-900">{sessionTitleText(row.title, "还没有消息")}</span>
                                <span className="block truncate text-micro text-nav-muted">
                                  {row.project.name} · {relativeTime(sessionTimeOf(row))}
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
  };

  /** 一个邀请码组：组头（名称 + 已撤销小标 + 人数 + hover 设置/删除）+ 用户列表 + 指路。 */
  const inviteGroupBlock = (group: InviteGroup) => (
    <div key={group.id || "(orphan)"} data-testid={`guest-invite-group-${group.id || "orphan"}`} className="mt-1 rounded-control ring-1 ring-line p-1">
      <div className="group flex items-center gap-2 px-1 py-0.5" data-testid={`guest-invite-group-header-${group.id || "orphan"}`}>
        <span className="min-w-0 flex-1 truncate text-meta font-medium text-ink-900">
          {group.name}
          {group.revoked && <span className="ml-1.5 rounded-inner bg-hover px-1 py-0.5 text-micro text-nav-muted" data-testid="guest-invite-group-revoked">已撤销</span>}
        </span>
        <span className="shrink-0 tabular-nums text-micro text-nav-muted">{group.users.length}</span>
        {/* hover 操作（与 Agent 行 actions 同语言）：设置 = 打开设置·邀请码并展开编辑；删除 = revoke 邀请码（不删用户）。 */}
        <span className="flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          {onOpenInviteEdit !== undefined && !group.revoked && group.id !== "" && (
            <IconButton label={`设置「${group.name}」`} size="sm" data-testid={`guest-invite-group-edit-${group.id}`}
              onClick={() => onOpenInviteEdit(group.id)}>
              <AppIcon name="settings" size={14} />
            </IconButton>
          )}
          {!group.revoked && group.id !== "" && (
            <IconButton label={`撤销「${group.name}」`} size="sm" data-testid={`guest-invite-group-revoke-${group.id}`}
              onClick={() => setConfirmRevoke(invites?.find((invite) => invite.id === group.id))}>
              <AppIcon name="trash" size={14} />
            </IconButton>
          )}
        </span>
      </div>
      <div className="flex flex-col gap-0.5">
        {group.users.map(userRow)}
      </div>
      {/* 组面板只读：授权与范围的编辑在设置·邀请码（C8 双源统一留给 T7），这里指路。 */}
      <p className="px-1 pb-0.5 pt-1 text-micro text-nav-muted">
        授权与范围在 设置 → 对外 → 邀请码 里改
      </p>
    </div>
  );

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
          {replyError !== undefined && (
            <div data-testid="guest-reply-error" role="alert"
              className="mx-1 my-1 flex items-start gap-2 rounded-panel bg-danger-soft px-2 py-1.5 text-micro text-danger">
              <AppIcon name="info" size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">{replyError}</span>
              <Button size="sm" onClick={() => { void loadReplies(); }}>重试</Button>
            </div>
          )}
          {replies !== undefined && globalReplies.length > 0 && (
            <div data-testid="guest-pending-replies" className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2 px-1 pt-1">
                <Label>待批准</Label>
                <span className="text-micro tabular-nums text-nav-muted" data-testid="guest-pending-count">{globalReplies.length}</span>
              </div>
              {globalReplies.map((reply) => {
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
          {inviteGroups.map(inviteGroupBlock)}
        </div>
      )}
      {confirmRevoke !== undefined && (
        <ConfirmDialog danger confirmLabel={revoking ? "撤销中…" : "撤销邀请码"}
          title={`撤销「${confirmRevoke.name ?? confirmRevoke.note ?? "未命名组"}」？`}
          message={<>撤销后停止新注册；已登录的人当前会话仍可用。组会保留（标「已撤销」），用户不会被删除。</>}
          onConfirm={() => { void revoke(confirmRevoke); }}
          onCancel={() => { if (!revoking) setConfirmRevoke(undefined); }} />
      )}
    </div>
  );
}
