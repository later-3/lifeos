// session-tree：会话树序的穷举（Task 0006 · f-5x5c34tk4m3g）。
//
// ## 活性（testing 2.4：把实现改坏，这些断言必须红）
//
// - L1 把「孤儿」改成丢弃（不 push 到 roots）→ T3 行数守恒断言红；
// - L2 去掉环检测 → T4/T5 **超时**（node --test 默认超时即失败），证明为什么必须检测；
// - L3 把顶层顺序改成按 id 排序 → T1/T2 的顺序断言红；
// - L4 去掉「不可达兜底」（第 4 步）→ T4 行数守恒断言红（A↔B 两行都会消失）。
//
// 全部纯函数、不依赖时钟/网络/真实数据（testing 2.25 的精神）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { treeOf, rootIdOf, blocksOf, subtreeCountsOf, visibleRowsOf, ancestorsOf, withAncestorsExpanded } from "../frontend/src/api/session-tree.ts";
import { expandedIdsOf } from "../frontend/src/api/session-tree-fold.ts";

/** 最小行：只给树要的两个字段（真实调用传的是完整 SessionRow，结构化子类型）。 */
const row = (sessionId, parentSessionId) => ({ sessionId, ...(parentSessionId !== undefined ? { parentSessionId } : {}) });
const ids = (result) => result.rows.map((item) => item.row.sessionId);
const depths = (result) => result.rows.map((item) => `${item.row.sessionId}@${item.depth}`);

/** 行数守恒：**任何**输入下输出行数 === 输入行数（"用户永远找得到自己的会话"的机器表达）。 */
function assertConserved(input, result) {
  assert.equal(result.rows.length, input.length, `行数守恒：out=${result.rows.length} in=${input.length}`);
  assert.deepEqual([...ids(result)].sort(), input.map((item) => item.sessionId).sort(), "每一行都还在，且只出现一次");
}

test("T0 空输入 → 空结果（不是 undefined、不抛）", () => {
  const result = treeOf([]);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(result.anomalies, []);
});

test("T1 单链 A→B→C：深度优先，depth 递增，根 id 传下去", () => {
  const input = [row("A"), row("B", "A"), row("C", "B")];
  assert.ok(input.length > 0, "夹具非空（0 个命中的断言是恒绿的）");
  const result = treeOf(input);
  assert.deepEqual(depths(result), ["A@0", "B@1", "C@2"]);
  assert.deepEqual(result.anomalies, [], "健康数据不报异常");
  assert.deepEqual(result.rows.map((item) => item.rootId), ["A", "A", "A"]);
  // childIds 按入参序
  assert.deepEqual(result.rows[0].childIds, ["B"]);
  assert.deepEqual(result.rows[1].childIds, ["C"]);
  assert.deepEqual(result.rows[2].childIds, []);
  assertConserved(input, result);
});

test("T2 多子 A→B/C/D：子序 = 入参序（不重排）", () => {
  const input = [row("A"), row("D", "A"), row("B", "A"), row("C", "A")];
  const result = treeOf(input);
  assert.deepEqual(depths(result), ["A@0", "D@1", "B@1", "C@1"], "子节点顺序必须沿用入参顺序");
  assert.deepEqual(result.rows[0].childIds, ["D", "B", "C"]);
  assert.deepEqual(result.anomalies, []);
  assertConserved(input, result);
});

test("T3 孤儿（父不在列表）→ 当顶层 + orphan 异常，**绝不隐藏**", () => {
  const input = [row("B", "X"), row("A")];
  const result = treeOf(input);
  assert.deepEqual(depths(result), ["B@0", "A@0"], "孤儿降级为顶层，且保持入参顺序");
  assert.equal(result.anomalies.length, 1);
  assert.deepEqual(result.anomalies[0], { kind: "orphan", sessionId: "B", parentSessionId: "X" });
  assert.equal(result.rows[0].rootId, "B", "孤儿自己就是这棵树的顶");
  assertConserved(input, result);
});

