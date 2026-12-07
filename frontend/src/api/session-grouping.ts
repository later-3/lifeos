// 会话列表的混排与日期分组（Task 0001 · P1-c，用户拍板 D2）。
//
// ## 为什么是纯函数
//
// frontend 规范 2.7：分组/混排/序号抽纯函数穷举。本模块的输入只有"行 + now"，
// 没有网络、没有 React——同一输入永远同一输出。跨天动态迁移（今天建的明天沉到
// 「昨天」）就是"同一 lastActivityAt、不同 now"的两组断言，不依赖真实时钟。
//
// ## 参考语义（逐行对照）
//
// - 混排：ds-bot `ds-bot/src/shared/conversation-order.js:18-30` @5af851b ——
//   多源 entries 合并成一个数组，按活动时间倒序，**等时保持输入序**（`sort` 的
//   稳定性 + 先 map 后 sort 的写法）。我们不借它的 pinned 优先。
// - 空组不渲染：open-webui `src/lib/components/layout/Sidebar.svelte:248-250`
//   @c38885a1a —— `groups.filter(g => g.length > 0)`。我们直接不产出空组。
// - 日期桶名：ChatGPT/Claude 的 Today/Yesterday/…（C 级观察）+ 本项目
//   `workbench.ts:341 dayLabelOf` 的既有中文文案（今天/昨天）。

/** 混排列表项：会话行与房间行的最小投影（分组只需要这四个字段）。 */
export type ListEntry = {
  kind: "session" | "room";
  /** sessionId 或 roomId。 */
  id: string;
  /** ISO 时间；分组的唯一键（拍板 D2：最后活动时间）。 */
  lastActivityAt: string;
  /** 「建于 X 日」meta 用（拍板 D7：创建日期不丢）。 */
  createdAt: string;
};

/** 日期桶：今天 / 昨天 / 近 7 天 / 近 30 天 / 更早按自然月。 */
export type BucketKey = "today" | "yesterday" | "week" | "month" | `older-${string}`;

/** 本地日期的 YYYY-MM-DD（与 `workbench.todayLocal` 同口径：本地日历日，testing 2.11）。 */
function localDayOf(ms: number): string {
  const d = new Date(ms);
  const month = `${d.getMonth() + 1}`.padStart(2, "0");
  const day = `${d.getDate()}`.padStart(2, "0");
  return `${d.getFullYear()}-${month}-${day}`;
}

/** 距 now 的整数天差（同一本地日 = 0；昨天 = 1；按本地日历日数，不按 24h）。 */
function dayDiffOf(atMs: number, nowMs: number): number {
  const at = localDayOf(atMs);
  const now = localDayOf(nowMs);
  return Math.round((Date.parse(`${now}T00:00:00`) - Date.parse(`${at}T00:00:00`)) / 86_400_000);
}

/**
 * 行的桶键（拍板 D2 的唯一判定）。
 *
 * - 时间非法/空 → `undefined`：调用方把它放进兜底组（显示"建于"或空），**不编时间**。
 * - 桶键是 `now` 的函数：同一行随日期推移换桶（穷举里有"今天建→明天在昨天"的迁移断言）。
 */
export function bucketKeyOf(lastActivityAt: string, now: Date): BucketKey | undefined {
  const ms = Date.parse(lastActivityAt);
  if (Number.isNaN(ms)) return undefined;
  const diff = dayDiffOf(ms, now.getTime());
  if (diff <= 0) return "today";       // 未来时间戳也算"今天"：它就是最新活动，不该被藏进更早
  if (diff === 1) return "yesterday";
  if (diff <= 7) return "week";
  if (diff < 30) return "month";      // 30 天整 = 一个月，沉到按月（测试 G-1 锁边界）
  const day = localDayOf(ms);
  return `older-${day.slice(0, 7)}`;   // 自然月 YYYY-MM
}

/** 桶的显示名（组头文案）。 */
export function bucketLabelOf(key: BucketKey): string {
  if (key === "today") return "今天";
  if (key === "yesterday") return "昨天";
  if (key === "week") return "近 7 天";
  if (key === "month") return "近 30 天";
  return `更早：${key.slice("older-".length)}`;
}

/** 桶的固定顺序键（拍板 D2：today→yesterday→week→month→更早按月倒序）。 */
function bucketOrderOf(key: BucketKey): number {
  if (key === "today") return 0;
  if (key === "yesterday") return 1;
  if (key === "week") return 2;
  if (key === "month") return 3;
  // 更早：基数大于 month 的 3；月越近 monthIndex 越大 → order 越小 → 越靠前（月倒序）
  const monthIndex = Date.parse(`${key.slice("older-".length)}-01T00:00:00`);
  return 1e15 - monthIndex;
}

