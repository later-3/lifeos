#!/usr/bin/env node
/**
 * 访客身份抢占的逃生口（R2.1-133）· UI 契约（隔离实例 + 真 cookie）。
 *
 * 用户实机场景：同一浏览器先在 `/g/<code>` 注册过（服务端 Set-Cookie lifeos_guest），
 * 再打开 `/` —— 服务端身份是 guest（identity.ts:52-77 guest 判在 loopback 之前），
 * 壳照主人渲染、owner 接口全 403。主人壳要亮「回到主人」横幅，一键清 cookie 重载。
 *
 * 与 route-mock 的区别（guest-owner.mjs 那种）：这里走**真后端**的 Set-Cookie——
 * 验收 1/2 需要真 cookie（伪造身份验不了「服务端按 cookie 判 guest」这条链路）。
 *
 * 五条验收映射（01-background）：
 *   1 同一浏览器登过访客 → 打开 / 出横幅（文案 + 按钮）
 *   2 点「回到主人」→ POST /api/guest/logout 真发生；重载后 /api/me 不再 guest、横幅消失
 *   3 干净浏览器 → 先断言前置事实（/api/me = anonymous-local）再断言无横幅（防「环境没造出抢占」的假绿）
 *   4 /g/<code> 访客门户 → 不显示横幅（owner 分支结构性不渲染）
 *   5 横幅不自动消失 → 3 秒后仍在（与 toast 区分）
 *
 * 运行：`node frontend/test/run-isolated.mjs --seed frontend/test/ui-guest-hijack.mjs`
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_URL = process.env.APP_URL;
if (APP_URL === undefined || APP_URL === "") {
  console.error("需要 APP_URL（用 run-isolated.mjs 跑：node frontend/test/run-isolated.mjs --seed frontend/test/ui-guest-hijack.mjs）");
  process.exit(2);
}

// playwright-core 是仓库依赖（ui-contract.mjs 同一解析：不回退到机器相关缓存副本）。
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "../../frontend/node_modules/playwright-core/index.js"),
  join(HERE, "../../node_modules/playwright-core/index.js"),
].filter(Boolean);
const playwrightPath = PLAYWRIGHT_CANDIDATES.find((p) => existsSync(p));
if (playwrightPath === undefined) {
  console.error("找不到 playwright-core（frontend/node_modules/playwright-core）");
  process.exit(2);
}
const pw = await import(playwrightPath);
const { chromium } = pw.chromium !== undefined ? pw : pw.default;

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};
const BANNER = '[data-testid="guest-hijack-banner"]';
const BACK = '[data-testid="guest-hijack-back"]';

// —— 造邀请码（owner API：隔离实例 loopback + 未开登录 = anonymous-local 可用；失败即环境问题，先报红）——
// 先开 lifeosagent 的对外开关（agent_not_external 会拒建邀请码），再建码。
const extRes = await fetch(`${APP_URL}/api/agents/lifeosagent/external`, {
  method: "PUT",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ enabled: true }),
});
if (!extRes.ok) {
  console.error(`✖ 开对外开关失败：HTTP ${extRes.status}`);
  process.exit(1);
}
const inviteRes = await fetch(`${APP_URL}/api/guest/invites`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], note: "0025 逃生口 UI 契约", requireApproval: false }),
});
const invite = await inviteRes.json().catch(() => ({}));
if (!inviteRes.ok || typeof invite.code !== "string") {
  console.error(`✖ 造邀请码失败：HTTP ${inviteRes.status} ${JSON.stringify(invite).slice(0, 200)}`);
  process.exit(1);
}

const browser = await chromium.launch({ headless: true });

try {
  // ── 场景 A：同一浏览器登过访客（真 cookie）→ 打开 / ──
  const ctxA = await browser.newContext();
  const regRes = await ctxA.request.post(`${APP_URL}/api/guest/register`, {
    data: { code: invite.code, username: "小明", email: "ming@example.com" },
  });
  check("A0 前置：POST /api/guest/register 拿到真 Set-Cookie", regRes.ok(), `HTTP ${regRes.status()}`);
  const cookieHeader = regRes.headersArray().find((h) => h.name.toLowerCase() === "set-cookie")?.value ?? "";
  check("A0.1 前置：响应确实下发了访客 cookie", /lifeos_guest/i.test(cookieHeader));
  const meHijacked = await ctxA.request.get(`${APP_URL}/api/me`).then((r) => r.json());
  check("A0.2 前置：带 cookie 的 /api/me kind=guest（这就是抢占事实）", meHijacked.kind === "guest", `kind=${meHijacked.kind}`);

  const pageA = await ctxA.newPage();
  await pageA.goto(`${APP_URL}/`);
  await pageA.waitForSelector(BANNER, { timeout: 10_000 });

  // 验收 1：横幅出现，文案说清「你现在是访客身份」+ 有「回到主人」按钮
  const bannerText = await pageA.locator(BANNER).innerText();
  check("验收1 横幅出现且文案说清访客身份", bannerText.includes("你现在是访客身份"), bannerText.slice(0, 40));
  check("验收1 有「回到主人」按钮", await pageA.locator(BACK).isVisible());
  check("验收1 指路无痕窗口/另一档案", bannerText.includes("无痕窗口"));

  // 验收 5：不自动消失——3 秒后仍在（与 toast 区分；toast 早已消失）
  await pageA.waitForTimeout(3200);
  check("验收5 3 秒后横幅仍在（不是 toast）", await pageA.locator(BANNER).isVisible());

  // 横幅不遮顶栏：流内元素（position 非 fixed/absolute）且底缘不越过顶栏顶缘（0010 的教训）
  const geometry = await pageA.evaluate(() => {
    const banner = document.querySelector('[data-testid="guest-hijack-banner"]');
    const header = document.querySelector('[data-chat-column] header');
    if (banner === null || header === null) return null;
    const b = banner.getBoundingClientRect();
    const h = header.getBoundingClientRect();
    return { position: getComputedStyle(banner).position, bannerBottom: b.bottom, headerTop: h.top };
  });
  check("横幅是流内元素（非 fixed/absolute 浮层）", geometry !== null && geometry.position === "static", `position=${geometry?.position}`);
  check("横幅底缘不越过顶栏顶缘（不遮顶栏操作）", geometry !== null && geometry.bannerBottom <= geometry.headerTop + 1,
    `banner.bottom=${geometry?.bannerBottom.toFixed(1)} header.top=${geometry?.headerTop.toFixed(1)}`);

  // 验收 4：/g/<code> 访客门户不显示横幅（cookie 还在，正是"本来就在访客身份里"）
  await pageA.goto(`${APP_URL}/g/${invite.code}`);
  await pageA.waitForLoadState("domcontentloaded");
  check("验收4 访客门户不显示横幅", (await pageA.locator(BANNER).count()) === 0);

  // 回到主人壳（ cookie 仍被抢占），再点「回到主人」
  await pageA.goto(`${APP_URL}/`);
  await pageA.waitForSelector(BANNER, { timeout: 10_000 });

  // 验收 2：点「回到主人」→ 真 POST /api/guest/logout → 重载 → /api/me 不再 guest、横幅消失
  const logoutHappened = pageA.waitForRequest(
    (req) => req.url().includes("/api/guest/logout") && req.method() === "POST",
    { timeout: 8000 },
  ).then(() => true).catch(() => false);
  await pageA.locator(BACK).click();
  check("验收2 点按钮发出了 POST /api/guest/logout", await logoutHappened);
  await pageA.waitForSelector(BANNER, { state: "detached", timeout: 15_000 });
  await pageA.waitForTimeout(1500);
  check("验收2 重载后横幅消失", (await pageA.locator(BANNER).count()) === 0);
  const meAfter = await ctxA.request.get(`${APP_URL}/api/me`).then((r) => r.json());
  check("验收2 /api/me 不再是 guest（cookie 已清）", meAfter.kind === "anonymous-local", `kind=${meAfter.kind}`);
  await ctxA.close();

  // ── 场景 B：干净浏览器 → 先断言前置事实，再断言无横幅（防假绿，见 02-design 反串讲③）──
  const ctxB = await browser.newContext();
  const meClean = await ctxB.request.get(`${APP_URL}/api/me`).then((r) => r.json());
  check("验收3 前置事实：干净浏览器 /api/me kind=anonymous-local（环境真的没被抢）", meClean.kind === "anonymous-local", `kind=${meClean.kind}`);
  const pageB = await ctxB.newPage();
  await pageB.goto(`${APP_URL}/`);
  await pageB.waitForTimeout(2500);
  check("验收3 干净浏览器不出现横幅", (await pageB.locator(BANNER).count()) === 0);
  await ctxB.close();
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length === 0 ? 0 : 1);
