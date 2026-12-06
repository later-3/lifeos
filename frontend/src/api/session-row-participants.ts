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
// - 会话有对端（peer !== null）→ me = 当前侧栏 Agent（kind:"agent"，MeAvatar 已支持该形态）；
// - 用户会话 → me = 用户 profile（kind:"user"，现状不变）；
// - 侧栏 Agent 名字缺失/未就绪 → 回落用户 profile（宁可显"我"，不空）。
// 纯函数（frontend 2.13：派生判定不写进组件）。

export type RowParticipant = { id: string; name: string; kind: "user" | "agent" };

export function rowMeParticipantOf(input: {
  hasPeer: boolean;
  sidebarAgent?: { id: string; name: string } | undefined;
  profile?: { id: string; name: string } | undefined;
}): RowParticipant {
  if (input.hasPeer && input.sidebarAgent !== undefined && input.sidebarAgent.name.trim() !== "") {
    return { id: input.sidebarAgent.id, name: input.sidebarAgent.name, kind: "agent" };
  }
  return {
    id: input.profile?.id ?? "user",
    name: input.profile?.name ?? "我",
    kind: "user",
  };
}
