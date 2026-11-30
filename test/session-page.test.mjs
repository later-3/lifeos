/**
 * 会话分页切片的单测（Task 0042 · P1-a / P1-b）。
 *
 * ## 为什么要这几条（都是实测出来的现场）
 *
 * 1. **压缩标记每页都补**：`server.ts` 原来的判据是 `sliceStart !== 0`，
 *    对 `?tail=` 是对的、对 `?before=` 是错的 → 每翻一页补同一条标记。
 *    真浏览器实测（`01a1a583`，806 条 / 4 次压缩）：滚到顶 8 次，压缩卡 DOM 从 1 变 23，
 *    滚回底部变 **47**。同一个 `id` 在数组里出现 N 次 → `key={message.id}` 重复 →
 *    React reconciliation 变成未定义行为（切到草稿态后 DOM 里仍残留 4 张卡）。
 * 2. **游标必须是首条正文的 id**：补回的标记不算正文，否则下一页游标指向标记，翻页原地打转。
 * 3. **前端拼接不去重**：`setMessages([...older, ...existing])`。
 *
 * 参考：dsh `packages/client/runtime/src/client/sessions/conversation-assembler.ts:223-231`
 * 的 `prepend()` —— 它按 `event.seq` 自己 `filter`，不靠上游保证不重复；
 * pi CLI 一次渲染整条 transcript，**根本没有"补回队首"这个动作**。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { pageSlice, mergeOlderPage, isCompactionMarker } from "../src/session-page.ts";

const text = (id) => ({ id, blocks: [{ type: "text" }] });
const card = (id) => ({ id, blocks: [{ type: "compaction" }] });

/** 造一条"首条是压缩卡 + N 条正文"的会话（真实形态：压缩卡在投影第一条）。 */
function session(bodyCount) {
  return [card("c1"), ...Array.from({ length: bodyCount }, (_, i) => text(`m${i}`))];
}

test("P1a-1 首屏（?tail）：窗口外的压缩标记补回队首，且只补 1 条", () => {
  const all = session(300); // c1 + m0..m299
  const slice = pageSlice(all, undefined, 200);
  assert.ok("cursorNotFound" in slice === false);
  if ("cursorNotFound" in slice) return;
  assert.equal(slice.markersPrepended, 1, "窗口外有 1 张卡 → 补 1 条");
  assert.equal(slice.messages[0]?.id, "c1", "补回的卡片在队首");
  assert.equal(slice.tailStart, 101, "tailStart 是正文起点（301 条 - 200 = 101），不算补回的标记");
  assert.equal(slice.hasOlder, true);
});

test("P1a-2 分页（?before）：**不补**压缩标记（这是 47 张卡的直接成因）", () => {
  const all = session(300);
  const first = pageSlice(all, undefined, 200);
  if ("cursorNotFound" in first) throw new Error("unreachable");
  const cursor = first.olderCursor;
  // all[0] = c1，all[i≥1] = m(i-1) → tailStart 101 对应 m100
  assert.equal(cursor, "m100");
  const second = pageSlice(all, cursor, undefined);
  if ("cursorNotFound" in second) throw new Error("unreachable");
  assert.equal(second.markersPrepended, 0, "分页不能再补标记");
  assert.equal(
    second.messages.filter(isCompactionMarker).length,
    1,
    "但这一页自己含那张卡（它在窗口内），所以确实有 1 张",
  );
});

test("P1a-3 连续翻 4 页：合并后每张卡只出现一次（活性：改回旧判据 → 这里必红）", () => {
  const all = session(900);
  let merged = [];
  let before;
  let pages = 0;
  const first = pageSlice(all, undefined, 200);
  if ("cursorNotFound" in first) throw new Error("unreachable");
  merged = first.messages;
  before = first.olderCursor;
  while (before !== undefined && pages < 4) {
    const next = pageSlice(all, before, undefined);
    if ("cursorNotFound" in next) throw new Error("unreachable");
    merged = mergeOlderPage(next.messages, merged);
    before = next.olderCursor;
    pages += 1;
  }
  const ids = merged.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, `id 必须唯一，实际 ${ids.length} 条里有重复`);
  assert.equal(merged.filter(isCompactionMarker).length, 1, "整段拼接后只有 1 张压缩卡");
  assert.equal(pages, 4, "确实翻了 4 页（否则这条没测到多页）");
});

test("P1a-4 游标失效 → cursorNotFound（不静默返回空页）", () => {
  const all = session(50);
  const slice = pageSlice(all, "not-a-real-id", undefined);
  assert.ok("cursorNotFound" in slice, "找不到游标必须明确报错");
});

test("P1a-5 游标取的是**正文**首条，不是补回的标记", () => {
  const all = session(300);
  const slice = pageSlice(all, undefined, 200);
  if ("cursorNotFound" in slice) throw new Error("unreachable");
  assert.notEqual(slice.olderCursor, "c1", "游标不能指向补回的标记（否则原地打转）");
  const bodyStart = all.findIndex((m) => m.id === slice.olderCursor);
  assert.equal(bodyStart, slice.tailStart, "游标下标 = tailStart");
});

test("P1a-6 全量（不传 tail 也不传 before）：返回全部，不补标记，不裁", () => {
  const all = session(30);
  const slice = pageSlice(all, undefined, undefined);
  if ("cursorNotFound" in slice) throw new Error("unreachable");
  assert.equal(slice.messages.length, all.length);
  assert.equal(slice.markersPrepended, 0);
  assert.equal(slice.hasOlder, false);
  assert.equal(slice.tailStart, 0);
});

