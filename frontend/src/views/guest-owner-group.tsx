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
import { guestErrorText, guestOwner, sessionTitleText, type GuestOwnerSessionRow } from "../api/guest";
import { guestNameOf } from "../api/guest-names";
import { relativeTime } from "../api/relative-time";
import { AppIcon } from "../design/icons";
import { Button, ClickableRow, Label, Skeleton } from "../design/ui";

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
  return row.lastActiveAt ?? row.updatedAt ?? row.createdAt;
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
  const [rows, setRows] = useState<GuestOwnerSessionRow[]>();
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(true);
  const [openUsers, setOpenUsers] = useState<Record<string, boolean>>({});

  const load = useCallback(async () => {
    setError(undefined);
    try {
      const items = await guestOwner.sessions();
      setRows(items);
    } catch (cause) {
      setRows([]);
      setError(guestErrorText(cause));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  /** 按访客用户分组；用户之间按"最近活跃"倒序，用户内部按同一键倒序。 */
  const users = useMemo<UserGroup[]>(() => {
    const byUser = new Map<string, UserGroup>();
    for (const row of rows ?? []) {
      const current = byUser.get(row.guest.userId) ?? { userId: row.guest.userId, username: row.guest.username, rows: [], latest: undefined };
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
  if (rows !== undefined && rows.length === 0 && error === undefined) return null;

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
                              <span className="block truncate text-body text-ink-900">{sessionTitleText(row.title, row.sessionId)}</span>
                              <span className="block truncate text-micro text-nav-muted">
                                {guestNameOf(row.agentId)} · {guestNameOf(row.projectId)} · {relativeTime(sessionTimeOf(row))}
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
