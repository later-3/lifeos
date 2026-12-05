import type { Block } from "../views/Message.tsx";
import { nonEmptyId } from "./peer-handle.ts";

/**
 * 流式块归并（纯函数，供 App 的 SSE 处理与单测使用）。
 *
 * 2026-10-22 修正：Pi 的一次 turn 可以有多条 assistant message；`contentIndex` 是**消息内**序号。
 * 因此状态按 assistant message 分段：段内按 contentIndex 排块，段间按到达顺序；禁止跨段共用槽位。
 * 事实源仍是会话 JSONL：run 结束后 App 用 loadMessages 全量刷新，这里只管"跑的时候看得见"。
 */

export type StreamEvent =
  | { type: "message_start"; segment: string }
  | { type: "message_end"; segment: string }
  | { type: "thinking"; index: number; text: string; segment?: string }
  | { type: "thinking_end"; index: number; segment?: string }
  | { type: "delta"; index: number; text: string; segment?: string }
  | { type: "tool_call"; index: number; id: string; name: string; arguments: unknown; segment?: string }
  | { type: "tool_start"; id: string; name: string; arguments: unknown }
  /**
   * 工具执行中的进度。`peerSessionId` 只有 `lifeos_ask` / `lifeos_send` 会给。
   *
   * 后端在 ask/send **拿到对端会话 id 之后、`runTurn` 之前**调一次 `onUpdate({ details: { sessionId } })`，
   * `tool_execution_update` 就带着它下来了（`src/stream-events.ts` 的 `peerSessionIdOf()`）。
   * 这是「查看对话过程」能在工具运行期间就出现的**唯一**依据：`tool_result` 落地之前，
   * 前端本来没有任何办法知道这条调用产生了哪条对端会话（实测 ask 阻塞 10–30 分钟，Task 0034 · P1）。
   */
  | { type: "tool_update"; id: string; peerSessionId?: string }
  | { type: "tool_result"; id: string; isError: boolean; text: string; truncated: boolean; durationMs?: number; images?: Array<{ data: string; mimeType: string }> }
  /**
   * 一条 user 消息落盘（Task 0030，与后端 `src/stream-events.ts` 同名同义）：
   * 回执/排队下发写入的那条 user 消息到达。**App 在流状态机之前拦截它**（`api/user-message.ts`）——
   * 它不是 assistant 段，不进块归并（frontend/code.md 2.7 的段模型边界）。
   */
  | { type: "user_message"; text: string; speaker?: { kind: "user" } | { kind: "agent"; agentId: string; name?: string; via?: string } }
  | { type: "retrying"; attempt: number; maxAttempts: number; delayMs: number; message: string }
  | { type: "retry_end"; success: boolean; attempt?: number; finalError?: string }
  /**
   * 上下文压缩（Task 0041 · P2）。与后端 `src/stream-events.ts` 的同名事件一一对应。
   *
   * 形状定义在 `api/compaction-state.ts`（那里才是它的消费者），这里只把它纳入流事件的联合，
   * 让 `AgentEvent` 能收窄到这个类型。
   */
  | { type: "compaction"; phase: "start" | "end"; reason: "manual" | "threshold" | "overflow"; overflow?: boolean; ok?: boolean; aborted?: boolean; errorMessage?: string; tokensBefore?: number };

/** 界面上的"正在干什么"阶段（工作指示文案由 Message.tsx 决定）。 */
export type Phase = "waiting" | "thinking" | "tool" | "text";

export type StreamSlot = { index: number; block: Block };
export type StreamSegment = { key: string; slots: StreamSlot[]; live: boolean };
export type StreamState = { segments: StreamSegment[]; phase: Phase; activeTool?: string };

export function createStreamState(): StreamState {
  return { segments: [], phase: "waiting" };
}

/** 文本块拼接（App 用它同步 Message.text；只取 text 块，不掺思考/工具）。 */
export function textOfBlocks(blocks: Block[]): string {
  return blocks
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("");
}

/** 最终回答 = 最后一段 text；过程文本仍保留在 blocks 里，不伪装成最终答案。 */
export function finalTextOfStream(state: StreamState): string {
  for (let i = state.segments.length - 1; i >= 0; i -= 1) {
    const text = textOfBlocks(state.segments[i]?.slots.map((slot) => slot.block) ?? []);
    if (text.trim() !== "") return text;
  }
  return "";
}

