/**
 * 房间发言卡片（Task 0002 返工）：MessageView 的房间场景薄包装。
 *
 * 呈现**完全复用** MessageView（气泡对齐/md/头部头像·名字·时间/过程折叠全套），
 * 这里只补一件主链路有、房间行没有的东西：过程区的**受控展开状态**。
 * 主链路的 processOpen 是 per-session 持久偏好（processOpenOf），房间行没有会话归属，
 * 用本地 useState（每次打开房间从收起开始——房间行是历史事实，不是"当前回合"）。
 *
 * user → 右侧气泡（align end，无过程）；agent → 左侧 assistant 卡片（过程折叠只看最终回复）。
 */
import { useState } from "react";
import { MessageView, type Block } from "./Message";
import { AgentAvatar, type AgentAvatarSpec } from "./agent-avatar";
import { UserAvatar, type UserProfile } from "./user-avatar";
import { roomProcessOf } from "../api/room-message-view";
import type { RoomMessageBlock } from "../../../src/room-messages.ts";

export type RoomSpeechContext = {
  agents: ReadonlyArray<{ id: string; name: string; avatar?: AgentAvatarSpec }>;
  profile?: UserProfile;
  avatarSize: number;
};

export function RoomSpeechCard({ view, ctx }: {
  view: {
    id: string;
    role: "user" | "assistant";
    blocks: RoomMessageBlock[];
    at?: number;
    authorId: string;
    mentionAgentId?: string;
  };
  ctx: RoomSpeechContext;
}) {
  const [processOpen, setProcessOpen] = useState(false);
  const known = ctx.agents.find((entry) => entry.id === view.authorId);
  const isUser = view.role === "user";
  const avatarNode = isUser
    ? (ctx.profile !== undefined ? <UserAvatar profile={ctx.profile} size={ctx.avatarSize} /> : undefined)
    : <AgentAvatar id={view.authorId} name={known?.name ?? view.authorId} {...(known?.avatar !== undefined ? { avatar: known.avatar } : {})} size={ctx.avatarSize} />;
  const baseName = isUser ? (ctx.profile?.name ?? "") : (known?.name ?? view.authorId);
  const headerName = view.mentionAgentId !== undefined
    ? `${baseName} @${ctx.agents.find((entry) => entry.id === view.mentionAgentId)?.name ?? view.mentionAgentId}`
    : baseName;
  // 过程折叠（只对 assistant）：房间行是已完成态（live=false——没有流式段在跑）
  const derived = isUser ? undefined : roomProcessOf(view.blocks);
  const process = derived === undefined ? undefined : { ...derived, live: false };
  return (
    <MessageView key={view.id} role={view.role} blocks={view.blocks as unknown as Block[]} busy={false}
      align={isUser ? "end" : "start"}
      {...(avatarNode !== undefined ? { avatar: avatarNode } : {})}
      {...(headerName !== "" ? { authorName: headerName } : {})}
      {...(view.at !== undefined ? { at: view.at } : {})}
      {...(process !== undefined ? {
        process,
        responseBar: {
          stats: process.stats,
          processOpen,
          onToggleProcess: () => setProcessOpen((open) => !open),
        },
      } : {})} />
  );
}
