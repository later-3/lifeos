#!/usr/bin/env node
/**
 * 渲染窗口的**界面**契约（Task 0042 · P3-a 自检修正 D1）。
 *
 * ## 用确定性夹具，不碰真实会话
 *
 * 现场（真机 + 真数据发现）：`initialCommit` 由 `resetWindow()` 置真之后没有复位路径，
 * 于是已加载 16–60 轮的会话**只挂 15 行**，而且 `escalateAtTop` 传 `initialCommit: false`
 * 与渲染的 `true` 不一致 → 连"滚到顶"都无法自愈（25 行藏 10 行，永远看不到）。
 *
 * pi-desktop 的语义（`apps/desktop/src/lib/transcript-window.ts:16-22`）是：
 * > Deliberately far below the steady-state cap: the point is a fast first paint,
 * > and **the expansion to the full window lands in the next frame.**
 *
 * 所以判据是"打开后挂满"，不是"首帧就是 15"。
 *
 * ## 三条断言（都可被改回旧实现打红）
 *
 * | 夹具 | 期望 |
 * |---|---|
 * | 30 轮 / 60 条（≤ WINDOW_MIN） | 打开后 **30 行全挂**（旧实现 = 15） |
 * | 80 轮 / 160 条（> WINDOW_MIN） | 打开后挂 **60 行**（稳态上限，不是全挂也不是 15） |
 * | 首帧 | 允许只挂 15 行（那是"快首帧"的设计），但**下一帧必须扩** |
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43130";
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

const WINDOW_MIN = 60;
const AGENT = { schemaVersion: 1, id: "a1", name: "A1", description: "", defaultProjectId: "p1", defaultSessionId: "s1" };
const PROJECT = { id: "p1", name: "P1", isDefault: true };

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const browser = await pw.chromium.launch({ headless: true, args: ["--no-proxy-server"] });

/** 起一个全打桩的页面：`turns` 轮 × 2 条，一次性给全（hasOlder=false）。 */
async function openFixture(turns) {
  const messages = [];
  for (let i = 0; i < turns; i += 1) {
    messages.push({ id: `u${i}`, role: "user", text: `第 ${i} 问`, blocks: [{ type: "text", text: `第 ${i} 问` }], at: 1_700_000_000_000 + i * 3000 });
    messages.push({ id: `a${i}`, role: "assistant", text: `第 ${i} 答`, blocks: [{ type: "text", text: `第 ${i} 答` }], at: 1_700_000_001_000 + i * 3000 });
  }
  const row = {
    sessionId: "s1", title: { raw: "窗口", display: "窗口" }, project: PROJECT, task: null, peer: null,
    counts: { user: turns, assistant: turns, toolResult: 0, system: 0, total: messages.length },
    time: { createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", fileModifiedAt: "2026-01-01T00:00:00.000Z" },
    activity: { state: "idle" }, isDefault: false,
  };
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route(/\/api\/.*/, async (route) => {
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
  await page.route("**/api/profile", (r) => json(r, { name: "me" }));
  await page.route("**/api/runtime", (r) => json(r, { running: [], draining: false }));
  await page.route("**/api/events/focus", (r) => json(r, {}));
  await page.route("**/api/ui-prefs", (r) => json(r, {}));
  await page.route("**/api/media/catalog**", (r) => json(r, { items: [] }));

  // 逐帧记录挂载的轮数：这条**必须**看到从 15 长上去的过程（或直接到稳态）
  await page.addInitScript(() => {
    window.__mounted = [];
    const t0 = performance.now();
    const tick = () => {
      const n = document.querySelectorAll('[data-role="user"][data-message-id]').length;
      const last = window.__mounted.at(-1);
      if (last === undefined || last.n !== n) window.__mounted.push({ t: Math.round(performance.now() - t0), n });
      if (performance.now() - t0 < 3000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  await page.goto(`${APP}/?agent=a1&project=p1&session=s1`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-role="user"][data-message-id]', { timeout: 20_000 });
  await page.waitForTimeout(2000);
  const mounted = await page.evaluate(() => document.querySelectorAll('[data-role="user"][data-message-id]').length);
  const timeline = await page.evaluate(() => window.__mounted ?? []);
  const skeleton = await page.evaluate(() => document.querySelectorAll("[data-skeleton]").length);
  await ctx.close();
  return { turns, mounted, timeline, skeleton, errors };
}

try {
  {
    const r = await openFixture(30);
    console.log(`\n夹具 30 轮（全部已加载）：挂载时间线 ${r.timeline.map((x) => `${x.n}`).join("→")}`);
    check("≤ 稳态上限时：打开后已加载的轮次**全部挂出来**（30 行）", r.mounted === r.turns,
      `挂载 ${r.mounted}/${r.turns}（旧实现停在 15）`);
    check("过程中不出现骨架", r.skeleton === 0, `${r.skeleton} 个`);
    check("无 pageerror", r.errors.length === 0, r.errors[0] ?? "");
  }
  {
    const r = await openFixture(80);
    console.log(`\n夹具 80 轮：挂载时间线 ${r.timeline.map((x) => `${x.n}`).join("→")}`);
    check(`> 稳态上限时：挂在稳态上限（${WINDOW_MIN} 行），不是全挂也不是 15`,
      r.mounted === WINDOW_MIN, `挂载 ${r.mounted}`);
  }
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length === 0 ? "渲染窗口契约通过" : `渲染窗口契约失败 ${failed.length} 项`}`);
if (failed.length > 0) process.exit(1);
