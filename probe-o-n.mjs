/**
 * 验证：滚动时的重渲染代价 = 渲染期那些 O(n) 计算（2026-12-02）。
 *
 * 现场：`App.tsx:5337` 起是一整个 IIFE，里面每次渲染都跑
 *   `groupIntoSpans(messages)` / `turnStartOf` / `spanByIndex` / 批注分组…
 * **没有 useMemo**。而滚动时有多个 setState（`setAtBottom`、竖条 `setScrollTop`、`measure`）。
 *
 * 验法：在一帧里数这些函数被调几次 —— 用 patch 在页面里数 `groupIntoSpans` 的调用
 * 做不到（是模块内闭包），所以改用**间接指标**：
 *   · 滚动时如果 App 在重渲染，那么"渲染期创建的对象数"会随帧数涨；
 *   · 用 CPU profile 看 `groupIntoSpans` / `turnStartOf` 的 self time 占比。
 *
 * 后者更直接：profile 会给出函数名（不过生产包是压缩的，函数名变成短名）。
 * 所以这里用**开发构建之外的替代**：数 `[data-message-id]` 的 parent 上 childList 变动，
 * 以及用 profile 看"哪个文件行号段"最热。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43120";
const AGENT = process.env.AGENT ?? "coder";
const SID = process.env.SID ?? "01a21597-a452-7474-b1eb-37628302f7d7";

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);

await page.goto(`${APP}/?agent=${AGENT}&project=lifeos&session=${SID}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-message-id]", { timeout: 60_000 });
await page.waitForTimeout(3000);

await cdp.send("Profiler.enable");
await cdp.send("Profiler.setSamplingInterval", { interval: 100 });
await cdp.send("Profiler.start");

const box = await page.locator("main").boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(300);
for (let i = 0; i < 60; i += 1) await page.mouse.wheel(0, -40);
await page.waitForTimeout(2000);

const { profile } = await cdp.send("Profiler.stop");

/* 按 (url:line) 聚合 self time —— 压缩后没有函数名，但有行号 */
const byLine = new Map();
const nodes = new Map();
for (const n of profile.nodes) {
  const f = n.callFrame;
  const url = (f.url ?? "").replace(/^https?:\/\/[^/]+/, "");
  nodes.set(n.id, { url, line: f.lineNumber, fn: f.functionName, self: 0 });
}
for (let i = 0; i < profile.samples.length; i += 1) {
  const e = nodes.get(profile.samples[i]);
  if (e === undefined) continue;
  const key = e.url === "" ? "(native)" : `${e.url}:${e.line + 1}`;
  byLine.set(key, (byLine.get(key) ?? 0) + (profile.timeDeltas[i] ?? 0));
}
console.log("滚动期间 self time 最高的代码位置（前 15）：");
for (const [k, us] of [...byLine.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
  console.log(`  ${(us / 1000).toFixed(1).padStart(7)} ms  ${k}`);
}

/* 顺便数渲染次数：给 messages 容器装 MutationObserver，统计 childList 的"父节点" */
await browser.close();
