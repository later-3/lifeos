/**
 * 会话消息内存缓存（Task 0016 · B1）的契约。
 *
 * 这一组锁的是**三条硬规则**（`message-cache.ts` 头注里写的）：
 *  ① 键带 agentId —— 同一个 sessionId 在两个 Agent 下是不同的事实；
 *  ② 跑着的会话**也**进缓存，但带 `running` 标记（Task 0044 · P2 改：全不缓存让长跑会话每次等整份载荷）；
 *  ③ 过期时间 + 上限淘汰 —— 不能无限增长，也不能永久陈旧。
 *
 * 为什么这些规则要测：它们不会报错，只会静默给出错的内容
 * （跨 Agent 串消息、流式被冻住、内存涨）。这类"静默错"是本轮反复出现的形态。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cacheableOf, createMessageCache, messageCacheKey } from "../frontend/src/message-cache.ts";

const msg = (id) => ({ role: "user", text: id, blocks: [] });

test("键带 agentId：同一 sessionId 在两个 Agent 下互不干扰", () => {
  const cache = createMessageCache();
  cache.set("agentA", "s1", { messages: [msg("A")] });
  cache.set("agentB", "s1", { messages: [msg("B")] });
  assert.equal(cache.get("agentA", "s1")?.messages[0].text, "A");
  assert.equal(cache.get("agentB", "s1")?.messages[0].text, "B");
  // 清掉一个不影响另一个
  cache.invalidate("agentA", "s1");
  assert.equal(cache.get("agentA", "s1"), undefined);
  assert.equal(cache.get("agentB", "s1")?.messages[0].text, "B");
});

test("agentId 与 sessionId 里含分隔符也不会串键", () => {
  // NUL 不可能出现在 id 里，所以 (a, b) 与 (a\0b, "") 不会撞键
  assert.notEqual(messageCacheKey("a", "b"), messageCacheKey("a\u0000b", ""));
});

test("TTL：过期后取不到（并且顺手清掉）", () => {
  const cache = createMessageCache({ ttlMs: 1000 });
  cache.set("a", "s", { messages: [msg("x")] }, 1_000);
  assert.ok(cache.get("a", "s", 1_500) !== undefined, "未过期应命中");
  assert.equal(cache.get("a", "s", 2_500), undefined, "过期应不命中");
  assert.equal(cache.size(), 0, "过期条目应被清掉（不留垃圾）");
});

test("上限：超过 max 时淘汰最旧的", () => {
  const cache = createMessageCache({ max: 3, ttlMs: 60_000 });
  cache.set("a", "s1", { messages: [msg("1")] }, 100);
  cache.set("a", "s2", { messages: [msg("2")] }, 200);
  cache.set("a", "s3", { messages: [msg("3")] }, 300);
  cache.set("a", "s4", { messages: [msg("4")] }, 400);
  assert.equal(cache.size(), 3);
  assert.equal(cache.get("a", "s1", 500), undefined, "最旧的应被淘汰");
  assert.ok(cache.get("a", "s4", 500) !== undefined, "最新的一定在");
});

test("patchMeta 只改 meta，不动 messages", () => {
  const cache = createMessageCache();
  cache.set("a", "s", { messages: [msg("x")], meta: { running: false } }, 1_000);
  cache.patchMeta("a", "s", { running: true }, 1_100);
  const hit = cache.get("a", "s", 1_200);
  assert.deepEqual(hit?.messages.map((m) => m.text), ["x"]);
  assert.equal(hit?.meta?.running, true);
});

test("patchMeta 对过期条目无效（不会把已过期的复活）", () => {
  const cache = createMessageCache({ ttlMs: 100 });
  cache.set("a", "s", { messages: [msg("x")] }, 0);
  cache.patchMeta("a", "s", { running: true }, 1_000);
  assert.equal(cache.get("a", "s", 1_000), undefined);
});

/*
 * Task 0044 · P2 **改掉了这条规则**，所以断言跟着改（不是删）。
 *
 * 旧规则（0016 起）：正在跑的不进缓存，防止切回来看到"半句话"。
 * 实测代价：`01a22ab7`（4383 条 / 18.5MB，长期 running）**每次切进去都重新下载整份载荷** ——
 * 用户原话"这个对话我看每次都会有一个加载的过程"。
 *
 * 新规则：照写缓存，`running` 留在 meta 里；页面据 `cachedRunningOf()` 给生成中信号，
 * 后台照常重取覆盖。**"可能看到几百毫秒前的内容"取代了"每次等整份载荷"**。
 * 新增的可读性由 `test/message-cache-running.test.mjs` 7 条锁住。
 */
test("cacheableOf：跑着的会话也进缓存（Task 0044 · P2 改了这条）", () => {
  assert.equal(cacheableOf({ running: true }), true, "跑着的不再拒绝 —— 否则长跑会话每次切进都等整份载荷");
  assert.equal(cacheableOf({ running: false }), true);
  assert.equal(cacheableOf({}), true);
  /* 没有 meta 仍然不进：连"跑没跑"都不知道的响应，拿它当缓存只会显示来路不明的旧内容 */
  assert.equal(cacheableOf(undefined), false, "没有 meta 时不缓存（旧断言在这里是 true，P2 改了）");
});

test("clear 清空全部（切 Agent 整体失效用）", () => {
  const cache = createMessageCache();
  cache.set("a", "s1", { messages: [] });
  cache.set("b", "s2", { messages: [] });
  assert.equal(cache.size(), 2);
  cache.clear();
  assert.equal(cache.size(), 0);
});
