#!/usr/bin/env node
/**
 * 「查看对话过程」入口的契约（Task 0034 · P1 前端部分）。
 *
 * ## 用户报的现象（2026-11-23）
 *
 * > "这个 session 应该出现在可以点击到右边查看。好像有一段时间是可以的，但是现在好像又看不到了"
 * > "就是这里的工具调用，我记得之前是有一个按钮可以点击查看对话的，现在没有了？"
 *
 * ## 根因（实测，见 `coder/lifeos/0034` 的 `01-background.md` §2.1）
 *
 * `lifeos_ask` 是**阻塞**的（实测跑过 30 分钟），而前端 `peerSessionId` 只从 `toolResult.details`
 * 取 —— 于是「工具在跑」这一段里按钮**不存在**，正好是这个功能最该有用的时候。
 * 后端 `779684c` 让 ask/send 一拿到对端会话 id 就 `onUpdate({details:{sessionId}})`，
 * `tool_update` 事件由此带上可选的 `peerSessionId`。
 *
 * ## 本文件锁什么
 *
 * - **T-A3**（纯函数）：`tool_start` + `tool_update(peerSessionId)` → 块上有值；
 * - **T-A3-UI**（界面）：同一串事件推到真页面 → `[data-testid=open-peer]` **恰好 1 个**且几何 > 0×0；
 * - **T-A3b**（纯函数）：不带字段的 update 不塞 `undefined`、不冲掉已有的值；
 * - **T-A4'**（界面）：完整会话夹具里"已发起、未结束"的 ask，展开过程后按钮可见。
 *
 * 断言口径按 `specs/code/testing/testing.md` 2.15（命中 0 个 = 没测，必须断言几何）、
 * 2.20（注入假 WebSocket 推帧，不用 route.fulfill 流）、2.26（第一条断言先证明"被测对象存在"）。
 *
 * 用法：
 * ```bash
 * APP_URL=http://localhost:5185 node frontend/test/peer-panel.mjs
 * APP_URL=http://localhost:5185 node frontend/test/peer-panel.mjs --pure   # 只跑纯函数段
 * ```
 * 后续阶段（P1b/P2/P3/P6）会继续往这个文件加测试。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";
import { applyStreamEvent, blocksOfStream, createStreamState } from "../src/api/stream-blocks.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_URL = process.env.APP_URL ?? "http://localhost:5185";
const PURE_ONLY = process.argv.includes("--pure");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const PEER_SESSION = "01a204ba-3c1e-7c4a-9d2f-2b6a1f5e8c31";

// ===========================================================================
// 纯函数段：事件 → 块（不需要浏览器）
// ===========================================================================

const run = (events) => events.reduce((state, event) => applyStreamEvent(state, event), createStreamState());
const toolBlockOf = (state, id) => blocksOfStream(state).find((block) => block.type === "toolCall" && block.id === id);

const ASK_ARGS = { agent: "coder", message: "帮我看一下 stream-blocks 的 tool_update 分支" };

{
  /*
   * T-A3（纯函数）。今天的实现只置 `running: true`，块上**没有** `peerSessionId`
   * → 这条必须先红（`testing.md` 2.4：门禁要能变红，否则它只是装饰）。
   */
  const state = run([
    { type: "tool_call", index: 0, id: "call-1", name: "lifeos_ask", arguments: ASK_ARGS },
    { type: "tool_start", id: "call-1", name: "lifeos_ask", arguments: ASK_ARGS },
    // ask 拿到 lane 会话 id 后立刻推的一条进度（后端 779684c）
    { type: "tool_update", id: "call-1", peerSessionId: PEER_SESSION },
  ]);
  const block = toolBlockOf(state, "call-1");
  check("T-A3 纯函数：tool_update 带的 peerSessionId 落到工具块上",
    block?.peerSessionId === PEER_SESSION,
    `block.peerSessionId=${String(block?.peerSessionId)}`);
  check("T-A3 纯函数：此时工具仍在运行（不是靠 tool_result 才有的值）",
    block?.running === true && block?.result === undefined,
    JSON.stringify({ running: block?.running, hasResult: block?.result !== undefined }));
}

{
  /*
   * T-A3b ①：先有值，再来一条**不带字段**的 update（老后端 / 非 peer 工具的形状）。
   * 值必须还在 —— 把落字段写成无条件 `peerSessionId: event.peerSessionId` 会把这里冲成 undefined。
   */
  const state = run([
    { type: "tool_call", index: 0, id: "call-2", name: "lifeos_ask", arguments: ASK_ARGS },
    { type: "tool_update", id: "call-2", peerSessionId: PEER_SESSION },
    { type: "tool_update", id: "call-2" },
  ]);
  const block = toolBlockOf(state, "call-2");
  check("T-A3b ①：后到的无字段 update 不冲掉已有的 peerSessionId",
    block?.peerSessionId === PEER_SESSION,
    `block.peerSessionId=${String(block?.peerSessionId)}`);
}

