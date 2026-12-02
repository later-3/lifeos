/**
 * 工具正文按需取（Task 0044 · P1）。
 *
 * 会话详情用 `?deferToolPayload=1` 时，`arguments` 只下发折叠行预览、
 * `result` 换成 `resultLength`。用户**展开**某个工具块时才走这里取回全文。
 *
 * ## 规则（与 thinking 同一套，但**额度独立**）
 *
 * - 并发上限 3：一屏可能有几十个折叠工具块，用户连点几个不该占满 6 条同源连接
 *   （`specs/code/frontend/code.md` 2.38）；
 * - 同 key 去重：主对话与侧边栏同时展开同一个块只发一次；
 * - **额度与 thinking 分开**：一屏思考展开不该把工具正文的槽位吃光，反过来也一样 ——
 *   两者是互相独立的用户动作。
 *
 * ## 为什么 key 是 entryId + callId
 *
 * 一条 assistant entry 里可以有多个 toolCall（实测单轮最多 312 个），
 * 只按 entryId 去重会让同一条消息里的不同工具共用一次请求 —— 拿回的是错的正文。
 */
import { createFetchQueue } from "./fetch-queue.ts";

/** 同时在飞的工具正文请求上限。3 = 一半连接额度，与会话详情错开。 */
export const TOOL_PAYLOAD_LIMIT = 3;

const queue = createFetchQueue(TOOL_PAYLOAD_LIMIT);

/** 取回的结果（与后端 `GET …/entries/:entryId/tool/:callId` 的响应同形）。 */
export type ToolPayload = {
  entryId: string;
  callId: string;
  /** 完整参数（裁剪前的那份）。 */
  arguments: unknown;
  /** 完整结果正文；工具没有产出结果时缺省。 */
  result?: string;
  resultLength?: number;
};

export class ToolPayloadError extends Error {
  constructor(readonly kind: "not_found" | "network" | "server", message: string) {
    super(message);
    this.name = "ToolPayloadError";
  }
}

/**
 * 取回一个工具调用的完整正文。
 *
 * 失败分类只分三种，与 `api/failure-text.ts` 的九类不同 —— 这里是**按需取数**，
 * 用户能做的只有"重试"与"算了"，细分没有意义。
 */
export async function loadToolPayload(
  agentId: string,
  sessionId: string,
  entryId: string,
  callId: string,
  signal?: AbortSignal,
): Promise<ToolPayload> {
  const key = `${agentId}/${sessionId}/${entryId}/${callId}`;
  return queue.run(key, async () => {
    const url = `/api/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}`
      + `/entries/${encodeURIComponent(entryId)}/tool/${encodeURIComponent(callId)}`;
    let response: Response;
    try {
      response = await fetch(url, signal !== undefined ? { signal } : {});
    } catch (error) {
      throw new ToolPayloadError("network", error instanceof Error ? error.message : "取不回工具正文");
    }
    if (response.status === 404) {
      /*
       * 404 有**三种**，不能糊成一句（`specs/code/api/api.md` 2.3：失败归因要正确分类）。
       *
       * 实测（2026-12-02 用户截图「这条工具记录已经不在了」）：后端区分
       * `session_not_found` / `entry_not_found` / `tool_call_not_found`，而前端把三者
       * 合并成同一句话 —— 排查时完全看不出是哪一种，等于把原因藏了。
       *
       * 三种病对应三种处置：会话没了要重新选会话，记录没了是数据问题，
       * callId 不在说明这条记录和前端拿到的块对不上（可能是旧投影）。
       */
      const body = await response.json().catch(() => undefined) as
        | { error?: { code?: string; message?: string } }
        | undefined;
      const code = body?.error?.code ?? "";
      const text = code === "session_not_found"
        ? "找不到这条会话（它可能已被移走）"
        : code === "entry_not_found"
          ? "这条记录已经不在了"
          : code === "tool_call_not_found"
            ? "这条记录里没有这个工具调用"
            : (body?.error?.message ?? "取不回工具正文");
      throw new ToolPayloadError("not_found", text);
    }
    if (!response.ok) {
      throw new ToolPayloadError("server", `取不回工具正文（HTTP ${response.status}）`);
    }
    const body = await response.json() as Partial<ToolPayload>;
    return {
      entryId, callId,
      arguments: body.arguments ?? {},
      ...(typeof body.result === "string" ? { result: body.result } : {}),
      ...(typeof body.resultLength === "number" ? { resultLength: body.resultLength } : {}),
    };
  });
}

/** 诊断与测试用。 */
export function toolPayloadQueueState(): { running: number; queued: number } {
  return queue.state();
}
