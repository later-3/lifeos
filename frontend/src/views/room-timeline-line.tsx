/**
 * 房间时间线行（Task 0001 · P3-a，拍板 D4）。
 *
 * 只渲染房间消息里"root session 流里没有"的那部分：完成/失败系统行、不 @ 的发言、
 * @ 路由行。样式 = 拍板的"时间线系统行"：灰底一行（bg-hover），不是气泡——它表达**发生过什么**，
 * 不表达"谁在跟谁对话"。
 *
 * 数据边界：`line.body` 的 done/error 行是写入侧生成的人读文案（`[coder 完成了 …]`），
 * 原样显示；chat/mention/agent 行拼作者前缀。作者名由 App 从 agents 清单解析
 * （查不到显 id，不猜）；isSelf 的发言前缀"你"。行内不显时间：完成行正文自含语义，
 * 且 App 的 timeAgo 是私有函数，为它再抽一份公共实现不属于本任务范围。
 */
import type { RoomLine } from "../api/room-timeline-merge";

export function RoomTimelineLine({ line, authorLabel, targetLabel }: {
  line: RoomLine;
  /** 作者显示名（chat/mention/agent 行用；done/error 行正文自含名字）。 */
  authorLabel: string;
  /** @ 路由行的落点成员名（mention 行用）。 */
  targetLabel?: string;
}) {
  const systemLine = line.kind === "done" || line.kind === "error";
  const prefix = systemLine
    ? ""
    : line.kind === "mention"
      ? `${authorLabel} @${targetLabel ?? line.mention?.agentId ?? ""}：`
      : `${authorLabel}：`;
  return (
    <div data-testid="room-timeline-line" data-line-kind={line.kind}
      className="my-1 flex items-start gap-2 rounded-control bg-hover px-2 py-1 text-meta text-ink-700">
      <span className="min-w-0 flex-1 break-words">
        {prefix}
        {line.body}
      </span>
    </div>
  );
}
