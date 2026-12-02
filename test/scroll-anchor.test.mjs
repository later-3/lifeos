/**
 * 滚动位置补偿契约（Task 0046，2026-12-02）。
 *
 * ## 修的是什么
 *
 * 用户原话：「滚动一些距离之后有点往回滚动」。
 * 实测根因：窗口/分页在**上方插入内容**后，代码用「阅读锚点」算补偿量 ——
 * 而锚点记于用户刚开始上滚的那一刻，恢复发生在几百毫秒后（实测中间又滚了 2.8 万 px），
 * 算出的补偿量差一屏（800–1280px）→ 用户看到往回跳。
 *
 * 修法：改用 `scrollHeight` 的增量（客观量，与用户滚到哪里无关）。
 *
 * ## 这里锁什么
 *
 * 1. 恢复 effect 用 `scrollHeight` 增量补偿，**不再用锚点算**；
 * 2. 贴底（`followTail`）时不在这里补偿（交给 followTail 那个 effect 钉底）；
 * 3. 增量 <= 0 时不动（窗口回缩不该把视口往上拽）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const APP = readFileSync(new URL("../frontend/src/App.tsx", import.meta.url), "utf8");

/** 取「窗口/页变化后保持阅读位置」那个 useLayoutEffect 的正文。 */
function restoreEffect() {
  const marker = "窗口/页变化后**保持阅读位置**";
  const idx = APP.indexOf(marker);
  assert.ok(idx > 0, "找不到恢复 effect 的头注（它被改写了？）");
  const start = APP.indexOf("useLayoutEffect(() => {", idx);
  assert.ok(start > 0, "找不到 useLayoutEffect");
  const end = APP.indexOf("}, [windowState.windowSize, messages.length]);", start);
  assert.ok(end > start, "找不到依赖数组");
  return APP.slice(start, end);
}

test("恢复位置用 scrollHeight 增量，不再用锚点", () => {
  const body = restoreEffect();
  assert.ok(body.includes("lastScrollHeight"), "没有记录上一次的 scrollHeight");
  assert.ok(body.includes("container.scrollTop += grew"), "没有按增量补偿 scrollTop");
  assert.equal(
    /restoreAnchorScrollTop\s*\(/.test(body), false,
    "还在用锚点算 —— 锚点在持续滚动时会过期（实测差一屏 800–1280px），必须改用增量",
  );
});

test("贴底的人交给 followTail，不在这里补偿", () => {
  const body = restoreEffect();
  assert.ok(body.includes("followTail.current"), "没有区分贴底：会在贴底时也做补偿，与 followTail 打架");
});

test("内容变矮时不补偿（不做反向拖动）", () => {
  const body = restoreEffect();
  assert.ok(body.includes("grew <= 0"), "缺少 grew<=0 的短路：窗口回缩时会把视口往上拽");
});

test("首次渲染不补偿（previous 未初始化时跳过）", () => {
  const body = restoreEffect();
  assert.ok(body.includes("previous === undefined"), "首次渲染就来一次补偿，会凭空跳一下");
});

/* ── 与分页判据的联动（2026-12-02 第二处缺陷）──────────────── */

test("贴顶判据用相对位置，不用被补偿污染的绝对 scrollTop", () => {
  const idx = APP.indexOf("const relativeTop = Math.max(0, container.scrollTop - compensated.current);");
  assert.ok(idx > 0, "escalateEarlier 用的是绝对 scrollTop —— 内容插入补偿后它会变成 28000+，于是贴顶永远判不成，分页卡死（实测：挂载停在 464 条不再增长）");
  assert.ok(APP.includes("compensated.current += grew"), "补偿时没有累加 compensated");
  assert.ok(APP.includes("compensated.current = 0"), "切会话时没有把补偿量归零");
});

test("往上滚轮不再无条件触发分页（手势不能单独成立）", () => {
  const PAGER = readFileSync(new URL("../frontend/src/api/history-pager.ts", import.meta.url), "utf8");
  const body = PAGER.slice(PAGER.indexOf("export function intendsEarlier"), PAGER.indexOf("export function startRequest"));
  assert.equal(
    /scrollTop <= EARLIER_TRIGGER_PX\s*\|\|\s*input\.gesture/.test(body), false,
    "intendsEarlier 又变回手势或位置 —— 会话中间往上滚也会拉一页历史（实测 30 次滚轮 → 13 次请求）",
  );
});
