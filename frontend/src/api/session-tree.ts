// 会话列表的**树序**（Task 0006 · f-5x5c34tk4m3g）：把扁平的会话行排成「根 + 子树」的深度优先序。
//
// ## 为什么需要它
//
// 用户 2026-12-07 拍板：「这些 session 都会展示在它所属的 root 对话下面」。
// 父子关系**早就存在**于会话数据里（`lifeos_turn_origin.initiatorSessionId`），
// 只是列表一直是平铺的。本模块把那份关系变成渲染层能直接消费的形状 —— **不新建存储**。
//
// ## 父关系从哪来（契约，不在本模块实现）
//
// `row.parentSessionId` 由后端（`src/session-rows.ts`）给出，语义必须是：
// **创建这个会话的那次派活**。实测（Task 0006 · log.md，扫 309 个真实会话）：
//
// - `lifeos_turn_origin` 每条**轮**都写一条，同一会话最多有 9 条 agent origin；
// - 取「最后一条非回执 origin」→ 真实数据里产生 **2 个环**（`01a21597` ↔ `01a24445` 等）：
//   `01a21597` 第 1 条 message 之前只有 `kind:"user"` 的 origin（用户建的），却被 9 个 Agent 派过活；
// - 取「第 1 轮的 origin」（首条 user 消息之前那条，且 `kind:"agent"`、非 `receipt`）→ **0 个环**。
//
// 所以：**第 1 轮是 user origin 的会话，父必须为空**（它是用户自己开的，不是被派活的）。
// 本模块不判断这件事（那是后端的读法），但**必须**能承受上游给错的边 —— 见下。
//
// ## 为什么必须有环检测与「不可达兜底」
//
// 环 A→B、B→A 时**两边都不是顶层候选**。只从顶层出发的深度优先**一条都到不了**，
// 结果是两条真实会话从列表里彻底消失 —— 比画错缩进严重得多（用户找不到自己的会话）。
//
// 因此本模块的验收底线是**行数守恒**：`输出行数 === 输入行数`，任何输入。
//
// ## 与日期分桶的关系（D1 拍板：分桶发生在树之后）
//
// 用户 2026-12-08 拍板：排序键用「树根会话的活动时间」，子树跟着根走、跨桶也保持完整。
// 本模块因此提供 `blocksOf()`：把深度优先序切成「一棵树一块」，
// 调用方拿**块的第一行（根）**去分桶，再把整块渲染出来 —— `groupedEntriesOf` 一行不用改。
//
// 反例（实测）：直接把扁平行交给 `groupedEntriesOf` 再在桶内建树，真实数据里 **0/5** 生效 ——
// 派活后父会话继续跑、子会话先停，于是子在「近 7 天」、父在「昨天」，永远不同桶。

import type { SessionRow } from "../../../src/session-rows.ts";

/**
 * 树对一行的最小要求。
 *
 * 用结构化最小接口而不是直接吃 `SessionRow`：本模块的用例不需要构造完整的会话行
 * （10 个字段里有 6 个与树无关），而 `SessionRow` 是它的结构化子类型 —— 调用方照样直接传。
 */
export type TreeInput = {
  sessionId: string;
  /** 创建本会话的那次派活的发起方会话 id；用户自己开的会话为 `undefined`/`null`/`""`。 */
  parentSessionId?: string | null;
};

export type TreeAnomalyKind =
  /** 有父指针，但父不在当前列表（父属于别的 Agent / 被删 / 不在本页）。**常态**，不是错误数据。 */
  | "orphan"
  /** 父子成环（含自环）。断开并降级为顶层。 */
  | "cycle"
  /** 从任何顶层都走不到（环的另一半、或只被环引用）。降级为顶层，否则会从界面上消失。 */
  | "unreachable";

export type TreeAnomaly = {
  kind: TreeAnomalyKind;
  sessionId: string;
  /** 引发该异常的父指针（自环时等于 `sessionId`）。 */
  parentSessionId?: string;
};

export type TreeRow<T extends TreeInput = SessionRow> = {
  row: T;
  /** 0 = 顶层（根），每层 +1。 */
  depth: number;
  /**
   * 直接子节的 sessionId（按入参顺序）。
   *
   * **只描述数据**：折叠不在这里做（`childIds` 不随折叠变），可见行由 `visibleRowsOf()` 从 DFS 序算出。
   * 另：环被断开的边会让它指向一个不在本行子树里的节点（见 `treeOf` 的环处理），
   * 所以**数条数不要沿它递归**（`subtreeCountsOf()` 按 depth 结构数）。
   */
  childIds: string[];
  /** 所属根的 sessionId（顶层自己就是根）。环/孤儿兜底时指向自己。 */
  rootId: string;
};

