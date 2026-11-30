// 完成唤醒（协议 §3.7 场景一主链 · 阶段 C）：目标那一轮跑完后，叫醒**发起方**。
//
// ## 为什么不再用登记表
//
// 旧做法（Task 0015 · T7）是 `peer-completion.ts` 里一张 `Map<目标会话, 待回流>`：
// 发起方在 `send` 时登记，目标完成时查表投递。它有三个已实测的毛病：
// ① 登记只在内存 → 进程重启后"这一轮该叫醒谁"就丢了；
// ② 一个会话只能挂一条登记 → 同一对端两次 send 会互相覆盖；
// ③ 投递走 `sendCustomMessage + triggerTurn:false` → 只落一条消息，**不叫醒**发起方。
//    用户 2026-11-28 原话：「那这个不对的，肯定是要叫醒的」。
//
// 现在：**地址随消息走**。`send` 把 `initiatorSessionId` + `callId` 写进目标会话的
// `lifeos_turn_origin`（plain custom，立即落盘、不进模型上下文）。目标回合结束时，
// 从这一轮的 origin 里读出地址，直接叫醒发起方。
//
// ## 只有一处判定
//
// "该叫醒谁" = 这一轮的 `lifeos_turn_origin`（由 `runTurn` 写在最前）。
// 不扫条目推断、不看消息数、不查登记表 —— 平台给的事实优先。
//
// ## 通知不带回复正文（用户 2026-11-29 拍板）
//
// 「如果整体回复拿到 session 里面来，我感觉观感不好，还是得让 agent 自己去读取下」：
// 通知只说"完成了 + 会话 id + 用 lifeos_session_read 去读"，正文由发起方自己取。
// 这样页面上不会出现大段文字，也让"要不要读"这个判断留给发起方。
import { log } from "./logging.ts";
import type { TurnOrigin } from "./turn-origin.ts";

export type WakeInput = {
  /** 刚跑完的那一轮的发起方（从目标会话的 origin 读出来）。 */
  origin: TurnOrigin;
  /** 目标 Agent（跑完的那个，如 coder）。 */
  targetAgentId: string;
  /** 目标会话 id（发起方要去读的就是它）。 */
  targetSessionId: string;
  /** 这一轮的结果。 */
  state: "done" | "error";
  /** 失败原因（`state==="error"` 时给；写进通知让发起方知道该不该重试）。 */
  failureKind?: string;
};

/** 通知正文：**只有状态 + 会话 id + 读取指引**，不含任何回复正文。 */
export function wakeMessage(input: WakeInput): string {
  const tail = input.state === "done"
    ? `下一步：用 lifeos_session_read(agent="${input.targetAgentId}", sessionId="${input.targetSessionId}") 读它的回复。`
    : `下一步：看那条会话确认失败原因（${input.failureKind ?? "unknown"}），再决定重试还是换办法。`;
  return [
    `【${input.targetAgentId} ${input.state === "done" ? "完成了" : "失败了"}】会话：${input.targetSessionId}`,
    tail,
  ].join("\n");
}

/**
 * 叫醒发起方：空闲 → 起一轮；在跑 → 排队（不打断它手上那一轮）。
 *
 * `send` / `queue` 由 `agent-host` 注入 —— 本模块不 import agent-host
 * （那是超大模块，静态依赖会把它拖进 peer 的加载链）。
 */
export type WakeSender = (input: {
  agentId: string;
  sessionId: string;
  text: string;
}) => Promise<"started" | "queued" | "skipped">;

let sender: WakeSender | undefined;

/** 由 agent-host 在模块加载时注入一次（测试可覆盖）。 */
export function setWakeSender(fn: WakeSender | undefined): void {
  sender = fn;
}

/**
 * 处理一次完成：有地址就叫醒，没有就什么都不做。
 *
 * **永不抛**：唤醒失败不能影响目标回合本身的收尾（回合事件、未读、running 清理都在后面）。
 */
export async function wakeInitiator(input: WakeInput): Promise<"woke" | "no_addr" | "failed"> {
  const { origin } = input;
  if (origin.kind !== "agent") return "no_addr";
  const initiatorAgentId = origin.agentId;
  const initiatorSessionId = origin.initiatorSessionId;
  if (initiatorSessionId === undefined || initiatorSessionId === "") return "no_addr";
  if (sender === undefined) {
    void log.warn("peer-wakeup", "wakeInitiator", "没有注入 sender（离线/测试环境）", {
      details: { initiatorAgentId, initiatorSessionId },
    });
    return "failed";
  }
  try {
    const outcome = await sender({
      agentId: initiatorAgentId,
      sessionId: initiatorSessionId,
      text: wakeMessage(input),
    });
    void log.info("peer-wakeup", "wakeInitiator", `唤醒发起方：${outcome}`, {
      sessionId: initiatorSessionId,
      agentId: initiatorAgentId,
      details: { targetAgentId: input.targetAgentId, targetSessionId: input.targetSessionId, state: input.state, callId: origin.callId },
    });
    return "woke";
  } catch (error) {
    void log.error("peer-wakeup", "wakeInitiator", "唤醒失败（不影响目标回合收尾）", {
      sessionId: initiatorSessionId,
      agentId: initiatorAgentId,
      details: { message: error instanceof Error ? error.message : String(error) },
    });
    return "failed";
  }
}
