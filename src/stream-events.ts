/**
 * Pi 会话事件 → 我们 SSE 的"流事件"（纯映射，供 agent-host 发布、单测断言）。
 *
 * 为什么要单独一层：Pi 的 `AgentSessionEvent` 有 30+ 种（生命周期、重试、压缩、队列……），
 * 会话区真正要"实时画出来"的只有五件事：**用户消息的落盘**（Task 0030：回执/排队下发的那条 user
 * 消息到达时，接收方标签页要有事件可画）、思考增量、文本增量、工具调用、工具结果。
 * 未知类型一律忽略——不报错、不猜、不造事件。
 *
 * 事实源仍然是会话 JSONL：run 结束后前端会 `loadMessages` 全量刷新，
 * 这里的流事件只负责"跑的时候看得见"，允许有截断（见 MAX_RESULT_CHARS）。
 */
import type { TurnOrigin } from "./turn-origin.ts";

/** 工具结果预览上限：SSE 是长连接，一次工具结果可能几 MB（read 大文件），只推前 8KB 给界面。 */
export const MAX_RESULT_CHARS = 8000;

export type StreamEvent =
  // 一条 assistant message 的开始/结束：contentIndex 只在本段内有效，绝不跨段共用槽位。
  | { type: "message_start"; segment: string }
  | { type: "message_end"; segment: string }
  /**
   * 一条 user 消息落盘（Task 0030）：Pi 对 user 消息同样发 `message_start`
   * （pi-coding-agent `core/agent-session.js:790`），此前被丢弃 → 接收方标签页对
   * 回执/排队下发的 user 消息既无乐观插入也无重拉，整轮看不到（01-background §缺陷链）。
   *
   * `speaker` 必填：调用方是 `runTurn`，它手里就有本轮已落盘的 `lifeos_turn_origin`
   * （appendTurnOrigin 在 prompt 之前，事件时序上必然已就位）——没有"不知道谁发的"路径。
   *
   * 前端把它当**插入**处理，不进流状态机（它不是 assistant 段，frontend/code.md 2.7 的边界）；
   * 投递分级 = 细节级（只有正在看这条会话的连接需要文本；不看的人由 row 补丁与轮末重拉覆盖）。
   */
  | { type: "user_message"; text: string; speaker: TurnOrigin }
  | { type: "thinking"; index: number; text: string; segment?: string }
  | { type: "thinking_end"; index: number; segment?: string }
  | { type: "delta"; index: number; text: string; segment?: string }
  | { type: "tool_call"; index: number; id: string; name: string; arguments: unknown; segment?: string }
  // 工具的 running/done 由 tool_execution_* 驱动，不再用整轮 busy 推断。
  | { type: "tool_start"; id: string; name: string; arguments: unknown }
  /**
   * 工具执行中的进度。`peerSessionId` 只有 `lifeos_ask` / `lifeos_send` 会给：
   * 它们在拿到对端会话 id 后调 `onUpdate({ details: { sessionId } })`，
   * 这里把它搬出来——**不解析内容文本、不猜**（跨端传值必须结构化，`frontend/code.md` 2.37）。
   *
   * 为什么需要：`tool_result` 落地前，前端只能靠这个字段判断"这条调用产生了哪条对端会话"，
   * 否则「查看对话过程」在工具运行期间**根本不存在**（实测 10–30 分钟，Task 0034 · P1）。
   */
  | { type: "tool_update"; id: string; peerSessionId?: string }
  | { type: "tool_result"; id: string; isError: boolean; text: string; truncated: boolean; durationMs?: number; images?: Array<{ data: string; mimeType: string }> }
  // Pi 的自动重试：让界面能显示"失败原因 + 第几次/共几次"（否则失败时界面一片空白）
  | { type: "retrying"; attempt: number; maxAttempts: number; delayMs: number; message: string }
  /**
   * 重试结束。`attempt` / `finalError` 是 Pi 的 `auto_retry_end` 本来就带的字段
   * （pi/packages/coding-agent/src/core/agent-session.ts:1966-1969）。
   * Pi CLI 用它说 "Retry failed after N attempts: <原因>"（interactive-mode.ts:3768），
   * 我们此前丢掉这两个字段，于是失败时无法告诉用户"已经自动试过几次"。
   */
  | { type: "retry_end"; success: boolean; attempt?: number; finalError?: string }
  /**
   * 上下文压缩（Task 0041 · P2）。
   *
   * 为什么需要它：Pi 会发 `compaction_start` / `compaction_end`（`agent-session.d.ts:62-82`），
   * 但我们此前**完全没接**——压缩对用户是不可见的：界面只看到“回复卡住”或“被截断”。
   * 实测代价（01-background §2）：一个会话因为该压不压，连续 6 轮回复被截断，用户完全不知道原因。
   *
   * `phase: "start"` 时只有 `reason`；`"end"` 时带结果（`ok` / `aborted` / `errorMessage`）。
   * `reason` 直接用 Pi 的类型：`manual`（用户 /compact）/ `threshold`（达阈值）/ `overflow`（溢出恢复）。
   */
  | {
    type: "compaction";
    phase: "start" | "end";
    reason: "manual" | "threshold" | "overflow";
    /** 仅 start 有：这次是不是因为溢出（= 前面已经出过问题） */
    overflow?: boolean;
    /** 仅 end 有：是否成功 */
    ok?: boolean;
    /** 仅 end 有：被用户 / 系统打断 */
    aborted?: boolean;
    /** 仅 end 且失败时有：可读的失败原因 */
    errorMessage?: string;
    /** 仅 end 且成功时有：压缩前的 token 数（用于界面说“从 X 降到 Y”） */
    tokensBefore?: number;
  };

