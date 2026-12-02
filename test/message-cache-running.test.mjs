/**
 * 跑着的会话也缓存（Task 0044 · P2）。
 *
 * ## 要证明的三件事
 *
 * ① `cacheableOf` 不再因为 `running` 拒绝（这是"每次切进都等整份载荷"的根因）；
 * ② 缓存里带着 `running`，页面能据此给生成中信号（`cachedRunningOf`）；
 * ③ 没有 meta 的响应仍然不进缓存（来路不明的旧内容比等一下更糟）。
 *
 * ## 活性
 *
 * 把 `cacheableOf` 改回 `meta?.running !== true` → 第 ① 条立刻红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { cacheableOf, cachedRunningOf, createMessageCache } = await import("../frontend/src/message-cache.ts");

test("跑着的会话**也**进缓存（改之前这条是 false）", () => {
  assert.equal(cacheableOf({ running: true }), true);
});

test("跑完的会话当然能进", () => {
  assert.equal(cacheableOf({ running: false }), true);
  assert.equal(cacheableOf({}), true);
});

test("没有 meta 的不进（连跑没跑都不知道，不拿来当缓存）", () => {
  assert.equal(cacheableOf(undefined), false);
});

test("缓存里能读出「当时正在跑」这个事实", () => {
  assert.equal(cachedRunningOf({ meta: { running: true } }), true);
  assert.equal(cachedRunningOf({ meta: { running: false } }), false);
  assert.equal(cachedRunningOf({ meta: {} }), false, "老缓存没有 running 字段 → 按不在跑");
  assert.equal(cachedRunningOf(undefined), false, "没有缓存就不是跑着");
});

test("写进去再读出来：running 这份事实不丢", () => {
  const cache = createMessageCache({ ttlMs: 60_000, max: 4 });
  cache.set("a", "s1", { messages: [{ role: "user", text: "hi" }], meta: { running: true } }, 1000);
  const hit = cache.get("a", "s1", 2000);
  assert.notEqual(hit, undefined);
  assert.equal(cachedRunningOf(hit), true, "缓存丢了这个标记 → 页面就不会给生成中信号");
  assert.equal(hit.messages.length, 1);
});

test("跑着的会话写缓存后，下一次进入能命中（这才是收益）", () => {
  const cache = createMessageCache({ ttlMs: 60_000, max: 4 });
  cache.set("a", "s1", { messages: [{ role: "user", text: "hi" }], meta: { running: true } }, 1000);
  assert.notEqual(cache.get("a", "s1", 1000 + 500), undefined, "500ms 后切回应命中");
});

test("过期仍然要过期（TTL 不为 P2 让路）", () => {
  const cache = createMessageCache({ ttlMs: 1000, max: 4 });
  cache.set("a", "s1", { messages: [], meta: { running: true } }, 1000);
  assert.equal(cache.get("a", "s1", 3000), undefined, "超过 TTL 必须失效");
});