{
  /*
   * T-A3b ②：从头到尾没有该字段（老后端）。
   * 要求：键**不存在**，而不是"存在且为 undefined"。用 `in` 判定，按 `testing.md` 2.15 的口径。
   */
  const state = run([
    { type: "tool_call", index: 0, id: "call-3", name: "read", arguments: { path: "a.md" } },
    { type: "tool_update", id: "call-3" },
  ]);
  const block = toolBlockOf(state, "call-3");
  check("T-A3b ②：老事件（无 peerSessionId）不往块上塞 undefined 键",
    block !== undefined && !("peerSessionId" in block),
    `keys=${block === undefined ? "无块" : Object.keys(block).join(",")}`);
}

{
  /*
   * 空串也算"没有"（后端 `peerSessionIdOf()` 用 `!== ""` 过滤）。口径不一致的代价：
   * `canOpenPeer` 为 `""` 变真 → 点开是一条不存在的会话（404 entry_not_found 那一族）。
   * 这条**不是**任务书列的编号，是同一族的边界，一并锁住。
   */
  const state = run([
    { type: "tool_call", index: 0, id: "call-4", name: "lifeos_ask", arguments: ASK_ARGS },
    { type: "tool_update", id: "call-4", peerSessionId: "" },
  ]);
  const block = toolBlockOf(state, "call-4");
  check("T-A3b ③：空串 peerSessionId 不算有值（与后端 `!== \"\"` 同口径）",
    block !== undefined && !("peerSessionId" in block),
    `keys=${block === undefined ? "无块" : Object.keys(block).join(",")}`);
}

{
  /* 回归：`tool_update` 原有的语义不能丢 —— 它仍然是"这个工具在跑"。 */
  const state = run([
    { type: "tool_call", index: 0, id: "call-5", name: "read", arguments: { path: "a.md" } },
    { type: "tool_update", id: "call-5" },
  ]);
  check("T-A3 回归：tool_update 仍然把块标成 running、把 phase 置 tool",
    toolBlockOf(state, "call-5")?.running === true && state.phase === "tool",
    JSON.stringify({ running: toolBlockOf(state, "call-5")?.running, phase: state.phase }));
}

if (PURE_ONLY) {
  await finish();
}

// ===========================================================================
// 界面段：推到真页面（Playwright + 假 WebSocket）
// ===========================================================================

const pw = await loadPlaywright();
const browser = await pw.chromium.launch({ headless: true });

const AGENT = { id: "lifeosagent", name: "Life Agent", description: "", defaultProjectId: "workspace", schemaVersion: 1, defaultSessionId: "sess-1" };
const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
const row = () => ({
  sessionId: "sess-1", title: { raw: "peer 入口", display: "peer 入口" }, project: PROJECT, task: null, peer: null,
  counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
  time: { createdAt: "2026-11-23T00:00:00.000Z", lastActivityAt: "2026-11-23T00:00:00.000Z", fileModifiedAt: "2026-11-23T00:00:00.000Z" },
  activity: { state: "idle" }, isDefault: false,
});

/** 一条"已发起、未结束"的 ask：toolCall 有、toolResult **没有**（正是用户报问题时的现场）。 */
const pendingAskHistory = () => [
  { id: "u1", role: "user", text: "去问一下 coder", blocks: [{ type: "text", text: "去问一下 coder" }] },
  {
    id: "a1", role: "assistant", streaming: true,
    blocks: [{ type: "toolCall", id: "call-live", name: "lifeos_ask", arguments: ASK_ARGS, running: true, peerSessionId: PEER_SESSION }],
  },
];

