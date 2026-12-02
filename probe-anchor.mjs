/**
 * 验证：阅读锚点恢复 effect 在滚动时被触发几次（2026-12-02）。
 *
 * 怀疑点：`App.tsx:2477` 那个 useLayoutEffect 依赖 `[windowState.windowSize, messages.length]`，
 * 每次触发都会**主动改写 scrollTop**（`container.scrollTop = next`）。
 * 滚动到顶部 → 窗口增长 → 触发 → 写 scrollTop → 用户感觉"往回弹"。
 *
 * 量法：patch `Element.prototype.scrollTop` 的 setter，记录**谁写的、写了什么值、什么时候**。
 * 这是最直接的证据：程序写 scrollTop 的次数与差值。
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

/* patch scrollTop setter：记录每一次程序写入 */
await page.evaluate(() => {
  const proto = Element.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "scrollTop");
  if (desc?.set === undefined) return;
  const writes = [];
  const t0 = performance.now();
  Object.defineProperty(proto, "scrollTop", {
    configurable: true,
    get() { return desc.get.call(this); },
    set(v) {
      const before = desc.get.call(this);
      writes.push({
        at: Math.round(performance.now() - t0),
        from: Math.round(before),
        to: Math.round(v),
        delta: Math.round(v - before),
        isMain: this.tagName === "MAIN",
        stack: (new Error()).stack?.split("\n").slice(2, 4).map((s) => s.trim().replace(/^at\s+/, "")).join(" ← ").slice(0, 120) ?? "",
      });
      return desc.set.call(this, v);
    },
  });
  globalThis.__writes = writes;
});

const box = await page.locator("main").boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(300);

/* 往上滚很多，直到接近顶部（会触发窗口增长） */
for (let i = 0; i < 120; i += 1) await page.mouse.wheel(0, -160);
await page.waitForTimeout(2500);

const w = await page.evaluate(() => (globalThis.__writes ?? []).filter((x) => x.isMain));

console.log(`程序写 main.scrollTop 共 ${w.length} 次\n`);
const backwards = w.filter((x) => x.delta < -2);
console.log(`其中"往回写"（delta < -2px）：${backwards.length} 次`);
for (const b of backwards.slice(0, 10)) {
  console.log(`  t=${b.at}ms  ${b.from} → ${b.to}  (${b.delta}px)`);
  console.log(`      ${b.stack}`);
}

console.log("\n最大的 8 次写入：");
for (const b of [...w].sort((a, c) => Math.abs(c.delta) - Math.abs(a.delta)).slice(0, 8)) {
  console.log(`  t=${b.at}ms  ${b.from} → ${b.to}  (${b.delta}px)`);
}

await browser.close();
