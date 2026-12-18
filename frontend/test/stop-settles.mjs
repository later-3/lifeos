#!/usr/bin/env node
/**
 * 「点停止后界面仍在生成」的真机复现与验收（Task 0047）。
 *
 * ## 为什么要在真页面上测
 *
 * 根因链有两半：**服务端的 abort 回执**与**前端把一个已结束的回合重新判成在跑**。
 * 纯函数单测（`test/running-verdict.test.mjs`）只锁判据本身；而用户看到的是
 * 「状态条 3/4 · 模型处理 + 秒表」「输入框停在停止钮」「过程组写执行中」——
 * 这三处**只有渲染出来才算数**（testing.md 2.15：界面契约必须断言到真实选择器）。
 *
 * ## 打的桩是"服务端事实"，不是"用户意图"
 *
 * 现场是：这一轮已经结束（服务端 `meta.running: false`、`done` 事件已发），
 * 但**消息缓存里还留着早些时候的 `running: true`**，且 `finishFocused` 之后会再调
 * 一次 `loadMessages`。所以夹具必须同时提供：
 *   - `/sessions/:sid` 返回 `meta.running: false`（真相）；
 *   - 页面的缓存里有一份 `running: true`（过期快照）——
 *     这一份通过"先在跑着的时候打开一次页面"制造，而不是手塞 localStorage（缓存是内存 Map）。
 *
 * 于是复现步骤就是用户的那套动作：**在跑 → 点停止 → 看界面**。
 *
 * 用法：APP_URL=http://127.0.0.1:5181 node frontend/test/stop-settles.mjs
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_URL = process.env.APP_URL ?? "http://127.0.0.1:5181";

const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "../node_modules/playwright-core/index.js"),
  join(HERE, "../../node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);
let pw;
for (const candidate of CANDIDATES) {
  if (!existsSync(candidate)) continue;
  pw = (await import(candidate)).default ?? (await import(candidate));
  break;
}
if (pw === undefined) throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const AGENT = { id: "lifeosagent", name: "Life Agent", description: "", defaultProjectId: "workspace", schemaVersion: 1, defaultSessionId: "sess-1" };
const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
const row = (state = "running") => ({
  sessionId: "sess-1", title: { raw: "停止收尾", display: "停止收尾" }, project: PROJECT, task: null, peer: null,
  counts: { user: 1, assistant: 1, toolResult: 1, system: 0, total: 3 },
  time: { createdAt: "2026-12-02T10:00:00.000Z", lastActivityAt: "2026-12-02T10:00:00.000Z", fileModifiedAt: "2026-12-02T10:00:00.000Z" },
  activity: { state }, isDefault: false,
});

/**
 * 现场形状：一轮"思考 + 工具"。
 *
 * `running` 参数必须跟住**真实后端投影**（testing.md 2.26）：
 * `src/agent-host.ts:2427` 只在 `isRunning()` 时为没结果的工具块标 `running: true`；
 * `:2448` 只在本会话在跑、且最后一条是 assistant 时标 `streaming: true`。
 * 回合结束后**两者都不发** —— 夹具若一直挂着它们，就会把"服务端事实已变"测成"没变"。
 */
const messagesOf = (running) => ([
  { id: "u-1", role: "user", text: "跑一下", blocks: [{ type: "text", text: "跑一下" }], at: Date.parse("2026-12-02T10:00:00.000Z") },
  {
    id: "a-1", role: "assistant", text: "", at: Date.parse("2026-12-02T10:00:01.000Z"),
    ...(running ? { streaming: true } : {}),
    blocks: [
      { type: "thinking", text: "先看看", live: false },
      { type: "toolCall", id: "t-1", name: "bash", arguments: { command: "sleep 30" }, ...(running ? { running: true } : {}) },
    ],
    // 被打断的那一轮：尾部以 aborted 结束（failure 也在，真实后端会给）
    ...(running ? {} : { stopReason: "aborted" }),
  },
]);

const browser = await pw.chromium.launch({ headless: true });

/**
 * 打开页面。`state` 由测试在运行中改变，模拟"服务端事实变了"：
 *  - `running`: 这一轮在跑（打开时先把缓存写成 running）；
 *  - `done`: 这一轮已经结束（再打开/重取时真相是 running:false）。
 */