async function openApp({ history = [], running = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

  await page.route(/\/api\/agents.*$/, async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/agents") return json(route, { items: [AGENT] });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(p)) return json(route, { items: [PROJECT] });
    /*
     * `/groups` 必须给（`testing.md` 2.26）：不给 → 分组为空 → 会话行不出现 → 推的帧全落到空页面。
     * 注意实际路径是 **`/api/agents/<id>/groups`**（不带 project 段）—— 写成项目级那个
     * （`…/projects/<pid>/groups`）会命中 0 次，回落成 `{}`，于是页面显示「还没有项目」。
     */
    if (/^\/api\/agents\/[^/]+\/groups$/.test(p)) return json(route, { items: [{ project: PROJECT, sessions: [row()] }] });
    if (/^\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/.test(p)) return json(route, { items: [row()] });
    if (/^\/api\/agents\/[^/]+\/config$/.test(p)) return json(route, { model: null, thinkingLevel: "medium" });
    if (/turns\/last$/.test(p)) return json(route, { turn: null });
    if (/\/annotations$/.test(p)) return json(route, { annotations: [] });
    if (/\/rail$/.test(p)) return json(route, { items: [] });
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(p)) return json(route, { messages: history, meta: { running } });
    return json(route, {});
  });
  await page.route("**/api/profile", (r) => json(r, { name: "me" }));
  await page.route("**/api/runtime", (r) => json(r, { running: [], draining: false }));
  await page.route("**/api/events/focus", (r) => json(r, {}));
  await page.route("**/api/ui-prefs", (r) => json(r, {}));
  await page.route("**/api/media/catalog**", (r) => json(r, { items: [] }));
  await page.addInitScript(EVENT_CHANNEL_STUB);

  let seq = 1;
  const base = (extra) => ({ seq: seq++, agentId: AGENT.id, sessionId: "sess-1", projectId: "workspace", ...extra });
  const push = async (name, data) => page.evaluate(([n, d]) => window.__ssePush?.(n, d), [name, JSON.stringify(data)]);

  await page.goto(`${APP_URL}/?agent=${AGENT.id}&project=workspace&session=sess-1`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-project-id] [data-testid]', { timeout: 25000 }).catch(() => {});
  await page.waitForFunction(() => typeof window.__ssePush === "function", null, { timeout: 25000 });
  await page.waitForTimeout(1400);
  await push("snapshot", { connectionId: "test", seq: seq++, running: [], unread: [], aggregate: [] });
  return { page, push, base, errors, close: async () => { await ctx.close(); } };
}

// ---------------------------------------------------------------------------
// T-A3-UI：推 tool_start + tool_update（带 peerSessionId）→ 按钮出现
// ---------------------------------------------------------------------------
{
  const app = await openApp();
  const { page, push, base } = app;
  await push("turn", base({ type: "turn", turnId: "turn-1", state: "running" }));
  await push("message_start", base({ type: "message_start", segment: "msg-1" }));
  await push("delta", base({ type: "delta", index: 0, text: "我去问问 coder。", segment: "msg-1" }));
  await push("tool_call", base({ type: "tool_call", index: 1, id: "call-live", name: "lifeos_ask", arguments: ASK_ARGS, segment: "msg-1" }));
  await push("tool_start", base({ type: "tool_start", id: "call-live", name: "lifeos_ask", arguments: ASK_ARGS }));
  await push("tool_update", base({ type: "tool_update", id: "call-live", peerSessionId: PEER_SESSION }));
  await page.waitForTimeout(900);

  const snap = await page.evaluate(() => {
    const tools = [...document.querySelectorAll('[data-message-kind^="tool-"]')];
    const buttons = [...document.querySelectorAll('[data-testid="open-peer"]')];
    const box = buttons[0]?.getBoundingClientRect();
    return {
      toolRows: tools.length,
      toolKind: tools[0]?.getAttribute("data-message-kind") ?? null,
      peerAgent: document.querySelectorAll('[data-testid="peer-agent"]').length,
      buttons: buttons.length,
      text: (buttons[0]?.textContent ?? "").trim(),
      box: box === undefined ? null : { w: Math.round(box.width), h: Math.round(box.height) },
      mounted: buttons[0]?.offsetParent !== null && buttons[0] !== undefined,
      clickable: buttons[0]?.tagName ?? null,
      // 过程区此刻是否展开（这条用例里流式期默认展开；不靠它断言，只作上下文）
      processOpen: document.querySelector('[data-testid="process-body"]') !== null,
    };
  });

  /*
   * 第一条断言必须是"被测对象存在"（`testing.md` 2.26）：工具行没渲染出来时，
   * 后面的"按钮 1 个"是在空集上判，永远假绿/假红。
   */
  check("T-A3-UI 前置：工具行已渲染（键存在、状态为 running）",
    snap.toolRows >= 1 && snap.toolKind === "tool-running",
    JSON.stringify({ rows: snap.toolRows, kind: snap.toolKind }));
  check("T-A3-UI 前置：对端 Agent 徽标已渲染（说明这是 ask 工具行）",
    snap.peerAgent === 1, `${snap.peerAgent} 个 peer-agent`);
  check("T-A3-UI [data-testid=open-peer] 命中恰好 1 个",
    snap.buttons === 1, `${snap.buttons} 个`);
  check("T-A3-UI 按钮有布局盒（> 0×0）且已挂载（不是 display:inline 压成 0×0）",
    snap.box !== null && snap.mounted && snap.box.w > 0 && snap.box.h >= 16,
    JSON.stringify({ box: snap.box, mounted: snap.mounted }));
  check("T-A3-UI 按钮文案是「查看对话过程」",
    snap.text === "查看对话过程", snap.text);
  check("T-A3-UI 无页面异常", app.errors.length === 0, app.errors[0] ?? "");
  await app.close();
}

