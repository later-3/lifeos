// 会话树的**展开记忆**（Task 0008）：默认折叠，只记「用户展开过哪些会话」。
//
// ## 为什么只记"展开"
//
// 默认是折叠（`childCount > 0` 就折），所以绝大多数会话**不需要**出现在存储里：
// 一条 27 个子会话的树，用户不点开就是一个空数组。反过来记「折叠过哪些」，
// 每次新派活都要写一条记录，存储随使用量单调增长。
//
// ## 为什么是单键 + JSON 数组
//
// - 整体读写，没有"逐条清理"的问题（逐 session 一条 key 会留下永不读取的孤儿键）；
// - 坏值只在一个地方兜底：解析失败 → 空集 = 全部折叠，**不抛**（隐私模式/手改坏了都不影响使用）；
// - 不按 agentId 分键：`sessionId` 全局唯一（会话文件名的最后一段），拼上 agent 只增加失效场景；
// - 不清理陈旧 id：不影响任何渲染（列表里没有这行就不会查它），也不在渲染路径上扫存储。
//
// ## 为什么不用服务端 ui-prefs
//
// 这是单机视图偏好：跨设备同步的收益，抵不过"为一个折叠状态加存储 + 接口 + 迁移"的成本
// （`task-brief.md` §3.2 已做过比较）。

/** 存储键（唯一；值 = `string[]` 的 JSON）。 */
const KEY = "lifeos.treeExpanded";

/**
 * 解析存储原文（**纯函数**，可穷举）。
 *
 * 规则：
 * - `null` / 非法 JSON / 不是数组 → 空集（= 全部折叠，默认态）；
 * - 数组里的非字符串、空串**逐项丢弃**（一条脏值不让整份记忆失效）；
 * - 重复 id 由 `Set` 去重。
 *
 * 不抛错是契约的一部分：调用方在渲染初始化里同步调用它，抛出去 = 整页白屏。
 */
export function expandedIdsOf(raw: string | null): ReadonlySet<string> {
  if (raw === null) return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();
  const ids = new Set<string>();
  for (const item of parsed) {
    if (typeof item === "string" && item !== "") ids.add(item);
  }
  return ids;
}

/** 读存储；不可用（隐私模式 / 非浏览器环境）→ 空集，不抛。 */
export function readExpandedIds(): ReadonlySet<string> {
  try {
    return expandedIdsOf(localStorage.getItem(KEY));
  } catch {
    return new Set();
  }
}

/**
 * 写存储；失败忽略。
 *
 * 写失败不影响本次会话：渲染的事实源是 React state，存储只负责"下次打开还记得"。
 */
export function writeExpandedIds(ids: ReadonlySet<string>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify([...ids]));
  } catch {
    /* 隐私模式写不了：本次会话内仍然生效 */
  }
}
