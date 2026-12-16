/**
 * 房间下的会话列表抽屉（R3-P3 · 0032）：公屏 + 我能看到的私聊，点击打开会话。
 *
 * ## 它回答什么
 *
 * 房间主时间线之外还有哪些会话在跑：公屏（每 agent 一条，`kind=public`）与私聊
 * （`kind=private`，标题「私聊 · <属主名>」）。可见性由后端裁（房主全部 / 成员只有自己的，
 * `src/rooms/session-list.ts`），前端只渲染拿到的——**不猜、不置灰、不占位**。
 *
 * ## 形态
 *
 * 与成员抽屉同款 `Modal`（次要入口，不抢主时间线）；打开时拉一次
 * `GET /api/rooms/:id/sessions`（0051 契约），失败行内报错 + 重试。
 * 行点击 → `onOpen(agentId, sessionId)`（宿主复用现有会话视图，不造第二个会话页）。
 */
import { useCallback, useEffect, useState } from "react";
import type { RoomSessionItem } from "../api/rooms";
import { failureTextOf, type LoadFailure } from "../api/fetch-timeout";
import { relativeTime } from "../api/relative-time";
import { ClickableRow, MicroButton } from "../design/ui";
import { Modal } from "../design/overlay";
import { AppIcon } from "../design/icons";

export type RoomSessionsDrawerProps = {
  roomId: string;
  /**
   * 数据加载由宿主注入（0033）：主人传 owner 调用面（LoadResult 适配成抛错）、
   * 访客传 guest 调用面（guest-rooms，cookie 同端点）。组件只管渲染，不知道调用面身份。
   * 失败：抛 Error（message 进行内错误条，带重试）。
   */
  load: (roomId: string) => Promise<RoomSessionItem[]>;
  /** 属主名的解析（宿主下发：owner:local → 房主名；user:<id> → 成员名）。 */
  ownerNameOf: (ownerPrincipal: string | undefined) => string;
  /** 打开一条会话（宿主闭包：复用现有会话视图）。 */
  onOpen: (agentId: string, sessionId: string) => void;
  onClose: () => void;
};

export function RoomSessionsDrawer({ roomId, load, ownerNameOf, onOpen, onClose }: RoomSessionsDrawerProps) {
  const [items, setItems] = useState<RoomSessionItem[]>();
  const [failure, setFailure] = useState<LoadFailure>();
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setFailure(undefined);
    load(roomId)
      .then((value) => { if (!cancelled) { setItems(value); setFailure(undefined); } })
      .catch((cause) => { if (!cancelled) setFailure({ kind: "http", status: 0, label: "room-sessions", ms: 0, message: cause instanceof Error ? cause.message : String(cause) }); });
    return () => { cancelled = true; };
  }, [roomId, load, retry]);

  /** 公屏在上、私聊在下（与任务书 §2 的顺序一致）；组内按最近活动倒序。 */
  const sortDesc = useCallback((list: RoomSessionItem[]) =>
    [...list].sort((a, b) => (b.lastActivityAt ?? "").localeCompare(a.lastActivityAt ?? "")), []);
  const publicItems = sortDesc((items ?? []).filter((item) => item.kind === "public"));
  const privateItems = sortDesc((items ?? []).filter((item) => item.kind === "private"));

  const row = (item: RoomSessionItem) => (
    <li key={item.sessionId}>
      {/* 行点击走 design primitive（ClickableRow，design-discipline）：不自绘 button。 */}
      <ClickableRow shape="row" data-testid={`room-session-${item.sessionId}`}
        onClick={() => onOpen(item.agentId, item.sessionId)}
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
    <Modal title="房间会话" onClose={onClose} width={420}>
      <div data-testid="room-sessions-drawer" className="flex flex-col gap-2">
        {failure !== undefined && (
          <div role="alert" className="flex items-start gap-2 rounded-panel bg-danger-soft px-2 py-1.5 text-micro text-danger">
            <span className="min-w-0 flex-1">{failureTextOf(failure)}</span>
            <MicroButton onClick={() => setRetry((value) => value + 1)}>重试</MicroButton>
          </div>
        )}
        {items === undefined && failure === undefined && (
          <p className="text-micro text-nav-muted" role="status">正在读取会话列表…</p>
        )}
        {items !== undefined && items.length === 0 && (
          <p className="text-micro text-nav-muted">还没有会话。在公屏 @ 一个 Agent 开始，或从成员条点头像开私聊。</p>
        )}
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
      </div>
    </Modal>
  );
}
