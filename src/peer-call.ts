// 「这条工具调用产生了哪条对端会话」的**落盘载体**（Task 0034 · P1 · P0-1）。
//
// ## 为什么需要它（reviewer 0005 / P1 检视，2026-11-24）
//
// 运行期唯一的句柄来源是 `tool_execution_update`，而 Pi **只 emit、不落盘**
//（`pi/packages/agent/src/agent-loop.ts:779-789` 的 `emitToolExecutionUpdate`、
//  `:930-949` 的 `createToolResultMessage` 取的是 `finalized.result`，`partialResult` 不进 messages）。
// 读路径（`messagesOf`）此前只能从 `toolResult.details` 取句柄，而 toolResult 要等工具**返回**才有 ——
// `lifeos_ask` 实测阻塞 10–30 分钟。于是"刷新 / 切走再切回 / 断线重连"之后，运行中的那条 ask
// **没有句柄**，「查看对话过程」不存在。用户的原话正是"好像有一段时间可以，现在又不行"。
//
// 修法：工具在拿到对端 sessionId 的那一刻，除了 `onUpdate`（事件路径）之外，
// 再写一条 plain custom 条目（读路径）。两条路径从此能落到同一个事实上。
//
// ## 为什么是 plain custom 条目
//
// - 立即落盘（`session-manager.ts:1290` 的 `appendCustomEntry` → `_appendEntry` → `_persist`）；
// - 不是消息：不进界面消息、不进 `session-rows` 的 counts（只数四种 role）；
// - 不进模型上下文（`sessionEntryToContextMessages` 对 plain custom 返回 `[]`）。
//
// ## 与 turn-origin 的区别
//
// `lifeos_turn_origin` 是"**下一轮**谁说的"（按条目顺序配对下一条 user）；
// 这里是"**这一次工具调用**的对端是谁"（按 `toolCallId` 精确配对）。配对键不同，不能合并。
//
// ## 权威仍然是 toolResult
//
// 本条目只是"结果还没回来"时的补位。工具返回后 `toolResult.details` 是权威，
// 两者冲突时以 result 为准（`messagesOf` 里显式覆盖）。
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { log } from "./logging.ts";
import { peerSessionIdOf } from "./stream-events.ts";

/** 会话里记录"这次工具调用的对端会话"的自定义条目类型。 */
export const PEER_CALL_ENTRY = "lifeos_peer_call";

/** 落盘形状（读侧全部可选：容忍老数据与坏行）。 */
export type StoredPeerCall = {
  toolCallId?: unknown;
  peerAgentId?: unknown;
  sessionId?: unknown;
  /**
   * 这条调用是**哪个方向**的对端（Task 0007）。
   *
   * 两代调用写法形状相同、方向相反：派活（向下，目标是我的子会话）与回执（`"back"`，向上，目标是派活给我的人）。
   * 没有这个字段时读侧分不出 —— 子边读法（`child-link.ts`）只能靠"父是谁"兜底，而存量数据没有父信息时就出错。
   */
  direction?: unknown;
  at?: unknown;
};

/** 解析出来的条目：`toolCallId` 与 `sessionId` 缺一不可（缺了就配不上，宁可当作没有）。 */
export type PeerCall = { toolCallId: string; sessionId: string; peerAgentId?: string; direction?: "back" };

/**
 * 写会话条目的能力（结构性类型，不依赖具体类声明）。
 *
 * 用 `SessionManager` 的公开方法签名取"写一条 custom entry"这一件：
 * 这样测试可以直接传一个假 writer，不必造整个 SessionManager。
 */
export type SessionEntryWriter = Pick<SessionManager, "appendCustomEntry">;

/**
 * 进度回调 `details` 的唯一形状（reviewer 0005 · P2-4）。
 *
 * 为什么要一个显式类型而不是内联对象字面量：`defineTool` 的 `TDetails` 默认 `unknown`，
 * 于是 `details: { sessionid: 12345 }`（键名拼错 + 类型也错）**能通过 tsc**，只有运行时测试才抓得到。
 * 收敛成这一个构造器之后，键名或类型写错就编译不过。
 */
export type PeerProgressDetails = { agent: string; sessionId: string };

/**
 * 两个 peer 工具的 `TDetails`（**同时约束进度与最终回执**，reviewer 0005 · r2 · P2-r3）。
 *
 * 为什么不是单纯的 `PeerProgressDetails`：Pi 的类型里 `onUpdate` 与 `execute` 的返回值**共用同一个
 * `TDetails`**（`AgentToolUpdateCallback<TDetails>` 与 `Promise<AgentToolResult<TDetails>>`），
 * 而最终回执还要带 `conversationCreated` / `timedOut` / 快照等字段。只给进度形状会让 result 编不过。
 *
 * 为什么加上 `& Record<string, unknown>`：这样**任何**内联 `details` 字面量都必须至少带
 * `agent` 与 `sessionId` —— 直接写 `onUpdate?.({ details: { sessionid: 12345 } })` 会编译不过
 * （实测：不加这层时后端 tsc 仍 0 错，见 reviewer 的 `r2-tsc-inline-peerdetails.txt`）。
 *
 * ⚠️ **它挡不住什么**（reviewer 0005 · r3 · P2-s2，实测）：带对必填键但**额外拼错一个键**
 * （`{ agent, sessionId, sessionid: 12345 }`）仍然编译得过 —— `Record<string, unknown>` 允许任意额外键。
 * 要真封住得把字段列精确（去掉 `Record`），但那会牵动回执侧（`conversationCreated` / `timedOut` / 快照字段），
 * 属于"P1 收口前不动"的范围。当前这一层的价值是**挡住最常见的错法**（只写进度、键名拼错），
 * 不是完整封闭。**复核触发**：回执形状稳定下来（P6 回执瘦身之后）→ 那时把两个工具的 details 拆成
 * `PeerProgressDetails`（onUpdate）与 `PeerReceiptDetails`（return）两个精确类型。
 */
