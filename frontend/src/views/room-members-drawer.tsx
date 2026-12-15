/**
 * 房间成员面板（R2 · 0017 只读 → 0019 加管理）：点房间顶部成员条展开，看谁在房里。
 *
 * - 头像与名字由宿主（room-view）的唯一实现下发（`avatarOf` → UserAvatar/AgentAvatar、
 *   `nameOfMember` → 后端 `displayName`），面板不自算不自画——同一件事一处渲染；
 * - **管理控件（0019）只在宿主传入回调时渲染**：`onRemove`/`onAddAgents` 为 undefined
 *   = 只读面板（非 owner 打开时宿主不传，结构性裁剪，面板内无恒真谓词）；
 * - 移出 = 删行：被移出者仍可用有效链接再进来（54 §9.2），文案不写"永久移除"；
 *   房主本人不渲染移出按钮（后端 400 拒绝，UI 侧直接不给入口）；
 * - 添加成员（R2 只有 Agent 路）：外部用户没有「username → id」的查询接口
 *   （0019 反串讲 architect 拍板选 A），所以只列 Agent 多选，排除已在房的；
 * - 失败行内报错（400/403），面板不关、已选不丢（提交回调 reject 才显示错误）；
 * - 关闭交互复用 `Modal`（design/overlay.tsx）：role=dialog + aria-label + Esc（栈顶处理）
 *   + 点遮罩关闭 + 焦点陷阱，面板不自己写第二套；
 * - **静态 import，不做二次 lazy**（0017 architect 拍板）：本文件随 room-view 一起住在
 *   `rooms-panel` 这个 lazy chunk 里，首屏一个字节也不占。
 */
import { isSoloRoomOf, membersSummaryOf } from "../api/room-view-lib";
import { relativeTime } from "../api/relative-time";
import type { RoomMember } from "../api/rooms";
import { ConfirmDialog, Modal } from "../design/overlay";
import { AppIcon } from "../design/icons";
import { EmptyState, MicroButton, Spinner } from "../design/ui";
import type { ReactNode } from "react";
import { useState } from "react";

/** 可加入 Agent 的最小形状（room-view 的 `RoomViewAgent` 结构兼容；头像经 avatarOf 下发）。 */
export type RoomMemberAgentOption = { id: string; name: string };

export type RoomMembersDrawerProps = {
  members: RoomMember[];
  /** 名字的唯一入口（room-view 的 `nameOfMember`：后端 displayName 优先）。 */
  nameOfMember: (member: RoomMember) => string;
  /** 头像的唯一实现（room-view 的 `avatarOf`：用户=UserAvatar、Agent=AgentAvatar）。 */
  avatarOf: (type: "user" | "agent", id: string, name: string) => ReactNode;
  onClose: () => void;
  /** 可选 Agent 清单（已是成员的会被排除）。只读面板（非 owner）不传。 */
  agentOptions?: RoomMemberAgentOption[];
  /** 添加：resolve = 成功（清空已选）；reject = 失败（行内报错，已选保留）。 */
  onAddAgents?: (agentIds: string[]) => Promise<void>;
  /** 移出：面板内二次确认后调用；resolve = 成功（宿主刷新成员，行消失）。 */
  onRemove?: (member: RoomMember) => Promise<void>;
  /**
   * 点 Agent 行开私聊（R3-P3 · 0032）：只对 Agent 行给（用户间私聊是 R5）；
   * 宿主负责 POST /dm 与打开会话。不传 = 不给入口（访客只读形态暂不传，R5 再接）。
   */
  onDmAgent?: (agentId: string) => void;
};

