/**
 * 房间成员面板（R2 · 0017 只读）：点房间顶部成员条展开，看谁在房里。
 *
 * - **只读**：不加/删成员（0019 管），不做角色编辑；
 * - 头像与名字由宿主（room-view）的唯一实现下发（`avatarOf` → UserAvatar/AgentAvatar、
 *   `nameOfMember` → 后端 `displayName`），面板不自算不自画——同一件事一处渲染；
 * - 关闭交互复用 `Modal`（design/overlay.tsx）：role=dialog + aria-label + Esc（栈顶处理）
 *   + 点遮罩关闭 + 焦点陷阱，面板不自己写第二套；
 * - **静态 import，不做二次 lazy**（0017 architect 拍板）：本文件随 room-view 一起住在
 *   `rooms-panel` 这个 lazy chunk 里，再套一层 lazy 只多一次网络往返，首屏一个字节也不省。
 */
import { isSoloRoomOf, membersSummaryOf } from "../api/room-view-lib";
import { relativeTime } from "../api/relative-time";
import type { RoomMember } from "../api/rooms";
import { Modal } from "../design/overlay";
import { AppIcon } from "../design/icons";
import { EmptyState } from "../design/ui";
import type { ReactNode } from "react";

export type RoomMembersDrawerProps = {
  members: RoomMember[];
  /** 名字的唯一入口（room-view 的 `nameOfMember`：后端 displayName 优先）。 */
  nameOfMember: (member: RoomMember) => string;
  /** 头像的唯一实现（room-view 的 `avatarOf`：用户=UserAvatar、Agent=AgentAvatar）。 */
  avatarOf: (type: "user" | "agent", id: string, name: string) => ReactNode;
  onClose: () => void;
};

export function RoomMembersDrawer({ members, nameOfMember, avatarOf, onClose }: RoomMembersDrawerProps) {
  return (
    <Modal title="房间成员" subtitle={membersSummaryOf(members)} onClose={onClose} width={420}>
      {isSoloRoomOf(members) ? (
        <div data-testid="room-members-solo">
          <EmptyState icon={<AppIcon name="users" size={28} />} title="只有你"
            hint="Agent 或其他成员加入后会出现在这里" />
        </div>
      ) : (
        <ul className="flex flex-col gap-1" data-testid="room-members-list">
          {members.map((member) => {
            const name = nameOfMember(member);
            const key = `${member.principalType}:${member.principalId}`;
            return (
              <li key={key} data-testid={`room-member-row-${member.principalId}`}
                className="flex items-center gap-3 rounded-inner px-2 py-1.5 hover:bg-wash-chip">
                {avatarOf(member.principalType, member.principalId, name)}
                <span className="min-w-0 flex-1 truncate text-body text-ink-900">{name}</span>
                <span className="rounded-inner bg-wash-chip px-1 py-0.5 text-micro text-ink-500">
                  {member.principalType === "agent" ? "Agent" : member.role === "owner" ? "房主" : "成员"}
                </span>
                <span className="shrink-0 text-micro text-ink-500" title={member.joinedAt}>
                  {relativeTime(member.joinedAt)}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Modal>
  );
}
