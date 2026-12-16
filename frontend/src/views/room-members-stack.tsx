/**
 * 房间顶栏成员条（0027 抽出；主人 room-view 与访客 guest-room 共用，同一件事一处渲染）。
 *
 * - **展示件**：头像/名字由宿主下发（`avatarOf` → UserAvatar/AgentAvatar、`nameOfMember`
 *   → 后端 `displayName`），本组件不自算不自画；头像尺寸随宿主的 `avatarOf` 闭包
 *   （主人 20 / 访客 22，各侧时间线同尺寸），组件不自己定；
 * - 整条是真 button（键盘 Enter/Space 免费；可访问名由 aria-label 提供，文案被
 *   `guest-shell.mjs` R4 断言依赖，改文案必须同步改测试）；
 * - `testId` 参数化（主人 `room-members` / 访客 `guest-room-members`）；成员项
 *   `room-member-${principalId}` 固定（主人 ui-room-members.mjs 依赖它断言头像出现/消失）；
 * - 点击行为在 `onOpen`（宿主闭包）：主人 = 开抽屉 + `refreshMembers`（0022 行为），
 *   访客 = 只开只读抽屉——本组件不碰业务；
 * - **静态 import**：只被 room-view / guest-room 两个 lazy chunk 引用，不进首屏。
 */
import type { RoomMember } from "../api/rooms";
import type { ReactNode } from "react";

export type RoomMembersStackProps = {
  members: readonly RoomMember[];
  /** 名字的唯一入口（宿主的 `nameOfMember`：后端 displayName 优先）。 */
  nameOfMember: (member: RoomMember) => string;
  /** 头像的唯一实现（宿主的 `avatarOf`：用户=UserAvatar、Agent=AgentAvatar）。 */
  avatarOf: (type: "user" | "agent", principalId: string, name: string) => ReactNode;
  /** 整条的点击行为（宿主闭包：主人开抽屉+刷新、访客只开抽屉）。 */
  onOpen: () => void;
  /** 外层按钮 testid（两宿主不同名：room-members / guest-room-members）。 */
  testId: string;
  /**
   * 点 Agent 头像直接开私聊（R3-P3 · 0032）：只对 Agent 行给（用户间私聊是 R5）。
   * 不传 = 不给入口（访客侧宿主暂不传，R5 再接）。stopPropagation：不冒泡到整条的开抽屉行为。
   */
  onDmAgent?: (agentId: string) => void;
};

export function RoomMembersStack({ members, nameOfMember, avatarOf, onOpen, testId, onDmAgent }: RoomMembersStackProps) {
  return (
    <button type="button" data-testid={testId}
      onClick={onOpen}
      aria-label={`房间成员（${members.length} 位），点开查看`}
      className="ml-auto flex min-w-0 cursor-pointer items-center gap-3 overflow-x-auto bg-transparent text-left">
      {members.map((member) => {
        const name = nameOfMember(member);
        return (
          <span key={`${member.principalType}:${member.principalId}`} data-testid={`room-member-${member.principalId}`}
            className={`flex shrink-0 items-center gap-1.5${member.principalType === "agent" && onDmAgent !== undefined ? " cursor-pointer" : ""}`}
            title={member.principalType === "agent" && onDmAgent !== undefined ? `私聊 ${name}` : name}
            onClick={member.principalType === "agent" && onDmAgent !== undefined
              ? (event) => { event.stopPropagation(); onDmAgent(member.principalId); }
              : undefined}>
            {avatarOf(member.principalType, member.principalId, name)}
            <span className="max-w-28 truncate text-micro text-ink-700">{name}</span>
            <span className="rounded-inner bg-wash-chip px-1 py-0.5 text-micro text-ink-500">
              {member.principalType === "agent" ? "Agent" : member.role === "owner" ? "房主" : "成员"}
            </span>
          </span>
        );
      })}
    </button>
  );
}
