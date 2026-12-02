/**
 * 抓诊断日志（2026-12-02）。
 *
 * 页面里已经有 `[win] grow` / `[win] restoreAnchor` 的 console.warn，
 * 这里打开页面、往上滚到底，把日志收集起来 —— 直接看出「窗口一次涨多少行」。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43136";
const AGENT = process.env.AGENT ?? "lifeosagent";
const SID = process.env.SID ?? "01a22ab7-b108-760b-9109-0510914a346c";

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();

const logs = [];
page.on("console", (m) => {
  const t = m.text();
  if (t.startsWith("[win]")) logs.push(t);
});

await page.goto(`${APP}/?agent=${AGENT}&project=lifeos&session=${SID}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-message-id]", { timeout: 60_000 });
await page.waitForTimeout(3000);
logs.length = 0;

const box = await page.locator("main").boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(300);
for (let i = 0; i < 120; i += 1) await page.mouse.wheel(0, -160);
await page.waitForTimeout(2500);

console.log(`抓到 ${logs.length} 条 [win] 日志\n`);
for (const l of logs.slice(0, 20)) console.log("  " + l.replace(/\s+/g, " ").slice(0, 200));

await browser.close();
