#!/usr/bin/env node
/**
 * 场景一 M1 的界面契约：设置 → 对外/访客（邀请码 / 用户 / 登录码）与 `/g/:code` 访客入口。
 *
 * ## 它锁什么（对应 01-background 的 C1–C9）
 *
 * 1. `/g/<码>` 是**独立入口**：DOM 里没有主人侧栏与设置（不是"藏起来"）；
 * 2. 注册 → 首页 → 登录码登录 → 禁用/待批 → 无效码，每屏都存在且有几何；
 * 3. 设置·访客：分区在导航里、邀请码能建/轮换/撤销、用户能禁用/生成 6 位登录码；
 * 4. 手机 390：访客页无横向溢出、可点元素 ≥44。
 *
 * ## 口径（`specs/code/testing/testing.md`）
 *
 * - 2.15：断言到**几何**（宽度 > 0），"命中 0 个"不算证明；
 * - 2.26：第一条断言先证明被测对象存在；
 * - 2.20：注入假数据用 `addInitScript` + 路由 mock，不用 route.fulfill 流。
 *
 * ## 运行
 *
 * 需要**本分支的 dev server**（默认 `http://localhost:5173`）：
 *
 * ```bash
 * APP_URL=http://localhost:5174 node frontend/test/guest-m1.mjs
 * ```
 *
 * 后端不需要（访客接口走前端 mock：`localStorage["lifeos.guest.api"]="mock"`；
 * 主人页的 `/api/agents|projects|tasks` 由本文件的 route mock 提供）。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const { chromium } = pw;
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const CODE = "K7QM9XPW4TRZ";

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const browser = await chromium.launch({ headless: true });

/** 每个上下文都强制 mock 模式（后端 M1 未就绪；真实接口在时它自己会切回去）。 */
async function contextFor({ width = 1440, height = 1000 } = {}) {
  const context = await browser.newContext({ viewport: { width, height } });
  await context.addInitScript(() => {
    try { localStorage.setItem("lifeos.guest.api", "mock"); } catch { /* 隐私模式 */ }
  });
  return context;
}

/** 主人页的既有接口（agent/project/task）——访客接口不在其中（那部分由前端 mock 接管）。 */
async function mockOwnerApi(page) {
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const AGENT = { schemaVersion: 1, id: "lifeosagent", name: "Life OS Agent", defaultProjectId: "workspace" };
  const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
  await page.route((url) => {
    const path = new URL(url).pathname;
    return path.startsWith("/api/") && !path.startsWith("/api/guest/");
  }, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/agents") return json(route, { items: [AGENT] });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
    if (/\/tasks$/.test(path)) {
      return json(route, { items: [{ id: "0001", title: "默认", featureId: "f-default", isDefault: true }] });
    }
    return json(route, { items: [] });
  });
}

const box = async (page, selector) => await page.evaluate((sel) => {
  const element = document.querySelector(sel);
  if (element === null) return null;
  const rect = element.getBoundingClientRect();
  return { w: Math.round(rect.width), h: Math.round(rect.height) };
}, selector);

const exists = async (page, selector) => (await page.locator(selector).count()) > 0;