async function open() {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
  const page = await ctx.newPage();
  const errors = [];
  const requests = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
  page.on("request", (r) => { if (r.url().includes("/abort")) requests.push(r.url()); });

  /** 服务端此刻的真相：默认在跑；点停止后由测试改成 false。 */
  let serverRunning = true;
  /** 这一轮是否已经结束（决定行状态与 done 事件）。 */
  let finished = false;

  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

  await page.route(/\/api\/(?:agents|entities).*$/, async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/agents") return json(route, { items: [AGENT] });
    if (p === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(p)) return json(route, { items: [PROJECT] });
    if (/^\/api\/agents\/[^/]+\/groups$/.test(p)) return json(route, { items: [{ project: PROJECT, sessions: [row(finished ? "idle" : "running")] }] });
    if (/^\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/.test(p)) return json(route, { items: [row(finished ? "idle" : "running")] });
    if (/^\/api\/agents\/[^/]+\/config$/.test(p)) return json(route, { model: null, thinkingLevel: "medium" });
    if (/turns\/last$/.test(p)) return json(route, { turn: finished ? { state: "done" } : { state: "running" } });
    if (/\/annotations$/.test(p)) return json(route, { annotations: [] });
    if (/\/rail$/.test(p)) return json(route, { items: [] });
    if (/\/queue$/.test(p)) return json(route, { items: [] });
    // 打断：回执按服务端真相给（这正是 Task 0047 改的那一处）
    if (/\/abort$/.test(p)) {
      const wasRunning = serverRunning && !finished;
      serverRunning = false;
      finished = true;
      return json(route, { aborted: wasRunning });
    }
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(p)) {
      const live = serverRunning && !finished;
      return json(route, {
        sessionId: "sess-1", messages: messagesOf(live), total: 2, tailStart: 0, hasOlder: false,
        meta: { model: { provider: "p", id: "m" }, thinkingLevel: "medium", running: live },
      });
    }
    return json(route, {});
  });
  await page.route("**/api/profile", (r) => json(r, { name: "me" }));
  await page.route("**/api/runtime", (r) => json(r, { running: [] }));
  await page.route("**/api/events/focus", (r) => json(r, {}));
  await page.route("**/api/ui-prefs", (r) => json(r, {}));
  await page.route("**/api/media/catalog**", (r) => json(r, { items: [] }));

  await page.addInitScript(EVENT_CHANNEL_STUB);
  await page.goto(`${APP_URL}/?agent=${AGENT.id}&project=workspace&session=sess-1`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="message"][data-role="assistant"]', { timeout: 30000 });
  await page.waitForFunction(() => typeof window.__ssePush === "function", null, { timeout: 20000 });
  await page.waitForTimeout(600);

  let seq = 0;
  const push = (name, data) => page.evaluate(([n, d]) => window.__ssePush?.(n, JSON.stringify(d)), [name, { seq: ++seq, agentId: AGENT.id, sessionId: "sess-1", projectId: "workspace", ...data }]);

  // 连接即快照：快照与 `meta.running` 必须一致（否则对账会把 busy 收掉，测的就不是本任务的行为）
  await push("snapshot", { running: [{ sessionId: "sess-1", agentId: AGENT.id, projectId: "workspace", turnId: "turn-1", startedAt: new Date().toISOString() }], unread: [] });
  await push("turn", { type: "turn", turnId: "turn-1", state: "running" });
  await push("delta", { type: "delta", index: 0, text: "正在跑", segment: "seg-1" });
  await page.waitForTimeout(500);

  return {
    page, errors, requests,
    /** 用户点停止之后服务端会发的终态事件（`runTurn` 的 finally 里 publish done）。 */
    finish: async () => {
      serverRunning = false;
      finished = true;
      await push("turn", { type: "turn", turnId: "turn-1", state: "done" });
      await push("done", { type: "done", turnId: "turn-1", aborted: true });
      await page.waitForTimeout(800);
    },
    close: async () => { await ctx.close(); },
  };
}

