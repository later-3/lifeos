/**
 * 房间成员条（Task 0002 · P3）——房间视图头部的成员清单。
 *
 * 用户原话：「里面有哪些 Agent，我们是没有办法很好地去查看的」。
 *
 * ## 语义参考（A 级，源码可核）
 *
 * - 成员清单 = 房间参与者：当前用户（恒在，建房写 `readProfile().id`）+ `RoomRow.members`
 *   （host + participants，`room-rows.ts` 的唯一形状）；
 * - "工作中"状态取 ds-bot "Still at work"（`ds-bot@5af851b` `src/host/groups.js:3093`）：
 *   成员**任何**会话在跑就算在工作（不区分是哪条）——数据源是 `runningAgentsOf(runFacts)`
 *   的派生集，本组件不自算聚合（frontend 2.14：状态语义只有一套）；
 * - host 徽标用文字（"host"）不用颜色区分角色（角色不是状态，不占色相信号）。
 *
 * ## 视觉
 *
 * 数值全走 token（frontend 2.8）；状态点复用列表行运行点的形状族（≥6×6 几何，testing 2.15）；
 * 深浅色都成立（点用 success，头像用 id 派生色）。成员条不是浮层：不加阴影/层级，一条底色行。
 */
import { AgentAvatar, type AgentAvatarSpec } from "./agent-avatar";
import { UserAvatar, type UserProfile } from "./user-avatar";

export type RoomMemberEntry = { agentId: string; role: "host" | "participant" };

export function RoomMembersBar({ members, agents, profile, runningAgents }: {
  /** 房间成员（RoomRow.members 的原样投影）。 */
  members: ReadonlyArray<RoomMemberEntry>;
  /** Agent 显示名/头像解析（App 的 agents 清单；查不到显 id，不猜）。 */
  agents: ReadonlyArray<{ id: string; name: string; avatar?: AgentAvatarSpec }>;
  /** 当前用户（"你"）。profile 未就绪时该段缺席（frontend 2.32：不写结论）。 */
  profile?: UserProfile;
  /** 正在工作的成员 agentId 集（`runningAgentsOf` 的派生结果）。 */
  runningAgents: ReadonlyArray<string>;
}) {
  const running = new Set(runningAgents);
  return (
    <div data-testid="room-members-bar" role="list" aria-label={`房间成员 ${members.length + 1} 个`}
      className="flex shrink-0 items-center gap-3 overflow-x-auto border-b border-line px-4 py-1.5 text-meta text-ink-700">
      {profile !== undefined && (
        <span role="listitem" className="flex shrink-0 items-center gap-1.5" title={`${profile.name}（你）`}>
          <UserAvatar profile={profile} size={20} />
          <span>你</span>
        </span>
      )}
      {members.map((member) => {
        const summary = agents.find((entry) => entry.id === member.agentId);
        const label = summary?.name ?? member.agentId;
        const isRunning = running.has(member.agentId);
        return (
          <span key={member.agentId} role="listitem" className="flex shrink-0 items-center gap-1.5"
            title={`${label}${member.role === "host" ? " · 房间 host" : ""}${isRunning ? " · 正在工作" : ""}`}>
            <AgentAvatar id={member.agentId} name={label} {...(summary?.avatar !== undefined ? { avatar: summary.avatar } : {})} size={20} />
            <span>{label}</span>
            {member.role === "host" && (
              <span className="rounded-full bg-hover px-1.5 py-px text-micro text-ink-500">host</span>
            )}
            {isRunning && (
              <span data-testid={`room-member-running-${member.agentId}`} role="status" aria-label={`${label} 正在工作`}
                className="inline-block size-1.5 rounded-full bg-success" />
            )}
          </span>
        );
      })}
      <span className="ml-auto shrink-0 text-micro text-ink-500">{members.length + 1} 个成员</span>
    </div>
  );
}
