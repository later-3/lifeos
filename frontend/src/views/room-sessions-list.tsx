/**
 * 房间会话的"分组 + 行"纯展示段（0037 · 3f 抽出）：公屏在上、私聊在下，行点击打开会话。
 *
 * ## 为什么抽出来
 *
 * 3f 把同一份数据挂到两个面：主人侧房间行下的展开子树（rooms-panel）与「房间会话」抽屉
 * （room-view / guest-room）。行渲染只此一份（同一件事一处渲染，code/frontend 纪律）——
 * 抽屉与挂树都只喂数据与回调，谁也不复制样式。
 *
 * ## 它不管什么
 *
 * 取数、失败、重试、空态、Modal 壳都归宿主：抽屉有自己的 fetch/失败/空态文案；
 * 挂树有自己的展开开关、行内加载/失败。本组件只保证：items 非空段才渲染（空段不出现），
 * 行为与 0032 的抽屉行完全一致（ClickableRow、未读徽标、相对时间）。
 *
 * `onOpen` 第三参 `title`（0037）：随开随带——访客打开的房间私聊不在普通会话列表里，
 * 壳需要点击时的标题兜底；主人侧忽略它（openSession 从 groups 拿真标题）。
 */
import { useCallback } from "react";
import type { RoomSessionItem } from "../api/rooms";
import { relativeTime } from "../api/relative-time";
import { ClickableRow } from "../design/ui";
import { AppIcon } from "../design/icons";

export type RoomSessionsListProps = {
  items: RoomSessionItem[];
  /** 属主名的解析（宿主下发：owner:local → 房主名；user:<id> → 成员名）。 */
  ownerNameOf: (ownerPrincipal: string | undefined) => string;
  /** 打开一条会话（宿主闭包：复用现有会话视图）。 */
  onOpen: (agentId: string, sessionId: string, title?: string) => void;
  /**
   * 行 testid 前缀：抽屉沿用 0032 的 `room-session-`；挂树用 `room-tree-session-`——
   * 两个面可能同时挂着（抽屉开着又展开树），testid 不能重号。
   */
  rowTestIdPrefix?: string;
};

export function RoomSessionsList({ items, ownerNameOf, onOpen, rowTestIdPrefix = "room-session-" }: RoomSessionsListProps) {
  /** 公屏在上、私聊在下（与任务书 §2 的顺序一致）；组内按最近活动倒序。 */
  const sortDesc = useCallback((list: RoomSessionItem[]) =>
    [...list].sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "")), []);
  const publicItems = sortDesc(items.filter((item) => item.kind === "public"));
  const privateItems = sortDesc(items.filter((item) => item.kind === "private"));

  if (publicItems.length === 0 && privateItems.length === 0) return null;

  const row = (item: RoomSessionItem) => (
    <li key={item.sessionId}>
      {/* 行点击走 design primitive（ClickableRow，design-discipline）：不自绘 button。 */}
      <ClickableRow shape="row" data-testid={`${rowTestIdPrefix}${item.sessionId}`}
        onClick={() => onOpen(item.agentId, item.sessionId, item.title)}
        className="w-full px-2 py-1.5">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body text-ink-900">{item.title}</span>
          <span className="block truncate text-micro text-nav-muted">
            {item.kind === "public"
              ? `公屏 · ${item.agentId}`
              : `私聊 · ${ownerNameOf(item.ownerPrincipal)}`}
            {item.lastActivityAt !== undefined ? ` · ${relativeTime(item.lastActivityAt)}` : ""}
          </span>
        </span>
        {item.unread > 0 && (
          <span className="shrink-0 rounded-full bg-wash-chip px-1.5 py-0.5 text-micro tabular-nums text-ink-700"
            aria-label={`${item.unread} 条未读`}>
            {item.unread}
          </span>
        )}
        <AppIcon name="chevron-right" size={12} className="shrink-0 text-ink-300" />
      </ClickableRow>
    </li>
  );

  return (
    <>
      {publicItems.length > 0 && (
        <section className="flex flex-col gap-0.5" aria-label="公屏会话">
          <p className="px-2 pt-1 text-micro font-medium text-ink-500">公屏</p>
          <ul className="flex flex-col gap-0.5">{publicItems.map(row)}</ul>
        </section>
      )}
      {privateItems.length > 0 && (
        <section className="flex flex-col gap-0.5" aria-label="私聊会话">
          <p className="px-2 pt-1 text-micro font-medium text-ink-500">私聊</p>
          <ul className="flex flex-col gap-0.5">{privateItems.map(row)}</ul>
        </section>
      )}
    </>
  );
}
