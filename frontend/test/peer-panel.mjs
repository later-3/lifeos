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
const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
const row = () => ({
  sessionId: "sess-1", title: { raw: "peer 入口", display: "peer 入口" }, project: PROJECT, task: null, peer: null,
  counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
  time: { createdAt: "2026-11-23T00:00:00.000Z", lastActivityAt: "2026-11-23T00:00:00.000Z", fileModifiedAt: "2026-11-23T00:00:00.000Z" },
  activity: { state: "idle" }, isDefault: false,
});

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