export type TreeResult<T extends TreeInput = SessionRow> = {
  /** 深度优先序。顶层顺序 = 入参顺序（**不重排**）。 */
  rows: TreeRow<T>[];
  /** 数据异常（孤儿/环/不可达）。不静默：调用方负责记日志或提示。 */
  anomalies: TreeAnomaly[];
};

/**
 * 把扁平的会话行排成深度优先树序。
 *
 * 契约（另一个 Agent 不看设计文档也能实现与测试）：
 * 1. **不重排**：顶层顺序 = 入参顺序；同一父下的子顺序 = 入参顺序；
 * 2. `parentSessionId` 为 `undefined` / `null` / `""` 一律当"没有父"；
 * 3. 父在列表里 → 一定在父下面（**环除外**，环要断一条边）；
 * 4. `depth` 从 0 起，每层 +1；
 * 5. **行数守恒**：输出行数 === 输入行数；
 * 6. 纯函数：不读时间、不读随机、不读全局。
 */
export function treeOf<T extends TreeInput>(rows: readonly T[]): TreeResult<T> {
  const byId = new Map<string, T>();
  for (const row of rows) byId.set(row.sessionId, row);

  const anomalies: TreeAnomaly[] = [];
  const childrenOf = new Map<string, T[]>();
  /** 顶层候选（无父 / 自环 / 孤儿），保持入参顺序。 */
  const roots: T[] = [];

  for (const row of rows) {
    const parent = parentOf(row);
    if (parent === undefined) {
      roots.push(row);
      continue;
    }
    if (parent === row.sessionId) {
      // 自环：不是一条有意义的边，当顶层并记录
      anomalies.push({ kind: "cycle", sessionId: row.sessionId, parentSessionId: parent });
      roots.push(row);
      continue;
    }
    if (!byId.has(parent)) {
      // 孤儿：父不在当前列表。**不隐藏**——用户必须找得到自己的会话
      anomalies.push({ kind: "orphan", sessionId: row.sessionId, parentSessionId: parent });
      roots.push(row);
      continue;
    }
    const list = childrenOf.get(parent);
    if (list !== undefined) list.push(row);
    else childrenOf.set(parent, [row]);
  }

  const out: TreeRow<T>[] = [];
  const emitted = new Set<string>();
  /** 当前递归路径上的节点（断环用）。 */
  const visiting = new Set<string>();

  const push = (row: T, depth: number, rootId: string): void => {
    const kids = childrenOf.get(row.sessionId) ?? [];
    out.push({ row, depth, childIds: kids.map((kid) => kid.sessionId), rootId });
    emitted.add(row.sessionId);
  };

  const walk = (row: T, depth: number, rootId: string): void => {
    visiting.add(row.sessionId);
    push(row, depth, rootId);
    const kids = childrenOf.get(row.sessionId) ?? [];
    for (const kid of kids) {
      /*
       * 守卫顺序是**契约的一部分**，不能交换（Task 0006 · 活性 L2 实测）：
       *
       * `visiting` 必须排在 `emitted` 之前。因为每个已 push 的节点都同时在 emitted 里，
       * 若 emitted 先判，`visiting` 分支永远不可达（死代码）—— 环不会被识别成 `cycle`，
       * 只会被"不可达兜底"当成普通节点重挂，异常记录也从 `cycle` 退化成 `unreachable`。
       * 实测：交换顺序后删掉环检测，测试**不会红**（那时才发现它在睡觉）。
       */
      if (visiting.has(kid.sessionId)) {
        // 环：这一条边断开（不再往下走）。被断的节点会由第 4 步兜底成顶层，不会消失
        anomalies.push({ kind: "cycle", sessionId: kid.sessionId, parentSessionId: row.sessionId });
        continue;
      }
      if (emitted.has(kid.sessionId)) continue;
      walk(kid, depth + 1, rootId);
    }
    visiting.delete(row.sessionId);
  };

  for (const root of roots) {
    if (emitted.has(root.sessionId)) continue;
    walk(root, 0, root.sessionId);
  }

  // 不可达兜底（关键）：环里的节点从顶层出发根本到不了 —— 不兜底它们会从界面消失
  for (const row of rows) {
    if (emitted.has(row.sessionId)) continue;
    anomalies.push({ kind: "unreachable", sessionId: row.sessionId });
    walk(row, 0, row.sessionId);
  }

  return { rows: out, anomalies };
}