test("T4 环 A↔B：不无限递归、两行都在、有记录（哪条边断开不作断言）", () => {
  const input = [row("A", "B"), row("B", "A")];
  const result = treeOf(input);
  assertConserved(input, result);                      // ← L4 活性锚点：去掉不可达兜底就红
  assert.ok(result.anomalies.length >= 1, "环必须被记录，不静默");
  assert.ok(result.anomalies.every((item) => item.kind === "cycle" || item.kind === "unreachable"));
  /*
   * 必须识别成 `cycle`，不是被兜底掩盖成 `unreachable`（Task 0006 · 活性 L2 实测的教训）：
   * 两者对调用方的意思不同 —— `cycle` = "数据真的成环了，该去查上游"，
   * `unreachable` = "我走到一半没路了"。把前者报成后者会让真缺陷永远看不见。
   */
  assert.ok(result.anomalies.some((item) => item.kind === "cycle"), `环必须报告为 cycle，实际 ${JSON.stringify(result.anomalies)}`);
  // 不断言"断哪条边"（实现选择），只断言至少一层的父子关系成立
  assert.deepEqual(result.rows.map((item) => item.depth).sort(), [0, 1], "一行顶层、一行挂在它下面");
});

test("T5 自环 A→A：当顶层 + cycle 异常，不递归", () => {
  const input = [row("A", "A")];
  const result = treeOf(input);
  assert.deepEqual(depths(result), ["A@0"]);
  assert.deepEqual(result.anomalies, [{ kind: "cycle", sessionId: "A", parentSessionId: "A" }]);
  assertConserved(input, result);
});

test("T6 混合：A↔B 环 + C→A（链进环）→ 全部输出、行数守恒、有异常", () => {
  const input = [row("A", "B"), row("B", "A"), row("C", "A")];
  const result = treeOf(input);
  assertConserved(input, result);
  assert.ok(result.anomalies.some((item) => item.kind === "cycle"), `链进环同样要报 cycle，实际 ${JSON.stringify(result.anomalies)}`);
  assert.equal(result.rows[0].depth, 0, "第一行必是顶层");
});

test("T7 **形态 5**：第 1 轮是用户 origin 的会话（parent 为空）→ 顶层，绝不挂到自己的子会话下", () => {
  // 真实数据复刻（`01a21597`，Task 0006 · log.md）：用户建的会话，后来派了 3 个子会话。
  // 后端若错误地把「最后一条 origin」当父，它会被挂到自己的子会话下 —— 本用例锁的是
  // 「parent 为空 ⇒ 顶层」，即用户拍板的判据在树这一层的结果。
  const input = [row("root", undefined), row("kid1", "root"), row("kid2", "root"), row("kid3", "root")];
  const result = treeOf(input);
  assert.deepEqual(depths(result), ["root@0", "kid1@1", "kid2@1", "kid3@1"]);
  assert.equal(result.rows[0].rootId, "root");
  assert.deepEqual(result.anomalies, []);
  assertConserved(input, result);
});

test("T8 父指针的三种「没有」写法等价：undefined / null / 空串", () => {
  const input = [{ sessionId: "A" }, { sessionId: "B", parentSessionId: null }, { sessionId: "C", parentSessionId: "" }];
  const result = treeOf(input);
  assert.deepEqual(depths(result), ["A@0", "B@0", "C@0"]);
  assert.deepEqual(result.anomalies, [], "空指针不算孤儿（没有父 vs 父不在列表，是两件事）");
});

test("T9 顶层顺序 = 入参顺序（不按 id 排、不按深度排）", () => {
  const input = [row("z"), row("y", "z"), row("m", "y"), row("a"), row("b")];
  const result = treeOf(input);
  assert.deepEqual(ids(result), ["z", "y", "m", "a", "b"], "顶层保持入参序，子树紧跟它的根");
  assertConserved(input, result);
});

