/**
 * 主界面左栏的「访客」组（场景一 M2d）：`项目 → 访客 → 用户 → 会话`。
 *
 * ## 它回答什么
 *
 * 主人打开自己的主界面时，除了自己的会话，还要能回答"外面的人在我这儿聊了什么"：
 * 哪几个访客有会话、各自最近一次是什么时候、点进去能看到完整对话（含工具）。
 *
 * ## 数据从哪来 / 不是从哪来
 *
 * - **owner API**：`guestOwner.sessions()` → `GET /api/guest/sessions`（本地主人、无 guest cookie）；
 * - **不用** 访客侧的 `guestAuth`：那条路带 cookie 过滤到"我自己"，而且会触发 mock 模式探测
 *   （主人界面永远不该落到"演示数据"）。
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
import { guestErrorText, guestOwner, sessionTitleText, type GuestOwnerSessionRow, type GuestReply } from "../api/guest";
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
  rows: GuestOwnerSessionRow[];
  latest: string | undefined;
};

export function GuestOwnerGroup({ onOpen }: {
  /** 打开现有普通 session 视图（App 的 openSession）。 */
  onOpen: (agentId: string, sessionId: string) => void;
}) {
  const toast = useToast();
  const [rows, setRows] = useState<GuestOwnerSessionRow[]>();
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
   * - **不闪骨架**（`rows` 仍是上一次的值，渲染分支不变）；
   * - **失败不清内容**（上一次的数据留着，不把主人的列表换成空/错误条——那正是"以为没人来"的误判源）。
   */
  const load = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true;
    if (!silent) setError(undefined);
    try {
      const items = await guestOwner.sessions();
      setRows(items);
      if (silent) setError(undefined);
    } catch (cause) {
      if (silent) return;
      setRows([]);
      setError(guestErrorText(cause));
    }
  }, []);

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

  /** 按访客用户分组；用户之间按"最近活跃"倒序，用户内部按同一键倒序。 */
  const users = useMemo<UserGroup[]>(() => {
    const byUser = new Map<string, UserGroup>();
    for (const row of rows ?? []) {
      const current = byUser.get(row.guest.userId) ?? { userId: row.guest.userId, username: guestNameOfRow(row), rows: [], latest: undefined };
      current.rows.push(row);
      const at = sessionTimeOf(row);
      if (at !== undefined && (current.latest === undefined || at > current.latest)) current.latest = at;
      byUser.set(row.guest.userId, current);
    }
    const list = [...byUser.values()];
    for (const user of list) {
      user.rows.sort((a, b) => (sessionTimeOf(b) ?? "").localeCompare(sessionTimeOf(a) ?? ""));
    }
    list.sort((a, b) => (b.latest ?? "").localeCompare(a.latest ?? ""));
    return list;
  }, [rows]);

  const total = rows?.length ?? 0;

  /*
   * G10（收口 T2）：**没用过这个功能的人不该看到一个空的「访客」组**。
   * 只有"确认加载完 + 确实 0 条 + 没有错误"才整组不渲染；
   * 加载中仍给骨架（用户知道这里在查），出错仍给错误条（这是需要处理的事）。
   */
  if (
    rows !== undefined && rows.length === 0 && error === undefined
    && replies !== undefined && replies.length === 0 && replyError === undefined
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
          {replies !== undefined && replies.length > 0 && (
            <div data-testid="guest-pending-replies" className="flex flex-col gap-0.5">
              <div className="flex items-center gap-2 px-1 pt-1">
                <Label>待批准</Label>
                <span className="text-micro tabular-nums text-nav-muted" data-testid="guest-pending-count">{replies.length}</span>
              </div>
              {replies.map((reply) => {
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
            return (
              <div key={user.userId} data-testid="guest-owner-user" data-user-id={user.userId}>
                <ClickableRow shape="row" aria-expanded={expanded} onClick={() => setOpenUsers((current) => ({ ...current, [user.userId]: !expanded }))}
                  className="h-11 px-1 sm:h-9">
                  <span className="flex w-7 shrink-0 justify-center">
                    <AppIcon name={expanded ? "chevron-down" : "chevron-right"} size={14} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-body text-ink-900">{user.username}</span>
                  <span className="shrink-0 text-micro text-nav-muted">
                    {user.rows.length} 条 · 最近 {relativeTime(user.latest)}
                  </span>
                </ClickableRow>

                {expanded && (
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
