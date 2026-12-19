#!/usr/bin/env node
/**
 * 「查看对话过程」入口的**界面段**契约（Task 0034 · P1）。
 *
 * ## 用户报的现象（2026-11-23）
 *
 * > "这个 session 应该出现在可以点击到右边查看。好像有一段时间是可以的，但是现在好像又看不到了"
 * > "就是这里的工具调用，我记得之前是有一个按钮可以点击查看对话的，现在没有了？"
 *
 * ## 为什么这个文件只剩界面段（reviewer 0005 · P1-A）
 *
 * 6 条"事件 → 块"的纯函数断言已搬到 `test/peer-blocks.test.mjs`（随 `pnpm test` 进主干门禁）。
 * 这里保留**只有浏览器能证明**的部分：同一个块到了真页面上，按钮真的画出来、真的有几何。
 *
 * ## 本文件锁什么
 *
 * - **T-A3-UI**：推 `tool_start` + `tool_update(peerSessionId)` → `[data-testid=open-peer]` 恰好 1 个且几何 > 0×0；
 * - **T-A3-UI 反向**：不带字段的 update **不**造出按钮（不伪造句柄）；
 * - **T-A4'**：完整会话夹具里"已发起、未结束"的 ask，展开过程后按钮可见。
 *
 * ## 运行方式（**必须**先起本分支的 dev server）
 *
 * ```bash
 * # 1) 本 Task 的独立实例（端口从工具取，不要抄示例数字——见 tools/dev-port/AGENTS.md）
 * node scripts/dev-port.mjs claim --task 0034
 * LIFEOS_HOME=~/.lifeos-dev/0034 VITE_DEV_API=http://127.0.0.1:<backend> \
 *   pnpm --dir frontend exec vite --port <web>
 *
 * # 2) 指到它再跑本文件
 * APP_URL=http://localhost:<web> pnpm test:peer
 * ```
 *
 * 默认端口是 **5173**（与 `ui-contract` / `mobile-contract` 等界面契约一致；此前默认 5185 ——
 * 那个号当时跑的是**另一个 Task 的工作区**，等于"测的不是本分支"，见 reviewer 0005 · P1-A）。
 * 跑之前建议先按 `specs/code/testing/testing.md` 2.17 核一遍端口上是不是本分支的代码；
 * 本文件开头会自动核一次（见 `assertServedCodeIsThisBranch`）。
 *
 * ⚠️ **只能对 dev server 跑，不能对构建产物跑**（reviewer 0005 · r2 的 P2）：上面那次自检靠
 * `GET $APP_URL/src/api/stream-blocks.ts` 拿**源码文本**比对特征串，而 vite dev server 会带源码、
 * `pnpm build` 后的静态服务不会（`/src/*.ts` 走 SPA 回退返回 HTML）。对产物跑会判红并打印
 * "生产产物不带源码，属正常" —— 那是**设计如此**，不是缺陷。要验构建产物请用 `test:ui` 那一族。
 *
 * 断言口径按 `specs/code/testing/testing.md` 2.15（命中 0 个 = 没测，必须断言几何）、
 * 2.20（注入假 WebSocket 推帧，不用 route.fulfill 流）、2.26（第一条断言先证明"被测对象存在"）。
 * 后续阶段（P1b/P2/P3/P6）会继续往这个文件加测试。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const PEER_SESSION = "01a204ba-3c1e-7c4a-9d2f-2b6a1f5e8c31";
const ASK_ARGS = { agent: "coder", message: "帮我看一下 stream-blocks 的 tool_update 分支" };

/*
 * 测量通道自检（`specs/code/testing/testing.md` 2.17 第 2 问：下发的是不是最新代码）。
 *
 * 为什么写在跑之前：2026-11-24 实测，本文件的默认端口曾指向**另一个 Task 的工作区**，
 * 两边 `frontend/src` 恰好一致才碰巧跑绿 —— 那种"绿"不算数。这里用"本分支源码里必须有
 * `peerSessionId` 落字段那一段"来做一次低成本核对：拿不到（后端没起 / 跨域）就只警告，
 * 因为 vite dev server 会带源码；生产产物不带。
 */
