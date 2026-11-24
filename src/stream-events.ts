/**
 * Pi 会话事件 → 我们 SSE 的"流事件"（纯映射，供 agent-host 发布、单测断言）。
 *
 * 为什么要单独一层：Pi 的 `AgentSessionEvent` 有 30+ 种（生命周期、重试、压缩、队列……），
 * 会话区真正要"实时画出来"的只有四件事：思考增量、文本增量、工具调用、工具结果。
 * 未知类型一律忽略——不报错、不猜、不造事件。
 *
 * 事实源仍然是会话 JSONL：run 结束后前端会 `loadMessages` 全量刷新，
 * 这里的流事件只负责"跑的时候看得见"，允许有截断（见 MAX_RESULT_CHARS）。
 */

/** 工具结果预览上限：SSE 是长连接，一次工具结果可能几 MB（read 大文件），只推前 8KB 给界面。 */
export const MAX_RESULT_CHARS = 8000;

export type StreamEvent =
  // 一条 assistant message 的开始/结束：contentIndex 只在本段内有效，绝不跨段共用槽位。
  | { type: "message_start"; segment: string }
  | { type: "message_end"; segment: string }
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
  | { type: "retry_end"; success: boolean; attempt?: number; finalError?: string };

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
};

/** 一条 assistant message 的稳定键（Pi 给 timestamp；同一轮内唯一）。 */
function segmentOf(message: PiMessage | undefined): string | undefined {
  return typeof message?.timestamp === "number" ? `msg-${message.timestamp}` : undefined;
}

/** 映射一条 Pi 事件；不关心的事件返回 undefined（调用方直接跳过）。 */
export function toStreamEvent(event: unknown): StreamEvent | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const input = event as PiEvent;

  if (input.type === "message_start") {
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

  return undefined;
}
