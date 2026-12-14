/**
 * 访客身份抢占的兜底信号（R2.1-133）：`fetchJsonWithTimeout` 收到 403 且信封文案含「只允许主人使用」
 * 时调 `markOwnerForbidden()`（App 订阅 `onOwnerForbidden` 亮「回到主人」横幅）；其他 403（user_disabled /
 * 无信封）与非 403 都**不触发**——信号只对「主人壳被访客 cookie 抢占」这一种事实负责。
 *
 * stub 层：`globalThis.fetch` 直接替换（fetch-timeout 的唯一出口是 fetch，与 rooms.test.mjs 同法）；
 * 订阅/断言走 owner-forbidden 模块的监听器 Set——不依赖 window/EventTarget（Node 单测环境没有它们，
 * 这正是当初不用 CustomEvent 的原因，见模块头注）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchJsonWithTimeout } from "../src/api/fetch-timeout.ts";
import { markOwnerForbidden, onOwnerForbidden } from "../src/api/owner-forbidden.ts";

/** 造一个带服务端错误信封的响应（信封形状照 src/problem.ts：{error:{code,message}}）。 */
function envelopeResponse(status, code, message) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ error: { code, message } }),
    clone() { return this; },
  };
}

/** 订阅信号 → 跑 run → 退订。返回期间 markOwnerForbidden 被触发的次数。 */
async function captureSignals(run) {
  let fired = 0;
  const unsubscribe = onOwnerForbidden(() => { fired += 1; });
  const original = globalThis.fetch;
  try {
    await run();
  } finally {
    unsubscribe();
    globalThis.fetch = original;
  }
  return fired;
}

test("403 +「只允许主人使用」→ 触发兜底信号", async () => {
  const fired = await captureSignals(async () => {
    globalThis.fetch = async () => envelopeResponse(403, "forbidden", "这个接口只允许主人使用");
    const result = await fetchJsonWithTimeout("/api/rooms", 5000, "测试");
    assert.equal(result.ok, false);
    assert.equal(result.failure?.status, 403);
  });
  assert.equal(fired, 1);
});

test("403 其他文案（user_disabled）→ 不触发（信号只认抢占）", async () => {
  const fired = await captureSignals(async () => {
    globalThis.fetch = async () => envelopeResponse(403, "user_disabled", "这个账号已被停用");
    await fetchJsonWithTimeout("/api/guest/me", 5000, "测试");
  });
  assert.equal(fired, 0);
});

test("403 无信封 → 不触发（文案判据拿不到就不猜）", async () => {
  const fired = await captureSignals(async () => {
    globalThis.fetch = async () => ({ ok: false, status: 403, clone: () => ({ json: async () => { throw new Error("非 JSON"); } }) });
    await fetchJsonWithTimeout("/api/rooms", 5000, "测试");
  });
  assert.equal(fired, 0);
});

test("500 → 不触发（只有 403 是身份信号）", async () => {
  const fired = await captureSignals(async () => {
    globalThis.fetch = async () => envelopeResponse(500, "internal", "这个接口只允许主人使用");
    await fetchJsonWithTimeout("/api/rooms", 5000, "测试");
  });
  assert.equal(fired, 0);
});

test("onOwnerForbidden 退订后不再收到；重复 mark 对已退订者无效", () => {
  let got = 0;
  const unsubscribe = onOwnerForbidden(() => { got += 1; });
  markOwnerForbidden();
  unsubscribe();
  markOwnerForbidden();
  assert.equal(got, 1);
});
