/**
 * 卡帧时到底在变什么（2026-12-02）。
 *
 * 已知：卡帧规律（约每 200ms 一次），伴随 751 次 DOM 变动，长任务只有 1 个。
 * 现在要回答：**变的是哪些节点**。
 *
 * 方法：MutationObserver 记录每个变动的目标元素（tag + class 片段 + data-*），
 * 按"目标"聚合，看是哪一个组件在滚动时反复重建。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43120";
const AGENT = process.env.AGENT ?? "coder";
const SID = process.env.SID ?? "01a21597-a452-7474-b1eb-37628302f7d7";

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();

await page.goto(`${APP}/?agent=${AGENT}&project=lifeos&session=${SID}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("[data-message-id]", { timeout: 60_000 });
await page.waitForTimeout(3000);

await page.evaluate(() => {
  const describe = (el) => {
    if (el === null || el === undefined) return "(none)";
    if (el.nodeType === Node.TEXT_NODE) return "#text";
    const tag = el.tagName.toLowerCase();
    const testid = el.getAttribute?.("data-testid");
    const kind = el.getAttribute?.("data-message-kind");
    const cls = (el.className ?? "").toString().split(" ").filter((c) => c && !c.startsWith("hover:")).slice(0, 2).join(".");
    return [tag, testid !== null ? `[${testid}]` : "", kind !== null ? `{${kind}}` : "", cls].filter(Boolean).join("");
  };

  const counts = new Map();
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      const key = `${describe(r.target)} ${r.type}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  });
  /* 观察整个 body：滚动时任何地方变动都要看到 */
  mo.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true, attributeFilter: undefined });
  globalThis.__mut = { counts, stop: () => mo.disconnect() };
});

const box = await page.locator("main").boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(300);
for (let i = 0; i < 60; i += 1) await page.mouse.wheel(0, -40);
await page.waitForTimeout(2500);

const r = await page.evaluate(() => {
  const { counts, stop } = globalThis.__mut;
  stop();
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14);
});

console.log("滚动期间的 DOM 变动（按目标聚合，前 14）：");
for (const [k, n] of r) console.log(`  ${String(n).padStart(5)}  ${k.slice(0, 110)}`);

await browser.close();
