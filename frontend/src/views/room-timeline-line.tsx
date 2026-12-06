/**
 * 房间时间线行（Task 0001 · P3-a；Task 0002 · P3 增强：发言者标注）。
 *
 * 三类行、三种形状（D7；不新增色相，frontend 2.30）：
 *
 * | 行 | 形状 | 为什么 |
 * |---|---|---|
 * | 用户发言（chat/mention） | 头像（user）+ 名字标注 + 正文，**无底色** | 它是"谁说了什么"，不是系统事实 |
 * | Agent 发言（agent） | AgentAvatar + 名字标注 + 正文，**无底色** | 用户原话"与 C 型差距大的主因"：Agent 发言不再是匿名灰行（对齐 ds-bot `speakerOf(line): body`，`ds-bot@5af851b` shared/mentions.js:11） |
 * | 系统事实（done/error） | 灰底单行（bg-hover），方括号原文，**无头像** | 它表达"发生过什么"，不是"谁在跟谁对话"（0001 拍板 D4 不变） |
 *
 * 数据边界：`line.body` 的 done/error 行是写入侧生成的人读文案（`[coder 完成了 …]`），
 * 原样显示；发言行正文原样显示，作者名/头像/是否本人由 App 解析后传入（组件不查清单、
 * 不做值比较猜身份——frontend 2.1）；authorId 查不到时 App 显 id，头像回落首字母色块。
 * 行内不显时间：完成行正文自含语义，且 App 的 timeAgo 是私有函数，为它再抽一份
 * 公共实现不属于本任务范围。
 */
import { AgentAvatar, type AgentAvatarSpec } from "./agent-avatar";
import { UserAvatar, type UserProfile } from "./user-avatar";
import type { RoomLine } from "../api/room-timeline-merge";

export function RoomTimelineLine({ line, authorLabel, targetLabel, authorAvatar, isSelf, selfProfile }: {
  line: RoomLine;
  /** 作者显示名（chat/mention/agent 行用；done/error 行正文自含名字）。 */
  authorLabel: string;
  /** @ 路由行的落点成员名（mention 行用）。 */
  targetLabel?: string;
  /** Agent 发言行的头像（作者 = Agent 时传；查不到 → 首字母色块，不猜）。 */
  authorAvatar?: AgentAvatarSpec;
  /** 作者是不是当前用户（App 按 profile.id 判定，组件不做值比较）。 */
  isSelf?: boolean;
  /** 当前用户档案（isSelf 时的头像；未就绪 → 只有文字标注，不写结论）。 */
  selfProfile?: UserProfile;
}) {
  if (line.kind === "done" || line.kind === "error") {
    return (
      <div data-testid="room-timeline-line" data-line-kind={line.kind}
        className="my-1 flex items-start gap-2 rounded-control bg-hover px-2 py-1 text-meta text-ink-700">
        <span className="min-w-0 flex-1 break-words">{line.body}</span>
      </div>
    );
  }
  const avatar = line.kind === "agent"
    ? <AgentAvatar id={line.authorId} name={authorLabel} {...(authorAvatar !== undefined ? { avatar: authorAvatar } : {})} size={20} />
    : isSelf === true && selfProfile !== undefined
      ? <UserAvatar profile={selfProfile} size={20} />
      : null;
  const label = line.kind === "mention"
    ? `${authorLabel} @${targetLabel ?? line.mention?.agentId ?? ""}`
    : authorLabel;
  return (
    <div data-testid="room-timeline-line" data-line-kind={line.kind}
      className="my-1 flex items-start gap-2 px-2 py-1">
      {avatar !== null && <span className="mt-0.5 shrink-0">{avatar}</span>}
      <span className="min-w-0 flex-1">
        <span className="block text-micro text-ink-500">{label}</span>
        <span className="block break-words text-meta text-ink-700">{line.body}</span>
      </span>
    </div>
  );
}
