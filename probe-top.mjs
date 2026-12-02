/**
 * 验证：修完之后"滚到顶还能不能取到更早"（2026-12-02）。
 *
 * 上一步的修复让"会话中间往上滚"不再发请求（13→0），
 * 但**必须确认没把正常功能修坏**：滚到真正顶部时，仍然应该加载更早的一页。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43136";
const AGENT = process.env.AGENT ?? "lifeosagent";
const SID = process.env.SID ?? "01a22ab7-b108-760b-9109-0510914a346c";

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();

const reqs = [];
const escLogs = [];
page.on('console', (m) => { const t = m.text(); if (t.startsWith('[esc]')) escLogs.push(t); });
page.on("request", (r) => {
  const u = r.url();
  if (u.includes("/sessions/" + SID) && u.includes("before=")) reqs.push(Date.now());
});

await page.goto(`${APP}/?agent=${AGENT}&project=lifeos&session=${SID}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-message-id]", { timeout: 60_000 });
await page.waitForTimeout(3000);

/* 直接跳到顶部（模拟用户一路滚到头） */
await page.evaluate(() => { const m = document.querySelector("main"); m.scrollTop = 0; });
await page.waitForTimeout(500);
reqs.length = 0;

const box = await page.locator("main").boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + 200);
/* 在顶部继续往上滚 6 次 —— 这是"想看更早"的真实手势 */
for (let i = 0; i < 40; i += 1) {
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(150);
}
await page.waitForTimeout(3000);

const n = await page.evaluate(() => document.querySelectorAll("[data-message-id]").length);
console.log(`在顶部往上滚 6 次 → 分页请求 ${reqs.length} 次｜当前挂载 ${n} 条`);

/* 再确认"到顶后能继续加载"：滚到底部再回顶部，应仍能取 */
await page.evaluate(() => { const m = document.querySelector("main"); m.scrollTop = 0; });
await page.waitForTimeout(800);
reqs.length = 0;
for (let i = 0; i < 40; i += 1) { await page.mouse.wheel(0, -120); await page.waitForTimeout(150); }
await page.waitForTimeout(2500);
const n2 = await page.evaluate(() => document.querySelectorAll("[data-message-id]").length);
console.log(`再次回到顶部往上滚 → 请求 ${reqs.length} 次｜挂载 ${n2} 条`);
console.log(reqs.length > 0 ? "✔ 顶部仍能加载更早（功能没被修坏）" : "✖ 顶部也不加载了 —— 修过头了");

console.log('\n[esc] 日志（前 8 条）：');
for (const l of escLogs.slice(0, 8)) console.log('  ' + l.replace(/\s+/g, ' ').slice(0, 120));
await browser.close();
