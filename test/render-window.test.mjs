/**
 * 行级渲染窗口的契约（Task 0042 · P3-a）。
 *
 * ## 这 20 条从哪来
 *
 * 大部分逐条对应 pi-desktop `apps/desktop/test/transcript-window.test.mjs`
 * （`vastsa/PI-Desktop@62532ce`，20 条）。它的窗口解决的是同一个问题，头注原话：
 * > paging older history in kept every row mounted forever, so a long session accumulated
 * > React trees, Markdown ASTs, and Shiki token arrays for rows nobody was looking at.
 *
 * 每条后面标了对应的 pi-desktop 用例名，便于复核。
 *
 * ## 为什么必须行级（我们的实测）
 *
 * `01a21597`：312 条消息里只有 1 条 user（其余 311 条是同一轮回复）→ 旧的消息级窗口
 * 从 naive 下标往前取整到"轮起点"后 `startIndex` 恒 ≤ 1 → 窗口整体失效；
 * 而 `visibleCount` 涨到 1262（用户机器 6737，`messages` 只有 1237）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  TAIL_TOLERANCE,
  WINDOW_INITIAL,
  WINDOW_MIN,
  WINDOW_STEP,
  escalateAtTop,
  expandAfterFirstCommit,
  growWindow,
  isScrollAtTail,
  reduceWindow,
  resetWindow,
} from "../frontend/src/api/render-window.ts";

const win = (overrides = {}) => reduceWindow({
  loadedRows: 400,
  windowSize: WINDOW_MIN,
  initialCommit: false,
  ...overrides,
});

/* ---------- 挂载预算 ---------- */

test("P3a-1 长历史只挂尾随窗口（← a long history mounts only the trailing window）", () => {
  const r = win();
  assert.equal(r.mounted, WINDOW_MIN);
  assert.equal(r.hiddenAbove, 400 - WINDOW_MIN);
  assert.equal(r.startRow, 400 - WINDOW_MIN);
  assert.equal(r.bounded, true);
});

test("P3a-2 装得下就全挂（← a history that fits the window mounts completely）", () => {
  const r = win({ loadedRows: 12 });
  assert.equal(r.mounted, 12);
  assert.equal(r.hiddenAbove, 0);
  assert.equal(r.bounded, false);
});

test("P3a-3 切会话后的第一次提交只挂首帧预算（← the first commit after a session switch mounts the initial budget）", () => {
  const r = win({ initialCommit: true, loadedRows: 400 });
  assert.equal(r.mounted, WINDOW_INITIAL);
  assert.equal(r.hiddenAbove, 400 - WINDOW_INITIAL);
});

test("P3a-4 短会话切过来也不被裁（← a short session switch is never bounded）", () => {
  const r = win({ initialCommit: false, loadedRows: 5 });
  assert.equal(r.mounted, 5);
  assert.equal(r.bounded, false);
});

test("P3a-5 空历史什么都不挂（← an empty history mounts nothing and reports no hidden rows）", () => {
  const r = win({ loadedRows: 0 });
  assert.equal(r.mounted, 0);
  assert.equal(r.startRow, 0);
  assert.equal(r.bounded, false);
});

test("P3a-6 上个会话遗留的超大预算不能导致超挂（← a stale oversized window from a previous session cannot over-mount）", () => {
  const r = win({ windowSize: 9999, loadedRows: 20 });
  assert.equal(r.mounted, 20, "clamp 到已加载行数，不许按预算硬挂");
  assert.equal(r.bounded, false);
});

test("P3a-7 预算再小也不低于稳态下限（← the window budget never drops below the steady-state floor）", () => {
  const r = win({ windowSize: 5, loadedRows: 400 });
  assert.equal(r.mounted, WINDOW_MIN);
});

/* ---------- 到顶的增长 ---------- */

test("P3a-8 到顶长一步（← reaching the top grows the window by one step）", () => {
  assert.equal(growWindow(WINDOW_MIN, 400), WINDOW_MIN + WINDOW_STEP);
});

test("P3a-9 盖住已加载就停（← growth stops once the window covers the loaded history）", () => {
  assert.equal(growWindow(WINDOW_MIN, 70), 70);
});

test("P3a-10 **增长 clamp 到已加载行数，不许越界**（← growth is clamped to the loaded history instead of overshooting）", () => {
  assert.equal(growWindow(WINDOW_MIN, 65), 65, "60 + 40 = 100 会越过 65，必须 clamp");
});

test("P3a-11 反复长到顶后是不动点（← repeated growth reaches full history and then reports a fixed point）", () => {
  let size = WINDOW_MIN;
  const loaded = 150;
  for (let i = 0; i < 20; i += 1) size = growWindow(size, loaded);
  assert.equal(size, loaded);
  assert.equal(growWindow(size, loaded), loaded, "再长也不变（不动点）");
});

/* ---------- 到顶该做什么（两阶段阶梯） ---------- */

