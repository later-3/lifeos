/**
 * 滚动"一顿一顿"：竖条的 measure 到底占多少（2026-12-02）。
 *
 * 前面的"去掉竖条"实验不可靠：我用 `el.remove()` 移除 DOM，但 React 仍然在跑，
 * `measure` 的 setState 仍在触发（只是量不到元素）。所以那次的"只降 0.1s"不能作数。
 *
 * 这次换**两种更干净的办法**：
 *   A. 把 `MEASURE_THROTTLE` 那一段的行为拿掉 —— 直接让 `scroll` 监听器不注册（页面内打桩
 *      `addEventListener`，只对 scroll 生效）→ 滚动时完全不 measure。
 *   B. 对照：正常注册。
 *
 * 指标：主线程忙时间、丢帧、以及**每帧的间隔分布**。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43120";
const AGENT = process.env.AGENT ?? "coder";
const SID = process.env.SID ?? "01a21597-a452-7474-b1eb-37628302f7d7";

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });

async function run(label, initScript) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Performance.enable");
  if (initScript !== undefined) await page.addInitScript(initScript);

  await page.goto(`${APP}/?agent=${AGENT}&project=lifeos&session=${SID}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-message-id]", { timeout: 60_000 });
  await page.waitForTimeout(3000);

  await page.evaluate(() => {
    const main = document.querySelector("main");
    const f = []; let last = performance.now(); const t0 = last;
    globalThis.__f = f;
    const tick = () => {
      const now = performance.now();
      f.push(Math.round(now - last));
      last = now;
      if (now - t0 < 10000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const metricsOf = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    const m = {}; for (const x of metrics) m[x.name] = x.value; return m;
  };
  const before = await metricsOf();

  const box = await page.locator("main").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(300);
  for (let i = 0; i < 60; i += 1) await page.mouse.wheel(0, -40);
  await page.waitForTimeout(2000);

  const after = await metricsOf();
  const f = await page.evaluate(() => globalThis.__f ?? []);
  const ms = f.filter((x) => x > 0);
  const p = (q) => {
    const s = [...ms].sort((a, b) => a - b);
    return s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.floor(s.length * q))];
  };
  console.log(`${label.padEnd(30)} 主线程 ${((after.TaskDuration ?? 0) - (before.TaskDuration ?? 0)).toFixed(2)}s｜帧间隔 p50 ${p(0.5)} p90 ${p(0.9)} p99 ${p(0.99)} max ${ms.length ? Math.max(...ms) : 0}｜>32ms ${ms.filter((x) => x > 32).length}｜布局 ${Math.round((after.LayoutCount ?? 0) - (before.LayoutCount ?? 0))}`);
  await ctx.close();
}

await run("0 基线");

await run("1 完全不注册 scroll 监听", () => {
  const orig = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, ...rest) {
    if (type === "scroll") return;    // 竖条与其它 scroll 监听都不注册
    return orig.call(this, type, ...rest);
  };
});

await browser.close();
