#!/usr/bin/env node
/**
 * 场景一 M2c 的界面契约：访客会话列表 + 聊天（mock 驱动）。
 *
 * 锁什么：
 * 1. 登录后列表：空态 → 新建 → 行出现（label 是 `Agent 名 · 项目名`，不是 id · id）；
 * 2. 聊天：发送后自己的消息立刻出现 + 「等待主人处理」；mock 6 秒后"自动批准" → 回复出现、提示消失；
 * 3. 空态/发送中/失败态有出口；返回列表不丢会话。
 *
 * 运行：`APP_URL=http://localhost:5176 node frontend/test/guest-m2.mjs`（需要本分支 dev server）
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const { chromium } = pw;
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const CODE = "K7QM9XPW4TRZ";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
await context.addInitScript(() => {
  try { localStorage.setItem("lifeos.guest.api", "mock"); } catch { /* 隐私模式 */ }
});
const page = await context.newPage();
/** React 渲染期崩溃（#31）不会让页面变成 500，只会白屏 + console 报错：这里收一份作为断言依据。 */
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error)));
const exists = async (selector) => (await page.locator(selector).count()) > 0;

/* 注册 → 首页（空列表） */
await page.goto(`${APP_URL}/g/${CODE}`, { waitUntil: "networkidle" });
await page.waitForSelector('[data-testid="guest-username"]', { timeout: 8000 });
await page.locator('[data-testid="guest-username"]').fill("聊天访客");
await page.locator('[data-testid="guest-email"]').fill("chat@example.com");
await page.locator('[data-testid="guest-submit"]').click();
await page.waitForSelector('[data-testid="guest-home"]', { timeout: 8000 }).catch(() => {});
check("T1 注册后进入首页", await exists('[data-testid="guest-home"]'));
await page.waitForSelector('[data-testid="guest-scopes"]', { timeout: 5000 }).catch(() => {});
await page.waitForTimeout(600);

const scopeText = await page.locator('[data-testid="guest-scopes"]').innerText();
check("T2 范围 label 是「Agent 名 · 项目名」", /Life OS Agent · workspace/.test(scopeText) && !/lifeosagent · workspace/.test(scopeText),
  scopeText.replace(/\n/g, " | ").slice(0, 80));
check("T3 新用户会话列表为空态", /还没有对话/.test(await page.locator('[data-testid="guest-sessions"]').innerText()));

/* 新建 → 聊天 */
await page.locator('[data-testid="guest-new-session"]').click();
await page.waitForSelector('[data-testid="guest-chat"]', { timeout: 8000 }).catch(() => {});
check("T4 点「新对话」进入聊天页", await exists('[data-testid="guest-chat"]'));
// 消息是进页后异步拉的：先等空态出现（骨架帧里没有「还没有消息」）。
await page.waitForSelector('[data-testid="guest-messages"] >> text=还没有消息', { timeout: 5000 }).catch(() => {});
check("T5 空对话有说明", /还没有消息/.test(await page.locator('[data-testid="guest-messages"]').innerText()));

/* 发送 → pending → approved */
await page.locator('[data-testid="guest-composer"]').fill("这个项目怎么开始？");
await page.locator('[data-testid="guest-send"]').click();
await page.waitForTimeout(700);
const afterSend = await page.evaluate(() => ({
  users: document.querySelectorAll('[data-testid="guest-message"][data-role="user"]').length,
  pending: document.querySelector('[data-testid="guest-pending"]') !== null,
  assistant: document.querySelectorAll('[data-testid="guest-message"][data-role="assistant"]').length,
}));
check("T6 发送后自己的消息出现", afterSend.users === 1, JSON.stringify(afterSend));
check("T7 pending 显示「等待主人处理」且回复尚未可见",
  afterSend.pending && afterSend.assistant === 0, JSON.stringify(afterSend));
const pendingText = await page.locator('[data-testid="guest-pending"]').innerText().catch(() => "");
check("T8 pending 文案可读", /等待主人处理/.test(pendingText), pendingText);

// 轮询已停用（B1 追加）：等 mock 的 6 秒批准窗口后，用「切回本页/聚焦」触发一次补拉。
await page.waitForTimeout(6500);
await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
await page.waitForSelector('[data-testid="guest-message"][data-role="assistant"]', { timeout: 5000 }).catch(() => {});
const approved = await page.evaluate(() => ({
  assistant: document.querySelectorAll('[data-testid="guest-message"][data-role="assistant"]').length,
  pending: document.querySelector('[data-testid="guest-pending"]') !== null,
  text: [...document.querySelectorAll('[data-testid="guest-message"][data-role="assistant"]')].map((el) => el.innerText).join(" "),
}));
check("T9 批准后回复可见、pending 提示消失", approved.assistant === 1 && approved.pending === false, JSON.stringify(approved).slice(0, 160));