export function RoomMembersDrawer({ members, nameOfMember, avatarOf, onClose, agentOptions, onAddAgents, onRemove, onDmAgent }: RoomMembersDrawerProps) {
  const canManage = onRemove !== undefined && onAddAgents !== undefined;
  // 已在房的 Agent 不再出现在可选清单里（重复添加后端也拒：同名拒绝，store.ts:407）。
  const joinedAgentIds = new Set(members.filter((m) => m.principalType === "agent").map((m) => m.principalId));
  const options = (agentOptions ?? []).filter((agent) => !joinedAgentIds.has(agent.id));

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [addPending, setAddPending] = useState(false);
  const [addError, setAddError] = useState<string | undefined>();
  const [confirmRemove, setConfirmRemove] = useState<RoomMember | undefined>();
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | undefined>();

  const toggleAgent = (id: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const submitAdd = async () => {
    if (onAddAgents === undefined || selected.size === 0 || addPending) return;
    setAddPending(true);
    setAddError(undefined);
    try {
      await onAddAgents([...selected]);
      setSelected(new Set());
    } catch (error) {
      setAddError(error instanceof Error && error.message !== "" ? error.message : "添加失败，请重试");
    } finally {
      setAddPending(false);
    }
  };

  const submitRemove = async () => {
    const member = confirmRemove;
    if (onRemove === undefined || member === undefined || removing) return;
    setRemoving(true);
    setRemoveError(undefined);
    try {
      await onRemove(member);
      setConfirmRemove(undefined);
    } catch (error) {
      // 弹窗保持打开：错误就在确认框里，重试或取消都在原位。
      setRemoveError(error instanceof Error && error.message !== "" ? error.message : "移出失败，请重试");
    } finally {
      setRemoving(false);
    }
  };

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
            // 移出入口只在「能管理」时存在；房主本人永不显示（owner 行）。
            const removable = canManage && member.role !== "owner";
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
                {/* 私聊入口（R3-P3）：只对 Agent 行（用户间私聊是 R5；房主本人行 role=owner 不给）。 */}
                {member.principalType === "agent" && onDmAgent !== undefined && (
                  <MicroButton onClick={() => onDmAgent(member.principalId)}
                    data-testid={`room-member-dm-${member.principalId}`}>
                    私聊
                  </MicroButton>
                )}
                {removable && (
                  <MicroButton tone="danger" onClick={() => { setRemoveError(undefined); setConfirmRemove(member); }}
                    data-testid={`room-member-remove-${member.principalId}`}>
                    移出
                  </MicroButton>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {canManage && (
        <div className="mt-3 border-t border-line pt-3" data-testid="room-members-add">
          <span className="text-micro font-medium text-ink-500">添加成员 · Agent</span>
          {options.length === 0 ? (
            <p className="mt-2 text-body text-ink-500" data-testid="room-add-empty">所有可选 Agent 都已在房里</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-1">
              {options.map((agent) => (
                <li key={agent.id} className="flex items-center gap-3 rounded-inner px-2 py-1.5 hover:bg-wash-chip">
                  <input id={`room-add-agent-${agent.id}`} type="checkbox" className="accent-current"
                    checked={selected.has(agent.id)} onChange={() => toggleAgent(agent.id)}
                    data-testid={`room-add-agent-${agent.id}`} />
                  {avatarOf("agent", agent.id, agent.name)}
                  <label htmlFor={`room-add-agent-${agent.id}`} className="min-w-0 flex-1 truncate text-body text-ink-900">
                    {agent.name}
                  </label>
                </li>
              ))}
            </ul>
          )}
          {addError !== undefined && (
            <p className="mt-2 text-micro text-danger" data-testid="room-add-error" role="alert">{addError}</p>
          )}
          <div className="mt-2 flex items-center justify-end gap-2">
            {addPending && <Spinner size={14} />}
            <MicroButton tone="accent" onClick={() => { void submitAdd(); }}
              disabled={selected.size === 0 || addPending} data-testid="room-add-submit">
              {addPending ? "添加中…" : `添加所选${selected.size > 0 ? `（${selected.size}）` : ""}`}
            </MicroButton>
          </div>
        </div>
      )}
      {confirmRemove !== undefined && (
        <ConfirmDialog danger confirmLabel={removing ? "移出中…" : "移出"}
          title={`把「${nameOfMember(confirmRemove)}」移出房间？`}
          message={<>移出后这一行会从成员列表删除；他之后仍可通过有效链接再进来。</>}
          onConfirm={() => { void submitRemove(); }}
          onCancel={() => { if (!removing) setConfirmRemove(undefined); }} />
      )}
      {confirmRemove !== undefined && removeError !== undefined && (
        <p className="text-micro text-danger" role="alert" data-testid="room-remove-error">{removeError}</p>
      )}
    </Modal>
  );
}