export type PeerToolDetails = PeerProgressDetails & Record<string, unknown>;

export function peerProgressDetails(agent: string, sessionId: string): PeerProgressDetails {
  return { agent, sessionId };
}

/**
 * 把 `lifeos_peer_call` 条目的 data 解析成可配对的形式。
 *
 * 「空串算没有」这条口径**不在这里再写一遍**：交给 `peerSessionIdOf()`（`src/stream-events.ts`），
 * 它是全仓唯一一处判定（`specs/code/api/api.md` 2.7）。这里只是把"条目的 data"包成它认识的形状。
 */
export function peerCallOf(data: unknown): PeerCall | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const stored = data as StoredPeerCall;
  const toolCallId = typeof stored.toolCallId === "string" && stored.toolCallId !== "" ? stored.toolCallId : undefined;
  const { peerSessionId } = peerSessionIdOf({ details: data });
  if (toolCallId === undefined || peerSessionId === undefined) return undefined;
  const peerAgentId = typeof stored.peerAgentId === "string" && stored.peerAgentId !== "" ? stored.peerAgentId : undefined;
  // 只认字面量 `"back"`：没定义过的值当作没有方向（不猜），与其它字段的"空串算没有"同一纪律。
  const direction = stored.direction === "back" ? "back" as const : undefined;
  return {
    toolCallId,
    sessionId: peerSessionId,
    ...(peerAgentId !== undefined ? { peerAgentId } : {}),
    ...(direction !== undefined ? { direction } : {}),
  };
}

/** 投影里的条目形状（只用到 `sourceEntry`）。 */
type ProjectedEntryLike = { sourceEntry?: unknown };

/**
 * 从会话投影里收集「toolCallId → 对端会话 id」（读路径的补位来源）。
 *
 * 为什么不顺手在消息循环里边扫边用：`lifeos_peer_call` 写在工具**执行期间**，
 * 位置在 assistant（含 toolCall）**之后**、toolResult **之前**。而 ask 的 result 可能
 * 10–30 分钟才到，甚至永远不到（用户切走 / 进程重启）。先收集成 Map、循环结束后统一补，
 * 与"结果回来没"解耦。
 *
 * 已知边界：压缩（compaction）之后，被摘要掉的条目不在投影里 —— 那条调用的补位随之消失。
 * 这是可接受的降级（压缩本身即"更早历史不再进上下文"），不额外补偿。
 */
export function peerCallsOf(entries: ReadonlyArray<ProjectedEntryLike>): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of entries) {
    const source = entry.sourceEntry as { type?: unknown; customType?: unknown; data?: unknown } | undefined;
    if (source?.type !== "custom" || source.customType !== PEER_CALL_ENTRY) continue;
    const call = peerCallOf(source.data);
    if (call !== undefined) out.set(call.toolCallId, call.sessionId);
  }
  return out;
}

/**
 * 落一条 `lifeos_peer_call`（工具调用发起时调用一次）。
 *
 * **永不抛**：写会话失败不能把一次 ask/send 打断（与 `appendTurnOrigin` 同一纪律：
 * `agent-host.ts` 那边同样 try/catch + warn）。缺 writer（老调用 / 测试构造的 ctx）时直接跳过。
 */
export function appendPeerCall(
  writer: SessionEntryWriter | undefined,
  call: { toolCallId: string; peerSessionId: string; peerAgentId?: string; direction?: "back" },
): void {
  if (writer === undefined) return;
  const toolCallId = call.toolCallId.trim();
  const sessionId = call.peerSessionId.trim();
  if (toolCallId === "" || sessionId === "") return;   // 配不上的条目没有意义，不写垃圾数据
  const peerAgentId = call.peerAgentId?.trim();
  try {
    writer.appendCustomEntry(PEER_CALL_ENTRY, {
      toolCallId,
      sessionId,
      ...(peerAgentId !== undefined && peerAgentId !== "" ? { peerAgentId } : {}),
      // 方向只写**定义过**的那一种：派活（向下）保持无字段，存量读法零变化。
      ...(call.direction === "back" ? { direction: "back" } : {}),
      at: new Date().toISOString(),
    });
  } catch (error) {
    void log.warn("peer-call", "appendPeerCall", "写 lifeos_peer_call 失败（不影响本次调用）", {
      details: { toolCallId, message: error instanceof Error ? error.message : String(error) },
    });
  }
}
