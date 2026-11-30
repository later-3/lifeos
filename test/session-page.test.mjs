/**
 * 会话分页切片的单测（Task 0042 · P1-a / P1-b，P4 后改写）。
 *
 * ## P4 之后的契约（2026-12-01）
 *
 * 分页**只裁，不搬**：`pageSlice()` 返回的是原数组的一段连续切片，任何一条消息的位置
 * 与它在全会话里的位置相同。压缩卡不特判、不补回队首。
 *
 * 为什么改掉"补回队首"（旧行为）：
 * 旧动机是"卡片在**模型投影**里是第一条，而 `?tail=200` 只取最后 200 条 → 卡片必然在窗口外"。
 * P4 之后读的是**整条分支**，卡片位置 = `firstKeptEntryId` 之前（pi-desktop `throughMessageId`
 * 「the row renders right after it」）。这时补回队首会**说谎**：
 * 实测 `01a21597`（2,993 条 / 3 张卡，真实下标 735 / 1423 / 2672）首屏窗口是 `[2793, 2993)`，
 * 一张卡都不在里面 —— 补回会把 3 张全挪到队首；用户往上滚到卡的真正位置时，
 * `mergeOlderPage` 又按 id 丢弃"真实那一份"、只留队首那份，于是卡永远停在错的位置
 *（这正是用户报的"最下面莫名其妙出现一个压缩卡"的同族缺陷）。
 *
 * ## 三条被锁住的不变量
 *
 * 1. **I1 位置不搬**：切片里每条消息的下标 = 它在 `all` 里的下标（相对偏移一致）。
 * 2. **I2 游标是首条 id**：下一页从这一页的第一条继续，不跳、不回头。
 * 3. **I3 拼接后 id 唯一**：`mergeOlderPage` 兜住"在飞的旧响应/陈旧响应"，
 *    这是 `key={message.id}` 成立的前提。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { pageSlice, mergeOlderPage } from "../src/session-page.ts";

const text = (id) => ({ id, blocks: [{ type: "text" }] });
const card = (id) => ({ id, blocks: [{ type: "compaction" }] });

/** 造一条会话：3 张卡分别在第 50 / 400 / 700 条，其余是正文。 */
function longSession(bodyCount = 900) {
  const all = Array.from({ length: bodyCount }, (_, i) => text(`m${i}`));
  for (const at of [700, 400, 50]) all.splice(at, 0, card(`c${at}`));
  return all;
}

const cardIds = (list) => list.filter((m) => (m.blocks ?? []).some((b) => b.type === "compaction")).map((m) => m.id);

test("P1a-1 首屏（?tail）：只裁，不搬 —— 切片里每条消息的相对位置与全量一致", () => {
  const all = longSession();
  const slice = pageSlice(all, undefined, 200);
  if ("cursorNotFound" in slice) throw new Error("unreachable");
  assert.equal(slice.tailStart, all.length - 200, "tailStart = 全会话长度 - 200");
  assert.deepEqual(slice.messages.map((m) => m.id), all.slice(-200).map((m) => m.id), "返回的就是尾部那 200 条，原样");
  assert.equal(slice.hasOlder, true);
  // 三张卡都在窗口之上（下标 50 / 400 / 700），所以这一页里一张都没有 —— 这是**正确**的
  assert.deepEqual(cardIds(slice.messages), [], "窗口内没有卡，就不返回卡（不补回队首）");
});

test("P1a-2 窗口覆盖到卡的**真实位置**时，它就出现在该位置（不是队首）", () => {
  const all = longSession();
  // 一直翻到覆盖 c400（下标 400）的一页
  let cursor;
  const first = pageSlice(all, undefined, 200);
  if ("cursorNotFound" in first) throw new Error("unreachable");
  cursor = first.olderCursor;
  let found;
  for (let page = 0; page < 6 && cursor !== undefined; page += 1) {
    const next = pageSlice(all, cursor, undefined, 200);
    if ("cursorNotFound" in next) throw new Error("unreachable");
    if (next.messages.some((m) => m.id === "c400")) { found = next; break; }
    cursor = next.olderCursor;
  }
  assert.ok(found !== undefined, "翻 6 页内必须能取到含卡片的那一页");
  const ids = found.messages.map((m) => m.id);
  const at = ids.indexOf("c400");
  assert.ok(at >= 0, "这一页里有 c400");
  assert.notEqual(at, 0, "卡片不在队首 —— 它留在自己真实的位置");
  // 真实位置直接从 `all` 里查（不手算下标 —— 手算会把"夹具怎么造"混进断言）
  const realIndex = all.findIndex((m) => m.id === "c400");
  assert.ok(realIndex > 0, "c400 在会话里有一个真实下标");
  assert.equal(found.tailStart + at, realIndex, "页面内下标 + 页起点 = 会话内真实下标（位置不搬）");
});

test("P1a-3 连续翻页直到最前：每张卡**只出现一次**，且 id 全局唯一", () => {
  const all = longSession();
  const first = pageSlice(all, undefined, 200);
  if ("cursorNotFound" in first) throw new Error("unreachable");
  let merged = first.messages;
  let cursor = first.olderCursor;
  let pages = 0;
  while (cursor !== undefined && pages < 20) {
    const next = pageSlice(all, cursor, undefined, 200);
    if ("cursorNotFound" in next) throw new Error("unreachable");
    merged = mergeOlderPage(next.messages, merged);
    cursor = next.olderCursor;
    pages += 1;
  }
  assert.ok(pages >= 4, `确实翻了多页（实际 ${pages}）`);
  const ids = merged.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, `id 必须唯一（${ids.length} 条）`);
  assert.equal(merged.length, all.length, "翻到底时应当拼回整条会话");
  assert.deepEqual(cardIds(merged), ["c50", "c400", "c700"], "三张卡都在，且按真实顺序");
  assert.deepEqual(merged.map((m) => m.id), all.map((m) => m.id), "拼接结果的顺序 = 原始顺序");
});

