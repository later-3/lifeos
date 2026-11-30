/**
 * 会话详情的**分页切片**（Task 0042 · P1-a）。
 *
 * ## 为什么抽成纯函数
 *
 * 这段逻辑原来内联在 `server.ts` 的路由里（`?tail=` / `?before=` / 压缩标记补回），
 * 于是它有两个问题：
 * 1. **测不到**：`test/compaction-card.test.mjs` 的 T9-4 只能"复刻"一遍裁剪逻辑再断言，
 *    复刻与实现会漂（这条用例本身就是在复刻）。
 * 2. **条件写错没人发现**：`markersBeforeWindow` 的判据是 `sliceStart !== 0`，
 *    这个条件对 `?tail=` 是对的、对 `?before=` 是错的 —— 每翻一页都补一次同一条标记，
 *    前端拼起来后同一个 `id` 出现 N 次（实测滚到顶 8 次：1 张卡变 8 张）。
 *
 * ## 三条规则（每条都对应一次实测）
 *
 * 1. **压缩标记只在首屏补回队首**（`before === undefined && tail !== undefined`）。
 *    补回的动机是：压缩卡在投影里是第一条，而 `?tail=200` 只取最后 200 条 → 卡片必然在窗口外，
 *    用户看到的仍是"历史从中间开始"（实测修复前 `?tail=200` → 压缩卡 0 条）。
 *    但 `?before=` 返回的更早一段**已经含**那条标记，再补就是重复。
 *    pi CLI 一次渲染整条 transcript，**根本没有"补回队首"这个动作**（它是我们分页方式的产物）。
 * 2. **游标是首条正文的 id，不是第一条返回项的 id** —— 补回的标记不算正文，
 *    否则下一轮的游标会指向标记，翻页原地打转。
 * 3. **游标失效报 409 而不是空页**：压缩/分支切换后 id 全变，静默返回空会让界面说
 *    "没有更早了"，而事实是"换了分支"。
 */

/** 一条消息只要能回答 `id` 与"是不是压缩标记"就够了（不依赖 `agent-host` 的完整类型）。 */
type PageItem = { id: string; blocks?: ReadonlyArray<{ type?: string }> | undefined };

export type PageSlice<T extends PageItem> = {
  /** 这一页要返回的消息（首屏可能含**前置**的压缩标记）。 */
  messages: T[];
  /** 这一页**正文**的首条在全会话里的下标（补回的标记不计入，否则缓存键里的下标会漂）。 */
  tailStart: number;
  /** 还没取到的更早部分。 */
  hasOlder: boolean;
  /** 传回 `?before=` 即取下一页；没有正文时为 `undefined`。 */
  olderCursor?: string;
  /** 本轮补回了几条压缩标记（观测用：正常值是 0 或 1）。 */
  markersPrepended: number;
};

/** 一条消息是不是压缩标记。 */
export function isCompactionMarker(item: PageItem): boolean {
  return (item.blocks ?? []).some((block) => block.type === "compaction");
}

/**
 * 计算一页。
 *
 * @param all    全会话消息（`messagesOf()` 的输出）
 * @param before `?before=`：取它**之前**的 `limit` 条；`undefined` = 首屏/全量
 * @param tail   `?tail=`：首屏只取最后 N 条；`undefined` = 全量（兼容既有调用方）
 * @returns 切片结果；游标不在 `all` 里时返回 `{ cursorNotFound: true }`
 */
export function pageSlice<T extends PageItem>(
  all: readonly T[],
  before: string | undefined,
  tail: number | undefined,
  limit = 200,
): PageSlice<T> | { cursorNotFound: true } {
  let sliceEnd = all.length;
  if (before !== undefined) {
    const index = all.findIndex((message) => message.id === before);
    if (index < 0) return { cursorNotFound: true };
    sliceEnd = index;
  }
  const full = before === undefined && tail === undefined;
  const sliceStart = full ? 0 : Math.max(0, sliceEnd - (tail ?? limit));
  const body = full && sliceEnd === all.length ? all.slice() : all.slice(sliceStart, sliceEnd);
  /*
   * 只在**首屏**（`?tail=` 且不是 `?before=`）补回窗口外的压缩标记。
   * 判据写在一处，别在路由里再抄一遍（抄一遍就会出现"分页也补"这种漂移）。
   */
  const markers = before !== undefined || sliceStart === 0
    ? []
    : all.slice(0, sliceStart).filter(isCompactionMarker);
  return {
    messages: markers.length === 0 ? body : [...markers, ...body],
    tailStart: sliceStart,
    hasOlder: sliceStart > 0,
    ...(body.length > 0 && body[0] !== undefined ? { olderCursor: body[0].id } : {}),
    markersPrepended: markers.length,
  };
}

/**
 * 前端把"更早一页"前置时的合并（Task 0042 · P1-b）。
 *
 * **按稳定 id 去重，且以 `existing` 为准**：`existing` 是最新取回的那一份（首屏或完整刷新），
 * `older` 是历史页；同 id 时旧的不许盖新的。
 *
 * 为什么两层都要去重（服务端 + 前端）：服务端保证"不再重复补标记"是**新**行为，
 * 而已经缓存/在飞的旧响应仍是重复的；且压缩后 `firstKeptEntryId` 可能落在窗口内，
 * 同一 entry 天然会出现在两页里。参考 dsh `conversation-assembler.ts:223-231`
 * 的 `prepend()`：它也是自己 `filter(entry => !inputs.has(entry.event.seq))`，不靠上游保证。
 */
export function mergeOlderPage<T extends { id?: string | undefined }>(
  older: readonly T[],
  existing: readonly T[],
): T[] {
  if (older.length === 0) return existing as T[];
  const seen = new Set<string>();
  for (const item of existing) if (typeof item.id === "string" && item.id !== "") seen.add(item.id);
  const prepend: T[] = [];
  for (const item of older) {
    const id = typeof item.id === "string" && item.id !== "" ? item.id : undefined;
    if (id !== undefined) {
      if (seen.has(id)) continue;   // existing 已有：丢弃 older 那份
      seen.add(id);                 // older 内部也去重（同一页里出现两次时只留第一条）
    }
    prepend.push(item);
  }
  return prepend.length === 0 ? (existing as T[]) : [...prepend, ...existing];
}