/** 工具结果里的图片上限：单张字节数与张数（实测 read 出来的图片 13KB–382KB，见 image-input.md）。 */
export const MAX_TOOL_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TOOL_IMAGES = 4;

/**
 * 工具结果里的图片块（Pi 的 `read` 读到图片时返回 image 内容块）。
 * 之前只取 text，图片被整段丢掉——界面上永远看不到 Agent 读到的图。
 */
export function toolResultImages(result: unknown): Array<{ data: string; mimeType: string }> {
  const content = (result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const images: Array<{ data: string; mimeType: string }> = [];
  for (const block of content) {
    if (images.length >= MAX_TOOL_IMAGES) break;
    const part = block as { type?: unknown; data?: unknown; mimeType?: unknown } | null;
    if (part === null || part.type !== "image") continue;
    if (typeof part.data !== "string" || typeof part.mimeType !== "string") continue;
    if (!part.mimeType.startsWith("image/")) continue;
    if ((part.data.length * 3) / 4 > MAX_TOOL_IMAGE_BYTES) continue;   // 太大就不内联，界面只显示文字摘要
    images.push({ data: part.data, mimeType: part.mimeType });
  }
  return images;
}

/**
 * 从工具结果/进度的 `details.sessionId` 取对端会话 id（**只认结构化字段**）。
 *
 * 为什么单独立成函数：`tool_execution_update`（进度）与 `agent-host.messagesOf()`（落盘后）
 * 都要读同一个字段——两处各写一遍就会漂（本项目实测过这类漂移，案例 C310）。
 * 取不到就返回空对象，调用方不需要判 undefined。
 */
export function peerSessionIdOf(result: unknown): { peerSessionId?: string } {
  const details = (result as { details?: unknown } | undefined)?.details;
  if (typeof details !== "object" || details === null) return {};
  const sessionId = (details as { sessionId?: unknown }).sessionId;
  return typeof sessionId === "string" && sessionId !== "" ? { peerSessionId: sessionId } : {};
}

/** 工具返回值取文本：与 Pi 自己的 `textOf()` 同义（只取 text 块，用换行连接）。 */
export function toolResultText(result: unknown): { text: string; truncated: boolean } {
  const content = (result as { content?: unknown } | undefined)?.content;
  let text: string;
  if (typeof result === "string") text = result;
  else if (Array.isArray(content)) {
    text = content
      .filter((block): block is { type: string; text: string } => {
        const part = block as { type?: unknown; text?: unknown } | null;
        return part !== null && part.type === "text" && typeof part.text === "string";
      })
      .map((block) => block.text)
      .join("\n");
  } else if (content === undefined && result !== undefined) text = JSON.stringify(result, null, 2) ?? String(result);
  else text = "";
  if (text.length <= MAX_RESULT_CHARS) return { text, truncated: false };
  return { text: text.slice(0, MAX_RESULT_CHARS), truncated: true };
}

type PiMessage = { role?: unknown; timestamp?: unknown };

type PiEvent = {
  type?: string;
  message?: PiMessage;
  assistantMessageEvent?: {
    type?: string;
    contentIndex?: number;
    delta?: string;
    toolCall?: { id?: unknown; name?: unknown; arguments?: unknown };
  };
  toolCallId?: unknown;
  toolName?: unknown;
  args?: unknown;
  partialResult?: unknown;
  // finalError 来自 Pi 的 auto_retry_end（agent-session.ts:1969）；Pi CLI 用它渲染失败文案
  attempt?: unknown; maxAttempts?: unknown; delayMs?: unknown; errorMessage?: unknown; success?: unknown; finalError?: unknown;
  result?: unknown;
  isError?: unknown;
  durationMs?: unknown;
  // 压缩事件额外需要的字段（agent-session.d.ts:62-82）；reason/errorMessage 上面已有
  aborted?: unknown;
  willRetry?: unknown;
  reason?: unknown;
};

/** 一条 assistant message 的稳定键（Pi 给 timestamp；同一轮内唯一）。 */
function segmentOf(message: PiMessage | undefined): string | undefined {
  return typeof message?.timestamp === "number" ? `msg-${message.timestamp}` : undefined;
}

/**
 * user 消息取文本（与 `agent-host.ts` 的 `textOf` 同语义：string 直取、块数组拼 text 块）。
 * 为什么单独立成函数：映射层不 import agent-host（循环依赖方向），两边各一小段、单测锁住同义。
 */
function userMessageTextOf(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: string; text: string } => {
      const part = block as { type?: unknown; text?: unknown } | null;
      return part !== null && part.type === "text" && typeof part.text === "string";
    })
    .map((block) => block.text)
    .join("");
}

