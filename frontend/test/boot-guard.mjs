#!/usr/bin/env node
/**
 * 启动兜底（Demo1 P1）的界面契约。
 *
 * 三条：
 * 1. 渲染期抛错 → **不是白屏**：一页「界面加载失败」+ 错误码 + 重试/清站点数据；
 * 2. 事件通道 10 秒没给首个 snapshot → 顶部「连接不上后端」+ 重试（用 `__lifeosBootTimeoutMs` 缩短）；
 * 3. 正常启动 → 上述兜底都不出现（正常路径不变）。
 *
 * 崩溃场景用 `frontend/dev/boot-guard.html`（根组件故意 throw 的取景页），产品路径不放测试钩子。
 *
 * 运行：`APP_URL=http://localhost:5176 node frontend/test/boot-guard.mjs`
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";

const { chromium } = pw;
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const browser = await chromium.launch({ headless: true });
const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
const mockOwner = async (page) => {
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/agents") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" }] });
    if (path === "/api/entities") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" }].map((entry) => ({ ...entry, kind: "ai" })) });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [{ id: "workspace", name: "workspace", isDefault: true }] });
    if (/\/groups$/.test(path)) return json(route, { items: [] });
    if (/\/sessions$/.test(path)) return json(route, { items: [] });
    return json(route, {});
  });
};

/* 1 崩溃 → 错误页（不是白屏） */
{
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  await page.goto(`${APP_URL}/dev/boot-guard.html`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="boot-failure"]', { timeout: 8000 }).catch(() => {});
  const failure = await page.evaluate(() => ({
    shown: document.querySelector('[data-testid="boot-failure"]') !== null,
    text: document.body.innerText.replace(/\s+/g, " ").slice(0, 120),
    retry: document.querySelectorAll('[data-testid="boot-retry"]').length,
    clear: document.querySelectorAll('[data-testid="boot-clear"]').length,
    code: document.querySelector('[data-testid="boot-error-code"]')?.innerText ?? "",
  }));
  check("T1 根组件 throw → 出现错误页（不是空白）",
    failure.shown && failure.text.length > 10, failure.text);
  check("T2 错误页有「重试」与「清站点数据」且带错误码",
    failure.retry === 1 && failure.clear === 1 && /E-/.test(failure.code), failure.code.replace(/\n/g, " ").slice(0, 80));
  await context.close();
}

/* 2 正常启动：兜底不出现 */
{
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  await context.addInitScript(EVENT_CHANNEL_STUB);
  await context.addInitScript(() => { window.__lifeosBootTimeoutMs = 400; });
  const page = await context.newPage();
  await mockOwner(page);
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.evaluate(() => { window.__ssePush("snapshot", { connectionId: "c-ok", seq: 1, running: [], unread: [] }); });
  await page.waitForTimeout(900);
  const normal = await page.evaluate(() => ({
    failure: document.querySelectorAll('[data-testid="boot-failure"]').length,
    offline: document.querySelectorAll('[data-testid="boot-offline"]').length,
    shell: document.querySelector('nav[aria-label="左侧图标轨"]') !== null,
  }));
  check("T3 正常启动：无错误页、无离线提示、壳在", normal.failure === 0 && normal.offline === 0 && normal.shell, JSON.stringify(normal));
  await context.close();
}

/* 3 通道 10 秒（测试缩成 400ms）无 snapshot → 离线提示 + 重试；snapshot 到达后消失 */
{
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  await context.addInitScript(EVENT_CHANNEL_STUB);
  await context.addInitScript(() => { window.__lifeosBootTimeoutMs = 400; });
  const page = await context.newPage();
  await mockOwner(page);
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="boot-offline"]', { timeout: 4000 }).catch(() => {});
  const offline = await page.evaluate(() => ({
    shown: document.querySelector('[data-testid="boot-offline"]') !== null,
    text: document.querySelector('[data-testid="boot-offline"]')?.innerText ?? "",
    retry: document.querySelectorAll('[data-testid="boot-offline-retry"]').length,
  }));
  check("T4 无 snapshot → 出现「连接不上后端」+ 重试", offline.shown && /连接不上后端/.test(offline.text) && offline.retry === 1, offline.text.replace(/\n/g, " ").slice(0, 60));

  await page.evaluate(() => { window.__ssePush("snapshot", { connectionId: "c-late", seq: 1, running: [], unread: [] }); });
  await page.waitForTimeout(300);
  check("T5 snapshot 到达后离线提示消失", (await page.locator('[data-testid="boot-offline"]').count()) === 0);
  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败：${failed.map((entry) => entry.name).join("、")}`);
  process.exitCode = 1;
}