/* ── 1 访客入口是独立渲染（没有主人侧任何节点）──────────────────────── */
{
  const context = await contextFor();
  const page = await context.newPage();
  await page.goto(`${APP_URL}/g/${CODE}`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-username"]', { timeout: 8000 }).catch(() => {});

  const formBox = await box(page, '[data-testid="guest-username"]');
  check("T1 /g/<码> 渲染注册表单（有几何）", formBox !== null && formBox.w > 0 && formBox.h >= 36,
    JSON.stringify(formBox));
  check("T2 访客页没有主人侧栏与设置",
    (await page.locator('nav[aria-label="左侧图标轨"]').count()) === 0
    && (await page.locator('[data-testid="settings-surface"]').count()) === 0
    && (await page.locator('[data-testid="guest-admin"]').count()) === 0);

  // 注册 → 首页
  await page.locator('[data-testid="guest-username"]').fill("契约访客");
  await page.locator('[data-testid="guest-email"]').fill("contract@example.com");
  await page.locator('[data-testid="guest-submit"]').click();
  await page.waitForSelector('[data-testid="guest-home"]', { timeout: 8000 }).catch(() => {});
  check("T3 注册后进入访客首页", await exists(page, '[data-testid="guest-home"]'));
  await page.waitForSelector('[data-testid="guest-scope-item"]', { timeout: 8000 }).catch(() => {});
  const scopeBox = await box(page, '[data-testid="guest-scope-item"]');
  const scopeText = await page.locator('[data-testid="guest-scopes"]').innerText().catch(() => "");
  check("T4 首页只列 allowed 范围（有几何、是人话）",
    scopeBox !== null && scopeBox.h >= 36 && /Life OS Agent/.test(scopeText), JSON.stringify(scopeBox));
  check("T5 首页没有发送/输入框（M1 只读，不画假控件）",
    (await page.locator('[data-testid="guest-home"] textarea').count()) === 0
    && (await page.locator('[data-testid="guest-home"] input[type="text"]').count()) === 0);

  // 登出 → 表单（登录 tab）
  await page.getByRole("button", { name: "登出" }).click();
  await page.waitForSelector('[data-testid="guest-username"]', { timeout: 8000 }).catch(() => {});
  check("T6 登出回到表单", await exists(page, '[data-testid="guest-username"]'));

  // 无效码
  await page.goto(`${APP_URL}/g/NOPE2345`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-invalid"]', { timeout: 8000 }).catch(() => {});
  const invalidText = await page.locator('[data-testid="guest-invalid"]').innerText().catch(() => "");
  check("T7 无效码给说明且能重新检查",
    /不可用/.test(invalidText) && (await page.getByRole("button", { name: "重新检查" }).count()) === 1);

  await context.close();
}

/* ── 2 主人设置：建码 / 轮换 / 撤销 / 禁用 / 登录码 ──────────────────── */
let loginCode = "";
{
  const context = await contextFor();
  const page = await context.newPage();
  await mockOwnerApi(page);
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForTimeout(500);
  await page.locator('nav[aria-label="左侧图标轨"] button[aria-label="设置"]').click();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('nav[aria-label="设置分区"] button')]
      .find((entry) => (entry.innerText ?? "").includes("访客"));
    button?.click();
  });
  await page.waitForSelector('[data-testid="guest-admin"]', { timeout: 8000 }).catch(() => {});
  check("T8 设置导航里有「访客」分区", await exists(page, '[data-testid="guest-admin"]'));

  const rows = await page.locator('[data-testid="guest-invite-row"]').count();
  check("T9 邀请码列表有种子数据（≥2 行）", rows >= 2, `${rows} 行`);

  // 建码：先打开 Agent 对外，再建
  await page.locator('[data-testid="guest-agent-switch-lifeosagent"]').click();
  await page.waitForTimeout(300);
  await page.locator('[data-testid="guest-create-invite"]').click();
  await page.waitForSelector('[data-testid="guest-invite-form"]');
  await page.locator('input[name="guest-note"]').fill("契约测试");
  await page.waitForTimeout(400);
  await page.locator('[data-testid="guest-scope-project"]').first().selectOption("workspace");
  await page.waitForTimeout(300);
  await page.locator('[data-testid="guest-save-invite"]').click();
  await page.waitForTimeout(900);
  const afterCreate = await page.locator('[data-testid="guest-invite-row"]').count();
  check("T10 创建邀请码后列表多一行", afterCreate === rows + 1, `${rows} → ${afterCreate}`);

  // 轮换：新行的码会变
  const firstCode = page.locator('[data-testid="guest-invite-code"]').first();
  const codeBefore = (await firstCode.innerText()).trim();
  await page.getByRole("button", { name: "轮换" }).first().click();
  await page.waitForTimeout(700);
  const codeAfter = (await firstCode.innerText()).trim();
  check("T11 轮换后码变了（旧链接失效）", codeBefore !== codeAfter && codeAfter.length >= 12, `${codeBefore} → ${codeAfter}`);

  // 撤销：行内二次确认
  await page.getByRole("button", { name: "撤销" }).first().click();
  await page.waitForTimeout(200);
  check("T12 撤销要二次确认（不是 window.confirm）", await exists(page, '[data-testid="guest-invite-row"] >> text=确认撤销'));
  await page.getByRole("button", { name: "确认撤销" }).click();
  await page.waitForTimeout(700);
  const revokedText = await page.locator('[data-testid="guest-invite-row"]').first().innerText();
  check("T13 撤销后状态变为「已撤销」", /已撤销/.test(revokedText), revokedText.split("\n").slice(0, 3).join(" | "));

  // 用户：禁用 / 恢复 / 登录码
  const userRow = page.locator('[data-testid="guest-user-row"]').filter({ hasText: "小明" }).first();
  await userRow.getByRole("button", { name: "停用" }).click();
  await page.waitForTimeout(600);
  const disabledText = await userRow.innerText();
  check("T14 停用后行内状态变为「已停用」", /已停用/.test(disabledText), disabledText.replace(/\n/g, " | "));
  await userRow.getByRole("button", { name: "恢复" }).click();
  await page.waitForTimeout(600);
  check("T15 可以恢复", /生效中/.test(await userRow.innerText()));

  await userRow.getByRole("button", { name: "生成登录码" }).click();
  await page.waitForSelector('[data-testid="guest-login-code"]', { timeout: 5000 }).catch(() => {});
  const panelText = await page.locator('[data-testid="guest-login-code"]').innerText().catch(() => "");
  loginCode = (/(\d{3}) (\d{3})/.exec(panelText) ?? []).slice(1).join("");
  check("T16 生成 6 位一次性登录码（只显示一次 + 可复制）",
    /^\d{6}$/.test(loginCode) && /复制/.test(panelText), loginCode === "" ? panelText.replace(/\n/g, " | ") : loginCode);

  /* ── 3 换设备：用登录码登录 → 待批 → 停用 ─────────────────────────────
   *
   * **必须沿用同一个 context**：mock 的数据在 `localStorage`（一个浏览器 = 一台设备）。
   * 换 context 等于换了一台干净的设备，刚才生成的登录码根本不存在（2026-12-09 实测踩到）。
   * "换设备"在真实实现里是 httpOnly cookie 不在新设备上；这里用它自己的登出动作模拟。
   */
  await page.goto(`${APP_URL}/g/${CODE}`, { waitUntil: "networkidle" });
  await page.getByRole("tab", { name: "登录" }).click();
  await page.locator('[data-testid="guest-username"]').fill("小明");
  await page.locator('[data-testid="guest-email"]').fill("ming@example.com");
  await page.locator('[data-testid="guest-login-code"]').fill(loginCode);
  await page.locator('[data-testid="guest-submit"]').click();
  await page.waitForSelector('[data-testid="guest-home"]', { timeout: 8000 }).catch(() => {});
  check("T17 用户名+邮箱+登录码能登录（换设备）", await exists(page, '[data-testid="guest-home"]'));

  // 同一枚码不能再用
  await page.getByRole("button", { name: "登出" }).click();
  await page.waitForTimeout(500);
  await page.locator('[data-testid="guest-username"]').fill("小明");
  await page.locator('[data-testid="guest-email"]').fill("ming@example.com");
  await page.locator('[data-testid="guest-login-code"]').fill(loginCode);
  await page.locator('[data-testid="guest-submit"]').click();
  await page.waitForSelector('[data-testid="guest-error"]', { timeout: 8000 }).catch(() => {});
  const reuseText = await page.locator('[data-testid="guest-error"]').innerText().catch(() => "");
  check("T18 登录码只能用一次（复用报错且文案可行动）", /登录码/.test(reuseText), reuseText.replace(/\n/g, " | "));

  // 停用用户：先说清楚"被停用"
  await page.locator('[data-testid="guest-username"]').fill("老张");
  await page.locator('[data-testid="guest-email"]').fill("zhang@example.com");
  await page.locator('[data-testid="guest-login-code"]').fill("123456");
  await page.locator('[data-testid="guest-submit"]').click();
  await page.waitForSelector('[data-testid="guest-disabled"]', { timeout: 8000 }).catch(() => {});
  check("T19 已停用账号落到「账号已停用」屏", await exists(page, '[data-testid="guest-disabled"]'));

  await context.close();
}

