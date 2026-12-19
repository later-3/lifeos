/**
 * 访客的"上次会话"记忆（Task 0080）。
 *
 * ## 它做什么
 *
 * - `guestLastSessionKeyOf(userId)`：访客的恢复键。**键必须带身份维度**（userId）——
 *   同一浏览器里主人、多个访客各写各的，互不覆盖；前缀 `lifeos.guestLastSession.` 与
 *   owner 的 `lifeos.lastSession.<agentId>`（App.tsx `lastSessionKey`）是两个键空间，结构上撞不上。
 * - `restoreTargetOf`：reload 后判定"该不该恢复、恢复哪条"。**只在 `/api/guest/sessions`
 *   可见行内找**——上次会话被撤权/被删/换了账号 → `undefined`，安静回落草稿
 *   （不报错、不显示别人的会话）。判定与 owner 的恢复同源（"键里的会话还在可见列表里"）。
 *
 * ## 纪律
 *
 * - 判据唯一位置：键形状与越界判定都在本文件，App.tsx 只消费；
 * - 零新增请求：rows 来自 `loadGuestWorkspace` 已取回的数据，恢复不再发任何请求；
 *   装配失败走 `guestBoot="failed"`（0079），会话消息失败走 GuestConversation 既有错误态。
 */

export const guestLastSessionKeyOf = (userId: string): string => `lifeos.guestLastSession.${userId}`;

export type GuestRestoreTarget = { agentId: string; sessionId: string };

/** reload 后的恢复目标：rememberedId 仍在可见行内 → 目标；越界/无记忆 → undefined（安静回落草稿）。 */
export function restoreTargetOf(input: {
  rememberedId: string | undefined;
  rows: ReadonlyArray<{ agentId: string; sessionId: string }>;
}): GuestRestoreTarget | undefined {
  if (input.rememberedId === undefined) return undefined;
  const row = input.rows.find((candidate) => candidate.sessionId === input.rememberedId);
  if (row === undefined) return undefined; // 越界（被撤权/被删/换账号）→ 不恢复
  return { agentId: row.agentId, sessionId: row.sessionId };
}