test("T10 幂等：同一输入两次调用结果深相等", () => {
  const input = [row("A"), row("B", "A"), row("C", "A"), row("D", "X"), row("E", "F"), row("F", "E")];
  assert.deepEqual(treeOf(input), treeOf(input));
});

test("T11 结构：父一定出现在它的子之前（健康数据）", () => {
  const input = [row("A"), row("B", "A"), row("C", "B"), row("D", "A")];
  const result = treeOf(input);
  const indexOf = new Map(ids(result).map((id, index) => [id, index]));
  for (const item of result.rows) {
    const parent = item.row.parentSessionId;
    if (parent === undefined || !indexOf.has(parent)) continue;
    assert.ok(indexOf.get(parent) < indexOf.get(item.row.sessionId), `${parent} 必须排在 ${item.row.sessionId} 之前`);
  }
});

// ───────────────────────────── rootIdOf ─────────────────────────────

test("R1 rootIdOf：链上任意一行都指回同一个根", () => {
  const input = [row("A"), row("B", "A"), row("C", "B"), row("Z")];
  assert.equal(rootIdOf(input, "A"), "A");
  assert.equal(rootIdOf(input, "B"), "A");
  assert.equal(rootIdOf(input, "C"), "A");
  assert.equal(rootIdOf(input, "Z"), "Z");
});

test("R2 rootIdOf：孤儿 → 自己；环 → 停在第一个重复节点（不无限循环）", () => {
  const input = [row("B", "X"), row("A", "B"), row("C", "A")];
  assert.equal(rootIdOf(input, "B"), "B", "父不在列表 → 自己是顶");
  assert.equal(rootIdOf(input, "A"), "B");
  assert.equal(rootIdOf(input, "C"), "B");

  const cyclic = [row("A", "B"), row("B", "A")];
  const root = rootIdOf(cyclic, "A");
  assert.ok(root === "A" || root === "B", `环上必须返回环内某个节点，实际 ${root}`);
});

test("R3 rootIdOf：不在列表的 id / 空 id → 返回自身（不抛）", () => {
  assert.equal(rootIdOf([row("A")], "nope"), "nope");
  assert.equal(rootIdOf([row("A")], ""), "");
});

// ────────────────────────── blocksOf（D1：分桶在树之后） ──────────────────────────

test("B1 blocksOf：一个根 + 它的全部后代 = 一块；块序 = 顶层序", () => {
  const input = [row("A"), row("B", "A"), row("C", "B"), row("D", "A"), row("Z")];
  const blocks = blocksOf(treeOf(input).rows);
  assert.equal(blocks.length, 2, "A 一棵树 + Z 一棵树");
  assert.deepEqual(blocks[0].root.row.sessionId, "A");
  assert.deepEqual(blocks[0].descendants.map((item) => item.row.sessionId), ["B", "C", "D"]);
  assert.deepEqual(blocks[1].root.row.sessionId, "Z");
  assert.deepEqual(blocks[1].descendants, []);
});

test("B2 blocksOf：深度优先序里 depth>0 连续成段（块的根永远是 depth 0）", () => {
  const input = [row("A"), row("B", "A"), row("C", "A"), row("X"), row("Y", "X")];
  const rows = treeOf(input).rows;
  const blocks = blocksOf(rows);
  for (const block of blocks) assert.equal(block.root.depth, 0);
  const flat = blocks.flatMap((block) => [block.root, ...block.descendants]);
  assert.deepEqual(flat.map((item) => item.row.sessionId), ids({ rows }), "切块不丢行、不改序");
});

test("B3 blocksOf：空输入 / 单行 / 全是孤儿", () => {
  assert.deepEqual(blocksOf([]), []);
  assert.equal(blocksOf(treeOf([row("A")]).rows).length, 1);
  const orphans = blocksOf(treeOf([row("A", "X"), row("B", "Y")]).rows);
  assert.equal(orphans.length, 2, "两个孤儿 = 两块，各自独立分桶");
});