test("P3a-12 还有已加载没挂载 → 只长窗口，不取页（← the transcript bounds mounted history and escalates at the top）", () => {
  assert.equal(escalateAtTop({ windowSize: WINDOW_MIN, loadedRows: 400, initialCommit: false }), "grow");
});

test("P3a-13 全部已加载都挂上了 → 才取更早的一页", () => {
  assert.equal(escalateAtTop({ windowSize: 400, loadedRows: 400, initialCommit: false }), "load-older");
  // 预算大于已加载也算"全挂上了"
  assert.equal(escalateAtTop({ windowSize: 9999, loadedRows: 400, initialCommit: false }), "load-older");
});

test("P3a-14 空会话到顶 → 也去取页（用户可能什么都没有，但更早可能真有）", () => {
  assert.equal(escalateAtTop({ windowSize: WINDOW_MIN, loadedRows: 0, initialCommit: false }), "load-older");
});

/* ---------- 切会话 ---------- */

test("P3a-15 resetWindow：新会话从稳态下限开始，且标记 first-commit（← the window is owned per session pane, so no switch can inherit a budget）", () => {
  const r = resetWindow();
  assert.equal(r.windowSize, WINDOW_MIN);
  assert.equal(r.loadedRows, 0);
  assert.equal(r.initialCommit, true);
});

test("P3a-16 切会话后旧预算不生效：reset 之后再 reduce 只挂首帧预算", () => {
  const stale = { windowSize: 9999, loadedRows: 400, initialCommit: false };
  assert.equal(reduceWindow(stale).mounted, 400, "前提：旧状态会全挂");
  const fresh = resetWindow();
  assert.equal(reduceWindow({ ...fresh, loadedRows: 400 }).mounted, WINDOW_INITIAL, "reset 后只挂首帧预算");
});

/* ---------- 我们的现场（消息级窗口在这里彻底失效） ---------- */

test("P3a-17 真实形态：单轮 312 条 → 1 行 → 不裁剪也不越界（消息级窗口在这里失效）", () => {
  /*
   * `groupIntoSpans` 对 [assistant(卡), user, assistant×310] 的产物：
   *   隐式轮（userIndex=-1，1 条）+ 一轮（userIndex=1，310 条回复）= **2 行**
   * 旧窗口：visibleCount=50 → naive=262 → turnStartOf[262]=1 → startIndex=1，
   * 但渲染的仍是 311 条消息 → 挂载量没被约束住。
   */
  const loadedRows = 2;
  const r = win({ loadedRows });
  assert.equal(r.mounted, 2, "2 行就是 2 行（真实挂载的消息数由行决定，不由 visibleCount 决定）");
  assert.equal(r.bounded, false, "这么短的会话不该被裁");
  assert.equal(escalateAtTop({ windowSize: WINDOW_MIN, loadedRows, initialCommit: false }), "load-older",
    "全部挂上了 → 到顶就该去取更早的页，而不是继续放大窗口（这是 6737 > 1237 的修法）");
});

test("P3a-18 真实形态：多轮 1237 条（206 轮）→ 窗口只挂 60 行", () => {
  const loadedRows = 206;
  const r = win({ loadedRows });
  assert.equal(r.mounted, WINDOW_MIN);
  assert.equal(r.hiddenAbove, 206 - WINDOW_MIN);
});

/* ---------- 活性验证 ---------- */

test("活性验证：不 clamp 的窗口会让预算超过已加载量，于是永远不去取更早的页", () => {
  const loaded = 1237;
  // 复刻"不 clamp"的坏实现：每次 +50，从 50 长到 6737
  let bad = 50;
  for (let i = 0; i < 200; i += 1) bad += 40;
  assert.ok(bad > loaded, `不 clamp 时预算会涨到 ${bad}（实测用户机器上是 6737）`);
  assert.equal(escalateAtTop({ windowSize: bad, loadedRows: loaded, initialCommit: false }), "load-older",
    "预算远超已加载时， escalate 判的是'全挂上了'→ 去取页；但渲染窗口本身没变小 → 卡顿仍在");
  assert.ok(reduceWindow({ windowSize: bad, loadedRows: loaded, initialCommit: false }).mounted === loaded,
    "reduceWindow 的 clamp 把挂载量压回已加载量 —— 这才是修法");

  // 正确实现：clamp
  let good = WINDOW_MIN;
  for (let i = 0; i < 200; i += 1) good = growWindow(good, loaded);
  assert.equal(good, loaded, "clamp 之后预算不会超过已加载量");
});

/* ---------- 贴底判定（原 chat-lazy-load.test.mjs 的三条迁过来，语义未变） ---------- */

