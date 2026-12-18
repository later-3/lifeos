#!/usr/bin/env node
/**
 * 失败横幅「当前态 vs 历史态」契约（Task 0026 · 2026-12-04）。
 *
 * 用户拍板：提示的语义是"那一轮失败了"；Agent 顺着有新动作（工具/思考/流式），
 * 失败横幅就自然退居历史，不等新一轮结束、不手动刷新。
 *
 * 四个场景（全打桩，不依赖真模型，testing 2.20/2.25）：
 *   A  末尾失败+空闲 → 醒目当前态（无「历史记录」），文案完整；
 *   A2 busy（推 turn running）→ **立即**出现「历史记录」；轮结束后重拉到"后面有成功回复"→ 仍历史；
 *   B  中间失败（后面有更晚成功回复，空闲）→ 历史化；
 *   C  新旧失败并存（空闲）→ 新当前、旧历史。
 *
 * 断言到几何与真实选择器（testing 2.15）：`[data-testid="failure-reason"]` 命中数先打印，
 * 每个被断言的横幅必须有布局盒（offsetParent 非空、宽度 ≥ 100），「历史记录」按文本断言。
 *
 * 用法：APP_URL=http://127.0.0.1:<web> node frontend/test/failure-banner-historical.mjs
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";

const APP_URL = process.env.APP_URL ?? "http://127.0.0.1:5173";
const TIMEOUT_LABEL = "模型服务响应超时（时限内没有返回）";

const failures = [];
const check = (n, ok, d = "") => { console.log(`${ok ? "✔" : "✖"} ${n}${d ? `  → ${d}` : ""}`); if (!ok) failures.push(n); };

const AGENT = { schemaVersion: 1, id: "a1", name: "A1", description: "", defaultProjectId: "p1", defaultSessionId: "sess-1" };
const PROJECT = { id: "p1", name: "P1", isDefault: true };
const row = () => ({
  sessionId: "sess-1", title: { raw: "S", display: "S" }, project: PROJECT, task: null, peer: null,
  counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
  time: { createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", fileModifiedAt: "2026-01-01T00:00:00.000Z" },
  activity: { state: "idle" }, isDefault: false,
});
const userMsg = (id, text) => ({ id, role: "user", text, blocks: [{ type: "text", text }], at: 1 });
const okMsg = (id, text) => ({ id, role: "assistant", text, blocks: [{ type: "text", text }], at: 2 });
const failMsg = (id) => ({ id, role: "assistant", text: "", blocks: [], at: 2, stopReason: "error", failure: "timeout", error: "probe: gateway timeout" });

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });

/** 起一个全打桩页面；`getMessages` 是可变的取数函数（A2 场景中途换真相）。 */
async function openApp({ getMessages }) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await ctx.newPage();
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route(/\/api\/(?:agents|entities).*$/, async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/agents") return json(route, { items: [AGENT] });
    if (p === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(p)) return json(route, { items: [PROJECT] });
    /* 列表聚合端点（App.tsx fetchGroups）：`/api/agents/:id/groups`——夹具必须跟实现走（testing 2.26） */
    if (/^\/api\/agents\/[^/]+\/groups$/.test(p)) return json(route, { items: [{ project: PROJECT, sessions: [row()] }] });
    if (/^\/api\/agents\/[^/]+\/sessions$/.test(p)) return json(route, { items: [row()] });
    if (/^\/api\/agents\/[^/]+\/config$/.test(p)) return json(route, { model: null, thinkingLevel: "medium" });
    if (/turns\/last$/.test(p)) return json(route, { turn: null });
    if (/\/annotations$/.test(p)) return json(route, { annotations: [] });
    /* 会话详情：loadMessages 带 `?tail=…&deferThinking=1&deferToolPayload=1` 查询串 */
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+\//.test(p)) return json(route, { messages: getMessages(), meta: { running: false } });
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(p) || /^\/api\/agents\/[^/]+\/sessions\/[^/]+\?/.test(p)) return json(route, { messages: getMessages(), meta: { running: false } });
    return json(route, {});
  });
  await page.route("**/api/profile", (r) => json(r, { name: "me" }));
  await page.route("**/api/runtime", (r) => json(r, { running: [], draining: false }));
  await page.route("**/api/events/focus", (r) => json(r, {}));
  await page.route("**/api/ui-prefs", (r) => json(r, {}));
  await page.route("**/api/media/catalog**", (r) => json(r, { items: [] }));

  await page.addInitScript(EVENT_CHANNEL_STUB);
  let seq = 1;
  const push = async (name, data) => page.evaluate(([n, d]) => window.__ssePush?.(n, d), [name, JSON.stringify(data)]);
  await page.goto(`${APP_URL}/?agent=a1&project=p1&session=sess-1`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof window.__ssePush === "function", null, { timeout: 25000 });
  await page.waitForTimeout(1200);
  await push("snapshot", { connectionId: "test", seq: seq++, running: [], unread: [], aggregate: [] });
  return {
    page, push,
    base: (extra) => ({ seq: seq++, agentId: "a1", sessionId: "sess-1", projectId: "p1", ...extra }),
    close: async () => { await ctx.close(); },
  };
}

