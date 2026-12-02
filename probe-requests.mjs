/**
 * 验证：往上滚时每滚一次是不是就发一次分页请求（2026-12-02）。
 *
 * 怀疑点：`history-pager.ts:80`
 *   if (input.scrollTop !== undefined) return input.scrollTop <= EARLIER_TRIGGER_PX || input.gesture === true;
 * 第二个条件是**手势**，与滚动位置无关 —— 只要往上滚就判定"想要更早"。
 * 于是每次上滚都可能触发一页请求，每页插入 2–3 万 px → 高频重排 → "抽搐"。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43136";
const AGENT = process.env.AGENT ?? "lifeosagent";
const SID = process.env.SID ?? "01a22ab7-b108-760b-9109-0510914a346c";

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();

const reqs = [];
page.on("request", (r) => {
  const u = r.url();
  if (u.includes("/sessions/" + SID) && u.includes("before=")) {
    reqs.push({ at: Date.now(), url: u.replace(APP, "") });
  }
});

await page.goto(`${APP}/?agent=${AGENT}&project=lifeos&session=${SID}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-message-id]", { timeout: 60_000 });
await page.waitForTimeout(3000);
reqs.length = 0;

const box = await page.locator("main").boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(300);

/* 慢慢往上滚 30 次，每次间隔 100ms —— 模拟人的真实上滚 */
for (let i = 0; i < 30; i += 1) {
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(100);
}
await page.waitForTimeout(3000);

console.log(`往上滚 30 次 → 分页请求 ${reqs.length} 次`);
for (const r of reqs.slice(0, 12)) {
  console.log(`  ${r.url.slice(0, 110)}`);
}

/* 再看：滚了多远 */
const pos = await page.evaluate(() => {
  const m = document.querySelector("main");
  return { top: Math.round(m.scrollTop), h: Math.round(m.scrollHeight) };
});
console.log(`\n最终 scrollTop=${pos.top} 内容高=${pos.h}`);

await browser.close();