// ───────────────────── 合并集合（本 Agent + 跨 Agent 子行） ─────────────────────
//
// 后端（0005）返回的是「本 Agent 的行 + 跨 Agent 的子行」，去重由后端保证。
// 树只认 `parentSessionId` —— 这三条锁住"混合集合上的既有语义不变"。

test("M1 合并集合里的跨 Agent 子行：父不在本集合 → 孤儿降级为顶层（不隐藏）", () => {
  const input = [row("mine"), row("foreign-child", "their-root")];
  const result = treeOf(input);
  assert.deepEqual(depths(result), ["mine@0", "foreign-child@0"], "跨 Agent 子行也必须出现在列表里");
  assert.deepEqual(result.anomalies, [{ kind: "orphan", sessionId: "foreign-child", parentSessionId: "their-root" }]);
  assertConserved(input, result);
});

test("M2 合并集合里的子树照常成树（父与子都来自别的 Agent 也一样）", () => {
  const input = [row("mine"), row("foreign-root"), row("foreign-child", "foreign-root"), row("deep", "foreign-child")];
  const result = treeOf(input);
  assert.deepEqual(depths(result), ["mine@0", "foreign-root@0", "foreign-child@1", "deep@2"]);
  assert.deepEqual(result.anomalies, [], "同一集合内的父子关系正常，不算孤儿");
  assertConserved(input, result);
});

test("M3 树**不**拿 ownerAgentId 当判据：归属不同但父指针成立时照样成树", () => {
  /*
   * 合并集合的每行可能带 `ownerAgentId`（我的 / 别的 Agent 的）。
   * 用户拍板是"展示位置挪动"，存储不变 —— 所以归属与层级是两件事：
   * 归属不同**不得**阻止成树，归属相同也**不得**强行拉平。
   */
  const input = [
    { sessionId: "root", ownerAgentId: "frontend-developer" },
    { sessionId: "kid", parentSessionId: "root", ownerAgentId: "coder" },          // 归属不同、父指针成立 → 成树
    { sessionId: "lonely", parentSessionId: "nobody", ownerAgentId: "frontend-developer" }, // 归属相同、父不在 → 孤儿
  ];
  const result = treeOf(input);
  assert.deepEqual(depths(result), ["root@0", "kid@1", "lonely@0"]);
  assert.deepEqual(result.anomalies, [{ kind: "orphan", sessionId: "lonely", parentSessionId: "nobody" }]);
  assertConserved(input, result);
});

test("M4 rootIdOf / blocksOf 在混合集合上仍成立", () => {
  const input = [
    { sessionId: "mine", ownerAgentId: "frontend-developer" },
    { sessionId: "foreign-root", ownerAgentId: "coder" },
    { sessionId: "foreign-kid", parentSessionId: "foreign-root", ownerAgentId: "reviewer" },
    { sessionId: "orphan", parentSessionId: "gone", ownerAgentId: "coder" },
  ];
  assert.equal(rootIdOf(input, "foreign-kid"), "foreign-root", "子行的根是它自己的父，不受归属影响");
  assert.equal(rootIdOf(input, "orphan"), "orphan", "孤儿自己是顶");

  const blocks = blocksOf(treeOf(input).rows);
  assert.deepEqual(blocks.map((b) => b.root.row.sessionId), ["mine", "foreign-root", "orphan"]);
  assert.deepEqual(blocks[1].descendants.map((d) => d.row.sessionId), ["foreign-kid"]);
  const flat = blocks.flatMap((b) => [b.root, ...b.descendants]);
  assert.equal(flat.length, input.length, "切块不丢行");
});