/**
 * 某一行所属的根（环安全）：沿父指针上溯到"父不在列表里"或"没有父"的那一行。
 *
 * 与 `treeOf` 一致：遇到自环/环就停在**上溯路径上第一个重复节点**，返回它，
 * 不抛错、不无限循环。找不到（空 id / 不在列表）→ 返回自身。
 */
export function rootIdOf<T extends TreeInput>(rows: readonly T[], sessionId: string): string {
  const byId = new Map<string, T>();
  for (const row of rows) byId.set(row.sessionId, row);
  const start = byId.get(sessionId);
  if (start === undefined) return sessionId;

  let current = start;
  const seen = new Set<string>([start.sessionId]);
  for (;;) {
    const parent = parentOf(current);
    if (parent === undefined) return current.sessionId;
    const next = byId.get(parent);
    if (next === undefined) return current.sessionId;          // 孤儿：自己就是这棵树的顶
    if (seen.has(next.sessionId)) return next.sessionId;        // 环：停在第一个重复节点
    seen.add(next.sessionId);
    current = next;
  }
}

/**
 * 把深度优先序切成「一棵树一块」：`root` = 该块的第一行（depth 0），`descendants` = 紧随其后的子树。
 *
 * 为什么单独一个函数：D1 拍板"分桶发生在树之后" —— 调用方要拿**根**去分桶，
 * 再把整块渲染出来。用「DFS 序里 depth>0 的连续段」表达这件事，不依赖任何额外索引。
 */
export function blocksOf<T extends TreeInput>(rows: readonly TreeRow<T>[]): Array<{ root: TreeRow<T>; descendants: TreeRow<T>[] }> {
  const blocks: Array<{ root: TreeRow<T>; descendants: TreeRow<T>[] }> = [];
  let current: { root: TreeRow<T>; descendants: TreeRow<T>[] } | undefined;
  for (const item of rows) {
    if (item.depth === 0) {
      current = { root: item, descendants: [] };
      blocks.push(current);
      continue;
    }
    // depth>0 且没有当前块（非法的 DFS 序）→ 当独立块，不丢行
    if (current === undefined) {
      current = { root: item, descendants: [] };
      blocks.push(current);
      continue;
    }
    current.descendants.push(item);
  }
  return blocks;
}

/**
 * 每一行的**整棵子树条数**（不含自己）。折叠时父行显示的就是它（Task 0008 · D4）。
 *
 * 为什么按输出顺序 + `depth` 数，而不是沿 `childIds` 递归：
 * `treeOf` 遇到环会**断开一条边**，被断开的节点仍可能出现在某个 `childIds` 里
 * （A↔B 时 B 的子含 A，而 A 已作为根输出）。沿着 `childIds` 递归会把「已经不属于这棵子树的行」
 * 算进来，数字与展开后**真正出现的行数**对不上。按 DFS 序数，数的就是渲染结构：
 * 每一行被它当前所有在途祖先各数一次（在途祖先 = 栈里 depth 递减的那条链）。
 *
 * 复杂度 O(n × 深度)；真实数据最大深度 1（Task 0006 · 01-background §2.3），无需更复杂的离线算法。
 * 叶子行也有条目（0），调用方不需要 `?? 0` 之外的分支。
 */
export function subtreeCountsOf<T extends TreeInput>(rows: readonly TreeRow<T>[]): Map<string, number> {
  const counts = new Map<string, number>();
  /** 当前行的所有在途祖先（depth 严格递减）。 */
  const stack: Array<{ sessionId: string; depth: number }> = [];
  for (const item of rows) {
    // 兄弟 / 回到上层：栈里 depth ≥ 当前行的都不再是它的祖先（那些祖先的子树已经结束）
    for (;;) {
      const top = stack[stack.length - 1];
      if (top === undefined || top.depth < item.depth) break;
      stack.pop();
    }
    for (const ancestor of stack) counts.set(ancestor.sessionId, (counts.get(ancestor.sessionId) ?? 0) + 1);
    const id = item.row.sessionId;
    if (!counts.has(id)) counts.set(id, 0);
    stack.push({ sessionId: id, depth: item.depth });
  }
  return counts;
}

