/**
 * 「这条工具调用指向哪条对端会话」——**前端的唯一判定**（Task 0034 · P1）。
 *
 * ## 为什么要收成纯函数（reviewer 0005 · P2-5）
 *
 * "空串 = 没有"这条口径此前散在三处：后端 `peerSessionIdOf()`（`src/stream-events.ts`，已设防）、
 * 流式落块 `hasPeer`（已设防）、渲染层 `Message.tsx`（**只判 `undefined`**，靠上游过滤来保证）。
 * 上游哪天松一格，`canOpenPeer` 就会为 `""` 变真 —— 点开是一条**不存在**的会话
 * （`404 entry_not_found` 那一族）。
 *
 * 现在"非空才算有"只有 `nonEmptyId()` 一处（`specs/code/api/api.md` 2.7），
 * 流式落块与渲染层都调它；后端同名判定的口径写在 `src/stream-events.ts`（那边读的是 Pi 的 details，
 * 跨语言边界各一份，但规则注释互相指认）。
 *
 * ## 渲染侧的取值优先级
 *
 * 1. 后端给的结构化字段 `block.peerSessionId`（**非空**才算有）；
 * 2. 老会话兜底：从工具结果文本里取 `session: <uuid>` / `session <uuid>`
 *    （后端加字段之前落盘的历史；曾经只认后者，后端改成带冒号之后入口静默消失 16 天）。
 */
const PEER_SESSION_IN_RESULT = /session:?\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;

/**
 * 「这个值算不算一个真的句柄」：非空字符串才算。
 *
 * 为什么不是 `!== undefined`：空串是一个**看起来有值**的缺失，最容易被判成"有"
 * （后端 `peerSessionIdOf` 与前端落块都必须用同一条）。
 */
export function nonEmptyId(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** 渲染层：从这个工具块取出对端会话 id（结构化字段优先，文本正则只兜老会话）。 */
export function peerSessionIdFromBlock(block: { peerSessionId?: string | undefined; result?: string | undefined }): string | undefined {
  const direct = nonEmptyId(block.peerSessionId);
  if (direct !== undefined) return direct;
  if (typeof block.result !== "string" || block.result === "") return undefined;
  return nonEmptyId(PEER_SESSION_IN_RESULT.exec(block.result)?.[1]);
}
