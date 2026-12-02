/**
 * 锚点恢复的算术核对（2026-12-02）。
 *
 * 已确认：往上滚时程序往正向写了 13 次 scrollTop（每次 +481~+1439px）。
 * 方向本身**是对的**（顶部插入内容 → scrollTop 要增加才能保持视觉位置），
 * 但**量**如果与实际插入高度不符，用户就会看到内容跳。
 *
 * 这里记录每次写入前后：
 *  - `scrollHeight` 的变化（实际插入了多少内容）
 *  - 写入的 delta
 * 两者若不相等，就是"跳"的来源。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43136";
const AGENT = process.env.AGENT ?? "lifeosagent";
const SID = process.env.SID ?? "01a22ab7-b108-760b-9109-0510914a346c";

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();

await page.goto(`${APP}/?agent=${AGENT}&project=lifeos&session=${SID}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-message-id]", { timeout: 60_000 });
await page.waitForTimeout(3000);

await page.evaluate(() => {
  const proto = Element.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "scrollTop");
  const writes = [];
  const t0 = performance.now();
  Object.defineProperty(proto, "scrollTop", {
    configurable: true,
    get() { return desc.get.call(this); },
    set(v) {
      const isMain = this.tagName === "MAIN";
      const before = desc.get.call(this);
      const shBefore = this.scrollHeight;
      const rowsBefore = isMain ? this.querySelectorAll("[data-message-id]").length : 0;
      const r = desc.set.call(this, v);
      if (isMain) {
        writes.push({
          at: Math.round(performance.now() - t0),
          delta: Math.round(v - before),
          scrollHeight: shBefore,
          rows: rowsBefore,
        });
      }
      return r;
    },
  });
  globalThis.__w = writes;
});

const box = await page.locator("main").boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(300);
for (let i = 0; i < 120; i += 1) await page.mouse.wheel(0, -160);
await page.waitForTimeout(2500);

const r = await page.evaluate(() => {
  const w = globalThis.__w ?? [];
  /* 相邻两次写入之间，scrollHeight 涨了多少 vs scrollTop 加了多了 */
  const pairs = [];
  for (let i = 1; i < w.length; i += 1) {
    pairs.push({
      at: w[i].at,
      dScrollTop: w[i].delta,
      dScrollHeight: w[i].scrollHeight - w[i - 1].scrollHeight,
      rows: w[i].rows,
      rowsPrev: w[i - 1].rows,
    });
  }
  return { writes: w, pairs };
});

console.log(`程序写 main.scrollTop ${r.writes.length} 次\n`);
console.log("每次写入 vs 之前的 scrollHeight 变化：");
for (const p of r.pairs.slice(0, 14)) {
  const mismatch = Math.abs(p.dScrollTop - p.dScrollHeight);
  console.log(`  t=${String(p.at).padStart(5)}ms  scrollTop +${String(p.dScrollTop).padStart(5)}  内容高 +${String(p.dScrollHeight).padStart(5)}  差 ${String(mismatch).padStart(5)}px  行数 ${p.rowsPrev}→${p.rows}`);
}
const big = r.pairs.filter((p) => Math.abs(p.dScrollTop - p.dScrollHeight) > 50);
console.log(`\nscrollTop 增量与内容高增量差 > 50px 的：${big.length} / ${r.pairs.length} 次`);

await browser.close();