/**
 * 折叠后的可见行（Task 0008 · D3：**只影响展示**）。
 *
 * 契约：
 * - `isExpanded(id)` 为假、且该行有整棵子树（`subtreeCountsOf > 0`）→ 跳过它后面连续 `depth > 该行.depth` 的行
 *   （折叠父行 → 孙一起隐藏，D4）；
 * - 叶子行**永远可见**（没有可折叠的东西，`isExpanded` 对它无意义）；
 * - 输出是输入的**子序列**：顺序不变、未隐藏的行是同一个对象引用（React key/缓存友好）；
 * - 纯函数：不读时钟、不读存储、不改入参。
 *
 * 折叠范围用「depth 回到 ≤ 折叠行的层级」判定，而不是数「下一个同深度的行」——
 * 后者在孤儿/不可达兜底（depth 0 重挂）之后就不再等价（`treeOf` 的输出允许这种形态）。
 */
export function visibleRowsOf<T extends TreeInput>(rows: readonly TreeRow<T>[], isExpanded: (sessionId: string) => boolean): TreeRow<T>[] {
  const counts = subtreeCountsOf(rows);
  const out: TreeRow<T>[] = [];
  /** 正在隐藏的折叠行的 depth；`undefined` = 不隐藏。 */
  let hiddenDepth: number | undefined;
  for (const item of rows) {
    if (hiddenDepth !== undefined) {
      if (item.depth > hiddenDepth) continue;
      hiddenDepth = undefined;
    }
    out.push(item);
    const hasDescendants = (counts.get(item.row.sessionId) ?? 0) > 0;
    if (hasDescendants && !isExpanded(item.row.sessionId)) hiddenDepth = item.depth;
  }
  return out;
}

/**
 * 选中会话的**祖先链**（从近到远：父、祖父…；**不含自己**），Task 0008 · D7。
 *
 * 环/孤儿安全：父不在列表（孤儿）或成环时**停下**，不抛、不无限循环。
 * 空 id / 不在列表 → 空数组（“没有可展开的祖先”，不是错误）。
 */
export function ancestorsOf<T extends TreeInput>(rows: readonly T[], sessionId: string | undefined): string[] {
  if (sessionId === undefined || sessionId === "") return [];
  const byId = new Map(rows.map((row) => [row.sessionId, row] as const));
  const ancestors: string[] = [];
  const seen = new Set<string>([sessionId]);
  let current = byId.get(sessionId);
  for (;;) {
    const parent = current === undefined ? undefined : parentOf(current);
    if (parent === undefined || seen.has(parent)) break;
    const parentRow = byId.get(parent);
    if (parentRow === undefined) break; // 孤儿：父不在当前列表，没有可展开的祖先
    ancestors.push(parent);
    seen.add(parent);
    current = parentRow;
  }
  return ancestors;
}

/**
 * 把**选中会话的祖先链**并入展开集合（Task 0008 · D7：用户拍板“选中是更强的意图”）。
 *
 * 契约：
 * - 只加祖先，**不加选中会话自己**（它的子树该不该展开是它自己的开关管）；
 * - 不修改入参；无新增时**返回同一引用**（React 的 effect 不会因此抖动/重复写存储）；
 * - 选中会话不在列表（尚未加载/不属于当前 Agent）→ 原样返回；
 * - 环/孤儿由 `ancestorsOf` 兜底，不抛。
 *
 * 为什么把它并进集合而不是每次渲染临时合并：临时合并会让“选中一行后手动折叠它的祖先”永远无效
 * （祖先被选中永远展开，开关看起来坏了）；并进集合后，手动折叠仍然生效，
 * 只有在**重新选中该分支下的会话**时才会再次展开（`App` 的 effect 依赖 sessionId 与祖先链键）。
 */
export function withAncestorsExpanded<T extends TreeInput>(
  expanded: ReadonlySet<string>,
  rows: readonly T[],
  selectedId: string | undefined,
): ReadonlySet<string> {
  const ancestors = ancestorsOf(rows, selectedId);
  if (ancestors.length === 0) return expanded;
  const next = new Set(expanded);
  let changed = false;
  for (const id of ancestors) {
    if (next.has(id)) continue;
    next.add(id);
    changed = true;
  }
  return changed ? next : expanded;
}

function parentOf(row: TreeInput): string | undefined {
  const parent = row.parentSessionId;
  if (parent === undefined || parent === null || parent === "") return undefined;
  return parent;
}
