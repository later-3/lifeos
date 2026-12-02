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
  canLoadOlder,
  canRequest,
  exhaustedNow,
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

/*
 * 2026-12-02 新增：**手势不能单独成立**。
 *
 * 旧实现是 `scrollTop <= 200 || gesture === true` —— 第二个条件是"或"，
 * 于是"在会话中间往上滚一格"也被判定为"要取更早的历史"。
 * 实测：往上滚 30 次 → 发出 13 次分页请求，每页插入 200 条（2–3 万 px），
 * 用户看到的是"一边滚一边被顶上三万像素"（他描述为"抽搐"）。
 */
test("P3c-3b 有手势但不在顶部 → 不取更早（这是 0046 修的缺陷）", () => {
  assert.equal(intendsEarlier({ scrollTop: 5000, gesture: true }), false,
    "会话中间往上滚只是读已加载的内容，不该拉一页历史把视口顶上三万像素");
  assert.equal(intendsEarlier({ scrollTop: 900, gesture: true }), false);
  assert.equal(intendsEarlier({ scrollTop: 201, gesture: true }), false);
});

test("P3c-3c 顶部附近 + 手势 → 仍然算（不能因为修而丢掉正常入口）", () => {
  assert.equal(intendsEarlier({ scrollTop: 0, gesture: true }), true);
  assert.equal(intendsEarlier({ scrollTop: 100, gesture: true }), true);
  assert.equal(intendsEarlier({ scrollTop: 200, gesture: true }), true);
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

/* ---------- P3c-13…16：**先问能不能发，再置 loading**（自检修正 2026-12-01） ---------- */
/*
 * 现场：`escalateEarlier` 先 `startRequest`（置 loading）再 `loadOlder`，
 * 而 `loadOlder` 在"没有游标"时直接 return，**一句都不结算** →
 * 哨兵永久停在「正在取更早的消息…」。实测（40 轮 / hasOlder=false 的真浏览器夹具）：
 * 修复前一直是 loading，base `f3d9b7b` 那一版是"40 行全看到、没有哨兵"。
 * 这是 `frontend/code.md` 2.33 说的「没有出口的等待」。
 */

test("P3c-13 canLoadOlder：没有游标就不该发请求（否则 loading 没有结算点）", () => {
  assert.equal(canLoadOlder({ hasOlder: true, cursor: "m10" }), true);
  assert.equal(canLoadOlder({ hasOlder: false, cursor: "m10" }), false, "服务端说没有更早的");
  assert.equal(canLoadOlder({ hasOlder: true, cursor: undefined }), false, "没有游标（首屏还没解析）");
  assert.equal(canLoadOlder({ hasOlder: true, cursor: "" }), false, "空游标等于没有");
  assert.equal(canLoadOlder({ hasOlder: false, cursor: undefined }), false);
});

test("P3c-14 活性：旧顺序（先 loading 再 loadOlder 直接 return）会永久卡在 loading", () => {
  // 旧实现：无论能不能发，先把状态置成 loading
  let phase = startRequest(IDLE, 1000);
  // 然后 loadOlder 发现没有游标，直接 return —— 没有任何结算
  assert.deepEqual(phase, { status: "loading" });
  assert.equal(pagerText(phase), "正在取更早的消息…", "用户看到的就是这句，而且永远不会变");
  // 再来 10 次手势也救不回来（loading 状态下 canRequest 恒假）
  for (let i = 0; i < 10; i += 1) {
    assert.equal(canRequest(phase, 2000 + i * 100), false);
    phase = startRequest(phase, 2000 + i * 100);
  }
  assert.deepEqual(phase, { status: "loading" }, "10 次手势之后仍然是 loading —— 这就是『没有出口的等待』");
});

test("P3c-15 新顺序：不能发就落终止态（不是空白、也不是转圈）", () => {
  // 新实现：先问 canLoadOlder
  const canSend = canLoadOlder({ hasOlder: true, cursor: undefined });
  assert.equal(canSend, false);
  const phase = canSend ? startRequest(IDLE, 1000) : exhaustedNow();
  assert.deepEqual(phase, { status: "exhausted", stalled: false });
  assert.equal(pagerText(phase), "已经到最早一条了", "给一句**结论**，说清为什么没有更多");
  assert.equal(canRequest(phase, 2000), false, "终止态不再发请求");
});

test("P3c-16 能发的时候照旧走 loading → 结算", () => {
  const canSend = canLoadOlder({ hasOlder: true, cursor: "m10" });
  assert.equal(canSend, true);
  const loading = startRequest(IDLE, 1000);
  assert.deepEqual(loading, { status: "loading" });
  const settled = settleRequest(loading, { before: "m10", after: "m0", hasOlder: false });
  assert.deepEqual(settled, { status: "exhausted", stalled: false });
});