// ---------------------------------------------------------------------------
// T-A3 回归（界面）：不带 peerSessionId 的 update **不**造出按钮
// ---------------------------------------------------------------------------
{
  /*
   * 反向断言：把闭环扣死。如果将来有人为了"让 ask 一定出按钮"而给所有工具块都塞一个
   * 伪造的 peerSessionId，这条会红 —— 点开它是指向一条不存在的会话。
   */
  const app = await openApp();
  const { page, push, base } = app;
  await push("turn", base({ type: "turn", turnId: "turn-1", state: "running" }));
  await push("message_start", base({ type: "message_start", segment: "msg-1" }));
  await push("tool_call", base({ type: "tool_call", index: 0, id: "call-plain", name: "lifeos_ask", arguments: ASK_ARGS, segment: "msg-1" }));
  await push("tool_start", base({ type: "tool_start", id: "call-plain", name: "lifeos_ask", arguments: ASK_ARGS }));
  await push("tool_update", base({ type: "tool_update", id: "call-plain" }));
  await page.waitForTimeout(800);
  const snap = await page.evaluate(() => ({
    toolRows: document.querySelectorAll('[data-message-kind^="tool-"]').length,
    buttons: document.querySelectorAll('[data-testid="open-peer"]').length,
  }));
  check("T-A3-UI 反向：没有 peerSessionId 的 ask 不出按钮（不伪造句柄）",
    snap.toolRows >= 1 && snap.buttons === 0,
    JSON.stringify(snap));
  await app.close();
}

// ---------------------------------------------------------------------------
// T-A4'：完整会话夹具 —— "已发起、未结束"的 ask，展开过程后按钮可见
// ---------------------------------------------------------------------------
{
  /*
   * 这条对应任务书 T-A4'：**不点「查看过程」也能看到按钮**是 P3 的活（peer 工具行不进折叠）；
   * P1 阶段先写成"展开过程后可见"，P3 再加强成"不用展开就可见"。
   *
   * 夹具刻意让 `toolCall` 带 `running: true` 且 `peerSessionId`（= 服务端投影形状），
   * 而不是依赖推帧 —— 它测的是"服务端已经给出的块能不能渲染出入口"。
   */
  const app = await openApp({ history: pendingAskHistory(), running: true });
  const { page, push, base } = app;
  await push("snapshot", { connectionId: "test", seq: 500, running: [{ agentId: AGENT.id, sessionId: "sess-1", projectId: "workspace", startedAt: 1 }], unread: [], aggregate: [] });
  await page.waitForTimeout(1200);

  const before = await page.evaluate(() => ({
    messages: document.querySelectorAll('[data-testid="message"]').length,
    buttons: document.querySelectorAll('[data-testid="open-peer"]').length,
    bars: document.querySelectorAll('[data-testid="response-bar"]').length,
  }));

  // 展开过程（如果折叠了）。点击目标就是摘要行上的那个按钮（`aria-controls` 由 ResponseBar 给）。
  const opened = await page.evaluate(() => {
    if (document.querySelector('[data-testid="process-body"]') !== null) return false;
    const button = document.querySelector('[data-testid="response-bar"] button[aria-controls]');
    if (button === null) return false;
    button.click();
    return true;
  });
  await page.waitForTimeout(500);

  const after = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('[data-testid="open-peer"]')];
    const box = buttons[0]?.getBoundingClientRect();
    return {
      toolRows: document.querySelectorAll('[data-message-kind^="tool-"]').length,
      processOpen: document.querySelector('[data-testid="process-body"]') !== null,
      buttons: buttons.length,
      box: box === undefined ? null : { w: Math.round(box.width), h: Math.round(box.height) },
      mounted: buttons.length > 0 && buttons[0].offsetParent !== null,
    };
  });

  check("T-A4' 前置：会话消息已渲染、过程统计条存在",
    before.messages >= 2 && before.bars >= 1,
    JSON.stringify(before));
  check("T-A4' 前置：展开后工具行在页面上",
    after.toolRows >= 1, JSON.stringify({ toolRows: after.toolRows, opened }));
  check("T-A4' 「已发起未结束」的 ask：展开过程后按钮恰好 1 个",
    after.buttons === 1, `${after.buttons} 个`);
  check("T-A4' 按钮有布局盒（> 0×0）且已挂载",
    after.box !== null && after.mounted && after.box.w > 0 && after.box.h >= 16,
    JSON.stringify({ box: after.box, mounted: after.mounted }));
  check("T-A4' 无页面异常", app.errors.length === 0, app.errors[0] ?? "");
  await app.close();
}

await browser.close();
await finish();

// ===========================================================================
// 工具函数
// ===========================================================================

async function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE,
    join(HERE, "../node_modules/playwright-core/index.js"),
    join(HERE, "../../node_modules/playwright-core/index.js"),
    join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

async function finish() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length === 0 ? 0 : 1);
}
