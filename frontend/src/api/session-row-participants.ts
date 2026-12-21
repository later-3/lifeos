// 会话行参与者（Task 0082）：身份事实由后端 `SessionRow.participants` **唯一产出**，本模块只做渲染派生。
//
// ## 旧假设是什么、为什么被推翻（写给下一个人，别改回去）
//
// 本文件原来的 `rowMeParticipantOf` 按**位置**推断行头「我」这一侧：
// 「有对端（peer !== null）→ me = 当前侧栏 Agent」（Task 0002 / 0015 时代的规则）。
// 它在列表里只有「侧栏 = 属主 = 一方」的形态时碰巧成立——夹具 `scripts/seed-peer-demo.mjs`
// 造的正是这种形态，所以测试与实现共享同一个错误前提，恒绿。
// Task 0005 引入跨 Agent 子树后，列表里混着不属于当前 Agent 的会话
// （2026-12-20 实测：architect 列表 133/164 条子行属于别人，其中 127 条被拼成
// 同一个人的两个头像——用户报「root 下面的 sub session 全是你的头像」）。
// **位置不再是身份的可靠代理**，这条路径整条删除；后端从会话自身事实
// （属主 + 每轮 `lifeos_turn_origin`，老数据回落 `lifeos_peer`）产出 `participants`。
// 前端纪律：**不许**按 sidebarAgent 补任何一侧；**不许**用 id 前缀猜 kind（0038 已定）。
//
// 头像（2026-12-10 用户拍板 · Task 0009，继续有效）：头像属于**实体**，只有唯一的来源
// （`AgentAvatar` / `UserAvatar` 同一套渲染实现，只是 size 不同）。
// 本类型与 `agent.json` / `user.json` 的 `avatar` 同形，只取渲染要用的三个字段。
import type { RowParticipant } from "../../../src/session-rows.ts";

export type { RowParticipant };
/** 头像描述（实体上的 `avatar`，与后端 `agent.json` / `user.json` 同形）。 */
export type RowParticipantAvatar = NonNullable<RowParticipant["avatar"]>;

/**
 * 叠头像的溢出数（>2 时前 2 叠放 + `+N`；`title` 里仍列全部名字，不静默丢信息）。
 * 纯函数（frontend 2.13：派生判定不写进组件）。
 */
export function overflowOf(participants: readonly RowParticipant[]): number {
  return Math.max(0, participants.length - 2);
}

/** 悬停/无障碍的全名列表（恒给；1 个参与者也写，读行的人不用数头像）。 */
export function participantNamesOf(participants: readonly RowParticipant[]): string {
  return participants.map((participant) => participant.name).join("、");
}

/**
 * 实体头像 → `UserAvatar` 的档案形状。
 *
 * 用户档案里的 `avatar` 只用来取 `revision` 破缓存（`src` 是固定的 `/api/profile/avatar`），
 * 所以 `file` 缺省给空串、`revision` 缺省给 0；**没有头像时返回 `null`**，
 * 由 `UserAvatar` 回落首字母（仍是同一套组件，不是另写一个）。
 */
export function userAvatarOf(avatar: RowParticipantAvatar | undefined): { file: string; revision: number } | null {
  if (avatar === undefined) return null;
  return { file: avatar.file ?? "", revision: avatar.revision ?? 0 };
}

/**
 * 前端用户档案（avatar 可为 `null`）→ 参与者形状（乐观行用；`avatar: null` 不塞字段，不伪造）。
 * 后端 `participantsOf` 的 userParticipant 与这里同一判据（Task 0082）。
 */
export function userParticipantOf(
  profile: { id: string; name: string; avatar?: RowParticipantAvatar | null } | undefined,
): RowParticipant | undefined {
  if (profile === undefined) return undefined;
  const avatar = profile.avatar === null ? undefined : profile.avatar;
  return { kind: "user", id: profile.id, name: profile.name, ...(avatar !== undefined ? { avatar } : {}) };
}

/** Agent 实体 → 参与者形状（乐观行用；与后端 `participantFromPeer` 同形）。 */
export function agentParticipantOf(agent: { id: string; name: string; avatar?: RowParticipantAvatar | null }): RowParticipant {
  const avatar = agent.avatar === null ? undefined : agent.avatar;
  return { kind: "agent", id: agent.id, name: agent.name, ...(avatar !== undefined ? { avatar } : {}) };
}
