#!/usr/bin/env node
/**
 * 「按键只重渲染输入框」的**帧级**契约（Task 0043 · P4）。
 *
 * ## 要证明什么
 *
 * 改之前 `input` 是 `App` 的 state，所以每敲一个字符，整棵 App（含消息列表）重渲染。
 * 实测（真实长会话，翻过历史后）：**15.80 ms/键 = 95% 帧预算**。
 * 现在 input/palette 在 `views/Composer.tsx` 里自管。
 *
 * ## 判据（为什么不用 DOM 变动次数）
 *
 * 消息区 DOM 变动 = 0 **两组都是 0** —— React diff 后不写 DOM，所以它区分不了两种实现
 * （这条是 Task 0043 · P1 实测到的，写在这里免得下一个人重踩）。
 *
 * 真正能区分的是**同步工作量随消息区规模的增长**：
 * - 旧实现：0 条 → 120 条，成本 3.3×（0.60 → 2.00 ms）；
 * - 新实现：应当**基本不变**（与消息区无关）。
 *
 * 所以本契约用"同一按键序列，在 10 轮与 80 轮两个夹具上的耗时比值"作断言：
 * **比值 ≤ 1.6**（旧的 3.3 必然红）。阈值 1.6 的来由：新实现实测比值 1.0–1.2（噪声），
 * 留 0.4 余量；旧实现的 3.3 远超它 —— 两端分得很开，不是"调参调出来的绿"。
 *
 * ## 必须同时断言"测到了东西"（testing 2.15 / 2.26）
 *
 * 如果受控输入没生效（文字没进 state），按键不会触发任何重渲染 → 耗时天然为 0，
 * 那**不是"很快"，是"没测"**。所以先断言：输入 6 个字符后 textarea 的值真的变了、
 * 发送钮从 disabled 变 enabled。这两条不过就直接判"没测"（exit 2）。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const APP = process.env.APP_URL ?? "http://localhost:5173";   // 与同目录其他契约一致（dev server 默认口）
const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(process.cwd(), "frontend/node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);
let pw;
for (const c of CANDIDATES) {
  if (!existsSync(c)) continue;
  const m = await import(c);
  pw = m.default ?? m;
  break;
}
if (pw === undefined) throw new Error("找不到 playwright-core");

/**
 * 两条判据同时成立才算过（单一判据在小夹具上分不开）：
 * - **比值** ≤ 1.6：新实现实测 1.0，旧实现（输入态在 App 根）实测 1.6–3.3；
 * - **增量** ≤ 0.4 ms：旧实现随规模线性涨（0.017 ms/条），新实现恒 0。
 */
const MAX_RATIO = 1.6;
const MAX_DELTA_MS = 0.4;

const AGENT = { schemaVersion: 1, id: "a1", name: "A1", description: "", defaultProjectId: "p1", defaultSessionId: "s1" };
const PROJECT = { id: "p1", name: "P1", isDefault: true };

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });

