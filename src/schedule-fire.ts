// 定时工具 → runner 的**单向接缝**（2026-12-16 architect 拍板的契约）。
//
// ## 为什么需要它
// `lifeos_schedule_run`（立即跑一次）的投递**唯一实现**在 runner（T4 的 `schedule-runner.ts`）：
// new 型建会话 / 忙入队 / 竞态互转 / terminal（v10 §4）。工具反向 import runner 会成环
// （runner → agent-host → agent-tools），工具自己再写一份 deliver 则是第二处实现。
// 所以 runner 启动时注册，工具调用时取用。
//
// ## 契约
// - `startScheduleRunner()` 里一行：`registerManualScheduleFire(fireNow)`；
// - 工具调：`fireManualSchedule({ agentId, scheduleId })`；
// - **未注册**（runner 没启动 / 测试）→ `{ok:false, code:"schedule_runner_not_running"}`——
//   如实报"不会跑"，不伪造一次执行；
// - `fireNow` 复用 tick 的 due 路径与 `ticking` 闸，返回分配的 `seq`（工具回执要它）。
//
// ## 为什么参数是对象、带 `agentId`（而不是裸 scheduleId）
// 调度 id 的命名空间是 `<project>--<feature>--<task>--<itemId>`，**不含 agentId**；
// 而 Task 编号只在 `{agent, project, feature}` 内唯一（协议 §3.7）——同一 feature 下
// 两个 Agent 可以有同号 Task，于是**同一个 id 可能属于两个 Agent**。单传 id 会让 runner 猜人。
// 用对象参数而不是两个位置参数：少传 agentId 会在编译期就红（一个参数的函数不能赋给这个类型），
// 而不是运行时把 agentId 当成 scheduleId 用。
export type ManualScheduleFireInput = {
  /** 调度归属的 Agent（id 不带它，必须显式带）。 */
  agentId: string;
  /** 完整 id：`<project>--<feature>--<task>--<itemId>`。 */
  scheduleId: string;
};

export type ManualFireResult =
  | { ok: true; seq: number }
  | { ok: false; code: string; message: string };

export type ManualScheduleFire = (input: ManualScheduleFireInput) => Promise<ManualFireResult>;

let fire: ManualScheduleFire | undefined;

/** 由 runner 在启动时注册；`undefined` = 注销（测试用；重复注册覆盖）。 */
export function registerManualScheduleFire(fn: ManualScheduleFire | undefined): void {
  fire = fn;
}

/** 工具出口：没注册就如实报错。 */
export async function fireManualSchedule(input: ManualScheduleFireInput): Promise<ManualFireResult> {
  if (fire === undefined) {
    return {
      ok: false,
      code: "schedule_runner_not_running",
      message:
        "定时 runner 未启动（或没有注册手动执行入口）——现在既不会立刻跑、到点也不会唤醒；"
        + "启动服务后重试。",
    };
  }
  return await fire(input);
}