async function assertServedCodeIsThisBranch() {
  const local = readFileSync(join(HERE, "../src/api/stream-blocks.ts"), "utf8");
  const marker = "nonEmptyId(event.peerSessionId)";
  if (!local.includes(marker)) {
    check("测量通道：本分支源码里有 peerSessionId 落字段的逻辑", false, `本地 stream-blocks.ts 不含 \`${marker}\`（先看文件是否被改坏）`);
    return false;
  }
  try {
    const response = await fetch(`${APP_URL}/src/api/stream-blocks.ts`);
    const text = await response.text();
    const served = response.ok && text.includes(marker);
    check("测量通道：该端口下发的是带 peerSessionId 的代码（testing 2.17 第 2 问）", served,
      served ? APP_URL : `GET ${APP_URL}/src/api/stream-blocks.ts → ${response.status}（生产产物不带源码，属正常；dev server 则说明端口不对）`);
    return served;
  } catch (error) {
    check("测量通道：能连上该端口", false, `${APP_URL} 不可达：${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/*
 * 连不上就直接收工（不启 browser）：否则 Playwright 抛的是 `page.goto ERR_CONNECTION_REFUSED`
 * 的原始异常栈，看起来像"测试脚本坏了"，而不是"你没起 dev server"（实测 2026-11-24）。
 */
const reachable = await assertServedCodeIsThisBranch();
if (!reachable) {
  console.log("\n先起本 Task 的 dev server（端口从 tools/dev-port 取，不要抄示例数字）：");
  console.log("  node scripts/dev-port.mjs claim --task 0034");
  console.log("  VITE_DEV_API=http://127.0.0.1:<backend> pnpm --dir frontend exec vite --port <web>");
  console.log("  APP_URL=http://localhost:<web> pnpm test:peer");
  await finish();
}

// ===========================================================================
// 界面段：推到真页面（Playwright + 假 WebSocket）
// ===========================================================================

const pw = await loadPlaywright();
const browser = await pw.chromium.launch({ headless: true });

const AGENT = { id: "lifeosagent", name: "Life Agent", description: "", defaultProjectId: "workspace", schemaVersion: 1, defaultSessionId: "sess-1" };
/** 对端的 Agent（`lifeos_ask` 的目标）：面板与「打开会话」都要真的切到它。 */
const PEER_AGENT = { id: "coder", name: "Coder", description: "", defaultProjectId: "workspace", schemaVersion: 1 };
const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
const row = (sessionId = "sess-1", title = "peer 入口") => ({
  sessionId, title: { raw: title, display: title }, project: PROJECT, task: null, peer: null,
  counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
  time: { createdAt: "2026-11-23T00:00:00.000Z", lastActivityAt: "2026-11-23T00:00:00.000Z", fileModifiedAt: "2026-11-23T00:00:00.000Z" },
  activity: { state: "idle" }, isDefault: false,
});

/*
 * 对端会话的正文标记（T-A11 用它量"推 delta 之后文本变长"）。
 * 主会话的正文故意**不包含**这个串：否则 delta 落到主会话时长度也会变化，断言就抓不到"串会话"。
 */
const PEER_MARK = "对端会话正文：正在整理 100 条建议";
const MAIN_MARK = "主会话正文";

/**
 * 一条"已发起、未结束"的 ask：toolCall 有、toolResult **没有**（正是用户报问题时的现场）。
 *
 * ⚠️ 这是**渲染层契约的输入**，不是"服务端此刻的投影形状"（reviewer 0005 · P1-B 的更正）。
 * 服务端在"运行中、还没 toolResult"时的块是 `type,id,name,arguments`（**没有** `peerSessionId`）——
 * 那正是 P0-1 描述的缺陷。服务端那条路径的断言在 `test/peer-call.test.mjs`（T-A16/T-A17b），
 * 那里造的是**真实**的服务端现场。本文件只回答"**如果**块上带着字段，界面会画出按钮吗"。
 */
const pendingAskHistory = () => [
  { id: "u1", role: "user", text: "去问一下 coder", blocks: [{ type: "text", text: "去问一下 coder" }] },
  {
    id: "a1", role: "assistant", streaming: true,
    blocks: [{ type: "toolCall", id: "call-live", name: "lifeos_ask", arguments: ASK_ARGS, running: true, peerSessionId: PEER_SESSION }],
  },
];

/**
 * 打开一次页面（全打桩）。
 *
 * `peerMessages` / `peerRunning` 是对端会话（`PEER_AGENT` 的 `PEER_SESSION`）的详情响应 ——
 * T-A10 靠它数面板里的消息行，T-A11 靠它量文本长度。
 * `focusBodies` 收集每次 `PUT /api/events/focus` 的请求体：T-A11 要先证明"面板打开时上报了 watching"，
 * 否则它推的那条 delta 本来就不该到（红得没有意义）。
 *
 * 视口默认 1400×900：1280 下右面板会被 `layout()` 判成放不下（`panelFits=false` → 自动收起），
 * 面板根本不渲染（实测 2026-11-24）。这不是缺陷，是"窗口太窄"的既有降级。
 */
async function openApp({ history = [], running = false, peerMessages = [], peerRunning = true, viewport = { width: 1400, height: 900 } } = {}) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const focusBodies = [];

  await page.route(/\/api\/(?:agents|entities).*$/, async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/agents") return json(route, { items: [AGENT, PEER_AGENT] });
    if (p === "/api/entities") return json(route, { items: [AGENT, PEER_AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(p)) return json(route, { items: [PROJECT] });
    /*
     * `/groups` 必须给（`testing.md` 2.26）：不给 → 分组为空 → 会话行不出现 → 推的帧全落到空页面。
     * 注意实际路径是 **`/api/agents/<id>/groups`**（不带 project 段）—— 写成项目级那个
     * （`…/projects/<pid>/groups`）会命中 0 次，回落成 `{}`，于是页面显示「还没有项目」。
     *
     * 两个 Agent 各一份：T-A12 点「打开会话」会切到 coder，那边也得有这条会话行可落。
     */
    const groups = /^\/api\/agents\/([^/]+)\/groups$/.exec(p);
    if (groups !== null) {
      const id = groups[1];
      return json(route, { items: [{ project: PROJECT, sessions: id === PEER_AGENT.id ? [row(PEER_SESSION, "对端会话")] : [row()] }] });
    }
    if (/^\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/.test(p)) return json(route, { items: [row()] });
    if (/^\/api\/agents\/[^/]+\/config$/.test(p)) return json(route, { model: null, thinkingLevel: "medium" });
    if (/turns\/last$/.test(p)) return json(route, { turn: null });
    if (/\/annotations$/.test(p)) return json(route, { annotations: [] });
    if (/\/rail$/.test(p)) return json(route, { items: [] });
    /*
     * 会话详情：**按 agentId + sessionId 分**（T-A10 的活性就靠这个"分不分"——
     * 把取数换成主会话的作用域，面板就会拿到主会话的正文/空正文，消息行数与标记都对不上）。
     */
    const detail = /^\/api\/agents\/([^/]+)\/sessions\/([^/]+)$/.exec(p);
    if (detail !== null) {
      const agentId = detail[1];
      const sid = detail[2];
      if (agentId === PEER_AGENT.id && sid === PEER_SESSION) {
        return json(route, { messages: peerMessages, meta: { running: peerRunning } });
      }
      return json(route, { messages: history, meta: { running } });
    }
    /*
     * 完整历史面板要这两条（T-A25 会把它真的打开）：
     * - `GET …/sessions/:sid/entries` —— 不带夹具时页面抛 `TypeError: entries is not iterable`
     *   （`SessionHistory.tsx:297` 直接 `body.entries`），一个**夹具缺失**伪装成页面异常；
     * - `GET /api/models-config` —— 它用它算 contextWindow。
     */
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+\/entries$/.test(p)) {
      return json(route, { entries: [], total: 0, hasMore: false });
    }
    if (p === "/api/models-config") return json(route, { providers: [] });
    return json(route, {});
  });
  await page.route("**/api/profile", (r) => json(r, { name: "me" }));
  await page.route("**/api/runtime", (r) => json(r, { running: [], draining: false }));
  await page.route("**/api/events/focus", async (r) => {
    try { focusBodies.push(JSON.parse(r.request().postData() ?? "{}")); } catch { /* 记不下来就不记 */ }
    await json(r, { ok: true });
  });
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
  return { page, push, base, errors, focusBodies, close: async () => { await ctx.close(); } };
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
   * 夹具见 `pendingAskHistory()` 的注释：它测的是**渲染层**（服务端给了字段就该画出来），
   * 不是"服务端已经给出这个字段"。后者由 `test/peer-call.test.mjs` 的后端断言负责。
   */
  const app = await openApp({ history: pendingAskHistory(), running: true });
  const { page, push } = app;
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

// ===========================================================================
// P1b：侧边栏本体（"能开 / 能实时 / 能跳转"）—— 验收句 V2
// ===========================================================================
//
// 这三条**改之前就是绿的**：侧边栏功能是好的，缺的是守卫（`frontend/test/` 在 P1 之前
// `ls | grep peer` 无输出，0028 三轮修的东西全靠人肉验）。所以正确性靠**活性**证明：
// 把实现改坏 → 对应测试必须变红。三处活性定义在 Task 0024 的 `phases/P1b-侧边栏本体.md`。

/** 对端那条会话的正文（面板要显示的就是它；`MAIN_MARK` 是主会话的，用来验证"取数没串作用域"）。 */
const PEER_ROWS = 3;
const peerHistory = () => [
  { id: "pu1", role: "user", text: "请写建议", blocks: [{ type: "text", text: "请写建议" }] },
  { id: "pa1", role: "assistant", text: "我先列前 50 条。", blocks: [{ type: "text", text: "我先列前 50 条。" }] },
  { id: "pa2", role: "assistant", text: PEER_MARK, blocks: [{ type: "text", text: PEER_MARK }] },
];

/** 主会话：一条正文 + 一条**已发起、未结束**的 ask（带 peerSessionId）→ 页面上有「查看对话过程」。 */
const mainHistoryWithAsk = () => [
  { id: "u1", role: "user", text: "去问一下 coder", blocks: [{ type: "text", text: "去问一下 coder" }] },
  {
    id: "a1", role: "assistant", streaming: true, text: MAIN_MARK,
    blocks: [
      { type: "text", text: MAIN_MARK },
      { type: "toolCall", id: "call-live", name: "lifeos_ask", arguments: ASK_ARGS, running: true, peerSessionId: PEER_SESSION },
    ],
  },
];

/** 点开「查看对话过程」并等面板出现。返回面板是否真的画出来了（不用断言，交给 check）。 */
async function openPeerPanel(page) {
  const clicked = await page.evaluate(() => {
    const button = document.querySelector('[data-testid="open-peer"]');
    if (button === null) return false;
    button.click();
    return true;
  });
  await page.waitForSelector('[data-testid="peer-panel"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(600);
  return clicked;
}

// ---------------------------------------------------------------------------
// T-A10：点开面板能看到对端消息（能开）
// ---------------------------------------------------------------------------
{
  /*
   * 抓什么缺陷：0028 P8 之前"取数用错作用域"（面板拿主会话的 agentId/sessionId 去取，
   * 或者干脆取不到）→ 面板一片空白 → 消息行数 0。活性 1 就是把这行改回主会话的作用域。
   */
  const app = await openApp({ history: mainHistoryWithAsk(), running: true, peerMessages: peerHistory(), peerRunning: true });
  const { page, errors } = app;
  await page.waitForTimeout(1200);

  const entry = await page.evaluate(() => document.querySelectorAll('[data-testid="open-peer"]').length);
  check("T-A10 前置：「查看对话过程」入口在页面上（否则无从点开）", entry === 1, `${entry} 个入口`);

  const clicked = await openPeerPanel(page);
  const panel = await page.evaluate(([PEER_MARK_IN, MAIN_MARK_IN]) => {
    const el = document.querySelector('[data-testid="peer-panel"]');
    const box = el?.getBoundingClientRect();
    const rows = document.querySelectorAll('[data-testid="peer-messages"] [data-testid="message"]');
    const text = (document.querySelector('[data-testid="peer-messages"]')?.textContent ?? "");
    return {
      panel: el !== null,
      box: box === undefined || box === null ? null : { w: Math.round(box.width), h: Math.round(box.height) },
      mounted: el !== null && el.offsetParent !== null,
      rows: rows.length,
      hasPeerMark: text.includes(PEER_MARK_IN),
      hasMainMark: text.includes(MAIN_MARK_IN),
      header: (el?.querySelector("header")?.textContent ?? "").trim().slice(0, 40),
    };
  }, [PEER_MARK, MAIN_MARK]);

  check("T-A10 前置：点到了入口且面板真的渲染出来", clicked && panel.panel, JSON.stringify({ clicked, panel: panel.panel }));
  /*
   * 行数断言**写死对端的条数**（不是" > 0"）：主会话自己也有消息，所以"面板里有消息"
   * 在串作用域时同样成立（实测 2026-11-24：活性 1 施加后行数仍是 2 —— 那是主会话的）。
   * 只判 > 0 挡不住这个缺陷，必须判"是不是对端那条会话的行数"。
   */
  check("T-A10 面板内的消息行数等于对端会话的条数", panel.rows === PEER_ROWS, `${panel.rows} 行（对端 ${PEER_ROWS} 条）`);
  check("T-A10 面板几何 > 0×0 且已挂载",
    panel.box !== null && panel.mounted && panel.box.w > 0 && panel.box.h > 0,
    JSON.stringify({ box: panel.box, mounted: panel.mounted }));
  check("T-A10 面板显示的是**对端**会话的正文（取数没串作用域）",
    panel.hasPeerMark && !panel.hasMainMark,
    JSON.stringify({ peer: panel.hasPeerMark, main: panel.hasMainMark, header: panel.header }));
  check("T-A10 无页面异常", errors.length === 0, errors[0] ?? "");
  await app.close();
}

// ---------------------------------------------------------------------------
// T-A11：开着面板时对端继续输出能实时更新（能实时）
// ---------------------------------------------------------------------------
{
  /*
   * 抓什么缺陷：`watching` 没上报（或上报错）→ 对端会话的 delta 被服务端按焦点过滤丢掉
   * → 面板文本不变。这是 watching 生效的**唯一自动化证据**。
   *
   * 打桩层面要模拟两件真事：
   *  ① 服务端**只把 watching 命中的细节事件投给这个连接**（这里手动实现同一条规则，
   *     即"只有 agentId+sessionId 都在 watching 里才推"）；
   *  ② 所以必须用**页面自己上报的 focusBodies** 决定推不推 —— 不是在测试里写死"推给对端"，
   *     否则 watching 那条线根本没被测到（活性 2 也就不会红）。
   */
  const app = await openApp({ history: mainHistoryWithAsk(), running: true, peerMessages: peerHistory(), peerRunning: true });
  const { page, push, base, focusBodies, errors } = app;
  await page.waitForTimeout(1200);
  await openPeerPanel(page);

  const before = await page.evaluate(() => ({
    len: (document.querySelector('[data-testid="peer-messages"]')?.textContent ?? "").length,
    text: (document.querySelector('[data-testid="peer-messages"]')?.textContent ?? "").slice(-90),
  }));
  check("T-A11 前置：面板已打开且有对端正文", before.len > 0, JSON.stringify({ len: before.len, text: before.text }));

  /*
   * 前置 ②：页面**确实**把对端会话上报进 watching 了。没有它，下面"推一条 delta 看文本变长"
   * 是空跑（服务端本来就不投），红/绿都对不上账。
   */
  const watching = focusBodies
    .map((body) => (body.watching ?? []).some((entry) => entry.agentId === PEER_AGENT.id && entry.sessionId === PEER_SESSION))
    .filter(Boolean).length;
  check("T-A11 前置：面板打开后 PUT /api/events/focus 里带上了 watching（对端 agent+session）",
    watching > 0, `${watching} 次上报含 watching（共 ${focusBodies.length} 次上报）`);

  /*
   * 模拟服务端的两级投递：只有 watching 命中的会话细节事件才会到这个连接。
   * 这里用**页面自己上报过的那一份**来判（不用常量），所以"没上报 watching"时这段就是死帧。
   */
  const watched = focusBodies.some((body) => (body.watching ?? []).some((entry) => entry.agentId === PEER_AGENT.id && entry.sessionId === PEER_SESSION));
  const DELTA = "（实时推送的一段新内容）";
  if (watched) {
    await push("delta", {
      ...base({ type: "delta", index: 0, text: DELTA, segment: "peer-seg" }),
      agentId: PEER_AGENT.id,
      sessionId: PEER_SESSION,
    });
    await page.waitForTimeout(900);
  }
  const after = await page.evaluate(() => ({
    len: (document.querySelector('[data-testid="peer-messages"]')?.textContent ?? "").length,
    text: (document.querySelector('[data-testid="peer-messages"]')?.textContent ?? "").slice(-90),
  }));

  check("T-A11 推一条对端 delta 之后，面板文本变长",
    after.len > before.len,
    `${before.len} → ${after.len}${watched ? "" : "（watching 没上报，这条 delta 按服务端规则不该投）"}`);
  check("T-A11 面板里出现的就是那一段增量（不是别的文字变长）",
    after.text.includes(DELTA), after.text);
  check("T-A11 无页面异常", errors.length === 0, errors[0] ?? "");
  await app.close();
}

// ---------------------------------------------------------------------------
// T-A12：「打开会话」能跳到对端（能跳转）
// ---------------------------------------------------------------------------
{
  /*
   * 抓什么缺陷：0028 P10 的 footer 曾指向不存在的路径（"回到左侧列表点开它"——左侧只列当前 Agent 的会话）；
   * 以及 `onOpen` 传丢 → 按钮不渲染（活性 3 就是把 `onOpen` 设成 undefined）。
   */
  const app = await openApp({ history: mainHistoryWithAsk(), running: true, peerMessages: peerHistory(), peerRunning: true });
  const { page, errors } = app;
  await page.waitForTimeout(1200);
  await openPeerPanel(page);

  const before = await page.evaluate(() => ({
    buttons: document.querySelectorAll('[data-testid="peer-open-session"]').length,
    href: location.search,
  }));
  check("T-A12 前置：面板里有「打开会话」按钮", before.buttons === 1, `${before.buttons} 个`);

  if (before.buttons === 1) {
    await page.click('[data-testid="peer-open-session"]');
    await page.waitForTimeout(2500);
  }
  const url = await page.evaluate(() => ({ href: location.search, params: Object.fromEntries(new URLSearchParams(location.search)) }));

  check("T-A12 跳转后 URL 的 agent 变成对端 Agent",
    url.params.agent === PEER_AGENT.id,
    JSON.stringify({ agent: url.params.agent, before: before.href }));
  check("T-A12 跳转后 URL 的 session 变成对端会话",
    url.params.session === PEER_SESSION,
    JSON.stringify({ session: url.params.session }));
  check("T-A12 跳转后面板已关闭（跳过去之后不该还挂着旁观层）",
    await page.evaluate(() => document.querySelectorAll('[data-testid="peer-panel"]').length === 0),
    "");
  check("T-A12 无页面异常", errors.length === 0, errors[0] ?? "");
  await app.close();
}

// ---------------------------------------------------------------------------
// T-A22：面板被**另一条路径**关掉之后，不许还在 watching（P1b.1 · 缺陷 B）
// ---------------------------------------------------------------------------
{
  /*
   * 抓什么缺陷（Task 0034 · P1b.1，`phases/P1b-1-窄窗口与残留订阅.md` §2.3）：
   * `setPanelOpen(false)` 有 7 条路径，只有 `closePeerPanel` 一条顺手清了 `peerTarget`；
   * 其余 6 条之后面板已经看不见了，`sendFocus()` 仍然按 `peerTarget` 把对端塞进 `focus.watching`
   * → 服务端继续把**对端会话的所有细节事件**投给这个连接（`src/events.ts:113`），
   * 与 `MAX_WATCHING` 的注释「细节只给在看的人」正好相反。
   *
   * 本用例故意走**最不起眼的那条路**：点左列图标轨的「助手」开关（`toggleRail`）。
   * 它测的不是“窄窗口”（那是 T-A21/A21b 的活），而是“**任何**关闭路径”——
   * 所以它守的是 B；换成 `closeFilePanel` / `openHistory` / 系统返回 也会是同一个结论。
   *
   * 为什么用 1280 而不是默认的 1400：1280 下**左列展开时面板放不下**（`panelFits=false`），
   * 而这恰好让“点 nav 开关”变成一个真实的关闭动作（`toggleRail` 的 `else if (panelOpen) setPanelOpen(false)`）
   * —— 用户真会这么做（想展开助手列、面板让位）。步骤因此是：先收起 nav 让面板有位置，
   * 开面板，再点 nav 把它撑回来 → 面板被挤掉。
   *
   * 活性（怎么改坏必须红）：把 `sendFocus()` 的 `activePeerRef.current` 改回 `peerTarget`
   * （即“只认用户意图”、不看面板在不在）→ 关闭后那条重报仍带 `watching` → T-A22 红。
   * 同理把 `useEffect(…, [activePeer])` 的依赖改回 `[peerTarget]` → 关闭时压根不重报，
   * 最后两次仍是带 `watching` 的那两条 → 同样红。
   *
   * 断言口径按 `testing.md` 2.15/2.26：先证明“面板真的开过、watching 真的上报过、面板真的没了”，
   * 再断言“之后不再带 watching”。前置不成立时后面那条是在空集上判，红/绿都不算数。
   */
  const app = await openApp({
    history: mainHistoryWithAsk(), running: true, peerMessages: peerHistory(), peerRunning: true,
    viewport: { width: 1280, height: 900 },
  });
  const { page, focusBodies, errors } = app;
  await page.waitForTimeout(1200);

  /** 点左列图标轨上的一个“列开关”（`toggleRail`）；`aria-label` 会随状态在“收起/展开”之间变。 */
  const clickRail = async (label) => page.evaluate((name) => {
    const button = [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
      .find((node) => (node.getAttribute("aria-label") ?? "").endsWith(name));
    if (button === undefined) return false;
    button.click();
    return true;
  }, label);

  /*
   * 步骤 1：1280 下左列展开时面板放不下（`panelFits=false`）——先把「助手」列收起，
   * 给右侧腾出位置（这是真实用户动作：想看对端又不想挤掉聊天）。
   */
  const folded = await clickRail("助手");
  await page.waitForTimeout(500);

  const entry = await page.evaluate(() => document.querySelectorAll('[data-testid="open-peer"]').length);
  check("T-A22 前置：1280 下收起「助手」列后，面板入口在页面上",
    folded && entry === 1, JSON.stringify({ folded, entry }));

  const clicked = await openPeerPanel(page);
  const opened = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="peer-panel"]');
    const box = el?.getBoundingClientRect();
    return {
      panel: el !== null,
      mounted: el !== null && el.offsetParent !== null,
      box: box === undefined || box === null ? null : { w: Math.round(box.width), h: Math.round(box.height) },
    };
  });
  /*
   * 前置 A：面板真的画出来了（否则下面“关掉之后不 watching”是在空集上判）。
   * 注意这是**缺陷 A 的领域**（1280 能不能开）—— 本用例只把它当支撑条件：
   * A 修好前，1280 下“先收起 nav 再开”是能开的（实测）；真开不出来时这里会明确报红，
   * 不会让 T-A22 静默变成一条永远为真的断言。
   */
  check("T-A22 前置：面板真的打开且有布局盒",
    clicked && opened.panel && opened.mounted && opened.box !== null && opened.box.w > 0 && opened.box.h > 0,
    JSON.stringify({ clicked, ...opened }));

  /* 前置 B：面板打开期间确实上报过 watching（否则“之后不带”没有任何退步可言）。 */
  const hasPeer = (body) => (body.watching ?? []).some(
    (item) => item.agentId === PEER_AGENT.id && item.sessionId === PEER_SESSION);
  const watchedWhileOpen = focusBodies.filter(hasPeer).length;
  check("T-A22 前置：面板打开后 PUT /api/events/focus 带上了 watching（对端 agent+session）",
    watchedWhileOpen > 0, `${watchedWhileOpen}/${focusBodies.length} 次上报含 watching`);

  /*
   * 步骤 2：用**另一条路径**关掉面板 —— 点左列「助手」把那一列重新展开。
   * `toggleRail` 里 `else if (panelOpen) setPanelOpen(false)`，**不清 `peerTarget`**（这正是缺陷 B 的现场）。
   */
  const beforeCount = focusBodies.length;
  const reopened = await clickRail("助手");
  await page.waitForTimeout(900);
  const closed = await page.evaluate(() => ({
    panels: document.querySelectorAll('[data-testid="peer-panel"]').length,
    nav: [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
      .some((node) => (node.getAttribute("aria-label") ?? "") === "收起助手"),
  }));
  /*
   * 前置 C：面板真的没了、且左列真的展开了（说明确实走的是 toggleRail 那条路，而不是没点中）。
   * 这两个都成立时，“之后不该有 watching”才是一个有意义的断言。
   */
  check("T-A22 前置：点「助手」开关后面板消失、左列展开（确认走的是 toggleRail 那条关闭路径）",
    reopened && closed.panels === 0 && closed.nav, JSON.stringify({ reopened, ...closed }));

  /**
   * **关闭动作本身**产生的那次上报（在所有“额外探测”之前取）。
   *
   * 为什么要单独取这一截：另一个失效模式是**关闭时压根不重报**（`useEffect` 依赖只看
   * `peerTarget` 时就是这种——关闭不改它，于是不发请求），服务端手里的那条 watching
   * 就一直留着，直到某个**无关事件**（切会话/页面可见性/重连）才被掤掉。
   * 如果只看“事后某次重报不带 watching”，这类缺陷会被一个后续的 visibilitychange 盖成绿的
   * ——实测过：那样写时活性 2 不红。
   */
  const atClose = focusBodies.slice(beforeCount);

  const show = (list) => list.map((body) => (body.watching ?? []).map((item) => `${item.agentId}/${item.sessionId.slice(0, 8)}`));

  /*
   * 验收 ①（关闭时必须重报）：这是“撤掤订阅”这件事发生的**时点**。
   * 活性 2 打的就是它：依赖改回 `[peerTarget]` → 关闭不重报 → 这里是 0 条。
   */
  check("T-A22 关掉面板这件事本身触发一次焦点重报（不靠后续无关事件才掤）",
    atClose.length >= 1, "关闭后立即 " + JSON.stringify({ count: atClose.length, total: focusBodies.length }));

  /*
   * 验收 ②（重报内容不带 watching）：活性 1 打的是它。
   * 两种失效各红一条，失败信息能直接指向该修哪一处。
   */
  check("T-A22 关掉面板时那次上报不带 watching",
    atClose.every((body) => !hasPeer(body)) && atClose.length > 0,
    JSON.stringify({ atClose: show(atClose) }));

  /*
   * 验收 ③（之后任何重报也不带）：主动再触发一次 `visibilitychange` → `sendFocus`。
   * 防的是“关闭那一次对了、下一次又按意图填回去”（比如有人给 `sendFocus` 加分支时漏了这一边）。
   */
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(600);
  const afterClose = focusBodies.slice(beforeCount);
  check("T-A22 面板关掉之后每一次 PUT /api/events/focus 都不带 watching",
    afterClose.length >= 2 && afterClose.every((body) => !hasPeer(body)),
    JSON.stringify({ total: focusBodies.length, afterClose: show(afterClose) }));
  check("T-A22 无页面异常", errors.length === 0, errors[0] ?? "");
  await app.close();
}

/*
 * ---------------------------------------------------------------------------
 * T-A21：视口 1280（左列展开时放不下）→ 点开入口后**面板能开**，左列被临时收起
 * ---------------------------------------------------------------------------
 *
 * 抓什么缺陷（Task 0034 · P1b.1 缺陷 A，`phases/P1b-1-窄窗口与残留订阅.md` §2.1/§2.2）：
 * `layout()` 的 `panelFits=false` 有**两段**——640–783（真没空间）与 **996–1315**
 * （`overlayLeft` 在这一档翻成 false，左列重新占 576px，面板立刻没位置）。
 * 995→996 一个像素就让"能开"变成"点了没反应"，而当时 `App.tsx` 对 `!box.panelFits`
 * 只有一句 `setPanelOpen(false)`：**零解释**。1280 是 13 寸笔记本的默认缩放宽，不是边缘场景。
 *
 * 修法（不改 `layout.ts`）：与 `openHistory` 逐行同构——用现成的纯函数 `layout()` trial 一次，
 * 放不下就临时收左列（`peerRestoreFolds` 独立 ref），关闭时恢复。
 *
 * 断言口径按 `testing.md` 2.15/2.26：先证明"入口在页面上、左列真的展开了"（否则下面
 * "左列变没了"在空集上判），再断言面板真的画出来了且有几何，最后断言左列确实被收起。
 *
 * 活性（实测）：把 `openPeerPanel` 里那段 trial 注释掉（回到"直接打开"）→
 * `peer-panel` 命中 0 个、`group-header` 不变（两个都没有），三条断言同时红。
 */
{
  const app = await openApp({
    history: mainHistoryWithAsk(), running: true, peerMessages: peerHistory(), peerRunning: true,
    viewport: { width: 1280, height: 900 },
  });
  const { page, errors } = app;
  await page.waitForTimeout(1400);

  const before = await page.evaluate(() => ({
    entry: document.querySelectorAll('[data-testid="open-peer"]').length,
    groupHeaders: document.querySelectorAll('[data-testid="group-header"]').length,
    agentsColumn: document.querySelectorAll('[data-resize-key="c1"]').length,
  }));
  /*
   * 前置①：入口在页面上（否则无从点开）。
   * 前置②：**两列都展开**——这是 1280 下 `panelFits=false` 的前提，也是本用例要修的那个现场。
   * 前置没成立时，下面"左列被收起"就会变成“本来就没展开”的假绿。
   */
  check("T-A21 前置：1280 下入口在页面上，且左两列都展开（这才是放不下的现场）",
    before.entry === 1 && before.groupHeaders >= 1 && before.agentsColumn === 1,
    JSON.stringify(before));

  const clicked = await openPeerPanel(page);
  const after = await page.evaluate(([PEER_MARK_IN]) => {
    const el = document.querySelector('[data-testid="peer-panel"]');
    const box = el?.getBoundingClientRect();
    const text = el?.querySelector('[data-testid="peer-messages"]')?.textContent ?? "";
    return {
      panel: el !== null,
      mounted: el !== null && el.offsetParent !== null,
      box: box === undefined || box === null ? null : { w: Math.round(box.width), h: Math.round(box.height) },
      hasPeerMark: text.includes(PEER_MARK_IN),
      groupHeaders: document.querySelectorAll('[data-testid="group-header"]').length,
      agentsColumn: document.querySelectorAll('[data-resize-key="c1"]').length,
    };
  }, [PEER_MARK]);

  check("T-A21 点开入口后侧边栏真的画出来了（不是静默没反应）",
    clicked && after.panel, JSON.stringify({ clicked, panel: after.panel }));
  check("T-A21 侧边栏几何 > 0×0 且已挂载",
    after.box !== null && after.mounted && after.box.w > 0 && after.box.h > 0,
    JSON.stringify({ box: after.box, mounted: after.mounted }));
  check("T-A21 侧边栏里有**对端**的正文（不是个空壳）",
    after.hasPeerMark, String(after.hasPeerMark));
  /*
   * 这一条是修法的**直接证据**：面板能开不是因为它自己变宽了，而是因为左列让位了。
   * 判 `group-header` 从「有」变「无」而不是判宽度数值——数值是 layout() 的实现细节，
   * "那一列在不在场上"才是用户看到的事实（也是 `openHistory` 降级的同一个语义）。
   * 同时断言 c1（助手列）也没了：只收一列放不下（实测 996–1315 两列都收才 532–600）。
   */
  check("T-A21 左两列被**临时收起**给面板腾位置（group-header 从有变无）",
    before.groupHeaders >= 1 && after.groupHeaders === 0,
    JSON.stringify({ before: before.groupHeaders, after: after.groupHeaders }));
  check("T-A21 助手列也被收起（只收一列放不下）",
    after.agentsColumn === 0, `${after.agentsColumn} 个 c1`);
  check("T-A21 无页面异常", errors.length === 0, errors[0] ?? "");
  await app.close();
}

/*
 * ---------------------------------------------------------------------------
 * T-A21b：视口 760（真放不下）→ 面板不开，但**有可见、可行动的提示**
 * ---------------------------------------------------------------------------
 *
 * 760 属 640–783 那一段：左列已经转浮层（`leftCost=44`），但 `44 + MIN_PANEL(320) + MIN_CHAT(420)
 * = 784` 仍放不下 —— 这一档是**真的没有空间**，不是布局 bug。所以正确行为不是"想办法开"，
 * 而是"明确告诉用户为什么"（`review` 那一族同一个道理，2026-11-05 用户实测报过"点了没反应"）。
 *
 * 本用例锁三件：
 *  ① 面板不开（`peer-panel` 0 个）；
 *  ② **有可见提示**：`aria-live` 区里有文案且几何 > 0（`testing.md` 2.15：只看"元素在 DOM 里"
 *     不够，`display:inline` 包空 span 也会渲染出 0×0）；
 *  ③ 文案里有**可行动的字**（`放宽` / `关掉` 之一）—— 只断言"有个 toast"等于没断言它有用
 *     （`testing.md` 2.15 的 2026-11-24 新补那半条）；
 *  ④ `focus` 最后一次上报**不带** `watching`（面板没开就不该订阅对端）—— 缺陷 B 在这一档的守卫。
 *
 * 活性（实测）：把 `openPeerPanel` 的 trial 与兜底 effect 里的 toast 都去掉（回到旧写法）→
 * ①③ 仍绿（面板本来就不开）而 ② 红（无提示）；再把缺陷 B 的 `activePeer` 改回 `peerTarget`
 * → ④ 红。
 */
{
  const app = await openApp({
    history: mainHistoryWithAsk(), running: true, peerMessages: peerHistory(), peerRunning: true,
    viewport: { width: 760, height: 900 },
  });
  const { page, focusBodies, errors } = app;
  await page.waitForTimeout(1400);

  /*
   * 760 下左列已转浮层抽屉（`overlayLeft=true`）：`group-header` 可能不在页面上。
   * 所以这里的前置只要求"入口在页面上"，不用 1280 那三条。
   */
  const entry = await page.evaluate(() => document.querySelectorAll('[data-testid="open-peer"]').length);
  check("T-A21b 前置：760 下入口在页面上", entry === 1, `${entry} 个入口`);

  /*
   * **不能**用 `openPeerPanel()` 辅助函数：它会等 `peer-panel` 最多 8 秒，而提示只活 2.6 秒
   * （`design/toast.tsx` 的 `PLAIN_TOAST_MS`）—— 等完再去量，量到的必然是两个都没有。
   * 直接点、直接量（实测 2026-11-25 第一版就是这么写成假红的）。
   */
  const clicked = await page.evaluate(() => {
    const button = document.querySelector('[data-testid="open-peer"]');
    if (button === null) return false;
    button.click();
    return true;
  });
  await page.waitForTimeout(700);
  const state = await page.evaluate(() => {
    const live = [...document.querySelectorAll('[aria-live]')];
    /*
     * 只看**有文案**的 aria-live 区，并取它自己的矩形：容器本身可能 `position:fixed` 而高度是
     * 由子元素撑的，所以同时也量一下子元素，两者任一有几何即算可见（保守写法，避免假红）。
     */
    const regions = live.map((el) => {
      const box = el.getBoundingClientRect();
      const child = el.firstElementChild?.getBoundingClientRect();
      return {
        text: (el.textContent ?? "").trim(),
        w: Math.round(box.width), h: Math.round(box.height),
        childW: child === undefined ? 0 : Math.round(child.width),
        childH: child === undefined ? 0 : Math.round(child.height),
      };
    }).filter((region) => region.text !== "");
    return {
      panels: document.querySelectorAll('[data-testid="peer-panel"]').length,
      regions,
    };
  });

  const hint = state.regions.find((region) => /放不下|放宽|关掉/.test(region.text));
  const visible = hint !== undefined
    && (hint.h > 0 || hint.childH > 0) && (hint.w > 0 || hint.childW > 0);

  check("T-A21b 760（真放不下）面板不开", clicked && state.panels === 0,
    JSON.stringify({ clicked, panels: state.panels }));
  /*
   * 这一条是缺陷 A 的**兜底那半边**：不静默。没有它，用户看到的就是"点了没反应"。
   */
  check("T-A21b 有可见提示（aria-live 区里有文案且几何 > 0×0）", visible,
    JSON.stringify({ regions: state.regions }));
  /*
   * "文案里有可行动的字"：只断言"有个 toast"时，切成"出错了"也照样绿——
   * 那就不是提示，只是噪声。`放宽` / `关掉` 是用户能做的两件事。
   */
  check("T-A21b 提示文案里有可行动的字（放宽 / 关掉 之一）",
    hint !== undefined && /放宽|关掉/.test(hint.text), JSON.stringify(hint?.text ?? null));

  /*
   * ④ 缺陷 B 在这一档的守卫：面板没开 → focus 上报不得带 watching。
   *
   * 必须先**主动抬一次重报**（visibilitychange）再量：只量"最后一次"是空绿——面板根本没开时
   * 可能一次都不重报，那条"最后一次"还是点击前的老数据，改回 `peerTarget` 也照样绿
   * （2026-11-25 实测：不加这一步时，把 `sendFocus` 与兜底都改回旧写法也全绿）。
   */
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(600);
  const afterClick = focusBodies.slice(1);
  check("T-A21b 面板没开时，点完之后的上报**都不带** watching（对端不订阅）",
    afterClick.length >= 1 && afterClick.every((body) => (body.watching ?? []).length === 0),
    JSON.stringify({ total: focusBodies.length, after: afterClick.map((body) => body.watching ?? null) }));
  /*
   * ⑤ 残留的意图不得抢别人的宽席：面板没开时 `peerTarget` 必须被清掉。
   *
   * 真实路径：用户点了一下 → 看到提示（"把窗口放宽"）→ 按提示把窗口放宽 → 再去点头部的
   * 「展开文件面板」。如果意图还留着，那个宽席会被对端面板抢走（渲染条件先看 `activePeer`），
   * 用户点的是文件面板，出来的却是别人的对话。
   *
   * 为何先放宽再点：760 下连文件面板也开不出来（同一个 `panelFits=false`），在那个宽度下
   * 量"文件面板没被抢"是两个恒真的空断言（实测 2026-11-25：`filePanel:0` 也绿）。
   */
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.waitForTimeout(900);
  /*
   * 中间这一道量的是"放宽本身不该把面板凭空变出来"：用户没再点任何东西。
   * 它与下一道分得开：这条抓的是"意图自己在有宽度时复活"，下一条抓的是"它去抢别人的宽席"。
   */
  const afterWiden = await page.evaluate(() =>
    document.querySelectorAll('[data-testid="peer-panel"]').length);
  await page.evaluate(() => {
    const button = document.querySelector('[aria-label="展开文件面板"]');
    if (button !== null) button.click();
  });
  await page.waitForTimeout(900);
  const afterFilePanel = await page.evaluate((peerName) => ({
    filePanel: document.querySelectorAll('[data-resize-key="c4"]').length,
    peerPanels: document.querySelectorAll('[data-testid="peer-panel"]').length,
    headerHasPeer: [...document.querySelectorAll("header")]
      .some((node) => (node.textContent ?? "").includes(`与 ${peerName} 的对话`)),
  }), PEER_AGENT.name);
  check("T-A21b 把窗口放宽后对端面板**不会自己冒出来**（没开成就不留残留意图）",
    afterWiden === 0, `${afterWiden} 个 peer-panel`);
  check("T-A21b 放宽后点头部「展开文件面板」：出来的是文件面板，不是对端面板",
    afterFilePanel.filePanel === 1 && afterFilePanel.peerPanels === 0 && !afterFilePanel.headerHasPeer,
    JSON.stringify(afterFilePanel));
  check("T-A21b 无页面异常", errors.length === 0, errors[0] ?? "");
  await app.close();
}

/*
 * ---------------------------------------------------------------------------
 * T-A23【P0-1】文件面板这条路：收起再展开，出来的**必须是文件面板**，且不再 watching
 * ---------------------------------------------------------------------------
 *
 * 抓什么缺陷（reviewer 0005 · P1b.1 r1 的 P0-1）：
 * `activePeer` 上一版的判据是 `peerTarget !== undefined && (isMobile || box.panel > 0)`，
 * 而 `box.panel` 的语义是"**右侧这一栏有多宽**"，不是"这一栏里画的是谁"。
 * 于是：开 peer → 点「收起文件面板」（`toggleFilePanelAction` 不清 `peerTarget`）→
 * 再点「展开文件面板」→ `box.panel > 0` 又成立 → **对端面板复活**、watching 也回来。
 * 也就是说漏了第五种成因：**栏还在，里面换人了**。
 *
 * 活性：把 `activePeer` 那行的 `panelOpen &&` 去掉（退回只看宽度）→ 本条变红。
 */
{
  const app = await openApp({
    history: mainHistoryWithAsk(), running: true, peerMessages: peerHistory(), peerRunning: true,
    viewport: { width: 1400, height: 900 },
  });
  const { page, focusBodies, errors } = app;
  await page.waitForTimeout(1200);

  const clicked = await openPeerPanel(page);
  const opened = await page.evaluate(() => document.querySelectorAll('[data-testid="peer-panel"]').length);
  // 前置：面板真的开过（否则下面"关了再开出来是文件面板"是在空集上判）
  check("T-A23 前置：对端面板已打开", clicked && opened === 1, JSON.stringify({ clicked, opened }));

  /** 点头部那两个文件面板按钮（它们的 aria-label 随状态变）。 */
  const clickFileToggle = async (label) => page.evaluate((name) => {
    const button = [...document.querySelectorAll("button")]
      .find((node) => (node.getAttribute("aria-label") ?? "") === name || (node.textContent ?? "").trim() === name);
    if (button === undefined) return false;
    button.click();
    return true;
  }, label);

  // 步骤 1：收起文件面板 —— 对端面板消失（这一帧本来是对的）
  const hid = await clickFileToggle("收起文件面板");
  await page.waitForTimeout(700);
  const afterHide = await page.evaluate(() => ({
    peer: document.querySelectorAll('[data-testid="peer-panel"]').length,
    panelColumn: document.querySelectorAll('[data-testid="file-panel"]').length,
  }));
  check("T-A23 步骤1：点「收起文件面板」后对端面板消失（说明确实走的是这条关闭路径）",
    hid && afterHide.peer === 0, JSON.stringify({ hid, ...afterHide }));

  // 步骤 2：再展开文件面板 —— **必须**出来文件面板，绝不能是对端面板
  const beforeExpand = focusBodies.length;
  const shown = await clickFileToggle("展开文件面板");
  await page.waitForTimeout(900);
  const afterExpand = await page.evaluate(() => {
    /*
     * 桌面上的文件面板**没有 data-testid**（只有手机才挂 `aria-label="文件面板"`，
     * `FilePanel.tsx:118`）。所以这里用三条**行为/内容**证据合成判据，不用猜的 testid：
     * - `panelAside`：右侧那一栏在不在（`aside[aria-label="文件面板"]` 是 ResizeColumn 的 ariaLabel）；
     * - `closeFile`：文件面板的「关闭」按钮（`aria-label="关闭文件面板"`，`FilePanel.tsx:148`）；
     * - `tree`：「返回文件树」按钮 / 文件树容器（`aria-label="返回文件树"`）。
     * 第一版断言 `[data-testid="file-panel"]` 命中 0 —— 那是**选择器不存在**，不是缺陷。
     */
    return {
      peer: document.querySelectorAll('[data-testid="peer-panel"]').length,
      panelAside: document.querySelectorAll('aside[aria-label="文件面板"]').length,
      closeFile: [...document.querySelectorAll("button")].filter((n) => (n.getAttribute("aria-label") ?? "") === "关闭文件面板").length,
      tree: [...document.querySelectorAll("button")].filter((n) => (n.getAttribute("aria-label") ?? "") === "返回文件树").length,
      peerEntryRows: document.querySelectorAll('[data-testid="open-peer"]').length,
    };
  });
  check("T-A23【P0-1】再展开文件面板：出来的是文件面板，不是对端面板",
    shown && afterExpand.peer === 0 && afterExpand.panelAside >= 1 && afterExpand.closeFile >= 1,
    JSON.stringify({ shown, ...afterExpand }));

  const hasPeer = (body) => (body.watching ?? []).some(
    (item) => item.agentId === PEER_AGENT.id && item.sessionId === PEER_SESSION);
  const afterExpandFocus = focusBodies.slice(beforeExpand);
  /*
   * 展开是"清掉残留意图"，所以**不一定**产生一次新的 focus 上报（`activePeer` 本来就已经是
   * undefined 了 → 那次 `sendFocus` 会把同样的空 watching 再发一次，也可能不发）。
   * 断言写成"之后任何一次都不带 watching"，而不是"必须有一条"：
   * 真正的风险是"想回来"，不是"少发一次空请求"。
   * 若这段之后一条都没有，那也说明没有任何一次把对端塞回去 —— 同样满足要求。
   */
  check("T-A23【P0-1】展开文件面板之后：没有任何一次上报带 watching（对端不回订阅）",
    afterExpandFocus.every((body) => !hasPeer(body)),
    JSON.stringify(afterExpandFocus.map((body) => (body.watching ?? []).map((item) => item.agentId))));
  check("T-A23 无页面异常", errors.length === 0, errors[0] ?? "");
  await app.close();
}

/*
 * ---------------------------------------------------------------------------
 * T-A24【P1-1】1100 只开一列时：不收列也能开，面板 404 宽
 * ---------------------------------------------------------------------------
 *
 * 抓什么缺陷（reviewer 0005 · P1b.1 r1 的 P1-1）：
 * `openPeerPanel` 里那个 trial 固定传 `{nav:false, groups:false}`（= 假设两列都展开），
 * 而它要回答的问题是"**现在**能不能开"。1100 这一档用户实际是（助手开、分组收）：
 * 纯函数实算 `panelFits=true`、面板 404 宽 —— 不收也放得下，却被判"放不下"、
 * 把用户刚展开的那列收掉了（实测 `1100 基线 navOpen=true → 开 peer 后 navOpen=false`）。
 *
 * 活性：把 trial 的 `requested` 改回 `{nav:false, groups:false}` → 本条变红。
 */
{
  const app = await openApp({
    history: mainHistoryWithAsk(), running: true, peerMessages: peerHistory(), peerRunning: true,
    viewport: { width: 1100, height: 900 },
  });
  const { page, errors } = app;
  await page.waitForTimeout(1200);
  /*
   * 先自证视口（`testing.md` 2.17 的第 3 问：页面真的按期望的尺寸渲染了吗）。
   * 第一版这条用例没自证，实测面板宽 599 —— 那是**更宽的视口**才有的数，
   * 说明 `innerWidth` 并不是我以为的 1100，断言的场景根本没造出来。
   */
  const innerWidth = await page.evaluate(() => window.innerWidth);

  /** 左列「助手」当前是展开还是收起（按钮 label 反过来读）。 */
  const navOpen = async () => await page.evaluate(() => [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
    .some((node) => (node.getAttribute("aria-label") ?? "") === "收起助手"));

  /*
   * 先把「对话」列收起（= reviewer 说的"用户当前：助手开、分组收"）。
   * 这一步是夹具的关键：**两列全开在 1100 下本来就放不下**（panelFits=false），
   * 那种情况下收列是对的 —— 拿它去测"不该收"只会得到一条错的断言
   * （第一版就是这样：基线两列都开 → 断言"不该收" → 红，但红的原因是场景造错了）。
   */
  const foldedGroups = await page.evaluate(() => {
    const button = [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
      .find((node) => (node.getAttribute("aria-label") ?? "") === "收起对话");
    if (button === undefined) return false;
    button.click();
    return true;
  });
  await page.waitForTimeout(500);
  const before = await navOpen();
  const groupsFolded = await page.evaluate(() => [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
    .some((node) => (node.getAttribute("aria-label") ?? "") === "展开对话"));
  check("T-A24 前置：已把「对话」列收起（造出「助手开 + 分组收」这一档）",
    foldedGroups && groupsFolded && before, JSON.stringify({ foldedGroups, groupsFolded, navOpen: before }));

  const clicked = await openPeerPanel(page);
  await page.waitForTimeout(900);
  const snapshot = await page.evaluate(() => {
    const panel = document.querySelector('[data-testid="peer-panel"]');
    const box = panel?.getBoundingClientRect();
    return {
      peer: panel === null ? 0 : 1,
      width: box === undefined || box === null ? 0 : Math.round(box.width),
      navButtons: [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
        .map((node) => node.getAttribute("aria-label") ?? ""),
    };
  });
  const after = snapshot.navButtons.includes("收起助手");

  /*
   * 前置（testing 2.26）：先证明"面板真的开出来了"，否则"左列没收"可能只是因为压根没开。
   */
  check("T-A24 前置：视口确实是 1100（没造出场景的断言不算数）",
    innerWidth === 1100, `window.innerWidth=${innerWidth}`);
  check("T-A24 前置：1100 下对端面板已打开且有宽度",
    clicked && snapshot.peer === 1 && snapshot.width > 0,
    JSON.stringify({ clicked, peer: snapshot.peer, width: snapshot.width }));
  check("T-A24【P1-1】1100 下只开一列时，不收用户的左列（不收也放得下）",
    before && after,
    JSON.stringify({ 基线助手展开: before, 开面板后助手展开: after, width: snapshot.width }));
  check("T-A24 无页面异常", errors.length === 0, errors[0] ?? "");
  await app.close();
}

/*
 * ---------------------------------------------------------------------------
 * T-A25【P1-2】历史开着时点「查看对话过程」：历史被关 + peer 开出来 + 左列收着（三者同时）
 * ---------------------------------------------------------------------------
 *
 * 抓什么缺陷（reviewer 0005 · P1b.1 r1 的 P1-2）：
 * 上一版 `openPeerPanel` 里用 `closeHistory()` 关历史，而它末尾会把"开历史时临时收起的左列"
 * 还原（`setShowNav(previous.nav)`）。React 的状态更新是异步的 —— 紧接着那次 trial 读到的
 * `showNav` 还是**旧值**（仍收着），判"放不下"、不收列；下一帧列被还原成展开，
 * 宽度不够 → 兜底 effect 关掉面板 + 弹 toast。
 *
 * 实测现场（1280，历史开着点 peer）：
 *   基线 peer=0 hist=0 nav=true gh=1 → 历史开 hist=1 nav=false gh=0
 *   → 点 peer：hist=0 nav=true gh=1、面板没出来、toast「右侧放不下对话过程：…」
 * **用户看到**：点的是「查看对话过程」，完整历史被关掉了、左列展开、面板没出来。
 * 而 `2f1f791` 对照：历史**不会**被关、无 toast —— 这条副作用是 A 引入的，修完比修之前更糟。
 *
 * 修法：关历史时**不借用** `closeHistory()`，直接 `setHistory(undefined)`（不碰折叠）。
 *
 * 活性：把 `setHistory(undefined)` 换回 `closeHistory()` → 本条变红（面板开不出来 + toast）。
 */
{
  const app = await openApp({
    history: mainHistoryWithAsk(), running: true, peerMessages: peerHistory(), peerRunning: true,
    viewport: { width: 1280, height: 900 },
  });
  const { page, errors } = app;
  await page.waitForTimeout(1200);

  const snapshot = async () => await page.evaluate(() => ({
    peer: document.querySelectorAll('[data-testid="peer-panel"]').length,
    history: document.querySelectorAll('aside[aria-label="完整历史"]').length,
    navOpen: [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
      .some((node) => (node.getAttribute("aria-label") ?? "") === "收起助手"),
    groupsOpen: [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
      .some((node) => (node.getAttribute("aria-label") ?? "") === "收起对话"),
  }));
  const clickLabel = async (label) => page.evaluate((name) => {
    const button = [...document.querySelectorAll("button")]
      .find((node) => (node.getAttribute("aria-label") ?? "") === name || (node.textContent ?? "").trim() === name);
    if (button === undefined) return false;
    button.click();
    return true;
  }, label);

  // 基线：两列都开、历史没开
  const base = await snapshot();
  check("T-A25 前置：基线是两列都展开、无历史、无 peer",
    base.peer === 0 && base.history === 0 && base.navOpen && base.groupsOpen,
    JSON.stringify(base));

  // 开完整历史（1280 下它会把左列收起来腾位置）
  const openedHistory = await clickLabel("完整历史");
  await page.waitForTimeout(800);
  const withHistory = await snapshot();
  check("T-A25 前置：完整历史已打开（这一步会顺手收起左列，正是本用例的现场）",
    openedHistory && withHistory.history >= 1,
    JSON.stringify(withHistory));

  // 点「查看对话过程」
  const clicked = await openPeerPanel(page);
  await page.waitForTimeout(900);
  const after = await snapshot();
  const toastText = await page.evaluate(() => [...document.querySelectorAll('[role="status"], [data-testid="toast"]')]
    .map((node) => (node.textContent ?? "").trim()).filter((text) => text !== "").join(" | "));

  /*
   * 三条断言分别对应 reviewer 指定的复审口径：
   *   ① 历史被关（右面板互斥）；② peer 真的开出来（不许"点了没反应"）；
   *   ③ 左列**仍收着**（trial 读到的是"关历史后"的状态，不是被还原的旧状态）。
   * 三个必须同时成立 —— 少任何一个都是用户可见的坏结果。
   */
  check("T-A25【P1-2】① 历史开着点 peer：完整历史被关掉（右面板互斥）",
    clicked && after.history === 0, JSON.stringify({ clicked, history: after.history }));
  check("T-A25【P1-2】② 对端面板真的开出来了（不是「点了没反应」）",
    after.peer === 1, JSON.stringify({ peer: after.peer, toast: toastText }));
  check("T-A25【P1-2】③ 左列仍收着（trial 读的是关历史后的状态）",
    after.navOpen === false, JSON.stringify({ navOpen: after.navOpen, groupsOpen: after.groupsOpen }));
  check("T-A25 没有「放不下」的 toast（成功路径不该给用户看失败提示）",
    !/放不下/.test(toastText), toastText);

  /*
   * ④【P1-N2】关掉 peer 之后，左列要**回到基线**。
   *
   * 为什么必须有这半条（reviewer 0005 · P1b.1 r2）：前三项都只看"打开那一刻"，
   * 于是"开了就回不去"完全可以穿过它们。上一版就出过这个回归：
   * 关历史时把 `restoreFolds`（历史腾位置收列的唯一凭据）清掉了，
   * 紧接着 trial 看到两列"已经收着"→ 判放得下 → 不写 peerRestoreFolds
   * → 关掉 peer 时两列**永远收着**（实测 1280 基线 1/1 → 关 peer 后 0/0；`e4441bf` 对照是 1/1）。
   *
   * 活性：把 `peerRestoreFolds.current = restoreFolds.current`（移交）换回 `restoreFolds.current = undefined`
   * 并把下面那句改回无条件清 → 本条变红。
   */
  const closed = await page.evaluate(() => {
    const button = [...document.querySelectorAll("button")]
      .find((node) => (node.textContent ?? "").trim() === "关闭" || (node.getAttribute("aria-label") ?? "") === "关闭对话过程");
    if (button === undefined) return false;
    button.click();
    return true;
  });
  await page.waitForTimeout(800);
  const afterClose = await snapshot();
  check("T-A25【P1-N2】④ 关掉 peer 之后：左列回到基线（两列都展开、面板收起）",
    closed && afterClose.peer === 0 && afterClose.navOpen === base.navOpen && afterClose.groupsOpen === base.groupsOpen,
    JSON.stringify({ closed, 基线: { nav: base.navOpen, groups: base.groupsOpen },
      关面板后: { peer: afterClose.peer, nav: afterClose.navOpen, groups: afterClose.groupsOpen } }));
  check("T-A25 无页面异常", errors.length === 0, errors[0] ?? "");
  await app.close();
}

/*
 * ---------------------------------------------------------------------------
 * T-A25b【P1-N2 的另一档】1400：历史真的占宽时也一样（关掉 peer 后回到基线）
 * ---------------------------------------------------------------------------
 * 1280 下完整历史本来就开不出来（`history=0`，宽度不够），所以 T-A25 的"历史收了两列"
 * 其实是历史**自己**判定放不下而收的，不是因为它占了宽。
 * 1400 这一档历史真的能并排（`history=404`），是同一个机制更真实的现场 —— 两条一起守。
 */
{
  const app = await openApp({
    history: mainHistoryWithAsk(), running: true, peerMessages: peerHistory(), peerRunning: true,
    viewport: { width: 1400, height: 900 },
  });
  const { page, errors } = app;
  await page.waitForTimeout(1200);

  const snapshot = async () => await page.evaluate(() => ({
    peer: document.querySelectorAll('[data-testid="peer-panel"]').length,
    history: document.querySelectorAll('aside[aria-label="完整历史"]').length,
    navOpen: [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
      .some((node) => (node.getAttribute("aria-label") ?? "") === "收起助手"),
    groupsOpen: [...document.querySelectorAll('nav[aria-label="左侧图标轨"] button')]
      .some((node) => (node.getAttribute("aria-label") ?? "") === "收起对话"),
  }));
  const clickLabel = async (label) => page.evaluate((name) => {
    const button = [...document.querySelectorAll("button")]
      .find((node) => (node.getAttribute("aria-label") ?? "") === name || (node.textContent ?? "").trim() === name);
    if (button === undefined) return false;
    button.click();
    return true;
  }, label);

  const base = await snapshot();
  const openedHistory = await clickLabel("完整历史");
  await page.waitForTimeout(800);
  const withHistory = await snapshot();
  // 前置：1400 下历史真的并排出来了（否则这条与 T-A25 重复，没有额外价值）
  check("T-A25b 前置：1400 下完整历史真的并排打开（history>0）",
    openedHistory && withHistory.history >= 1, JSON.stringify(withHistory));

  const clicked = await openPeerPanel(page);
  await page.waitForTimeout(900);
  const after = await snapshot();
  check("T-A25b 1400：历史开着点 peer → 历史关、peer 开、左列收着",
    clicked && after.history === 0 && after.peer === 1 && !after.navOpen && !after.groupsOpen,
    JSON.stringify(after));

  const closed = await page.evaluate(() => {
    const button = [...document.querySelectorAll("button")]
      .find((node) => (node.textContent ?? "").trim() === "关闭");
    if (button === undefined) return false;
    button.click();
    return true;
  });
  await page.waitForTimeout(800);
  const afterClose = await snapshot();
  check("T-A25b【P1-N2】1400：关掉 peer 后左列回到基线",
    closed && afterClose.peer === 0 && afterClose.navOpen === base.navOpen && afterClose.groupsOpen === base.groupsOpen,
    JSON.stringify({ 基线: { nav: base.navOpen, groups: base.groupsOpen },
      关面板后: { peer: afterClose.peer, nav: afterClose.navOpen, groups: afterClose.groupsOpen } }));
  check("T-A25b 无页面异常", errors.length === 0, errors[0] ?? "");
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