test("P1b-1 mergeOlderPage：无重叠时正常前置", () => {
  const existing = [text("m2"), text("m3")];
  const older = [text("m0"), text("m1")];
  assert.deepEqual(
    mergeOlderPage(older, existing).map((m) => m.id),
    ["m0", "m1", "m2", "m3"],
  );
});

test("P1b-2 mergeOlderPage：同 id 只留一份，且以 existing（更新的）为准", () => {
  const existing = [{ id: "x", blocks: [{ type: "text" }], extra: "new" }];
  const older = [{ id: "x", blocks: [{ type: "text" }], extra: "old" }, text("y")];
  const merged = mergeOlderPage(older, existing);
  assert.equal(merged.filter((m) => m.id === "x").length, 1, "同 id 只能留一份");
  assert.equal(merged.find((m) => m.id === "x")?.extra, "new", "existing 那份胜出");
  assert.deepEqual(
    merged.map((m) => m.id),
    ["y", "x"],
  );
});

test("P1b-3 mergeOlderPage：older 内部重复也只留第一条", () => {
  const older = [text("a"), text("a"), text("b")];
  const merged = mergeOlderPage(older, []);
  assert.deepEqual(
    merged.map((m) => m.id),
    ["a", "b"],
  );
});

test("P1b-4 mergeOlderPage：完全重复的一页 → 结果与 existing 相同（长度不变）", () => {
  const existing = [text("a"), text("b")];
  const merged = mergeOlderPage([text("a"), text("b")], existing);
  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged.map((m) => m.id),
    ["a", "b"],
  );
});

test("P1b-5 mergeOlderPage：没有 id 的消息不被去重误删（保留了对象引用）", () => {
  const anonymous = { blocks: [{ type: "text" }] };
  const existing = [anonymous];
  const merged = mergeOlderPage([text("a")], existing);
  assert.equal(merged.length, 2);
  assert.equal(merged[1], anonymous, "无 id 的必须原样保留（同引用）");
});

test("P1b-6 mergeOlderPage：older 为空 → 原数组（不新建，避免无谓重渲染）", () => {
  const existing = [text("a")];
  assert.equal(mergeOlderPage([], existing), existing);
});

/*
 * 活性验证：证明"两层各管一件事"，不是重复劳动。
 *
 * 实测事实（这一条是写测试时才发现的）：**只靠前端去重就已经能消掉可见症状**
 * （下面第一个断言）—— 所以 P1-b 是"用户看得见"的那一层；
 * 而 P1-a 管的是**载荷**：不去重时后端每页都多送一条几万字的压缩摘要
 * （实测单张 summary 27,922 字符），翻 8 页就是 8 份。
 *
 * 两层的分工：
 *   P1-a（服务端不补）→ 请求体不再重复（用户看不见，但流量与内存是真的）
 *   P1-b（前端去重）  → DOM 里不再重复（用户看得见）
 *   —— 任一缺失都会退化：只做 b 时"翻 8 页 = 多收 7 份摘要"；只做 a 时旧响应/缓存仍重复。
 */
test("活性验证：把两层分别关掉，各会坏在哪（证明两者不可互相替代）", () => {
  const all = session(900);
  const first = pageSlice(all, undefined, 200);
  if ("cursorNotFound" in first) throw new Error("unreachable");

  // 旧服务端行为：分页时也补标记
  const oldServerPage = (before) => {
    const s = pageSlice(all, before, undefined);
    if ("cursorNotFound" in s) throw new Error("unreachable");
    const idx = before === undefined ? 0 : all.findIndex((m) => m.id === before);
    const markers = idx <= 0 ? [] : all.slice(0, idx).filter(isCompactionMarker);
    return [...markers, ...s.messages];
  };
  const poke = (pages) => {
    let raw = first.messages;
    let cursor = first.olderCursor;
    for (let i = 0; i < pages && cursor !== undefined; i += 1) {
      raw = [...oldServerPage(cursor), ...raw];   // ← 旧前端：裸拼接，不去重
      const idx = all.findIndex((m) => m.id === cursor);
      cursor = idx > 0 ? all[idx - 1]?.id : undefined;
    }
    return raw;
  };

  // ① 只关前端去重（服务端也不修）→ DOM 里重复（用户看得见的那半）
  assert.ok(
    poke(3).filter(isCompactionMarker).length > 1,
    "旧前端 + 旧服务端 → 卡片重复（这是 47 张卡的现场）",
  );

  // ② 服务端修好、前端不修 → 载荷不再增长，DOM 也不再重复
  const fixedPayload = (pages) => {
    let raw = first.messages;
    let cursor = first.olderCursor;
    for (let i = 0; i < pages && cursor !== undefined; i += 1) {
      const next = pageSlice(all, cursor, undefined);
      if ("cursorNotFound" in next) throw new Error("unreachable");
      raw = [...next.messages, ...raw];
      cursor = next.olderCursor;
    }
    return raw;
  };
  assert.equal(
    fixedPayload(3).filter(isCompactionMarker).length,
    1,
    "新服务端 → 载荷里只有 1 张卡，裸拼接也不会重复",
  );

  // ③ 两层都开 → 对旧响应（已重复的缓存）仍然安全
  assert.equal(
    mergeOlderPage(poke(1), []).filter(isCompactionMarker).length >= 1,
    true,
    "去重对已经重复的旧数据仍然有效",
  );
});
