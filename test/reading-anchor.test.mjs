/**
 * 阅读锚点的契约（Task 0042 · P3-b）。
 *
 * ## 为什么这几条必须有
 *
 * 旧实现用 `scrollHeight - scrollTop`（距底部距离）恢复位置。窗口**前移**时底部内容变了，
 * 按距底部恢复会错位到完全不相干的位置 —— 比现在的 bug 更刺眼。
 *
 * ## 参考
 *
 * - dsh `ui-conversation/src/client/chat/ChatView.tsx:86-98`（锚点是 `data-chat-anchor-key` + 相对 top）
 *   与 `:224-232`（`el.scrollTop += flowTop(row, el) - anchor.top`）
 * - pi-desktop `lib/transcript-reading-position.ts:3-9`（书签带 `windowSize`）+
 *   `test/transcript-reading-position-fallback.test.mjs:93`（锚点行已卸载 → 退回 offset）
 *   与 `:129`（没有布局 → 拒绝恢复，不写 0）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { anchorStillValid, pickAnchorRow, restoreScrollTop } from "../frontend/src/api/reading-anchor.ts";

const row = (id, top, height = 100) => ({ id, top, bottom: top + height });

test("P3b-1 锚点取视口顶部那行（可能只露一半）", () => {
  const rows = [row("a", -500, 200), row("b", -300, 200), row("c", -100, 200), row("d", 100, 200)];
  // 视口 [0, 800)：b 的 bottom=-100 已过；c 的 bottom=100 > 0 → c 是顶部那行
  const anchor = pickAnchorRow(rows, 0, 800);
  assert.equal(anchor?.rowId, "c");
  assert.equal(anchor?.top, -100, "记录的是它相对视口的位移");
});

test("P3b-2 第一行就从视口顶部开始时也正确（top=0）", () => {
  const rows = [row("a", 0, 200), row("b", 200, 200)];
  const anchor = pickAnchorRow(rows, 0, 800);
  assert.equal(anchor?.rowId, "a");
  assert.equal(anchor?.top, 0);
});

test("P3b-3 内容还没铺满视口（全在下方）→ 锚第一行，不返回 undefined", () => {
  const rows = [row("a", 300, 200), row("b", 500, 200)];
  const anchor = pickAnchorRow(rows, 0, 800);
  assert.equal(anchor?.rowId, "a", "否则恢复时算不动，会跳到 0");
});

test("P3b-4 空列表 → undefined（调用方保持现状）", () => {
  assert.equal(pickAnchorRow([], 0, 800), undefined);
});

test("P3b-5 恢复：窗口前移后那一行回到原位（±2px）", () => {
  // 记录时：行 c 从 -100 开始、高 200（所以底边 100 越过视口顶 → 它是顶部那行）
  const before = [row("a", -500, 200), row("b", -300, 200), row("c", -100, 200), row("d", 100, 200)];
  const anchor = pickAnchorRow(before, 0, 800);
  assert.equal(anchor?.rowId, "c");
  // 窗口前移：上面多了 5 行（每行 100px）→ c 现在在 400
  const after = [row("x", -500), row("y", -400), row("z", -300), row("w", -200), row("v", -100),
    row("a", 0, 200), row("b", 200, 200), row("c", 400, 200)];
  const scrollTop = restoreScrollTop(anchor, after, 0, 1000);
  assert.equal(scrollTop, 1500, "scrollTop 1000 + (400 - (-100)) = 1500");
  /*
   * 校验"行回到原位"必须按**同一坐标系**算：
   * `rows[].top` 是**屏幕坐标**（getBoundingClientRect().top），滚动后整列行会跟着上移 `scrollTop`。
   * 所以恢复后的屏幕位置 = 旧屏幕位置 - 滚动增量。
   */
  const scrollDelta = scrollTop - 1000;                    // 多滚了 500
  const screenTopAfter = after.find((r) => r.id === "c").top - scrollDelta;
  const relativeAfter = screenTopAfter - 0;                // 视口顶仍是 0
  assert.equal(relativeAfter, -100, "行回到原位（这正是要求 ≤2px 的那个量）");
});

test("P3b-6 锚点行已卸载 → undefined（不瞎写 0）", () => {
  const anchor = { rowId: "gone", top: -50 };
  const after = [row("a", 0), row("b", 100)];
  assert.equal(restoreScrollTop(anchor, after, 0, 500), undefined, "找不到就交给调用方保持现状");
});

test("P3b-7 恢复结果不为负（顶到边界就停在 0）", () => {
  // 记录时它在视口顶下方 200px（用户还没滚到它）；恢复时它跑到了顶部
  // → 理论要往回滚 200px，但 scrollTop 只剩 50 → 必须停在 0，不能出负数
  const anchor = { rowId: "a", top: 200 };
  const after = [row("a", 0)];
  assert.equal(restoreScrollTop(anchor, after, 0, 50), 0, "负数会被浏览器夹成 0，但我们不该依赖它");
});

test("P3b-8 锚点有效性：行仍覆盖记录点 → 不变（避免像素抖动换行）", () => {
  const anchor = { rowId: "c", top: -100 };
  const c = row("c", -100);
  assert.equal(anchorStillValid(anchor, c, 0, 2), true);
  // 行整体移出记录点（-100 处）→ 失效
  const moved = row("c", 100);
  assert.equal(anchorStillValid(anchor, moved, 0, 2), false);
});

test("P3b-9 锚点有效性：行找不到 → false", () => {
  assert.equal(anchorStillValid({ rowId: "x", top: 0 }, undefined, 0, 2), false);
});

test("P3b-10 视口本身滚动时，锚点跟着换行（判据是 bottom > viewportTop）", () => {
  const rows = [row("a", 100, 200), row("b", 300, 200)];
  // a: [100, 300)，b: [300, 500)
  assert.equal(pickAnchorRow(rows, 0, 800)?.rowId, "a", "视口顶 0 → a 还没被滚走");
  assert.equal(pickAnchorRow(rows, 250, 800)?.rowId, "a", "视口顶 250：a 的底边 300 仍越过它 → 还是 a");
  assert.equal(pickAnchorRow(rows, 300, 800)?.rowId, "b", "视口顶 300：a 完全滚出去了 → 换成 b");
  assert.equal(pickAnchorRow(rows, 320, 800)?.rowId, "b");
  assert.equal(pickAnchorRow(rows, 500, 800), undefined, "全滚过去了 → 没有锚点（调用方保持现状）");
});

test("活性验证：用距底部距离恢复，窗口前移后会错位（这就是必须换锚点的原因）", () => {
  // 记录时的距底部距离
  const scrollHeightBefore = 2000;
  const scrollTopBefore = 1000;
  const savedDistance = scrollHeightBefore - scrollTopBefore; // 1000
  // 窗口前移：上面插了 500px 内容
  const scrollHeightAfter = 2500;
  const naive = Math.max(0, scrollHeightAfter - savedDistance); // 1500
  // 语义锚点算出来的是 1500 —— 恰好相同？不是：区别在"底部还长了"的情况
  const scrollHeightWithTail = 3200; // 尾部又追加了一轮
  const naiveWithTail = Math.max(0, scrollHeightWithTail - savedDistance); // 2200
  assert.notEqual(naiveWithTail, 1500, "底部一变，距底部的恢复值就错（2200 vs 正确的 1500）");
  assert.equal(naive, 1500, "底部没变时两者巧合相同 —— 所以只测这一种情况会漏掉缺陷");
});
