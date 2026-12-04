/**
 * 工具块取正文时用哪个 entry（0049-follow · 2026-12-04）。
 *
 * 缺陷：折叠模式下 blocks 是**整轮合并块**，工具块可能来自本轮第 2/N 条 assistant
 * entry；旧实现用渲染宿主的 messageId 当 entryId 查 → 后端 `tool_call_not_found`
 * → 用户看到「这条记录里没有这个工具调用」（2026-12-04 用户实测）。
 * 与思考块的同族缺陷（0028 · R4），修法同族：原点优先。
 */
import type { ThinkingOrigin } from "./thinking-origin";

/**
 * 取正文用的 entryId：**块自己的宿主 entry**（origin.entryId）优先；
 * 没有原点（未折叠，块本来就属于本条消息）才退回 messageId。
 * 两个都没有 → undefined（不发请求）。
 */
export function toolEntryIdOf(
  origin: ThinkingOrigin | undefined,
  messageId: string | undefined,
): string | undefined {
  const fromOrigin = origin?.entryId;
  if (fromOrigin !== undefined && fromOrigin !== "") return fromOrigin;
  if (messageId !== undefined && messageId !== "") return messageId;
  return undefined;
}
