// 真机 Web Vitals 的纯判据 + `logger.vital` 不采样（Task 0004 · P1）。
//
// 为什么这两组能放一起：它们共同定义"一条 vitals 日志行"——前者决定**内容**（采到什么），
// 后者决定**它一定被送出**（不被 info 的 10% 采样丢掉）。任何一半坏了，真机上就拿不到数字，
// 而失败是静默的（没有行 = 看起来像"没人访问"）。
//
// 活性验证（testing.md 2.4）：
// - 把 `lcpOf` 改成取第一条 → LCP 用例红；
// - 把 `hadRecentInput` 的 `continue` 删掉 → CLS 用例红；
// - 把 `logger.vital` 改回 `logger.info`（或去掉 `sampling=false`）→ 下面的采样用例红。
import assert from "node:assert/strict";
import test from "node:test";

import {
  clsOf,
  fidOf,
  inpApproxOf,
  lcpOf,
  ttfbOf,
  vitalsDetails,
} from "../frontend/src/api/vitals-metrics.ts";

const CONTEXT = { host: "phone.example.test", effectiveType: "4g", sw: true, build: "index-abc12345.js" };

test("V1 空输入：只有 CLS=0，其余指标不写字段（0 与缺失是两件事）", () => {
  const details = vitalsDetails({ lcp: [], shifts: [], events: [], firstInput: [], navigation: undefined, context: CONTEXT });
  assert.equal(details.cls, 0);
  for (const key of ["lcp", "inpApprox", "inpKind", "fid", "ttfb"]) {
    assert.equal(key in details, false, `${key} 不该出现（没有条目 = 没测到，不是 0）`);
  }
  assert.deepEqual(
    { effectiveType: details.effectiveType, host: details.host, sw: details.sw, build: details.build },
    { effectiveType: "4g", host: "phone.example.test", sw: true, build: "index-abc12345.js" },
  );
});

test("V2 LCP 取最后一条（候选被更大的内容覆盖）", () => {
  assert.equal(lcpOf([{ startTime: 812.25 }, { startTime: 1430.5 }, { startTime: 1210 }]), 1210);
  assert.equal(lcpOf([]), undefined);
});

test("V3 CLS 跳过 hadRecentInput（用户自己的滚动/点击不算布局问题）", () => {
  const shifts = [
    { startTime: 100, value: 0.05, hadRecentInput: false },
    { startTime: 200, value: 0.31, hadRecentInput: true },   // 用户输入引起 → 不计
    { startTime: 300, value: 0.02, hadRecentInput: false },
  ];
  assert.equal(clsOf(shifts), 0.07);
  assert.equal(clsOf([{ startTime: 1, value: 0.4, hadRecentInput: true }]), 0);
});

test("V4 INP 近似取最大 event duration，并带口径字段 inpKind", () => {
  const events = [{ startTime: 10, duration: 48 }, { startTime: 20, duration: 216.4 }, { startTime: 30, duration: 72 }];
  assert.equal(inpApproxOf(events), 216.4);
  const details = vitalsDetails({ lcp: [], shifts: [], events, firstInput: [], navigation: undefined, context: CONTEXT });
  assert.equal(details.inpApprox, 216.4);
  assert.equal(details.inpKind, "event-duration-max", "近似必须自带口径，不冒充标准 INP");
});

test("V5 TTFB：没有导航条目时不崩、不写字段；有则 responseStart-startTime", () => {
  assert.equal(ttfbOf(undefined), undefined);
  assert.equal(ttfbOf({ startTime: 0, responseStart: 187.5 }), 187.5);
  assert.equal(ttfbOf({ startTime: 100, responseStart: 100 }), 0);
});

test("V6 FID：processingStart-startTime，负数按 0 记", () => {
  assert.equal(fidOf([{ startTime: 50, processingStart: 74.2 }]), 24.2);
  assert.equal(fidOf([{ startTime: 80, processingStart: 70 }]), 0);
  assert.equal(fidOf([]), undefined);
});

test("V7 完整输入：一行里字段齐全，值为四舍五入后的数字", () => {
  const details = vitalsDetails({
    lcp: [{ startTime: 1200.04 }],
    shifts: [{ startTime: 120, value: 0.0123456, hadRecentInput: false }],
    events: [{ startTime: 900, duration: 133.33 }],
    firstInput: [{ startTime: 700, processingStart: 712.5 }],
    navigation: { startTime: 0, responseStart: 240.6 },
    context: CONTEXT,
  });
  assert.deepEqual(details, {
    lcp: 1200, cls: 0.0123, inpApprox: 133.3, inpKind: "event-duration-max",
    fid: 12.5, ttfb: 240.6, effectiveType: "4g", host: "phone.example.test", sw: true, build: "index-abc12345.js",
  });
  // 只含数字与枚举：不含 URL / 正文 / sessionId（02-design §5 边界）
  for (const value of Object.values(details)) {
    assert.ok(typeof value === "number" || typeof value === "boolean" || typeof value === "string");
    if (typeof value === "string") assert.ok(value.length <= 64, `字符串字段不该是大段内容：${value}`);
  }
});

test("V8 logger.vital 跳过 info 采样，且立即上报（info 在随机数不利时被丢）", async () => {
  /*
   * `logger.ts` 模块顶层会挂 `pagehide` 监听（浏览器前提）。Node 里没有 window，
   * 先放一个最小桩再动态 import——只替换它需要的那个 API，不伪造浏览器。
   */
  const listeners = new Map();
  globalThis.window = {
    addEventListener: (type, handler) => listeners.set(type, handler),
  };
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ written: 1 }) };
  };
  const realRandom = Math.random;
  Math.random = () => 0.99;   // info 的采样判据是 random > 0.1 → 必丢

  try {
    const { logger } = await import("../frontend/src/api/logger.ts");
    logger.info("vitals", "info-should-be-sampled-out", { n: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sent.length, 0, "info 在 random=0.99 时必须被采样丢弃");

    logger.vital("vitals", "page-visit", { lcp: 1200 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sent.length, 1, "vital 必须立即上报，不受采样影响");
    assert.equal(sent[0].url, "/api/logs");
    assert.equal(sent[0].body.events.length, 1);
    assert.equal(sent[0].body.events[0].module, "vitals");
    assert.equal(sent[0].body.events[0].level, "info", "vital 仍是 info 级（不污染 error 必报语义）");
    assert.deepEqual(sent[0].body.events[0].details, { lcp: 1200 });
  } finally {
    globalThis.fetch = realFetch;
    Math.random = realRandom;
    delete globalThis.window;
  }
});