test("P1a-4 游标失效 → cursorNotFound（不静默返回空页）", () => {
  const all = longSession(50);
  const slice = pageSlice(all, "not-a-real-id", undefined);
  assert.ok("cursorNotFound" in slice, "找不到游标必须明确报错");
});

test("P1a-5 游标 = 这一页的首条 id（下一页从它之前继续）", () => {
  const all = longSession();
  const slice = pageSlice(all, undefined, 200);
  if ("cursorNotFound" in slice) throw new Error("unreachable");
  assert.equal(slice.olderCursor, all[all.length - 200].id, "游标是页首条");
  const next = pageSlice(all, slice.olderCursor, undefined, 200);
  if ("cursorNotFound" in next) throw new Error("unreachable");
  assert.equal(next.tailStart, all.length - 400, "下一页紧挨着上一页之前");
  assert.equal(next.messages[next.messages.length - 1]?.id, all[all.length - 201]?.id, "两页之间没有缝也不重叠");
});

test("P1a-6 全量（不传 tail 也不传 before）：返回全部，不裁", () => {
  const all = longSession(30);
  const slice = pageSlice(all, undefined, undefined);
  if ("cursorNotFound" in slice) throw new Error("unreachable");
  assert.equal(slice.messages.length, all.length);
  assert.equal(slice.hasOlder, false);
  assert.equal(slice.tailStart, 0);
});

test("P1b-1 mergeOlderPage：无重叠时正常前置", () => {
  const existing = [text("m2"), text("m3")];
  const older = [text("m0"), text("m1")];
  assert.deepEqual(mergeOlderPage(older, existing).map((m) => m.id), ["m0", "m1", "m2", "m3"]);
});

test("P1b-2 mergeOlderPage：同 id 只留一份，且以 existing（更新的）为准", () => {
  const existing = [{ id: "x", blocks: [{ type: "text" }], extra: "new" }];
  const older = [{ id: "x", blocks: [{ type: "text" }], extra: "old" }, text("y")];
  const merged = mergeOlderPage(older, existing);
  assert.equal(merged.filter((m) => m.id === "x").length, 1, "同 id 只能留一份");
  assert.equal(merged.find((m) => m.id === "x")?.extra, "new", "existing 那份胜出");
  assert.deepEqual(merged.map((m) => m.id), ["y", "x"]);
});

test("P1b-3 mergeOlderPage：older 内部重复也只留第一条", () => {
  const merged = mergeOlderPage([text("a"), text("a"), text("b")], []);
  assert.deepEqual(merged.map((m) => m.id), ["a", "b"]);
});

test("P1b-4 mergeOlderPage：完全重复的一页 → 结果与 existing 相同（不新建数组）", () => {
  const existing = [text("a"), text("b")];
  const merged = mergeOlderPage([text("a"), text("b")], existing);
  assert.equal(merged, existing, "没有新内容时原样返回（避免无谓重渲染）");
});

test("P1b-5 mergeOlderPage：没有 id 的消息不被去重误删（保留对象引用）", () => {
  const anonymous = { blocks: [{ type: "text" }] };
  const merged = mergeOlderPage([text("a")], [anonymous]);
  assert.equal(merged.length, 2);
  assert.equal(merged[1], anonymous, "无 id 的必须原样保留（同引用）");
});

test("P1b-6 mergeOlderPage：older 为空 → 原数组", () => {
  const existing = [text("a")];
  assert.equal(mergeOlderPage([], existing), existing);
});

/*
 * 活性验证（testing 2.4）：把"补回队首"这个动作加回来，下面这一条必须红。
 *
 * 它证明的不是"我们删了一段代码"，而是**删掉的那段是错的**：一旦把窗口外的卡补回队首，
 * 卡片的位置就不再是 `firstKeptEntryId` 之前，用户上滚到真实位置时会看到两张同名卡
 * （或因为去重只留队首那张 → 卡永久错位）。
 */
test("活性：若补回队首，卡片会离开真实位置（这条断言锁住「不搬」）", () => {
  const all = longSession();
  const first = pageSlice(all, undefined, 200);
  if ("cursorNotFound" in first) throw new Error("unreachable");

  /** 旧实现（P4 之前）：把窗口之外的压缩标记补到队首。 */
  const hoisted = (slice) => {
    const markers = all.slice(0, slice.tailStart).filter((m) => (m.blocks ?? []).some((b) => b.type === "compaction"));
    return markers.length === 0 ? slice.messages : [...markers, ...slice.messages];
  };

  const withHoist = hoisted(first);
  assert.ok(cardIds(withHoist).length > 0, "前提：旧实现确实会补出卡片");
  assert.equal(withHoist[0].id, "c50", "旧实现把最早的卡搬到队首");
  assert.equal(first.tailStart + 0, all.length - 200, "而新实现的首条是正文（位置没被搬）");
  assert.deepEqual(cardIds(first.messages), [], "新实现不会凭空在窗口里塞一张卡");
});