/* 失败：文本带「失败」→ mock 产生 failed 行；要显示失败提示且不再挂 pending */
await page.locator('[data-testid="guest-composer"]').fill("这次请失败一下");
await page.locator('[data-testid="guest-send"]').click();
await page.waitForSelector('[data-testid="guest-message"][data-state="failed"]', { timeout: 8000 }).catch(() => {});
const failedRow = await page.evaluate(() => ({
  rows: document.querySelectorAll('[data-testid="guest-message"][data-state="failed"]').length,
  text: [...document.querySelectorAll('[data-testid="guest-message"][data-state="failed"]')].map((el) => el.innerText).join(" "),
  pending: document.querySelector('[data-testid="guest-pending"]') !== null,
}));
check("T13 failed 行显示为失败提示（不是正常回复）", failedRow.rows === 1 && /处理失败/.test(failedRow.text), JSON.stringify(failedRow).slice(0, 140));
check("T14 failed 之后不再显示「等待主人处理」", failedRow.pending === false);

/* 轮询必须停：再等 7 秒（超过 mock 的 6 秒自动批准窗口），不应冒出新消息 */
await page.waitForTimeout(7000);
const afterWait = await page.evaluate(() => ({
  total: document.querySelectorAll('[data-testid="guest-message"]').length,
  pending: document.querySelector('[data-testid="guest-pending"]') !== null,
}));
// 2 条 user + 1 条 approved + 1 条 failed = 4；7 秒（> mock 的 6 秒窗口）后**不再增长**。
check("T15 failed 之后轮询已停（7 秒内不新增消息、无 pending）", afterWait.total === 4 && afterWait.pending === false, JSON.stringify(afterWait));

/* 返回列表：行在、label 对 */
await page.getByRole("button", { name: "返回对话列表" }).click();
await page.waitForSelector('[data-testid="guest-session-row"]', { timeout: 8000 }).catch(() => {});
check("T10 返回列表能看到这条会话", await exists('[data-testid="guest-session-row"]'));
const rowText = await page.locator('[data-testid="guest-session-row"]').first().innerText();
check("T11 会话行 meta 用 label + 最近时间", /Life OS Agent · workspace/.test(rowText) && /最近/.test(rowText), rowText.replace(/\n/g, " | "));

/* 继续：再点进去，消息还在 */
await page.locator('[data-testid="guest-session-row"]').first().click();
await page.waitForSelector('[data-testid="guest-chat"]', { timeout: 8000 }).catch(() => {});
await page.waitForTimeout(500);
const resumed = await page.evaluate(() => ({
  users: document.querySelectorAll('[data-testid="guest-message"][data-role="user"]').length,
  assistant: document.querySelectorAll('[data-testid="guest-message"][data-role="assistant"]').length,
}));
check("T12 继续会话：历史消息还在", resumed.users >= 1 && resumed.assistant >= 1, JSON.stringify(resumed));

/*
 * 刷新：已登录 → **B1 起渲染同一个 App 壳**（不再渲染门户主界面；门户只保留注册/登录入口态）。
 * 这条同时守住 P1 那个 React #31（title 是对象）：壳里不渲染会话行就不会炸，pageerror 必须为空。
 */
await page.goto(`${APP_URL}/g/${CODE}`, { waitUntil: "networkidle" });
await page.waitForTimeout(1500);
const afterReload = await page.evaluate(() => ({
  shell: document.querySelector('nav[aria-label="左侧图标轨"]') !== null,
  portalHome: document.querySelector('[data-testid="guest-home"]') !== null,
  identity: document.querySelector('[data-testid="guest-identity"]')?.textContent?.trim() ?? "",
}));
check("T16 刷新后进入同一个 App 壳（B1；不再渲染旧门户主界面、无 pageerror）",
  afterReload.shell && afterReload.portalHome === false && pageErrors.length === 0,
  `${JSON.stringify(afterReload)}；pageerrors=${pageErrors.slice(0, 2).join(" / ")}`);

await context.close();
await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败：${failed.map((entry) => entry.name).join("、")}`);
  process.exitCode = 1;
}
