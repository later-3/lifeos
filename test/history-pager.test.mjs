/**
 * 取更早历史的分页状态机契约（Task 0042 · P3-c）。
 *
 * 两个缺陷各对一家参考：
 * - **触发只靠 IntersectionObserver**：内容不足一屏时列表根本不能滚 → 更早的历史不可达
 *   （lobe `useEarlierHistoryTrigger.ts:18-24` 的注释原话讲的就是这个）
 * - **没有终止态**：后端说有更早但取不到时无限重试
 *   （opencode `history-machine.ts:40-46` 的 `exhausted.stalled`）
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  EARLIER_TRIGGER_PX,
  IDLE,
  LOAD_TIMEOUT_MS,
  RETRY_COOLDOWN_MS,
  canRequest,
  failRequest,
  intendsEarlier,
  pagerText,
  resetPager,
  settleRequest,
  startRequest,
} from "../frontend/src/api/history-pager.ts";

test("P3c-1 常量与参考实现同值（不自创数字）", () => {
  assert.equal(EARLIER_TRIGGER_PX, 200, "lobe EARLIER_HISTORY_TRIGGER_PX = 200");
  assert.equal(LOAD_TIMEOUT_MS, 30_000, "opencode HISTORY_LOAD_TIMEOUT_MS = 30_000");
  assert.equal(RETRY_COOLDOWN_MS, 2_000, "opencode HISTORY_RETRY_COOLDOWN_MS = 2_000");
});

test("P3c-2 内容不足一屏（没有滚动条信息）时，向上手势仍算意图", () => {
  // 这是"滚不到历史"的直接成因：列表不能滚，scroll-only 触发永远不响
  assert.equal(intendsEarlier({ gesture: true }), true);
  assert.equal(intendsEarlier({}), false, "没有手势也没有位置 → 不触发（别乱发请求）");
});

test("P3c-3 滚到顶部 200px 内算意图，超过不算", () => {
  assert.equal(intendsEarlier({ scrollTop: 0 }), true);
  assert.equal(intendsEarlier({ scrollTop: 200 }), true, "等于阈值也算");
  assert.equal(intendsEarlier({ scrollTop: 201 }), false);
  assert.equal(intendsEarlier({ scrollTop: 900 }), false, "在底部附近不该取更早");
});

test("P3c-4 在飞时不重复请求；一只手势只发一次", () => {
  const loading = startRequest(IDLE, 1000);
  assert.equal(loading.status, "loading");
  assert.equal(startRequest(loading, 1001), loading, "第二个请求必须被挡住");
  // 模拟"连续 5 次 wheel"
  let phase = IDLE;
  let calls = 0;
  for (let i = 0; i < 5; i += 1) {
    const next = startRequest(phase, 1000 + i);
    if (next !== phase) calls += 1;
    phase = next;
  }
  assert.equal(calls, 1, "5 次手势只该发 1 个请求");
});

test("P3c-5 成功且内容变多 → 回到 idle（可以继续翻）", () => {
  const loading = startRequest(IDLE, 0);
  const next = settleRequest(loading, { before: "m100", after: "m0", hasOlder: true });
  assert.equal(next.status, "idle");
});

test("P3c-6 **最旧那条没变 → exhausted.stalled，不再请求**（opencode 的终止态）", () => {
  const loading = startRequest(IDLE, 0);
  const next = settleRequest(loading, { before: "m0", after: "m0", hasOlder: true });
  assert.equal(next.status, "exhausted");
  assert.equal(next.status === "exhausted" && next.stalled, true);
  assert.equal(canRequest(next, Date.now()), false, "stalled 之后任何手势都不该再发请求");
  assert.equal(startRequest(next, Date.now()), next, "startRequest 也必须拒绝");
});

test("P3c-7 服务端说没有更早 → exhausted（非 stalled），文案不同", () => {
  const loading = startRequest(IDLE, 0);
  const next = settleRequest(loading, { before: "m0", after: undefined, hasOlder: false });
  assert.equal(next.status, "exhausted");
  assert.equal(next.status === "exhausted" && next.stalled, false);
  assert.match(pagerText(next) ?? "", /最早/);
  assert.match(pagerText({ status: "exhausted", stalled: true, oldest: "m0" }) ?? "", /全部/);
});

test("P3c-8 失败 → 冷却期内不自动重试，冷却后可以", () => {
  const loading = startRequest(IDLE, 0);
  const failed = failRequest(loading, 5000);
  assert.equal(failed.status, "failed");
  assert.equal(canRequest(failed, 5000), false, "立刻重试会被挡住（避免打爆后端）");
  assert.equal(canRequest(failed, 5000 + RETRY_COOLDOWN_MS - 1), false);
  assert.equal(canRequest(failed, 5000 + RETRY_COOLDOWN_MS), true, "冷却结束后放行");
  assert.equal(startRequest(failed, 5000 + RETRY_COOLDOWN_MS).status, "loading");
});

test("P3c-9 只有 loading 状态才能被 settle / fail（乱序事件不要串状态）", () => {
  const idle = IDLE;
  assert.equal(settleRequest(idle, { before: "a", after: "b", hasOlder: true }), idle);
  assert.equal(failRequest(idle, 1), idle);
  const loading = startRequest(IDLE, 0);
  const settled = settleRequest(loading, { before: "a", after: "b", hasOlder: true });
  assert.equal(failRequest(settled, 9), settled, "已经结算过的不该被迟到的失败改回 failed");
});

test("P3c-10 切会话归零（新会话不继承旧结论）", () => {
  const stalled = { status: "exhausted", stalled: true, oldest: "m0" };
  assert.equal(canRequest(stalled, 1e9), false);
  const fresh = resetPager();
  assert.equal(fresh.status, "idle");
  assert.equal(canRequest(fresh, 1e9), true);
});

test("P3c-11 每种结局都有可读文案（规范 2.33：不能没有出口）", () => {
  assert.match(pagerText({ status: "loading" }) ?? "", /正在取/);
  assert.match(pagerText({ status: "failed", at: 0 }) ?? "", /失败/);
  assert.equal(pagerText(IDLE), undefined, "idle 时不写任何结论");
});

test("活性验证：没有 stalled 终止态时会无限重试", () => {
  // 复刻"没有 stalled 判断"的旧实现
  const oldSettle = (phase, input) => {
    if (phase.status !== "loading") return phase;
    if (!input.hasOlder) return { status: "exhausted", stalled: false };
    return { status: "idle" };           // ← 就算什么都没加也回 idle
  };
  let phase = IDLE;
  let requests = 0;
  for (let i = 0; i < 50; i += 1) {
    const next = startRequest(phase, i * 10);
    if (next !== phase) requests += 1;
    phase = oldSettle(next, { before: "m0", after: "m0", hasOlder: true });
  }
  assert.equal(requests, 50, "旧实现：50 次手势 = 50 个请求（无限重试）");
  // 新实现
  let good = IDLE;
  let goodRequests = 0;
  for (let i = 0; i < 50; i += 1) {
    const next = startRequest(good, i * 10);
    if (next !== good) goodRequests += 1;
    good = settleRequest(next, { before: "m0", after: "m0", hasOlder: true });
  }
  assert.equal(goodRequests, 1, "新实现：第 1 次之后就 stalled，50 次手势只发 1 个请求");
});
