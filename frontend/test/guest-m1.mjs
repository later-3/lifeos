#!/usr/bin/env node
/**
 * 访客入口（`/g/<码>`）的界面契约——**入口态 + 进入新壳**（B1/B3 后）。
 *
 * 背景：登录后渲染的是主人那套 App 壳（`guest-conversation` 承载对话），旧门户的"登录后主界面"
 * 已不再出现（B4 会删它）。所以本文件只锁**入口态**与**进入过渡**；对话区/左栏契约在 `guest-shell.mjs`。
 *
 * 锁什么：
 * 1. 无效码 → 说明；注册/登录 tab 在；
 * 2. **注册成功后不刷新就进入新壳**（图标轨 + 助手列，且旧门户 banner 消失）；
 * 3. 登出（新壳）→ 回到入口页；
 * 4. 登录码错 → 可行动文案；已停用账号 → 停用说明屏；
 * 5. 手机 390：入口页无横向溢出、可点元素 ≥44。
 *
 * 运行：`APP_URL=http://localhost:5176 node frontend/test/guest-m1.mjs`（mock 强制模式，不需要后端）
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
const contextFor = async (width, height) => {
  const context = await browser.newContext({ viewport: { width, height } });
  await context.addInitScript(() => { try { localStorage.setItem("lifeos.guest.api", "mock"); } catch { /* 隐私模式 */ } });
  return context;
};

/* 1 入口态 + 注册 → 新壳 */
{
  const context = await contextFor(1440, 1000);
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));

  // 无效码
  await page.goto(`${APP_URL}/g/NOPE2345`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-invalid"]', { timeout: 8000 }).catch(() => {});
  check("T1 无效码给说明", (await page.locator('[data-testid="guest-invalid"]').count()) === 1);

  // 有效码 → 注册
  await page.goto(`${APP_URL}/g/${CODE}`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-username"]', { timeout: 8000 });
  check("T2 入口页有注册表单与登录 tab",
    (await page.locator('[data-testid="guest-username"]').count()) === 1
    && (await page.getByRole("tab", { name: "登录" }).count()) === 1);

  await page.locator('[data-testid="guest-username"]').fill("入口访客");
  await page.locator('[data-testid="guest-email"]').fill("entry@example.com");
  await page.locator('[data-testid="guest-submit"]').click();
  await page.waitForTimeout(1200);
  const entered = await page.evaluate(() => ({
    rail: document.querySelector('nav[aria-label="左侧图标轨"]') !== null,
    agentsColumn: document.querySelector('[aria-label="助手列"]') !== null,
    portal: (document.body.innerText ?? "").includes("Life OS · 访客") || document.querySelector('[data-testid="guest-scopes"]') !== null,
  }));
  check("T3 注册成功不刷新就进入新壳（无旧门户）", entered.rail && entered.agentsColumn && entered.portal === false, JSON.stringify(entered));

  // 登出（新壳的无会话屏）→ 回入口页
  await page.locator('[data-testid="guest-logout"]').click();
  await page.waitForTimeout(1200);
  check("T4 登出后回到入口页", (await page.locator('[data-testid="guest-username"]').count()) === 1);
  check("T5 全过程无 pageerror", pageErrors.length === 0, pageErrors.slice(0, 2).join(" / "));
  await context.close();
}

/* 2 登录失败/停用（入口态） */
{
  const context = await contextFor(1440, 1000);
  const page = await context.newPage();
  await page.goto(`${APP_URL}/g/${CODE}`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-username"]', { timeout: 8000 });
  await page.getByRole("tab", { name: "登录" }).click();
  await page.locator('[data-testid="guest-username"]').fill("小明");
  await page.locator('[data-testid="guest-email"]').fill("ming@example.com");
  await page.locator('[data-testid="guest-login-code"]').fill("000000");
  await page.locator('[data-testid="guest-submit"]').click();
  await page.waitForSelector('[data-testid="guest-error"]', { timeout: 8000 }).catch(() => {});
  const errorText = await page.locator('[data-testid="guest-error"]').innerText().catch(() => "");
  check("T6 登录码错 → 可行动文案", /登录码/.test(errorText), errorText.replace(/\n/g, " | "));

  await page.getByRole("tab", { name: "登录" }).click().catch(() => {});
  await page.locator('[data-testid="guest-username"]').fill("老张");
  await page.locator('[data-testid="guest-email"]').fill("zhang@example.com");
  await page.locator('[data-testid="guest-login-code"]').fill("123456");
  await page.locator('[data-testid="guest-submit"]').click();
  await page.waitForSelector('[data-testid="guest-disabled"]', { timeout: 8000 }).catch(() => {});
  check("T7 已停用账号 → 停用说明屏", (await page.locator('[data-testid="guest-disabled"]').count()) === 1);
  await context.close();
}

/* 3 手机入口 */
for (const width of [390, 360]) {
  const context = await contextFor(width, 844);
  const page = await context.newPage();
  await page.goto(`${APP_URL}/g/${CODE}`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-username"]', { timeout: 8000 }).catch(() => {});
  const metrics = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    small: [...document.querySelectorAll("button, input, [role=tab], a")]
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && (rect.width < 44 || rect.height < 44);
      })
      .map((element) => `${(element.innerText || element.getAttribute("aria-label") || "").trim().slice(0, 10)} ${Math.round(element.getBoundingClientRect().width)}×${Math.round(element.getBoundingClientRect().height)}`),
  }));
  check(`T8 [${width}] 入口页无横向溢出`, metrics.overflow <= 0, `overflow=${metrics.overflow}`);
  check(`T9 [${width}] 可点元素 ≥44`, metrics.small.length === 0, metrics.small.slice(0, 4).join(" | "));
  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败：${failed.map((entry) => entry.name).join("、")}`);
  process.exitCode = 1;
}
