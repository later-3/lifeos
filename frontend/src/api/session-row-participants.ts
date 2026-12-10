// 会话行的"我"参与者判定（Task 0002 · 补充缺陷，2026-12-06 用户实测）。
//
// 现象：Agent↔Agent 会话行（coder 派活给 fd 产生）的叠头像 = 用户(xu) + fd——
// 但用户没参与这条对话，双方是 coder 和 fd。
//
// 根因：App 的 ParticipantToken 调用点恒传 meParticipant（用户 profile）——
// 它假设"所有会话 = 用户↔对端"。Agent↔Agent 会话（`item.peer !== null`）的两方是
// 发起方/目标 Agent，"我"这一侧是**当前侧栏 Agent**（会话列表属于它），不是用户。
//
// 规则（穷举锁定，test/session-row-participants.test.mjs）：
// - 会话有对端（peer !== null）→ me = 当前侧栏 Agent（kind:"agent"）；
// - 用户会话 → me = 用户 profile（kind:"user"，现状不变）；
// - 侧栏 Agent 名字缺失/未就绪 → 回落用户 profile（宁可显"我"，不空）。
// 纯函数（frontend 2.13：派生判定不写进组件）。
//
// 头像（2026-12-10 用户拍板 · Task 0009）：**头像只有唯一的来源**。
// 头像属于**实体**（`agent.json` / `users/<id>/user.json` 的 `avatar`），不属于"位置"；
// 尺寸可以有多个档，但必须来自同一套渲染实现（`AgentAvatar` / `UserAvatar`）。
// 所以 me 这一侧也要把实体头像**带出来**——以前它只带 id+name，渲染侧只能自己画字母块，
// 于是同一个 Agent 在会话行是字母、在聊天区是图像（用户实测："这里头像对不上"）。
// 本类型与 `agent.json` / `user.json` 的 `avatar` 同形，只取渲染要用的三个字段。

/** 头像描述（实体上的 `avatar`，与后端 `agent.json` / `user.json` 同形）。 */
export type RowParticipantAvatar = { kind?: string; file?: string; revision?: number };

export type RowParticipant = {
  id: string;
  name: string;
  kind: "user" | "agent";
  /** 实体头像；缺省 = 实体没有设头像（渲染侧回落首字母，仍然走同一套组件）。 */
  avatar?: RowParticipantAvatar;
};

/** 只收"真的存在"的头像（`null` = 用户没设头像，与 `undefined` 同义，都不往结果里塞字段）。 */
const avatarOf = (spec: RowParticipantAvatar | null | undefined): RowParticipantAvatar | undefined =>
  spec === null || spec === undefined ? undefined : spec;

export function rowMeParticipantOf(input: {
  hasPeer: boolean;
  sidebarAgent?: { id: string; name: string; avatar?: RowParticipantAvatar | null } | undefined;
  profile?: { id: string; name: string; avatar?: RowParticipantAvatar | null } | undefined;
}): RowParticipant {
  if (input.hasPeer && input.sidebarAgent !== undefined && input.sidebarAgent.name.trim() !== "") {
    const avatar = avatarOf(input.sidebarAgent.avatar);
    return {
      id: input.sidebarAgent.id,
      name: input.sidebarAgent.name,
      kind: "agent",
      ...(avatar !== undefined ? { avatar } : {}),
    };
  }
  const avatar = avatarOf(input.profile?.avatar);
  return {
    id: input.profile?.id ?? "user",
    name: input.profile?.name ?? "我",
    kind: "user",
    ...(avatar !== undefined ? { avatar } : {}),
  };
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