export function blocksOfStream(state: StreamState): Block[] {
  return state.segments.flatMap((segment) => segment.slots.map((slot) => slot.block));
}

function insertAt(slots: StreamSlot[], index: number, block: Block): StreamSlot[] {
  let at = slots.findIndex((slot) => slot.index > index);
  if (at < 0) at = slots.length;
  return [...slots.slice(0, at), { index, block }, ...slots.slice(at)];
}

const makeBlock = (kind: "text" | "thinking", text: string): Block =>
  kind === "text" ? { type: "text", text } : { type: "thinking", text, live: true };

function closeSegment(segment: StreamSegment): StreamSegment {
  return {
    ...segment,
    live: false,
    slots: segment.slots.map((slot) => ({
      ...slot,
      block: slot.block.type === "thinking" && slot.block.live === true ? { ...slot.block, live: false } : slot.block,
    })),
  };
}

/** 找到/创建事件所属段。有 segment 键就按它找；没有就用当前最后一段（兼容旧测试/旧事件）。 */
function withSegment(state: StreamState, key?: string): { state: StreamState; index: number } {
  if (key !== undefined) {
    const existing = state.segments.findIndex((segment) => segment.key === key);
    if (existing >= 0) return { state, index: existing };
    const segments = [...state.segments.map(closeSegment), { key, slots: [], live: true }];
    return { state: { ...state, segments }, index: segments.length - 1 };
  }
  if (state.segments.length > 0) return { state, index: state.segments.length - 1 };
  const segments: StreamSegment[] = [{ key: "segment-0", slots: [], live: true }];
  return { state: { ...state, segments }, index: 0 };
}

function runningToolName(state: StreamState): string | undefined {
  for (const segment of state.segments) {
    for (const slot of segment.slots) {
      if (slot.block.type === "toolCall" && slot.block.running === true) return slot.block.name;
    }
  }
  return undefined;
}

function findTool(state: StreamState, id: string): { segment: number; slot: number } | undefined {
  for (let segment = 0; segment < state.segments.length; segment += 1) {
    const slot = state.segments[segment]!.slots.findIndex((item) => item.block.type === "toolCall" && item.block.id === id);
    if (slot >= 0) return { segment, slot };
  }
  return undefined;
}

function updateBlock(state: StreamState, segmentIndex: number, slotIndex: number, update: (block: Block) => Block): StreamState {
  const segment = state.segments[segmentIndex];
  if (segment === undefined || segment.slots[slotIndex] === undefined) return state;
  const slots = [...segment.slots];
  slots[slotIndex] = { ...slots[slotIndex]!, block: update(slots[slotIndex]!.block) };
  const segments = [...state.segments];
  segments[segmentIndex] = { ...segment, slots };
  return { ...state, segments };
}

