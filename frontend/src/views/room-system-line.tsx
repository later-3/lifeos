/**
 * 房间系统事件行（Task 0002 · 2026-12-06 用户拍板「对话即回执」后的定位）：
 * **通用渲染能力保留**，当前无生产者。
 *
 * - 历史数据（房间目录 messages.jsonl 里已有的完成/回执/delegate 行）**保留不改写**，照常渲染；
 * - 未来真正的系统事件（如房间级操作记录）可复用本组件；
 * - 回合终态完成行机制已删除（agent-host 挂点移除、room-timeline.ts 删除）——
 *   "派了什么、回了什么"由对话消息承载，不再有第二种形式。
 *
 * 视觉：居中小字条，轻量，与对话气泡明确区分。
 */
export function RoomSystemLine({ body }: { body: string }) {
  return (
    <div data-testid="room-system-line" className="my-1 flex justify-center">
      <span className="max-w-bubble truncate rounded-full bg-hover px-2.5 py-0.5 text-center text-micro text-ink-500" title={body}>
        {body}
      </span>
    </div>
  );
}
