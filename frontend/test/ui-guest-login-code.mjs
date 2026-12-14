#!/usr/bin/env node
/**
 * 「生成登录码」按钮定位契约（R2-125 · 缺陷 3）。
 *
 * 锁什么：`[data-testid="guest-login-code-generate"]` 存在且可见——E2E（e2e:r2 条 4：登出→
 * 登录码重登→进房）用它替代文案定位；文案「生成登录码」会漂，testid 是契约。
 *
 * 走法（UI 是用户唯一路径）：真后端建邀请码（先开 agent 对外开关，照 guest-m1 的配方）
 * → node fetch 注册访客（不进浏览器 cookie jar，页面保持主人身份）→ 设置 → 访客分区
 * → 用户行出现 → 断言 testid 按钮可见。
 *
 * 运行（只跑这一条契约，不全跑）：
 *   node frontend/test/run-isolated.mjs --seed frontend/test/ui-guest-login-code.mjs
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";

// 与 ui-contract.mjs 同一条加载链（playwright-core 是仓库依赖，不回退机器缓存）。
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "../../frontend/node_modules/playwright-core/index.js"),
  join(HERE, "../../node_modules/playwright-core/index.js"),
].filter(Boolean);

function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (existsSync(candidate)) return createRequire(import.meta.url)(candidate);
  }
  throw new Error(`找不到 playwright-core（找过：${PLAYWRIGHT_CANDIDATES.join(", ")}）`);
}

const failures = [];
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`  ✔ ${name}`);
  } else {
    failures.push(`${name}${detail === "" ? "" : ` —— ${detail}`}`);
    console.error(`  ✘ ${name}${detail === "" ? "" : ` —— ${detail}`}`);
  }
}

/** node 侧 fetch 的基址：localhost 可能解析到 ::1，强制 127.0.0.1（loopback 匿名房主判定）。 */
const API_BASE = APP_URL.replace("localhost", "127.0.0.1");

async function main() {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(8000);

  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });

  // fixture：真链路建码 + 注册（照 guest-m1 配方：选 agent → 开对外 → 建码 → 注册）。
  const agents = await (await fetch(`${API_BASE}/api/agents`)).json();
  const agentId = agents.items?.[0]?.id;
  check("fixture：实例里有 Agent", typeof agentId === "string" && agentId !== "", JSON.stringify(agents).slice(0, 160));
  if (agentId === undefined) { await browser.close(); return finish(); }

  const projects = await (await fetch(`${API_BASE}/api/agents/${agentId}/projects`)).json();
  const projectId = projects.items?.[0]?.id;
  check("fixture：Agent 有项目", typeof projectId === "string" && projectId !== "", JSON.stringify(projects).slice(0, 160));

  await fetch(`${API_BASE}/api/agents/${agentId}/external`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });

  const created = await (await fetch(`${API_BASE}/api/guest/invites`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ note: "登录码定位契约", allowed: [{ agentId, projectId }] }),
  })).json();
  const inviteCode = created?.code;
  check("fixture：邀请码创建（有 code）", typeof inviteCode === "string" && inviteCode !== "", JSON.stringify(created).slice(0, 160));

  const registered = await (await fetch(`${API_BASE}/api/guest/register`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: inviteCode, username: "登录码契约员", email: "login-code@example.com" }),
  })).json();
  check("fixture：访客注册成功", Boolean(registered?.user?.id), JSON.stringify(registered).slice(0, 160));

  // 打开设置 → 访客分区 → 用户行 → 断言 testid 按钮。
  await page.evaluate(() => {
    document.querySelector('nav[aria-label="左侧图标轨"] button[aria-label="设置"]')?.click();
  });
  await page.getByTestId("settings-surface").waitFor({ state: "visible" });
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('nav[aria-label="设置分区"] button')].find((b) => (b.innerText ?? "").includes("访客"));
    btn?.click();
  });
  await page.getByTestId("guest-user-row").waitFor({ state: "visible" });

  const generate = page.getByTestId("guest-login-code-generate");
  await generate.waitFor({ state: "visible" });
  check("「生成登录码」按钮可被 testid 定位（guest-login-code-generate）", await generate.isVisible());
  check("按钮可用（未禁用）", await generate.isEnabled());
  check("按钮就是这一行的动作（行内出现）", (await page.getByTestId("guest-user-row").getByTestId("guest-login-code-generate").count()) === 1);

  await browser.close();
  return finish();
}

function finish() {
  if (failures.length > 0) {
    console.error(`\nui-guest-login-code：${failures.length} 条红`);
    process.exit(1);
  }
  console.log("\nui-guest-login-code：全绿");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