export function applyStreamEvent(state: StreamState, event: StreamEvent): StreamState {
  if (event.type === "message_start") {
    // 新 assistant message：旧段先收口；段内 contentIndex 从 0 重新开始，绝不与旧段共用槽位。
    const segments = state.segments.map(closeSegment);
    return { ...state, segments: [...segments, { key: event.segment, slots: [], live: true }], phase: "waiting", activeTool: undefined };
  }

  if (event.type === "message_end") {
    const index = state.segments.findIndex((segment) => segment.key === event.segment);
    const target = index >= 0 ? index : state.segments.length - 1;
    if (target < 0) return state;
    const segments = [...state.segments];
    segments[target] = closeSegment(segments[target]!);
    const running = runningToolName({ ...state, segments });
    return { ...state, segments, phase: running === undefined ? "waiting" : "tool", ...(running === undefined ? { activeTool: undefined } : { activeTool: running }) };
  }

  if (event.type === "thinking" || event.type === "delta") {
    const kind = event.type === "delta" ? "text" : "thinking";
    const phase: Phase = kind === "text" ? "text" : "thinking";
    const scoped = withSegment(state, event.segment);
    const segment = scoped.state.segments[scoped.index]!;
    const at = segment.slots.findIndex((slot) => slot.index === event.index);
    let slots: StreamSlot[];
    if (at < 0) {
      slots = insertAt(segment.slots, event.index, makeBlock(kind, event.text));
    } else {
      const current = segment.slots[at]!.block;
      const text = current.type === kind ? current.text + event.text : event.text;
      slots = [...segment.slots];
      slots[at] = { index: event.index, block: makeBlock(kind, text) };
    }
    const segments = [...scoped.state.segments];
    segments[scoped.index] = { ...segment, live: true, slots };
    return { ...scoped.state, segments, phase };
  }

  if (event.type === "thinking_end") {
    const scoped = withSegment(state, event.segment);
    const segment = scoped.state.segments[scoped.index]!;
    const at = segment.slots.findIndex((slot) => slot.index === event.index && slot.block.type === "thinking");
    if (at < 0) return scoped.state;
    return updateBlock(scoped.state, scoped.index, at, (block) => block.type === "thinking" ? { ...block, live: false } : block);
  }

  if (event.type === "tool_call") {
    const scoped = withSegment(state, event.segment);
    const segment = scoped.state.segments[scoped.index]!;
    const existing = segment.slots.findIndex((slot) => slot.block.type === "toolCall" && slot.block.id === event.id);
    const slots = existing >= 0
      ? segment.slots.map((slot, index) => index === existing && slot.block.type === "toolCall"
        ? { ...slot, block: { ...slot.block, name: event.name, arguments: event.arguments, running: true } }
        : slot)
      : insertAt(segment.slots, event.index, { type: "toolCall", id: event.id, name: event.name, arguments: event.arguments, running: true });
    const segments = [...scoped.state.segments];
    segments[scoped.index] = { ...segment, live: true, slots };
    return { ...scoped.state, segments, phase: "tool", activeTool: event.name };
  }

  if (event.type === "tool_start") {
    const found = findTool(state, event.id);
    if (found !== undefined) {
      return {
        ...updateBlock(state, found.segment, found.slot, (block) => block.type === "toolCall" ? { ...block, name: event.name, arguments: event.arguments, running: true } : block),
        phase: "tool", activeTool: event.name,
      };
    }
    // toolcall_end 没到/丢失时，工具执行事件本身也要能画出块；放在当前段末尾。
    const scoped = withSegment(state);
    const segment = scoped.state.segments[scoped.index]!;
    const nextIndex = Math.max(-1, ...segment.slots.map((slot) => slot.index)) + 1;
    const segments = [...scoped.state.segments];
    segments[scoped.index] = {
      ...segment, live: true,
      slots: [...segment.slots, { index: nextIndex, block: { type: "toolCall", id: event.id, name: event.name, arguments: event.arguments, running: true } }],
    };
    return { ...scoped.state, segments, phase: "tool", activeTool: event.name };
  }

  if (event.type === "tool_update") {
    const found = findTool(state, event.id);
    if (found === undefined) return state;
    /*
     * 对端会话句柄：**只在有值时写**。两件不能做的事：
     *
     *  1. 不能写 `{ ...block, peerSessionId: event.peerSessionId }` —— 老事件（没有该字段）会让这个键
     *     以 `undefined` 存在，而前一条带值的 update 之后再收到不带值的 update 时，会把**已有的值冲掉**。
     *  2. 不能把空串当有值 —— 后端 `peerSessionIdOf()` 用的就是 `!== ""`，两边口径必须一致，
     *     否则 `canOpenPeer` 会为 `""` 变真，点开是一条不存在的会话（`404 entry_not_found` 那一族）。
     *     这条口径现在只有一处：`peer-handle.ts` 的 `nonEmptyId()`（渲染层也调它）。
     */
    const peer = nonEmptyId(event.peerSessionId);
    return {
      ...updateBlock(state, found.segment, found.slot, (block) => block.type === "toolCall"
        ? { ...block, running: true, ...(peer !== undefined ? { peerSessionId: peer } : {}) }
        : block),
      phase: "tool",
    };
  }

  if (event.type === "tool_result") {
    const found = findTool(state, event.id);
    if (found === undefined) return state;
    const updated = updateBlock(state, found.segment, found.slot, (block) => block.type === "toolCall"
      ? {
          ...block, running: false, result: event.text, isError: event.isError,
          ...(event.truncated ? { truncated: true } : {}),
          ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
          ...(event.images !== undefined && event.images.length > 0 ? { images: event.images } : {}),
        }
      : block);
    const running = runningToolName(updated);
    return { ...updated, phase: running === undefined ? "waiting" : "tool", ...(running === undefined ? { activeTool: undefined } : { activeTool: running }) };
  }

  return state;   // retrying/retry_end：由状态条单独处理
}

