/**
 * 阅读锚点：**语义行 + 相对视口的 px**（Task 0042 · P3-b）。
 *
 * ## ⚠ 当前**无生产调用点**（Task 0048，2026-12-02 核实）
 *
 * 它曾被用于"窗口/页变化后恢复阅读位置"，但那个方案有个**结构性问题**：
 * 锚点记于**用户刚开始上滚**那一刻，恢复发生在**分页请求回来之后** ——
 * 实测中间用户又滚了 28000px，用旧 `top` 算出的补偿量差一屏（800–1280px），
 * 用户看到的就是"滚动一段后往回跳"（Task 0046 修的就是这个）。
 *
 * 现方案在 `App.tsx` 用 `scrollHeight` 的**增量**补偿（内容涨多少、`scrollTop` 加多少，
 * 与用户滚到哪里无关，因此不会过期）。
 *
 * **这些函数与它们的单测保留**：它们描述的是"锚点该怎么算"这份知识，
 * 将来若要做"阅读书签"（记住上次读到哪一行、下次打开跳回去）仍然要用。
 * 只是**别以为它还在生产路径上** —— 改它不会影响滚动行为。
 *
 * ## 为什么不能用"距底部距离"
 *
 * 旧实现（`chat-lazy-load.ts` 的 `captureScrollDistance` / `restoreScrollTop`）记的是
 * `scrollHeight - scrollTop`。这在"只往下面追加"时是对的，但**窗口前移**时底部内容会变
 * —— 于是恢复出来的位置与用户刚才看到的毫无关系（错位几屏）。
 *
 * 分页取更早时也有同样的问题：新页插到上面、`scrollHeight` 变大，`scrollTop` 不变
 * → 视口里的内容整体下移。
 *
 * ## 语义锚点（dsh 与 pi-desktop 都这么干）
 *
 * ```ts
 * // dsh ui-conversation/src/client/chat/ChatView.tsx:86-98
 * return { anchorKey, anchorTop: flowTop(row, scrollport), scrollTop };
 * // :224-232
 * el.scrollTop += flowTop(row, el) - anchor.top;
 * ```
 *
 * pi-desktop 还把这个锚点存进阅读书签（`lib/transcript-reading-position.ts:3-9` 的
 * `{ pinned, messageId, offset, scrollTop, windowSize }`），且注明"independent of the bounded DOM"。
 *
 * 我们只需前半部分：**当前视口顶部那一行**（用 `data-message-id` 标识）+ 它距视口顶多少 px。
 *
 * ## 为什么行是"视口顶部第一个可见的"
 *
 * 选它而不是"第一行"：用户可能停在某一轮中间。选它而不是"最靠近顶部的完整行"：
 * 长消息被裁一半时，锚它自己（而不是下一个）才不会跳。
 */

/** 一个阅读锚点：视口顶部那一行 + 它距视口顶的 px。 */
export type ReadingAnchor = {
  /** 那一行的 `data-message-id`（稳定身份，不随窗口/下标变化）。 */
  rowId: string;
  /** 它相对视口顶的位移（可见时为负或 0）。 */
  top: number;
};

/** 计算视口里的锚点行。`viewportTop` / `viewportBottom` 是视口的屏幕坐标。 */
export function pickAnchorRow(
  rows: readonly { id: string | undefined; top: number; bottom: number }[],
  viewportTop: number,
  viewportBottom: number,
): ReadingAnchor | undefined {
  // 第一个"底边越过视口顶"的行 = 视口顶部那一行（可能只露出一半）
  for (const row of rows) {
    if (row.bottom <= viewportTop) continue;
    if (row.id === undefined || row.id === "") continue;
    return { rowId: row.id, top: row.top - viewportTop };
  }
  /*
   * 没有任何行与视口相交，两种截然不同的情况必须分开：
   * - **内容还没铺满**（全部在视口下方）→ 锚第一行，否则恢复时算不动，会跳到 0；
   * - **全部滚出去了**（行都在视口上方）→ 返回 `undefined`，让调用方保持现状
   *   （此时拿任何一个旧行做锚都是错的）。
   */
  const head = rows.find((row) => row.id !== undefined && row.id !== "");
  if (head === undefined) return undefined;
  if (head.top > viewportTop) return { rowId: head.id as string, top: head.top - viewportTop };
  return undefined;
}

/**
 * 恢复：算出新的 `scrollTop`。
 *
 * `delta = 锚点行现在的位置 - 它记录时的位置`；`scrollTop` 加上 `delta` 就把那一行搬回原位。
 * 行找不到了（已卸载/会话切换）→ 返回 `undefined`，调用方**保持现状**（不要瞎写 0）。
 */
export function restoreScrollTop(
  anchor: ReadingAnchor,
  rows: readonly { id: string | undefined; top: number }[],
  viewportTop: number,
  scrollTop: number,
): number | undefined {
  const row = rows.find((candidate) => candidate.id === anchor.rowId);
  if (row === undefined) return undefined;
  const now = row.top - viewportTop;
  return Math.max(0, scrollTop + (now - anchor.top));
}

/**
 * 视口顶部的行是否还是"这一行"（pi-desktop 的 `anchor changes only after its full row leaves`）。
 *
 * `intendedOffset` 是记录点在视口内的偏移。只有当这一行**完全离开**那个偏移带时，
 * 才认为用户的阅读位置变了（避免像素抖动导致锚点反复换行）。
 */
export function anchorStillValid(
  anchor: ReadingAnchor,
  row: { top: number; bottom: number } | undefined,
  viewportTop: number,
  tolerance: number,
): boolean {
  if (row === undefined) return false;
  const intended = viewportTop + anchor.top;
  // 行仍覆盖 intended 这个点 → 锚点没变
  return row.top <= intended + tolerance && row.bottom >= intended - tolerance;
}