/** 映射一条 Pi 事件；不关心的事件返回 undefined（调用方直接跳过）。 */
export function toStreamEvent(event: unknown, speaker?: TurnOrigin): StreamEvent | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const input = event as PiEvent;

  if (input.type === "message_start") {
    if (input.message?.role === "user") {
      /*
       * user 消息落盘（Task 0030）：文本提取与 `messagesOf()` 的 user 分支同语义
       * （string 直取；块数组只拼 text 块，图片不进事件——轮末 loadMessages 会带上）。
       * 不截断：queue_changed 的 items 本就整条带 text（PendingMessage 直接渲染），
       * 全文本单事件是既有形态；过载保护由 bounded-sink 兑底。
       */
      return { type: "user_message", text: userMessageTextOf(input.message), speaker: speaker ?? { kind: "user" } };
    }
    if (input.message?.role !== "assistant") return undefined;
    return { type: "message_start", segment: segmentOf(input.message) ?? "assistant" };
  }
  if (input.type === "message_end") {
    if (input.message?.role !== "assistant") return undefined;
    return { type: "message_end", segment: segmentOf(input.message) ?? "assistant" };
  }

  if (input.type === "message_update") {
    const update = input.assistantMessageEvent;
    if (update === undefined) return undefined;
    const index = typeof update.contentIndex === "number" ? update.contentIndex : 0;
    const segment = segmentOf(input.message);
    const segmentPart = segment === undefined ? {} : { segment };
    if (update.type === "thinking_start") return { type: "thinking", index, text: "", ...segmentPart };
    if (update.type === "thinking_delta") return { type: "thinking", index, text: update.delta ?? "", ...segmentPart };
    if (update.type === "thinking_end") return { type: "thinking_end", index, ...segmentPart };
    if (update.type === "text_delta") return { type: "delta", index, text: update.delta ?? "", ...segmentPart };
    if (update.type === "toolcall_end") {
      const call = update.toolCall;
      if (typeof call?.id !== "string" || typeof call.name !== "string") return undefined;
      return { type: "tool_call", index, id: call.id, name: call.name, arguments: call.arguments ?? {}, ...segmentPart };
    }
    return undefined;
  }

  if (input.type === "auto_retry_start") {
    return {
      type: "retrying",
      attempt: typeof input.attempt === "number" ? input.attempt : 0,
      maxAttempts: typeof input.maxAttempts === "number" ? input.maxAttempts : 0,
      delayMs: typeof input.delayMs === "number" ? input.delayMs : 0,
      message: typeof input.errorMessage === "string" ? input.errorMessage : "",
    };
  }
  if (input.type === "auto_retry_end") {
    return {
      type: "retry_end",
      success: input.success === true,
      ...(typeof input.attempt === "number" ? { attempt: input.attempt } : {}),
      ...(typeof input.finalError === "string" && input.finalError !== "" ? { finalError: input.finalError } : {}),
    };
  }

  if (input.type === "tool_execution_start") {
    if (typeof input.toolCallId !== "string" || typeof input.toolName !== "string") return undefined;
    return { type: "tool_start", id: input.toolCallId, name: input.toolName, arguments: input.args ?? {} };
  }
  if (input.type === "tool_execution_update") {
    if (typeof input.toolCallId !== "string") return undefined;
    return { type: "tool_update", id: input.toolCallId, ...peerSessionIdOf(input.partialResult) };
  }

  if (input.type === "tool_execution_end") {
    if (typeof input.toolCallId !== "string") return undefined;
    const { text, truncated } = toolResultText(input.result);
    const images = toolResultImages(input.result);
    return {
      type: "tool_result", id: input.toolCallId, isError: input.isError === true, text, truncated,
      ...(images.length > 0 ? { images } : {}),
      ...(typeof input.durationMs === "number" ? { durationMs: input.durationMs } : {}),
    };
  }

  if (input.type === "compaction_start" || input.type === "compaction_end") {
    const reason = compactionReasonOf(input.reason);
    if (reason === undefined) return undefined;
    if (input.type === "compaction_start") {
      return { type: "compaction", phase: "start", reason, ...(reason === "overflow" ? { overflow: true } : {}) };
    }
    // end：Pi 的契约是 `result` 有值 = 成功；否则看 aborted  / errorMessage
    // （agent-session.d.ts:75-81）。失败时 errorMessage 可能缺（比如被 abort），
    // 所以“失败”的判定是 `result === undefined && aborted !== true`。
    const aborted = input.aborted === true;
    const hasResult = input.result !== undefined && input.result !== null;
    const ok = hasResult && !aborted;
    const errorMessage = typeof input.errorMessage === "string" && input.errorMessage.trim() !== ""
      ? input.errorMessage.trim()
      : undefined;
    const tokensBefore = hasResult ? tokensBeforeOf(input.result) : undefined;
    return {
      type: "compaction",
      phase: "end",
      reason,
      ok,
      aborted,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
    };
  }

  return undefined;
}

/** Pi 的压缩 retry 分类（agent-session.d.ts:64）；未知值不猜。 */
function compactionReasonOf(raw: unknown): "manual" | "threshold" | "overflow" | undefined {
  return raw === "manual" || raw === "threshold" || raw === "overflow" ? raw : undefined;
}

/** `CompactionResult.tokensBefore`（compaction.d.ts）—— 只在成功时有意义。 */
function tokensBeforeOf(result: unknown): number | undefined {
  const value = (result as { tokensBefore?: unknown } | null)?.tokensBefore;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