// ────────────────── 折叠（Task 0008）：整棵子树条数 + 可见行 ──────────────────
//
// 活性（testing 2.4：把实现改坏，这些断言必须红 —— 本文件末尾的注释列出实测结果）：
//
// - F-L1 `visibleRowsOf` 的 `isExpanded` 改成恒 true → 「默认折叠」红；
// - F-L2 跳过条件改成 `item.depth > hiddenDepth + 1`（只藏直接子）→ 「折叠父 → 孙不出现」红；
// - F-L3 `subtreeCountsOf` 改成沿 `childIds` 递归数（或不数环断边）→ 环夹具的条数断言红；
// - F-L4 `expandedIdsOf` 去掉 try/catch → 坏 JSON 用例抛错（红）。

/** 把 treeOf 的输出变成「id@depth」序列，读失败信息比对象 dump 快。 */
const visibleShape = (rows) => rows.map((item) => `${item.row.sessionId}@${item.depth}`);

const chain3 = () => treeOf([row("A"), row("B", "A"), row("C", "B")]).rows;
const siblingsTree = () => treeOf([row("A"), row("B", "A"), row("D", "B"), row("C", "A")]).rows;

// ── subtreeCountsOf ──

test("F1 subtreeCountsOf：3 层链 A→B→C → A 有 2 个后代、B 1 个、C 0 个（整棵子树，不是直接子）", () => {
  const rows = chain3();
  assert.ok(rows.length === 3, `夹具非空（0 个命中的断言是恒绿的），rows=${rows.length}`);
  const counts = subtreeCountsOf(rows);
  assert.equal(counts.get("A"), 2);
  assert.equal(counts.get("B"), 1);
  assert.equal(counts.get("C"), 0);
});

test("F2 subtreeCountsOf：兄弟 + 孙（A→B/C，B→D）→ A=3、B=1、C=0", () => {
  const counts = subtreeCountsOf(siblingsTree());
  assert.equal(counts.get("A"), 3);
  assert.equal(counts.get("B"), 1);
  assert.equal(counts.get("C"), 0);
  assert.equal(counts.get("D"), 0);
});

test("F3 subtreeCountsOf：森林（两棵独立树）互不影响；每行都有条目；空输入 → 空 Map", () => {
  const rows = treeOf([row("A"), row("B", "A"), row("Z")]).rows;
  const counts = subtreeCountsOf(rows);
  assert.equal(counts.get("A"), 1);
  assert.equal(counts.get("Z"), 0);
  assert.deepEqual(subtreeCountsOf([]), new Map());
});

test("F4 subtreeCountsOf：环（A↔B + C→A）按渲染结构数，不把断开的边算进来", () => {
  /*
   * treeOf 对环的输出：A@0，B@1，C@1（B.childIds 里含 A，但 A 已经作为根输出）。
   * 沿 childIds 递归数会把 A 算成 B 的后代（重复计数）；按 depth 结构数则 A=2、B=0、C=0。
   * 活性 F-L3：改用递归 → 这里红。
   */
  const rows = treeOf([row("A", "B"), row("B", "A"), row("C", "A")]).rows;
  assert.deepEqual(visibleShape(rows), ["A@0", "B@1", "C@1"], "先确认夹具形态（环的断边是 B→A）");
  const counts = subtreeCountsOf(rows);
  assert.equal(counts.get("A"), 2);
  assert.equal(counts.get("B"), 0, "B 的子指针指向已作为根输出的 A —— 那条边被断开，不能算后代");
  assert.equal(counts.get("C"), 0);
});

test("F5 subtreeCountsOf 恒等式：根条数+1 之和 = 总行数；全部条数之和 = 所有 depth 之和（每行被在途祖先各数一次）", () => {
  const fixtures = [chain3(), siblingsTree(), treeOf([row("A", "B"), row("B", "A"), row("C", "A")]).rows];
  for (const rows of fixtures) {
    const counts = subtreeCountsOf(rows);
    const roots = rows.filter((r) => r.depth === 0);
    // 每棵树：根的整棵子树 + 根自己 = 这棵树的行数
    const sized = roots.reduce((n, r) => n + 1 + (counts.get(r.row.sessionId) ?? 0), 0);
    assert.equal(sized, rows.length, `树大小之和必须等于行数：rows=${rows.length} sized=${sized}`);
    // 每行被它自己的每个祖先各数一次 → 总计数 = 总深度（不是 rows−roots：那只是星形的特例）
    const sum = [...counts.values()].reduce((n, v) => n + v, 0);
    const depthSum = rows.reduce((n, r) => n + r.depth, 0);
    assert.equal(sum, depthSum, `总计数必须等于总深度：sum=${sum} depthSum=${depthSum}`);
  }
});