/** 工具参数里最能说明"这一步在干什么"的字段（键名取自 Pi 各工具的真实参数）。 */
export function argPreview(toolName: string, args: unknown): string {
  const record = (args ?? {}) as Record<string, unknown>;
  const first = (...keys: string[]): string | undefined => {
    for (const key of keys) { const value = record[key]; if (typeof value === "string" && value !== "") return value; }
    return undefined;
  };
  const inline = first("command") ?? first("path", "pattern", "query") ?? first("content") ?? "";
  const extra = first("pattern") !== undefined && first("path") !== undefined ? ` ${String(record.pattern)}` : "";
  if (toolName === "edit") { const edits = record.edits; return `${String(record.path ?? "")}${Array.isArray(edits) ? ` · ${edits.length} 处` : ""}`; }
  if (toolName === "write") return `${String(record.path ?? "")} · ${typeof record.content === "string" ? record.content.length : 0} 字符`;
  // 与其他 Agent 对话（Task 0013 · M1）：摘要 = "→ 目标Agent · 消息首句"
  if (toolName === "lifeos_ask" || toolName === "lifeos_send") {
    const agent = String(record.agent ?? "");
    const message = typeof record.message === "string" ? record.message.replace(/\s+/g, " ").trim() : "";
    const short = message.length > 60 ? `${message.slice(0, 60)}…` : message;
    return agent === "" ? short : `→ ${agent}${short === "" ? "" : ` · ${short}`}`;
  }
  if (toolName === "grep" || toolName === "find") return `${String(record.pattern ?? "")}${record.path === undefined ? "" : ` @ ${String(record.path)}`}`;
  return `${inline}${extra}`.trim();
}

/**
 * 用**服务端已生成的部分**播种流式状态（Task 0028 · P6）。
 *
 * ## 为什么需要（用户 2026-11-19："先回复了一些内容，突然一下没了，然后又是新的"）
 *
 * 跑到一半才打开会话（或断线重连、切回正在跑的会话）时：
 *  - `loadMessages` 拿到该轮**已生成的部分**（服务端事实）；
 *  - 而 `streamRef`（客户端状态机）是空的 —— 它只有"我到了之后收到的事件"。
 *
 * 下一个 delta 到达时，`blocksOfStream(next)` 只包含**新事件**造出来的块，
 * 一替换就把打开之前的正文整体抹掉。屏幕上表现为"内容突然消失，然后从头开始长"。
 *
 * ## 做法
 *
 * 把服务端块按下标放进**第一个 segment**（用真实 segment 键），之后同一个 contentIndex 的
 * 增量就自然接在既有文本后面（`applyStreamEvent` 的 `text + delta` 分支）。
 *
 * ## 边界（必须守住）
 *
 * - **必须** 只播种一次（调用方播种后立即清掉种子）：重复播种会让文本翻倍。
 * - **必须** 不播种 `deferred` 思考块 —— 它的正文还没取回来（`text: ""`），
 *   播种进去等于给了一个"空正文 + 真实下标"的块，用户展开时才会补上。
 * - **必须** 纯函数：不碰 DOM、不碰 React，可被 node 测试穷举。
 */
export function seedStreamState(blocks: readonly Block[], segmentKey?: string): StreamState {
  /*
   * `deferred` 思考块不进种子（注释里早就写了"必须不播种"，代码此前没实现）：
   * 它的正文是空串，播进去等于给了一个"空正文 + 真实下标"的块 ——
   * 而流式期它会因为 `turnLive` 自动展开，于是立刻发一条取数请求。
   * 一轮里几十个 deferred 块同时这样，就是"一屏正在取 + 页面卡死"的直接来源。
   * 跳过它不影响正确性：正文本来就要靠 delta 追加（`thinking` 事件照常建块）。
   */
  const slots: StreamSlot[] = blocks
    .map((block, index) => ({ block, index }))                       // 先带上**服务端原下标**
    .filter((item) => !(item.block.type === "thinking" && item.block.deferred === true))
    .map((item) => ({ index: item.index, block: item.block }));      // 过滤后仍用原下标：增量按 contentIndex 对位
  return {
    segments: [{ key: segmentKey ?? "seed", slots, live: true }],
    phase: slots.some((slot) => slot.block.type === "thinking") ? "thinking" : slots.length > 0 ? "text" : "waiting",
  };
}