/** 读界面上的三处"还在跑"的信号（它们同源不同处，必须一起看）。 */
const snapshotOfUi = (page) => page.evaluate(() => {
  const turn = document.querySelector('[data-testid="session-turn"]');
  const stop = document.querySelector('button[aria-label="停止（Esc）"]');
  const send = document.querySelector('button[aria-label="发送"]');
  const groups = [...document.querySelectorAll('[data-testid="activity-group"]')];
  const groupLive = groups.map((g) => (g.textContent ?? "").includes("执行中")).filter(Boolean).length;
  return {
    hasTurn: turn !== null,
    turnText: (turn?.textContent ?? "").trim(),
    hasStop: stop !== null,
    hasSend: send !== null,
    groupLive,
    // 带秒表的状态条文案（"3/4 · 模型处理 … 91s"）——它只在进行中出现
    stepText: [...document.querySelectorAll('[data-testid="session-bar"]')].map((n) => (n.textContent ?? "").trim()).join(" | "),
  };
});

// ── 场景 1：点停止 → 界面必须立刻回到"不在跑"（用户报的那一屏）────────────
{
  const app = await open();
  // 先证明"测到东西了"（testing.md 2.26）：修复前这里必须是"在跑"的样子
  const before = await snapshotOfUi(app.page);
  check("S0 前置：停止前界面确实处于生成态（状态条有当前回合、按钮是停止钮）",
    before.hasTurn === true && before.hasStop === true,
    JSON.stringify({ hasTurn: before.hasTurn, hasStop: before.hasStop, step: before.stepText }));

  // 用户动作：点停止（走真实按钮，不调内部函数）
  await app.page.click('button[aria-label="停止（Esc）"]');
  await app.page.waitForTimeout(600);
  await app.finish();   // 服务端随后发 done（runTurn 的 finally）
  const after = await snapshotOfUi(app.page);

  check("S1 停完之后不再显示「当前回合」（3/4 · 模型处理 + 秒表）", after.hasTurn === false,
    `hasTurn=${after.hasTurn} step=${JSON.stringify(after.stepText)}`);
  check("S2 按钮回到发送钮（不是停止钮）", after.hasSend === true && after.hasStop === false,
    `换 send=${after.hasSend} stop=${after.hasStop}`);
  check("S3 过程组不再写「执行中」", after.groupLive === 0, `${after.groupLive} 个组写着执行中`);
  check("S4 无页面异常", app.errors.length === 0, app.errors[0] ?? "");
  await app.close();
}

// ── 场景 2：重复点停止要说真话，且不再发第二次请求 ────────────────────────
{
  const app = await open();
  await app.page.click('button[aria-label="停止（Esc）"]');
  await app.page.waitForTimeout(600);
  await app.finish();

  const beforeSecond = app.requests.length;
  /*
   * 第二次点停止：界面上已经没有停止钮了（S2 已证明），所以这里直接按 Esc ——
   * 那正是用户的真实路径（"我就一直点停止"）。Esc 只在本地忙时才生效。
   */
  await app.page.keyboard.press("Escape");
  await app.page.waitForTimeout(400);
  const extra = app.requests.length - beforeSecond;
  check("S5 收尾之后再按 Esc：不再发 abort 请求（本地就不忙，没有可打断的东西）", extra === 0,
    `第二次之后新增 ${extra} 条 abort 请求`);
  check("S6 收尾依然干净（没有因为重复动作又变回生成态）",
    (await snapshotOfUi(app.page)).hasTurn === false);
  await app.close();
}

// ── 场景 3：真的在跑时 abort 必须回 aborted:true（回执不是恒定值）──────────
{
  const app = await open();
  await app.page.click('button[aria-label="停止（Esc）"]');
  await app.page.waitForTimeout(600);
  const toastText = await app.page.evaluate(() => [...document.querySelectorAll('[aria-live="polite"] *')].map((n) => (n.textContent ?? "").trim()).filter((t) => t !== "").join(" / "));
  check("S7 真打断的回执说的是「已停止这一轮」", /已停止/.test(toastText), toastText);
  await app.finish();
  await app.close();
}

await browser.close();

const failed = results.filter((r) => r.ok !== true);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log("失败：\n" + failed.map((r) => `  - ${r.name}${r.detail === "" ? "" : ` → ${r.detail}`}`).join("\n"));
  process.exitCode = 1;
}