// ── visibleRowsOf ──

test("F6 visibleRowsOf：默认折叠（不展开任何行）→ 只看得见根；活性 F-L1（改成恒展开 → 红）", () => {
  const rows = chain3();
  assert.deepEqual(visibleShape(visibleRowsOf(rows, () => false)), ["A@0"]);
});

test("F7 visibleRowsOf：只展开根 → 只多出直接子（中层默认仍折叠，孙不出现）", () => {
  const rows = chain3();
  const expanded = new Set(["A"]);
  assert.deepEqual(visibleShape(visibleRowsOf(rows, (id) => expanded.has(id))), ["A@0", "B@1"]);
});

test("F8 visibleRowsOf：逐层展开 → 整条链出现；折叠父 → 孙也不出现（活性 F-L2：只藏直接子 → 红）", () => {
  const rows = chain3();
  const all = new Set(["A", "B"]);
  assert.deepEqual(visibleShape(visibleRowsOf(rows, (id) => all.has(id))), ["A@0", "B@1", "C@2"]);
  // 折叠 B（只展开 A）→ C 一起消失
  const onlyA = new Set(["A"]);
  assert.deepEqual(visibleShape(visibleRowsOf(rows, (id) => onlyA.has(id))), ["A@0", "B@1"]);
  // 折叠 A → B、C 全消失（father 的整棵子树）
  assert.deepEqual(visibleShape(visibleRowsOf(rows, () => false)), ["A@0"]);
});

test("F9 visibleRowsOf：兄弟互不影响（A→B/C，B→D）——折叠 B 只藏 D，C 还在", () => {
  const rows = siblingsTree();
  assert.deepEqual(visibleShape(rows), ["A@0", "B@1", "D@2", "C@1"], "DFS 序：B 的子树在 C 之前");
  const expanded = new Set(["A"]);
  assert.deepEqual(visibleShape(visibleRowsOf(rows, (id) => expanded.has(id))), ["A@0", "B@1", "C@1"], "D 被 B 的默认折叠藏住，C 不受影响");
});

test("F10 visibleRowsOf：叶子行的展开状态无意义；输出是输入的子序列且保持对象引用", () => {
  const rows = treeOf([row("A"), row("B"), row("C")]).rows;
  const visible = visibleRowsOf(rows, (id) => id === "A" || id === "B");
  assert.deepEqual(visibleShape(visible), ["A@0", "B@0", "C@0"], "没有后代的行走不隐藏任何东西");
  assert.equal(visible[1], rows[1], "未隐藏的行必须是同一个对象（React key/缓存友好）");
  assert.deepEqual(visibleRowsOf([], () => false), []);
});

test("F11 visibleRowsOf：环/兜底形态（同一份 DFS 序）也能正确折叠——不依赖 depth 连续", () => {
  const rows = treeOf([row("A", "B"), row("B", "A"), row("C", "A")]).rows; // A@0, B@1, C@1
  assert.deepEqual(visibleShape(visibleRowsOf(rows, () => false)), ["A@0"], "默认折叠：B、C 都在 A 的子树里");
  assert.deepEqual(visibleShape(visibleRowsOf(rows, (id) => id === "A")), ["A@0", "B@1", "C@1"], "展开 A 后全部可见");
});

// ── 展开记忆的解析（坏值不抛） ──