/** 单桶内：按最后活动倒序，等时保持输入序（ds-bot conversation-order 同构）。 */
function withinBucket(entries: readonly ListEntry[]): ListEntry[] {
  return entries
    .map((entry, index) => ({ entry, index, ms: Date.parse(entry.lastActivityAt) }))
    .sort((a, b) => (b.ms - a.ms) || (a.index - b.index))
    .map(({ entry }) => entry);
}

export type EntryGroup = {
  key: BucketKey | "unknown";
  label: string;
  entries: ListEntry[];
};

/**
 * 混排 + 分组（拍板 D2 的唯一实现）。
 *
 * - 会话与房间合并进同一组（拍板 D1：同级混排）；
 * - 组序固定（today 最前）；"更早"按月倒序；非法时间行进最后的 unknown 兜底组；
 * - **空组不产出**（open-webui 同构）；空输入返回空数组。
 */
export function groupedEntriesOf(entries: readonly ListEntry[], now: Date): EntryGroup[] {
  const buckets = new Map<BucketKey, ListEntry[]>();
  const unknown: ListEntry[] = [];
  entries.forEach((entry) => {
    const key = bucketKeyOf(entry.lastActivityAt, now);
    if (key === undefined) {
      unknown.push(entry);
      return;
    }
    const list = buckets.get(key);
    if (list !== undefined) list.push(entry);
    else buckets.set(key, [entry]);
  });
  const groups: EntryGroup[] = [...buckets.entries()]
    .map(([key, list]) => ({ key, list }))
    .sort((a, b) => bucketOrderOf(a.key) - bucketOrderOf(b.key))
    .map(({ key, list }) => ({ key, label: bucketLabelOf(key), entries: withinBucket(list) }));
  if (unknown.length > 0) groups.push({ key: "unknown", label: "更早", entries: withinBucket(unknown) });
  return groups;
}

/** 会话行 → ListEntry 的投影（字段都来自 SessionRow 本身，不拼第二份事实）。 */
export function sessionEntryOf(row: { sessionId: string; time: { lastActivityAt: string; createdAt: string } }): ListEntry {
  return { kind: "session", id: row.sessionId, lastActivityAt: row.time.lastActivityAt, createdAt: row.time.createdAt };
}

/** 房间行 → ListEntry 的投影（lastActivityAt 可能是 null：退回 createdAt，正常分支不是编造）。 */
export function roomEntryOf(row: { id: string; createdAt: string; lastActivityAt: string | null }): ListEntry {
  return { kind: "room", id: row.id, lastActivityAt: row.lastActivityAt ?? row.createdAt, createdAt: row.createdAt };
}

/**
 * 当前打开的会话属于哪个房间（Task 0001 · D3/D4：点房间行与刷新恢复同路反查）。
 *
 * 键 = `root.sessionId`（一个房间只有一条 root）；找不到 = undefined（普通会话视图）。
 * 纯函数：groups 是已加载的列表事实，不另发请求。
 */

/**
 * 该会话是否是某个房间的 root（2026-12-06 用户拍板：房间行与会话行并排渲染、selected 互斥）。
 *
 * 背景：存量房间的 root = 创建者的当前会话（root 恒新建之前的房间）——同一 session 同时
 * 生成房间行与会话行，点开时**两行同时命中 selected**（双高亮，用户实测）。
 * 用户拍板：不隐藏任何行（保留可观察性），只修互斥——**房间行优先持有高亮**，
 * 同 session 的普通会话行不进入选中态。判定纯函数 + 穷举（test/session-grouping.test.mjs 的 RS 族）。
 */
export function isRoomRootSession(
  rooms: ReadonlyArray<{ root: { sessionId: string } }> | undefined,
  sessionId: string | undefined,
): boolean {
  if (rooms === undefined || sessionId === undefined) return false;
  return rooms.some((room) => room.root.sessionId === sessionId);
}
export function roomOfRootSession(
  groups: ReadonlyArray<{ rooms?: ReadonlyArray<{ id: string; projectId: string; root: { sessionId: string } }> }> | undefined,
  sessionId: string | undefined,
): { id: string; projectId: string; rootSessionId: string } | undefined {
  if (groups === undefined || sessionId === undefined) return undefined;
  for (const group of groups) {
    const room = (group.rooms ?? []).find((room) => room.root.sessionId === sessionId);
    if (room !== undefined) return { id: room.id, projectId: room.projectId, rootSessionId: sessionId };
  }
  return undefined;
}
