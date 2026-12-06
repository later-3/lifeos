/**
 * 房间系统事实行（Task 0002 返工）：完成/回执/delegate 派发/汇合这类"发生过什么"。
 *
 * 返工前是全宽灰底行（RoomTimelineLine）——与对话气泡抢视觉权重；返工后降级为
 * **居中小字条**：轻量、一眼可知"这是系统事件不是谁在说话"。
 * 发言（用户/Agent）走 MessageView 全套（气泡/卡片），不复用本组件。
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