test("F12 expandedIdsOf：null / 非 JSON / 非数组 → 空集（默认折叠），不抛（活性 F-L4：去掉 try/catch → 红）", () => {
  assert.deepEqual(expandedIdsOf(null), new Set());
  assert.deepEqual(expandedIdsOf("not json {"), new Set());
  assert.deepEqual(expandedIdsOf("\"a\""), new Set());
  assert.deepEqual(expandedIdsOf("{}"), new Set());
  assert.deepEqual(expandedIdsOf("[]"), new Set());
});

test("F13 expandedIdsOf：只保留非空字符串项；重复去重；坏项不让整份记忆失效", () => {
  assert.deepEqual(expandedIdsOf('[\"a\",\"b\"]'), new Set(["a", "b"]));
  assert.deepEqual(expandedIdsOf('[1,\"a\",\"\",null,{\"x\":1}]'), new Set(["a"]));
  assert.deepEqual(expandedIdsOf('[\"a\",\"a\"]'), new Set(["a"]));
});

// ── 选中会话的祖先自动展开（Task 0008 · D7） ──
//
// 活性（实测见 `log.md`）：
// - A-L1 `withAncestorsExpanded` 改成原样返回（去掉自动展开）→ A4 红；
// - A-L2 `withAncestorsExpanded` 改成「展开全部行」（无条件全展开）→ A5 红。

const chainInput = () => [row("A"), row("B", "A"), row("C", "B")];
const siblingsInput = () => [row("A"), row("B", "A"), row("D", "B"), row("C", "A")];

test("A1 ancestorsOf：3 层链 A→B→C，选中 C → [B, A]（由近到远，不含自己）", () => {
  const rows = chainInput();
  assert.deepEqual(ancestorsOf(rows, "C"), ["B", "A"]);
  assert.deepEqual(ancestorsOf(rows, "B"), ["A"]);
});

test("A2 ancestorsOf：选中根 / 不在列表 / 空 id → 空数组（没有可展开的祖先，不是错误）", () => {
  const rows = chainInput();
  assert.deepEqual(ancestorsOf(rows, "A"), []);
  assert.deepEqual(ancestorsOf(rows, "nope"), []);
  assert.deepEqual(ancestorsOf(rows, ""), []);
  assert.deepEqual(ancestorsOf(rows, undefined), []);
});

test("A3 ancestorsOf：环与孤儿都停下，不无限循环", () => {
  const cyclic = [row("A", "B"), row("B", "A")];
  assert.deepEqual(ancestorsOf(cyclic, "A"), ["B"], "环：到重复节点就停（A→B→A）");
  const orphan = [row("C", "X")];
  assert.deepEqual(ancestorsOf(orphan, "C"), [], "父不在列表 → 没有可展开的祖先");
});

test("A4 withAncestorsExpanded：并入祖先链（不含自己）、不改入参、无变化时返回同一引用", () => {
  const rows = chainInput();
  const empty = new Set();
  const next = withAncestorsExpanded(empty, rows, "C");
  assert.deepEqual(next, new Set(["B", "A"]));
  assert.deepEqual(empty, new Set(), "不得修改入参");
  assert.equal(withAncestorsExpanded(next, rows, "C"), next, "已经包含全部祖先 → 返回同一引用（effect 不抖动）");
  assert.equal(next.has("C"), false, "选中会话自己不需要被标成展开");
});

test("A5 withAncestorsExpanded：选中根 / 未知会话 → 原样返回，不多展开任何分支；已展开的保留", () => {
  const rows = siblingsInput();
  const before = new Set(["B"]);
  assert.equal(withAncestorsExpanded(before, rows, "A"), before, "选中根：没有祖先可加");
  assert.equal(withAncestorsExpanded(before, rows, "nope"), before, "未知会话：不动集合");
  const expanded = withAncestorsExpanded(before, rows, "D");
  assert.deepEqual(expanded, new Set(["B", "A"]), "选中 D：加 B + A，原有 B 保留");
});
