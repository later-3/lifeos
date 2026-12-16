// 定时任务轮的**终态写入口**（T4）：注入式接缝，避免 `agent-host ↔ schedule-runner` 成环。
//
// ## 为什么需要这一层
//
// 终态有三种触发点，分别落在四个模块里：
// - `agent-host.ts` 的 `runTurn` finally（成功 / 打断 / 异常 → completed / aborted / failed）；
// - `session-dispatch.ts` 的 `runTurn` 返回 `{ok:false}`（→ failed_launch）；
// - `queue-dispatch.ts` 的队列下发失败（→ failed_launch）；
// - `session-queue.ts` 的 `removeQueued`（用户删掉排队中的定时项 → cancelled）。
//
// 四处都是**低层**模块，而写终态要读 runs、折叠、算退避、可能暂停并写通知（`schedules.ts` + `notices.ts`）。
// 让它们直接 import `schedule-runner.ts` 会形成环（runner 要 import 它们来投递 / 读队列）。
// 与 `queue-dispatch` 的 `setQueueDispatcher` 同一手法：**runner 启动时注入，低层只调接缝**。
//
// ## 未注入时是 no-op
//
// 单测里只 import `agent-host` / `session-queue` 而不 import runner（很常见），此时定时轮的终态
// 无处可写——**静默跳过是正确行为**（没有 runner 就没有定时轮；真跑起来时 runner 一定已 import）。
// 但**不是**静默失败：真正该写而写不了（例如定义被删）由实现侧写 warn（`schedules.ts` 的纪律）。
import { log } from "./logging.ts";
import type { TurnOrigin } from "./turn-origin.ts";

/** 定时轮 origin（T1 的第五型）。四个写者只认这一型，不猜别的 origin。 */
export type ScheduledOrigin = Extract<TurnOrigin, { kind: "schedule" }>;

/** 回合怎么结束的（与 `agent-host.ts` 的 `queueEnding` 同一枚举，不在这里另造值）。 */
export type ScheduledTurnEnding = "done" | "aborted" | "error";

/** 终态写者集合（由 `schedule-runner.ts` 注入）。每个都**不得抛**：调用点全在收尾路径上。 */
export type ScheduleSettleHooks = {
  /** 一轮跑完：done→completed / aborted→aborted / error→failed（含退避与连败暂停）。 */
  settleTurn: (origin: ScheduledOrigin, ending: ScheduledTurnEnding, turnId?: string) => Promise<void>;
  /** 这一轮没起来（session_not_found / session_running 竞态失败 / 进程中断）：记 failed_launch。 */
  launchFailed: (origin: ScheduledOrigin, reason: string) => Promise<void>;
  /** 排队中的定时项被撤销（用户删除 / delete / update 改 session）：记 cancelled。 */
  cancelled: (origin: ScheduledOrigin, reason: string) => Promise<void>;
  /**
   * 让它停：paused + 一条用户可见通知（N4）。
   * 用在“已入队的唤醒又赶上 Agent 被归档” —— 那条还没起轮，不能只丢消息不解释。
   */
  pause: (origin: ScheduledOrigin, code: string) => Promise<void>;
};

let hooks: ScheduleSettleHooks | undefined;

/** 由 `schedule-runner.ts` 在模块加载时调用一次（见该文件末尾）。传 undefined = 摘除（测试用）。 */
export function setScheduleSettleHooks(value: ScheduleSettleHooks | undefined): void {
  hooks = value;
}

/**
 * 调用实现并**吞掉异常**（两件事分开报告）：
 * - 实现自己的失败（读盘/写盘）→ error 日志，不改变回合结局；
 * - 这里再包一层是双保险：finally 里抛错会覆盖 try 的结局、阻断 `slot.release` 与队列下发。
 */
async function guarded(label: string, work: (hooks: ScheduleSettleHooks) => Promise<void>): Promise<void> {
  if (hooks === undefined) return;
  try {
    await work(hooks);
  } catch (error) {
    void log.error("schedule", "settle", `定时轮终态写入失败（已吞掉，不改回合结局）：${label}`, {
      details: { message: error instanceof Error ? error.message : String(error) },
    });
  }
}

/** 一轮结束：`ending` 原样交给实现（映射成 completed/failed/aborted 是它的事，别在两个地方各映射一次）。 */
export async function settleScheduleTurn(origin: ScheduledOrigin, ending: ScheduledTurnEnding, turnId?: string): Promise<void> {
  await guarded("settleTurn", (h) => h.settleTurn(origin, ending, turnId));
}

export async function settleScheduleLaunchFailed(origin: ScheduledOrigin, reason: string): Promise<void> {
  await guarded("launchFailed", (h) => h.launchFailed(origin, reason));
}

export async function settleScheduleCancelled(origin: ScheduledOrigin, reason: string): Promise<void> {
  await guarded("cancelled", (h) => h.cancelled(origin, reason));
}

export async function pauseScheduleWake(origin: ScheduledOrigin, code: string): Promise<void> {
  await guarded("pause", (h) => h.pause(origin, code));
}
