// 通知中心抽屉（E2）：点铃铛打开，列历史通知，每条可跳到对应的会话。
//
// ## 它回答的问题
//
// 用户 2026-11-30：「现在是通知了一会儿就消失了，没法查看历史的」。
// toast 是"此刻的反馈"，本抽屉是"之后的查证"：三小时前有个后台会话失败了、
// 有个排队消息没发出去 —— 现在能翻回来。
//
// ## 一条通知长什么样
//
// 时间（相对）+ 种类徽标 + 一句话 + （有会话就）跳转。
// 正文**不在这里读**：会话正文让 Agent 用 `lifeos_session_read` 读（用户 2026-11-29），
// 界面只负责"带你到那条会话"。
import { AppIcon } from "../design/icons";
import { LAYER_CLASS } from "../design/surface";
import { Button, EmptyState, IconButton } from "../design/ui";

import type { Notice } from "../api/notice-state";

// 类型定义在 `api/notice-state.ts`（纯函数层）。这里 re-export，调用方从组件导出更顺手。
export type { Notice };

/** 种类 → 中文标签（文案在这里唯一一处；服务端只给 kind 枚举）。 */
const KIND_LABEL: Record<string, string> = {
  peer_done: "已完成",
  peer_error: "失败",
  turn_error: "失败",
  queue_failed: "未发出",
};

/** 相对时间：与列表里的时间显示同一口径（不引第三方库）。 */
function relativeOf(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "刚刚";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

export function NoticesPanel({ items, now, onJump, onMarkAllRead, onClose }: {
  items: Notice[];
  /** 传给纯函数（不在渲染里读 Date.now()：那样同一份 props 每次渲染结果都不同）。 */
  now: number;
  onJump: (notice: Notice) => void;
  onMarkAllRead: () => void;
  onClose: () => void;
}) {
  const unread = items.filter((item) => !item.read).length;
  return (
    <div
      data-testid="notices-panel"
      role="dialog"
      aria-label="通知"
      className={`fixed right-3 top-3 ${LAYER_CLASS.popover} rounded-panel bg-surface ring-1 ring-line`}
      // 宽度与最大高度走内联 style（不写任意值 class）：与 `display-prefs-panel` 的 PANEL_WIDTH 同一手法，
      // 数值不散进 Tailwind 类名里（lint:tokens 只查 class 里的任意值）。
      style={{ width: "min(380px, calc(100vw - 24px))", boxShadow: "var(--surface-popover)" }}
    >
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <span className="text-meta font-medium text-ink-900">通知</span>
        {unread > 0 && <span className="rounded-full bg-success-soft px-1.5 text-micro text-success">{unread} 条未读</span>}
        <span className="ml-auto flex items-center gap-1">
          {unread > 0 && <Button size="sm" onClick={onMarkAllRead}>全部已读</Button>}
          <IconButton label="关闭通知" size="sm" onClick={onClose}><AppIcon name="x" size={14} /></IconButton>
        </span>
      </div>
      <div className="overflow-y-auto" style={{ maxHeight: "min(60vh, 420px)" }}>
        {items.length === 0 ? (
          <div className="px-3 py-8">
            <EmptyState icon={<AppIcon name="bell" size={20} />} title="还没有通知" hint="后台会话完成、某一轮失败、排队消息发不出去时会记在这里。" />
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {items.map((item) => (
              <li key={item.id} data-testid="notice-row" data-notice-id={item.id} data-unread={item.read ? "0" : "1"}>
                <div className="flex items-start gap-2 px-3 py-2">
                  <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${item.read ? "bg-line" : "bg-success"}`} aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="shrink-0 rounded bg-hover px-1.5 text-micro text-ink-500">
                        {KIND_LABEL[item.kind] ?? item.kind}
                      </span>
                      <span className="text-micro text-ink-500">{relativeOf(item.at, now)}</span>
                    </div>
                    <p className="mt-0.5 break-words text-body text-ink-900">{item.text}</p>
                  </div>
                  {item.sessionId !== undefined && (
                    <Button size="sm" onClick={() => onJump(item)}>查看</Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
