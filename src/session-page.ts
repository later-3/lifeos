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
 * 1. **游标是首条正文的 id**：`?before=` 取它之前的一页，下一页从这一页的第一条继续。
 * 2. **切片不改变任何一条消息的位置**（Task 0042 · P4 契约变更，2026-12-01）：
 *    旧版会把"窗口之外的压缩标记"补回队首，动机是"压缩卡在**模型投影**里是第一条，
 *    而 `?tail=200` 只取最后 200 条 → 卡片必然在窗口外"。
 *    P4 之后卡片改读**整条分支**、位置就是 `firstKeptEntryId` 之前（pi-desktop
 *    `throughMessageId`「the row renders right after it」），再补到队首就是**说谎**：
 *    它会被读成"这个窗口上面全部被压缩了"，而实际上只有它真正所在位置之前那段被压缩过。
 *    实测代价：`01a21597` 首屏窗口 `[2793, 2993)` 里一张卡都没有，补回会把 3 张卡
 *    全挪到队首；用户往上滚到卡的真实位置时，去重又丢弃"真实那一份"、只留队首那份 ——
 *    卡永远停在一个错的位置（这正是用户报的"最下面莫名其妙出现一个压缩卡"的同族）。
 *    所以：**分页只裁，不搬**。卡片在它该在的地方，用户往上滚就能看到。
 * 3. **游标失效报 409 而不是空页**：压缩/分支切换后 id 全变，静默返回空会让界面说
 *    "没有更早了"，而事实是"换了分支"。
 */

/** 一条消息只要能回答 `id` 就够了（不依赖 `agent-host` 的完整类型）。 */
type PageItem = { id: string };

export type PageSlice<T extends PageItem> = {
  /** 这一页要返回的消息（原始顺序，位置不改）。 */
  messages: T[];
  /** 这一页首条在全会话里的下标。 */
  tailStart: number;
  /** 还没取到的更早部分。 */
  hasOlder: boolean;
  /** 传回 `?before=` 即取下一页；没有正文时为 `undefined`。 */
  olderCursor?: string;
};

/**
 * 计算一页。
 *
 * @param all    全会话消息（`displayMessagesOf()` 的输出）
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
  return {
    messages: body,
    tailStart: sliceStart,
    hasOlder: sliceStart > 0,
    ...(body.length > 0 && body[0] !== undefined ? { olderCursor: body[0].id } : {}),
  };
}

/**
 * 前端把"更早一页"前置时的合并（Task 0042 · P1-b）。
 *
 * **按稳定 id 去重，且以 `existing` 为准**：`existing` 是最新取回的那一份（首屏或完整刷新），
 * `older` 是历史页；同 id 时旧的不许盖新的。
 *
 * 为什么服务端已经不重复了还要这一层：
 * - **在飞的旧响应**：用户滚得快时两页可以同时在路上，落地顺序不保证；
 * - **陈旧响应**：一次完整刷新（切回会话）之后，先前发出的 `?before=` 可能才回来，
 *   它基于旧数组算出，与新的 `existing` 可能重叠；
 * - **React key 的唯一性**（不变量 I1）必须由这一层兜底 —— `key={message.id}` 一旦重复，
 *   reconciliation 就是未定义行为（实测：切到草稿态后 DOM 里仍残留压缩卡）。
 *
 * 参考 dsh `conversation-assembler.ts:223-231` 的 `prepend()`：它也是自己
 * `filter(entry => !inputs.has(entry.event.seq))`，不靠上游保证。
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

/**
 * 同会话刷新（对账 / 轮次结束 / 重连补拉）时的**尾部增量合并**（Task 0044 · R3）。
 *
 * ## 为什么不能整体替换
 *
 * 旧行为：对账 → `loadMessages` → `setMessages(尾部窗口)` —— 用户已翻出的更早内容被整个丢掉，
 * `scrollHeight` 骤减 → 浏览器 clamp → 人被拽回底部（0043 探针变体 C）。
 * 刷新的目的是「拿到新事实」，不是「重置阅读位置」。
 *
 * ## 规则（与 mergeOlderPage 同源：existing 为准、按稳定 id 去重）
 *
 * 返回三态：
 * 1. `null` = 没有新东西（existing 已包含尾部窗口全部）→ 上层**不 setMessages**，阅读位置零扰动；
 * 2. `{ list, reset: false }` = 尾部追加了新行（existing 全保留）→ 上层 setMessages(list)，**不贴底**；
 * 3. `{ list, reset: true }` = 尾窗口与 existing 无任何交集 → **会话已大改**（压缩 / 分支切换 / 清空），
 *    list = 服务端尾部窗口，上层整体替换并**贴底**——位置已无意义，安全优先。
 */
export function mergeNewerTail<T extends { id?: string | undefined }>(
  existing: readonly T[],
  newer: readonly T[],
): { list: T[]; reset: boolean } | null {
  if (newer.length === 0) return null;
  // existing 尾部的无 id 行是**影子**（streaming 中 / 乐观插入，App.tsx 发送路径）——
  // 对账拿回的正式行（带 id）到达时影子就该被替换，否则同一段内容出现两遍。
  let end = existing.length;
  while (end > 0) {
    const last = existing[end - 1];
    if (last === undefined || last.id !== undefined && last.id !== "") break;
    end -= 1;
  }
  const kept = existing.slice(0, end);
  const seen = new Set<string>();
  for (const item of kept) if (typeof item.id === "string" && item.id !== "") seen.add(item.id);
  const appended: T[] = [];
  for (const item of newer) {
    const id = typeof item.id === "string" && item.id !== "" ? item.id : undefined;
    if (id !== undefined && seen.has(id)) continue;   // kept 已有：不是新东西
    appended.push(item);
  }
  if (appended.length === 0) {
    // 没有新行；但若影子被剥了（end < existing.length），返回 kept 让上层替换掉影子
    return end < existing.length ? { list: [...kept], reset: false } : null;
  }
  // 全部都是陌生的（尾窗口与 kept 无交集）→ 大改：整体替换 + 贴底（安全优先）
  if (kept.length > 0 && appended.length === newer.length) return { list: [...newer], reset: true };
  return { list: [...kept, ...appended], reset: false };
}
