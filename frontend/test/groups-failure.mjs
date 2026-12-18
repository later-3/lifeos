#!/usr/bin/env node
/**
 * 会话列表**加载失败**时的界面契约（Task 0054）。
 *
 * 用户现场（2026-12-08 截图）：「还没有项目 / 把外部目录注册为一个项目后，这里会出现。」
 * 与「加载超时（等了 15 秒没有响应）」**同帧**出现 —— 一个说"你确实没有项目"（结论），
 * 一个说"我没拿到"（事实）。根因：`groups` 失败也 `setGroupsReady(true)`（为了不永久挂骨架），
 * 而 `listSurfaceOf` 把 "ready + 0 条" 判成空态。
 *
 * 三条断言（都打桩，不依赖真后端/真模型，testing 2.20）：
 *   ① 失败横幅在，且有布局盒（`testing` 2.15：命中 0 个 = 没测）；
 *   ② **不出现**「还没有项目」这个结论；
 *   ③ 列头**不出现**「会话 0 个」（0 也是结论）；
 *   ④ 对照组：`/groups` 正常返回空列表时，「还没有项目」**要**出现（证明 ② 不是恒绿）。
 *
 * 用法：APP_URL=http://127.0.0.1:5173 node frontend/test/groups-failure.mjs
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";

const APP_URL = process.env.APP_URL ?? "http://127.0.0.1:5173";
const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(process.cwd(), "frontend/node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);

let playwright;
for (const candidate of CANDIDATES) {
  if (!existsSync(candidate)) continue;
  const module = await import(candidate);
  playwright = module.default ?? module;
  break;
}
if (playwright === undefined) throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");

const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✔" : "✖"} ${name}${detail ? `  → ${detail}` : ""}`);
  if (!ok) failures.push(name);
};

const AGENT = { schemaVersion: 1, id: "a1", name: "A1", description: "", defaultProjectId: "p1", defaultSessionId: "sess-1" };
const PROJECT = { id: "p1", name: "P1", isDefault: true };

/**
 * 起一个全打桩页面；`groups` 决定会话列这一次的真相：
 *   "fail" → HTTP 500（失败）；"empty" → 200 + items: []（真空态，对照组）。
 */
async function openApp({ groups }) {
  const browser = await playwright.chromium.launch({ headless: true, args: ["--no-proxy-server"] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  // 页面起不来时要有线索：脚本错、模块 404、请求被中止（testing 2.17：先证明测量通道对）
  page.on("pageerror", (error) => console.error("pageerror:", String(error).slice(0, 400)));
  page.on("console", (message) => { if (message.type() === "error") console.error("console:", message.text().slice(0, 300)); });
  page.on("requestfailed", (request) => console.error("requestfailed:", request.url(), request.failure()?.errorText));

  await page.route(/\/api\/(?:agents|entities).*$/, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/agents") return json(route, { items: [AGENT] });
    if (path === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
    if (/^\/api\/agents\/[^/]+\/groups$/.test(path)) {
      if (groups === "fail") return json(route, { error: { code: "internal", message: "probe" } }, 500);
      return json(route, { items: [] });
    }
    if (/^\/api\/agents\/[^/]+\/sessions$/.test(path)) return json(route, { items: [] });
    if (/^\/api\/agents\/[^/]+\/config$/.test(path)) return json(route, { model: null, thinkingLevel: "medium" });
    if (/turns\/last$/.test(path)) return json(route, { turn: null });
    if (/\/annotations$/.test(path)) return json(route, { annotations: [] });
    if (/\/rail$/.test(path)) return json(route, { ticks: [] });
    if (/\/queue$/.test(path)) return json(route, { items: [] });
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(path)) return json(route, { messages: [], meta: { running: false } });
    return json(route, {});
  });
  await page.route("**/api/profile", (route) => json(route, { name: "me" }));
  await page.route("**/api/runtime", (route) => json(route, { running: [], draining: false }));
  await page.route("**/api/events/focus", (route) => json(route, {}));
  await page.route("**/api/ui-prefs", (route) => json(route, {}));
  await page.route("**/api/media/catalog**", (route) => json(route, { items: [] }));

  await page.addInitScript(EVENT_CHANNEL_STUB);
  await page.goto(`${APP_URL}/?agent=a1&project=p1`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof window.__ssePush === "function", null, { timeout: 25000 });
  // 等"这一列的真相"落地：失败等横幅、真空态等文案（fixed sleep 在 vite 首次转换下会读得太早）
  try {
    await page.waitForSelector('[data-testid="groups-panel"]', { timeout: 20000, state: "attached" });
  } catch (cause) {
    const body = await page.evaluate(() => document.body.innerText).catch(() => "<no body>");
    console.error("页面没到会话列，当时的正文：", body.slice(0, 600));
    throw cause;
  }
  await page.waitForSelector(
    groups === "fail" ? '[data-testid="groups-load-error"]' : 'text=还没有项目',
    { timeout: 20000 },
  );
  await page.evaluate(([name, data]) => window.__ssePush?.(name, data), ["snapshot", JSON.stringify({ connectionId: "test", seq: 1, running: [], unread: [], aggregate: [] })]);
  await page.waitForTimeout(300);
  return { page, close: async () => { await context.close(); await browser.close(); } };
}

// ── 场景 A：加载失败（用户截图的那一帧） ────────────────────────────────────
{
  const { page, close } = await openApp({ groups: "fail" });
  const banner = page.locator('[data-testid="groups-load-error"]');
  const count = await banner.count();
  const box = count > 0 ? await banner.first().boundingBox() : null;
  check("失败横幅存在且有布局盒（命中 0 个 = 没测）", count === 1 && box !== null && box.width >= 100 && box.height >= 20, `count=${count} box=${box === null ? "null" : `${Math.round(box.width)}x${Math.round(box.height)}`}`);
  const bannerText = count > 0 ? (await banner.first().innerText()).trim() : "";
  check("横幅说的是失败（不是「还没有项目」）", bannerText.includes("加载失败"), bannerText);
  check("横幅有重试出口", (await page.getByRole("button", { name: "重新加载列表" }).count()) === 1);

  const empty = await page.getByText("还没有项目", { exact: true }).count();
  check("**不出现**结论性空态「还没有项目」", empty === 0, `命中 ${empty} 个`);
  const zero = await page.locator('[aria-label="会话 0 个"]').count();
  check("列头**不显示**「会话 0 个」（0 也是结论）", zero === 0, `命中 ${zero} 个`);
  const panel = await page.locator('[data-testid="groups-panel"]').count();
  check("会话列本身确实渲染了（不然上两条是空集恒绿）", panel === 1, `命中 ${panel} 个`);
  await close();
}

// ── 场景 B：对照组——服务端确认「确实没有项目」时，空态要出现 ────────────────
{
  const { page, close } = await openApp({ groups: "empty" });
  const empty = await page.getByText("还没有项目", { exact: true }).count();
  const box = empty > 0 ? await page.getByText("还没有项目", { exact: true }).first().boundingBox() : null;
  check("真·空态仍然显示「还没有项目」（证明上一条不是恒绿）", empty === 1 && box !== null && box.height >= 10, `命中 ${empty} 个`);
  const banner = await page.locator('[data-testid="groups-load-error"]').count();
  check("正常返回时没有失败横幅", banner === 0, `命中 ${banner} 个`);
  await close();
}

if (failures.length > 0) {
  console.error(`\n✖ ${failures.length} 条断言失败：\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("\n✔ 会话列表失败态契约全绿");
