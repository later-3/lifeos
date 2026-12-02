/**
 * 偶发卡顿的时间点（2026-12-02）。
 *
 * 新数据：p50=8ms / p90=9ms（很顺），但 p99=54ms、8 个 >32ms 的帧。
 * 所以不是"全程慢"，是**偶发卡顿**。要抓的是"那些卡住的帧发生了什么"。
 *
 * 方法：在页面里记录每一帧的长任务（PerformanceObserver）、以及该帧前后的
 * `scrollTop` / DOM 变动数。找出卡帧附近的共同特征。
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
  const main = document.querySelector("main");
  const ev = [];
  const t0 = performance.now();

  /* 长任务：记录开始时刻、时长、以及归因（attribution） */
  const lt = [];
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      lt.push({
        start: Math.round(e.startTime - t0),
        dur: Math.round(e.duration),
        attr: (e.attribution ?? []).map((a) => `${a.name}(${a.containerType ?? ""})`).join(",").slice(0, 60),
      });
    }
  });
  try { obs.observe({ entryTypes: ["longtask"] }); } catch { /* ignore */ }

  /* 帧间隔 */
  const frames = [];
  let last = performance.now();
  const tick = () => {
    const now = performance.now();
    frames.push({ at: Math.round(now - t0), dt: Math.round(now - last) });
    last = now;
    if (now - t0 < 10000) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  /* DOM 变动（拖动时窗口增长会重建节点） */
  let mut = 0;
  const mo = new MutationObserver((r) => { mut += r.length; });
  mo.observe(main, { childList: true, subtree: true });

  globalThis.__probe = { ev, lt, frames, getMut: () => mut, stop: () => { obs.disconnect(); mo.disconnect(); } };
});

const box = await page.locator("main").boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.waitForTimeout(300);
for (let i = 0; i < 60; i += 1) await page.mouse.wheel(0, -40);
await page.waitForTimeout(2500);

const r = await page.evaluate(() => {
  const p = globalThis.__probe;
  p.stop();
  const bad = p.frames.filter((f) => f.dt > 32);
  return { longTasks: p.lt, bad, total: p.frames.length, mutations: p.getMut() };
});

console.log(`采样 ${r.total} 帧｜DOM 变动 ${r.mutations}｜长任务 ${r.longTasks.length} 个｜卡帧 ${r.bad.length} 个\n`);
console.log("卡帧时刻：", r.bad.map((b) => `${b.at}ms(${b.dt}ms)`).join("  "));
console.log("\n长任务：");
for (const t of r.longTasks.slice(0, 12)) console.log(`  ${String(t.start).padStart(6)}ms  ${String(t.dur).padStart(4)}ms  ${t.attr}`);

await browser.close();