/** 以 `turns` 轮的会话测"敲 20 个字符"的同步 p50，并顺带证明输入真的生效。 */
async function keyCost(turns) {
  /*
   * 夹具要**重行**才测得出差异：真实会话的一行里有思考块、工具调用、工具结果、正文
   * （Task 0043 · P1 实测：同 60 行，干净夹具 2.3ms、真实会话 14.8ms —— 差 6 倍在"每行多重"）。
   * 所以这里每轮造：user + assistant(thinking + toolCall + text) + toolResult。
   */
  const messages = [];
  for (let i = 0; i < turns; i += 1) {
    const at = 1_700_000_000_000 + i * 5000;
    messages.push({ id: `u${i}`, role: "user", text: `第 ${i} 问：请看一下这段代码，并告诉我哪里可以更快。`, blocks: [{ type: "text", text: `第 ${i} 问：请看一下这段代码，并告诉我哪里可以更快。` }], at });
    /*
     * 每轮**十个工具块 + 十段思考 + 正文**：真实会话里"一行"确实可能这么重
     * （Task 0042 实测 `01a21597` 单轮 309 个工具块）。
     * 夹具必须够重，否则两种实现的差异会淹没在测量噪声里。
     */
    const blocks = [];
    for (let k = 0; k < 10; k += 1) {
      blocks.push({ type: "thinking", text: `第 ${i} 轮第 ${k} 段思考：先确认这段代码在哪个文件，再看它的调用点。` });
      blocks.push({
        type: "toolCall", id: `c${i}-${k}`, name: "read",
        arguments: { path: `src/file-${i}-${k}.ts` },
        result: `第 ${i}-${k} 个文件的正文。\n${"内容行。\n".repeat(12)}`,
      });
    }
    blocks.push({ type: "text", text: `第 ${i} 答：我读完了，结论如下（第 ${i} 轮）。` });
    messages.push({
      id: `a${i}`, role: "assistant", text: `第 ${i} 答：我读完了，结论如下（第 ${i} 轮）。`, at: at + 1000, stopReason: "end", blocks,
    });
  }
  const row = {
    sessionId: "s1", title: { raw: "S", display: "S" }, project: PROJECT, task: null, peer: null,
    counts: { user: turns, assistant: turns, toolResult: 0, system: 0, total: messages.length },
    time: { createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", fileModifiedAt: "2026-01-01T00:00:00.000Z" },
    activity: { state: "idle" }, isDefault: false,
  };
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  /*
   * 用**谓词**而不是正则 `/\/api\/.* /`：开发服务器（vite）下模块路径里也有 `/api/`
   *（`/src/api/agent.ts`），正则会把它们一起吞成 JSON → 页面整块加载失败（实测 MIME 报错）。
   * 谓词只看 pathname 是否以 `/api/` 开头，dev 与打包两种形态都对。
   */
  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/agents") return json(route, { items: [AGENT] });
    if (path === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
    if (/\/groups$/.test(path)) return json(route, { items: [{ project: PROJECT, sessions: [row] }] });
    if (/\/sessions$/.test(path)) return json(route, { items: [row] });
    if (/\/config$/.test(path)) return json(route, { model: null });
    if (/turns\/last$/.test(path)) return json(route, { turn: null });
    if (/\/annotations$/.test(path)) return json(route, { annotations: [] });
    if (/\/rail$/.test(path)) return json(route, { items: [] });
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(path)) {
      return json(route, { messages, meta: { running: false }, total: messages.length, tailStart: 0, hasOlder: false });
    }
    return json(route, {});
  });
  for (const u of ["**/api/profile", "**/api/runtime", "**/api/events/focus", "**/api/ui-prefs", "**/api/media/catalog**"]) {
    await page.route(u, (r) => json(r, {}));
  }
  await page.goto(`${APP}/?agent=a1&project=p1&session=s1`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('textarea[aria-label="输入消息"]', { timeout: 20_000 });
  await page.waitForTimeout(1800);

  const mounted = await page.evaluate(() => document.querySelectorAll("[data-message-id]").length);
  await page.click('textarea[aria-label="输入消息"]');

  const r = await page.evaluate(async () => {
    const node = document.querySelector('textarea[aria-label="输入消息"]');
    const sendBtn = () => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? "") === "发送");
    const beforeDisabled = sendBtn()?.disabled;
    const sync = [];
    for (const ch of "abcdefghijklmnopqrst") {
      const t0 = performance.now();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
      setter.call(node, node.value + ch);
      node.dispatchEvent(new Event("input", { bubbles: true }));
      sync.push(performance.now() - t0);
      await new Promise((res) => requestAnimationFrame(res));
    }
    const typed = node.value;
    const afterDisabled = sendBtn()?.disabled;
    sync.sort((a, b) => a - b);
    return { p50: sync[10], p90: sync[18], typed, beforeDisabled, afterDisabled };
  });
  await ctx.close();
  return { turns, mounted, errors, ...r };
}

try {
  /*
   * ── 前置：证明输入真的进了 React（否则耗时 0 是"没测"而不是"很快"）──
   * 这两个断言就是 testing 2.15 说的"先打印命中数"的等价物。
   */
  const small = await keyCost(10);
  check("输入真的生效：敲完 20 个字符，textarea 的值是它们",
    small.typed === "abcdefghijklmnopqrst", `实际 "${small.typed}"`);
  check("输入真的生效：发送钮从禁用变为可用（说明 state 更新了）",
    small.beforeDisabled === true && small.afterDisabled === false,
    `disabled ${small.beforeDisabled} → ${small.afterDisabled}`);
  check("夹具真的挂上了消息", small.mounted >= 20, `${small.mounted} 条`);

  const big = await keyCost(80);
  /*
   * 大夹具的挂载量受**窗口**约束（Task 0042：行级窗口，稳态上限 60 行），所以不能按轮数断言，
   * 也不能要求固定倍数 —— 旧实现的窗口按消息条数（50），新实现按行（60 行 ≈ 120 条）。
   * 判据只要求"确实更多"，它要证明的是"规模差异存在"，不是具体条数。
   */
  check("大夹具的消息区确实比小夹具大（规模差异成立）",
    big.mounted > small.mounted * 1.5, `${small.mounted} 条 → ${big.mounted} 条`);

  /*
   * ── 核心断言：按键成本与消息区规模无关 ──
   * 旧实现：10 轮 0.6ms → 80 轮 2.0ms（3.3×）。新实现应当基本持平。
   */
  const ratio = small.p50 > 0 ? big.p50 / small.p50 : Number.POSITIVE_INFINITY;
  const delta = big.p50 - small.p50;
  check(`按键成本与消息区规模无关（${small.mounted} 条 ${small.p50.toFixed(2)}ms → ${big.mounted} 条 ${big.p50.toFixed(2)}ms）`,
    ratio <= MAX_RATIO && delta <= MAX_DELTA_MS,
    `比值 ${ratio.toFixed(2)}（≤${MAX_RATIO}）、增量 ${delta.toFixed(2)}ms（≤${MAX_DELTA_MS}）`);

  /* 绝对水平：改动前 15.8ms（真实长会话），这里的小夹具也要落在"远低于一帧"的区间 */
  check("大夹具下每键同步工作远低于一帧（< 4ms）", big.p50 < 4, `${big.p50.toFixed(2)}ms / 16.7ms`);

  check("无 pageerror", small.errors.length === 0 && big.errors.length === 0,
    small.errors[0] ?? big.errors[0] ?? "");
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length === 0 ? "输入框隔离契约通过" : `输入框隔离契约失败 ${failed.length} 项`}`);
if (failed.length > 0) process.exit(1);