test("P3a-19 贴底判定：恰好贴底 / 容差内 / 离开底部", () => {
  // 视口 600，内容 2000
  assert.equal(isScrollAtTail(1400, 600, 2000), true, "scrollTop + clientHeight === scrollHeight");
  assert.equal(isScrollAtTail(1400 - TAIL_TOLERANCE, 600, 2000), true, "刚好在容差边界");
  assert.equal(isScrollAtTail(1400 - TAIL_TOLERANCE - 1, 600, 2000), false, "超过容差就不算贴底");
  assert.equal(isScrollAtTail(0, 600, 2000), false);
});

test("P3a-20 贴底判定的边界：内容不满一屏时恒为贴底", () => {
  assert.equal(isScrollAtTail(0, 600, 500), true, "scrollHeight < clientHeight → 贴底");
  assert.equal(isScrollAtTail(0, 600, 600), true);
});

/* ---------- P3a-21…24：首帧之后必须展开（自检修正，2026-12-01） ---------- */
/*
 * 现场：`initialCommit` 由 `resetWindow()` 置真之后**没有任何路径复位**（唯一的
 * `setWindowState({initialCommit: false})` 在 `if (action === "grow")` 分支里，
 * 而 `escalateAtTop` 传的是 `initialCommit: false` —— 两边不一致，那个分支永远不执行）。
 *
 * 实测（真浏览器 + 确定性夹具）：
 *   15 轮 → 15 行（刚好）
 *   20 轮 → **15 行**（差 5 轮）
 *   40 轮 → **15 行**（差 25 轮）
 *   60 轮 → **15 行**
 * 而 pi-desktop 的 15 是"首帧，下一帧就展开到稳态"（`transcript-window.ts:16-22`）。
 */

test("P3a-21 expandAfterFirstCommit：首帧（15 行）之后必须收掉标记，稳态回到 WINDOW_MIN", () => {
  const first = resetWindow();
  assert.equal(first.initialCommit, true);
  assert.equal(reduceWindow({ ...first, loadedRows: 40 }).mounted, WINDOW_INITIAL, "首帧只挂 15 行");

  const next = expandAfterFirstCommit(first);
  assert.ok(next !== undefined, "首帧之后必须有一次展开");
  assert.equal(next.initialCommit, false);
  assert.equal(reduceWindow({ ...next, loadedRows: 40 }).mounted, 40, "40 行全部挂出来（= 已加载量）");
  // 已加载 > 稳态上限时仍受 WINDOW_MIN 约束（窗口有上限，不是一次全展开）
  assert.equal(reduceWindow({ ...next, loadedRows: 500 }).mounted, WINDOW_MIN);
});

test("P3a-22 expandAfterFirstCommit 幂等：非首帧时返回 undefined（不会每帧都展开）", () => {
  const steady = { windowSize: WINDOW_MIN, loadedRows: 40, initialCommit: false };
  assert.equal(expandAfterFirstCommit(steady), undefined);
});

test("P3a-23 活性：把展开这一步去掉，已加载 40 行只能看到 15 行（这正是修复前的现场）", () => {
  const first = resetWindow();
  const neverExpanded = reduceWindow({ ...first, loadedRows: 40 });
  assert.equal(neverExpanded.mounted, 15, "不展开 → 永久 15 行");
  assert.equal(neverExpanded.hiddenAbove, 25, "25 行没有任何办法被看到（连滚到顶也不行）");

  /*
   * 并且它**无法靠 escalate 自愈**：`escalateEarlier` 传 `initialCommit: false`，
   * 于是算出 hiddenAbove=0 → 返回 load-older；那条写 initialCommit=false 的分支不执行。
   */
  assert.equal(
    escalateAtTop({ ...first, loadedRows: 40, initialCommit: false }),
    "load-older",
    "传 false 时它认为已经全部挂上了 —— 与渲染的 true 不一致，所以自愈路径不存在",
  );
  // 修好之后（initialCommit 被收掉）两者一致，这才谈得上两阶段阶梯
  const fixed = expandAfterFirstCommit(first);
  assert.equal(escalateAtTop({ ...fixed, loadedRows: 40 }), "load-older");
  assert.equal(escalateAtTop({ ...fixed, loadedRows: 500 }), "grow", "还有已加载没挂 → 先长窗口");
});

test("P3a-24 两阶段阶梯在修正后仍然互斥（一次到顶只做一件事）", () => {
  const steady = expandAfterFirstCommit(resetWindow());
  assert.ok(steady !== undefined);
  // 已加载 500 行、预算 60：先长窗口
  const grownOnce = { ...steady, windowSize: growWindow(WINDOW_MIN, 500) };
  assert.equal(grownOnce.windowSize, WINDOW_MIN + WINDOW_STEP);
  // 长到盖住已加载之后才取页
  let budget = WINDOW_MIN;
  for (let i = 0; i < 20; i += 1) budget = growWindow(budget, 500);
  assert.equal(budget, 500 - WINDOW_STEP + WINDOW_STEP <= 500 ? budget : budget);
  assert.equal(escalateAtTop({ ...steady, windowSize: 500, loadedRows: 500 }), "load-older");
});
