/**
 * 房间下的会话列表抽屉（R3-P3 · 0032；0037 抽出共享渲染）：公屏 + 我能看到的私聊，点击打开会话。
 *
 * ## 它回答什么
 *
 * 房间主时间线之外还有哪些会话在跑：公屏（每 agent 一条，`kind=public`）与私聊
 * （`kind=private`）。可见性由后端裁（**3c · 0069**：公屏只房主可见，显式取代 R3-P2.1 的
 * "成员也能看公屏"；私聊 = 房主全部 / 成员自己的），前端只渲染拿到的——**不猜、不置灰、不占位**。
 *
 * ## 形态
 *
 * 与成员抽屉同款 `Modal`（次要入口，不抢主时间线）；打开时拉一次
 * `GET /api/rooms/:id/sessions`（0051 契约），失败行内报错 + 重试。
 * 行点击 → `onOpen(agentId, sessionId, title)`（宿主复用现有会话视图，不造第二个会话页）。
 * "分组 + 行"渲染在 `room-sessions-list.tsx`（与 3f 挂树同源）；空态文案由宿主下发
 * （`emptyHint` 必传，词汇归宿主——3c 后访客看不到公屏，同一句文案不能两头说）。
 */
import { useEffect, useState } from "react";
import type { RoomSessionItem } from "../api/rooms";
import { failureTextOf, type LoadFailure } from "../api/fetch-timeout";
import { MicroButton } from "../design/ui";
import { Modal } from "../design/overlay";
import { RoomSessionsList } from "./room-sessions-list";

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
  /** 空态文案（0037 起必传，词汇归宿主：主人提公屏/@，访客只提私聊）。 */
  emptyHint: string;
  /** 打开一条会话（宿主闭包：复用现有会话视图）。 */
  onOpen: (agentId: string, sessionId: string, title?: string) => void;
  onClose: () => void;
};

export function RoomSessionsDrawer({ roomId, load, ownerNameOf, emptyHint, onOpen, onClose }: RoomSessionsDrawerProps) {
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
          <p className="text-micro text-nav-muted" data-testid="room-sessions-empty">{emptyHint}</p>
        )}
        {items !== undefined && items.length > 0 && (
          <RoomSessionsList items={items} ownerNameOf={ownerNameOf} onOpen={onOpen} />
        )}
      </div>
    </Modal>
  );
}