/** 横幅状态快照：命中数、每条的文本、是否含「历史记录」、几何（testing 2.15）。 */
async function bannerState(page) {
  return page.evaluate(() => {
    const nodes = [...document.querySelectorAll('[data-testid="failure-reason"]')];
    return {
      count: nodes.length,
      items: nodes.map((n) => {
        const box = n.getBoundingClientRect();
        return {
          text: n.textContent ?? "",
          historical: (n.textContent ?? "").includes("历史记录"),
          label: (n.textContent ?? "").includes("模型服务响应超时"),
          visible: n.offsetParent !== null,
          width: Math.round(box.width),
          height: Math.round(box.height),
        };
      }),
    };
  });
}

/* ---------- 场景 A / A2：末尾失败 → busy 立即历史化 → 轮结束重拉仍历史 ---------- */
{
  let messages = [userMsg("u1", "查一下"), failMsg("a1m")];
  const app = await openApp({ getMessages: () => messages });
  const { page, push, base } = app;
  await page.waitForSelector('[data-testid="failure-reason"]', { timeout: 25000 });

  const idle = await bannerState(page);
  check(`A1 横幅渲染且命中 1 个（0 个=没测）`, idle.count === 1, `count=${idle.count}`);
  check("A1 空闲 → 无「历史记录」（当前态保持醒目）", idle.count === 1 && !idle.items[0].historical);
  check("A1 文案完整（failureLabel 超时）", idle.count === 1 && idle.items[0].label);
  check("A1 几何：可见 + 布局盒 ≥100×20", idle.count === 1 && idle.items[0].visible && idle.items[0].width >= 100 && idle.items[0].height >= 20,
    `${idle.items[0]?.width}x${idle.items[0]?.height}`);

  // busy 窗口（跨标签重发现场：本标签只有 turn 事件，没有消息追加）
  await push("turn", base({ type: "turn", turnId: "t2", state: "running" }));
  const busyAppeared = await page.waitForFunction(
    () => [...document.querySelectorAll('[data-testid="failure-reason"]')]
      .some((n) => (n.textContent ?? "").includes("历史记录")),
    null, { timeout: 5000 },
  ).then(() => true).catch(() => false);
  check("A2 推 turn(running) → 横幅**立即**出现「历史记录」", busyAppeared);
  const busy = await bannerState(page);
  check("A2 busy 期间横幅仍可见（是降级，不是消失）", busy.count === 1 && busy.items[0].visible);

  // 轮结束：服务端真相换成本轮成功的消息列表（finishFocused → loadMessages）
  messages = [userMsg("u1", "查一下"), failMsg("a1m"), userMsg("u2", "重试"), okMsg("a2m", "好了")];
  await push("error", base({ type: "error", turnId: "t2", message: "probe" }));
  const reloaded = await page.waitForFunction(
    () => document.body.textContent?.includes("好了") === true,
    null, { timeout: 8000 },
  ).then(() => true).catch(() => false);
  check("A3 轮结束重拉（fixture 换真相）→ 新回复上屏", reloaded);
  const after = await bannerState(page);
  check("A3 重拉后旧失败仍历史化（后面有更晚回复）", after.count === 1 && after.items[0].historical);
  await app.close();
}

/* ---------- 场景 B：中间失败（空闲打开即历史） ---------- */
{
  const app = await openApp({ getMessages: () => [userMsg("u1", "查一下"), failMsg("a1m"), userMsg("u2", "再查"), okMsg("a2m", "好了")] });
  await app.page.waitForSelector('[data-testid="failure-reason"]', { timeout: 25000 });
  const st = await bannerState(app.page);
  check("B 中间失败（空闲，无任何事件）→ 历史化", st.count === 1 && st.items[0].historical);
  await app.close();
}

/* ---------- 场景 C：新旧失败并存（空闲）→ 新当前、旧历史 ---------- */
{
  const app = await openApp({ getMessages: () => [userMsg("u1", "查一下"), failMsg("a1m"), userMsg("u2", "重试"), failMsg("a2m")] });
  await app.page.waitForSelector('[data-testid="failure-reason"]', { timeout: 25000 });
  const st = await bannerState(app.page);
  check("C 并存：两条横幅都在（count=2，0 个=没测）", st.count === 2, `count=${st.count}`);
  check("C 新失败（末条）→ 当前态", st.count === 2 && !st.items[1].historical);
  check("C 旧失败 → 历史化", st.count === 2 && st.items[0].historical);
  check("C 几何：两条都可见且有布局盒", st.count === 2 && st.items.every((i) => i.visible && i.width >= 100),
    st.items.map((i) => `${i.width}x${i.height}`).join(" / "));
  await app.close();
}

await browser.close();
if (failures.length > 0) {
  console.error(`\n${failures.length} 条断言失败：\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("\n全部通过：failure-banner-historical");
