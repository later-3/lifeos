// 定时模块的**权限单点**（v10 §7「权限单点」；01-background §C）。
//
// ## 为什么是一个独立纯函数
// 另一个 session 会重做权限模型（Task 0072 之后还有一轮：`02-架构.md:210` 记的就是这件事）。
// 判据只写这一处：改权限时只改这里，调用点**不得**各自再判 `isToolAdmin` / `holdsTool`
// （backend 2.7 的教训：同一个权限两处判据 = 授权了也调不通，且删哪一份都不算修好）。
//
// ## 现在的判据（2026-12-16 architect 拍板）
// - 操作**自己的**调度：恒可。工具在有效集里 = 有这把工具，"工具可用性就是唯一的闸"（backend 2.25）；
// - 跨 Agent：只有「持有跨 Agent 工具」（`lifeos_schedule_other`，admin 档、可授予）才可。
//   这与 `tool-policy.ts` 的档位指的是**同一条事实**（能不能看到那把工具），不是第二份判据。
export type SchedulePermissionInput = {
  actorAgentId: string;
  targetAgentId: string;
  /**
   * 调用者此刻是否持有 `lifeos_schedule_other`。
   * 自用路径传 `false` 也行（target === actor 时不看它）。
   */
  holdsCrossAgentTool: boolean;
};

export type ScheduleVerdict =
  | { ok: true }
  | { ok: false; code: "schedule_forbidden"; message: string };

export function assertCanSchedule(input: SchedulePermissionInput): ScheduleVerdict {
  if (input.targetAgentId === input.actorAgentId) return { ok: true };
  if (input.holdsCrossAgentTool) return { ok: true };
  return {
    ok: false,
    code: "schedule_forbidden",
    message:
      `只能操作自己的定时任务（目标是 ${input.targetAgentId}，你是 ${input.actorAgentId}）。`
      + `跨 Agent 需要 lifeos_schedule_other（admin 档，由 Life Agent 授予）。`,
  };
}