/* ── 4 待批准 / 手机几何 ────────────────────────────────────────────── */
{
  const context = await contextFor();
  const page = await context.newPage();
  await page.goto(`${APP_URL}/g/${CODE}`, { waitUntil: "networkidle" });
  // 待批访客：先用主人侧给他一枚登录码
  await mockOwnerApi(page);
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForTimeout(500);
  await page.locator('nav[aria-label="左侧图标轨"] button[aria-label="设置"]').click();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    [...document.querySelectorAll('nav[aria-label="设置分区"] button')]
      .find((entry) => (entry.innerText ?? "").includes("访客"))?.click();
  });
  await page.waitForSelector('[data-testid="guest-admin"]', { timeout: 8000 });
  const pendingRow = page.locator('[data-testid="guest-user-row"]').filter({ hasText: "待批访客" }).first();
  await pendingRow.getByRole("button", { name: "生成登录码" }).click();
  await page.waitForSelector('[data-testid="guest-login-code"]', { timeout: 5000 });
  const pendingCode = (/(\d{3}) (\d{3})/.exec(await page.locator('[data-testid="guest-login-code"]').innerText()) ?? [])
    .slice(1).join("");
  await page.goto(`${APP_URL}/g/${CODE}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(600);
  if (await exists(page, '[data-testid="guest-home"]')) await page.getByRole("button", { name: "登出" }).click();
  await page.getByRole("tab", { name: "登录" }).click();
  await page.locator('[data-testid="guest-username"]').fill("待批访客");
  await page.locator('[data-testid="guest-email"]').fill("pending@example.com");
  await page.locator('[data-testid="guest-login-code"]').fill(pendingCode);
  await page.locator('[data-testid="guest-submit"]').click();
  await page.waitForSelector('[data-testid="guest-pending"]', { timeout: 8000 }).catch(() => {});
  check("T20 需要批准的账号落到「等待批准」屏（有重新检查）",
    (await exists(page, '[data-testid="guest-pending"]')) && (await page.getByRole("button", { name: "重新检查" }).count()) === 1);
  await context.close();
}

for (const width of [390, 360]) {
  const context = await contextFor({ width, height: 844 });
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
      .map((element) => `${(element.innerText || element.getAttribute("aria-label") || element.getAttribute("name") || "").trim().slice(0, 10)} ${Math.round(element.getBoundingClientRect().width)}×${Math.round(element.getBoundingClientRect().height)}`),
  }));
  check(`T21 [${width}] 访客页无横向溢出`, metrics.overflow <= 0, `overflow=${metrics.overflow}`);
  check(`T22 [${width}] 可点元素 ≥44`, metrics.small.length === 0, metrics.small.slice(0, 4).join(" | "));
  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败：${failed.map((entry) => entry.name).join("、")}`);
  process.exitCode = 1;
}
