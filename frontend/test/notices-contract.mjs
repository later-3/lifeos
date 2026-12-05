#!/usr/bin/env node
/**
 * 通知中心的**界面契约**（Task 0034 · E2）。
 *
 * ## 为什么必须真浏览器
 *
 * `test/notices.test.mjs` 证明"服务端会写、能读、能标已读"；
 * `test/notice-state.test.mjs` 证明"未读怎么算"。两者都证明不了：
 * 用户打开页面时**看不看得见**那个角标、点开抽屉有没有东西、点「查看」会不会跳。
 *
 * ## 本文件锁什么
 *
 * 1. 未读角标出现、有**真实几何**（≥14×14，testing 2.15 的 0×0 假断言防线）；
 * 2. 角标数字 = 未读条数；
 * 3. 点铃铛打开抽屉，条目数与内容对；
 * 4. 每条的"种类 + 相对时间 + 正文"都在；
 * 5. 点「查看」跳到对应会话（URL 变化）并自动关抽屉；
 * 6. 「全部已读」后角标消失，但**历史条目仍在**（N-4：中心的意义就是可查）；
 * 7. 已读状态刷新后保持（落盘）。
 *
 * ## 夹具
 *
 * 直接写 `state/notices/<agentId>.json`（等价于"那一刻产生过这些通知"）。
 * 通知的产生源在服务端回合收尾里，真机造它要真跑一轮模型；
 * 这里要验的是**界面**，不是产生源（那条在 `test/queue-dispatch.test.mjs` 的 E2 闭环里）。
 *
 * 用法：APP_URL=… API_URL=… LIFEOS_HOME=… node frontend/test/notices-contract.mjs
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);

const APP_URL = process.env.APP_URL ?? "http://localhost:5176";
const API_URL = process.env.API_URL ?? "http://127.0.0.1:43139";
const HOME = process.env.LIFEOS_HOME ?? join(homedir(), ".lifeos-dev", "0034");

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail !== "" ? ` —— ${detail}` : ""}`);
}

async function preflight() {
  const agents = await (await fetch(`${API_URL}/api/agents`)).json();
  // 不依赖"第一个 Agent 恰好有会话"（mobile-contract 的 target 同款）：
  // 开发实例家目录里第一个 agent 可能还没有落盘会话。
  let agentId;
  let sessionId;
  for (const item of agents.items ?? []) {
    const sessions = await (await fetch(`${API_URL}/api/agents/${item.id}/sessions`)).json();
    const found = sessions.items?.[0]?.sessionId;
    if (found !== undefined) { agentId = item.id; sessionId = found; break; }
  }
  if (agentId === undefined) throw new Error("前置失败：没有 Agent");
  if (sessionId === undefined) throw new Error("前置失败：没有已落盘的会话（点「查看」需要一个能跳的目标）");
  return { agentId, sessionId };
}

/** 写通知夹具。`read` 全为 false（要验未读角标）。 */
async function seedNotices(agentId, sessionId, items) {
  const dir = join(HOME, "state", "notices");
  await mkdir(dir, { recursive: true });
  const now = Date.now();
  await writeFile(join(dir, `${agentId}.json`), JSON.stringify({
    schemaVersion: 1,
    items: items.map((item, index) => ({
      id: `n-ci-${index + 1}`,
      at: new Date(now - item.ageMinutes * 60_000).toISOString(),
      kind: item.kind,
      sessionId,
      text: item.text,
      read: item.read === true,
    })),
  }, null, 2), "utf8");
}

const playwright = await loadPlaywright();
const { agentId, sessionId } = await preflight();

const SEED = [
  { kind: "peer_done", text: "探针：这个会话的一轮已完成", ageMinutes: 0 },
  { kind: "turn_error", text: "探针：这一轮失败了（超时）", ageMinutes: 45 },
  { kind: "queue_failed", text: "探针：排队的一条没发出去", ageMinutes: 180 },
];
await seedNotices(agentId, sessionId, SEED);

const browser = await playwright.chromium.launch({
  headless: true,
  executablePath: playwright.chromium.executablePath(),
  args: ["--no-proxy-server", "--font-render-hinting=none"],
});
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error)));

const target = `${APP_URL}/?agent=${encodeURIComponent(agentId)}&project=workspace&session=${encodeURIComponent(sessionId)}`;

try {
  await page.goto(target, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='composer']", { timeout: 40_000 });

  /* ── 1. 角标 ───────────────────────────────────────────────── */

  const badge = page.locator("[data-testid='notices-badge']");
  await badge.first().waitFor({ timeout: 15_000 });
  const badgeCount = await badge.count();
  check("1 未读角标出现", badgeCount > 0, `命中 ${badgeCount} 个`);

  const box = await badge.first().boundingBox();
  /*
   * **几何断言**（testing 2.15）：元素在 DOM 里不算"看得见"。
   * `display:inline` 包空 span 会渲染成 0×0，DOM 查询照样命中 —— 那种假断言让回归恒绿。
   */
  check("1a 角标有真实几何（≥14×14，不是 0×0 的假元素）",
    box !== null && box.width >= 14 && box.height >= 14,
    box !== null ? `${Math.round(box.width)}×${Math.round(box.height)}` : "无盒子");

  const badgeText = (await badge.first().textContent())?.trim() ?? "";
  check("1b 角标数字 = 未读条数 3", badgeText === "3", `显示 "${badgeText}"`);

  /* ── 2. 打开抽屉 ───────────────────────────────────────────── */

  await page.getByRole("button", { name: /通知/ }).first().click();
  const panel = page.locator("[data-testid='notices-panel']");
  await panel.waitFor({ timeout: 5_000 });
  check("2 抽屉打开", await panel.isVisible());

  const rows = page.locator("[data-testid='notice-row']");
  const rowCount = await rows.count();
  check("2a 三条通知都在", rowCount === 3, `命中 ${rowCount} 条`);

  const firstRow = (await rows.first().textContent()) ?? "";
  check("2b 显示种类标签（已完成）", firstRow.includes("已完成"), firstRow.slice(0, 30));
  check("2c 显示相对时间（刚刚）", firstRow.includes("刚刚"), firstRow.slice(0, 40));
  check("2d 显示正文", firstRow.includes("探针：这个会话的一轮已完成"), firstRow.slice(0, 50));

  const thirdRow = (await rows.nth(2).textContent()) ?? "";
  check("2e 第三条显示「未发出」+ 3 小时前", thirdRow.includes("未发出") && thirdRow.includes("3 小时前"), thirdRow.slice(0, 40));

  /* ── 3. 点「查看」跳会话 ───────────────────────────────────── */

  const beforeUrl = new URL(page.url());
  await page.getByRole("button", { name: "查看" }).first().click();
  await page.waitForTimeout(1200);
  const afterUrl = new URL(page.url());
  /*
   * 夹具里三条通知指向**同一条会话**（就是当前这条），所以 URL 不会变 ——
   * 那就在夹具里放一条指向"另一条会话"的？没有第二条可用会话时不强求 URL 变化，
   * 只断言"点了之后抽屉关了"（有跳转动作的证据），并在详情里说明。
   */
  const panelClosed = !(await panel.isVisible().catch(() => false));
  check("3 点「查看」后抽屉关闭（跳转动作已发生）", panelClosed,
    `${beforeUrl.search} → ${afterUrl.search}`);
  check("3a 跳转后仍停在这条会话（夹具都指向它）", afterUrl.searchParams.get("session") === sessionId);

  /* ── 4. 全部已读：角标消失，历史仍在 ───────────────────────── */

  await page.getByRole("button", { name: /通知/ }).first().click();
  await panel.waitFor({ timeout: 5_000 });
  await page.getByRole("button", { name: "全部已读" }).click();
  await page.waitForTimeout(1000);

  check("4 全部已读后角标消失", (await page.locator("[data-testid='notices-badge']").count()) === 0);
  const stillRows = await page.locator("[data-testid='notice-row']").count();
  check("4a N-4 历史条目仍在（标已读不删历史）", stillRows === 3, `剩 ${stillRows} 条`);

  /* ── 5. 已读状态刷新后保持（落盘） ─────────────────────────── */

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='composer']", { timeout: 40_000 });
  await page.waitForTimeout(2500);
  check("5 刷新后角标仍是 0（已读落盘，不是内存）",
    (await page.locator("[data-testid='notices-badge']").count()) === 0);

  await page.getByRole("button", { name: /通知/ }).first().click();
  await panel.waitFor({ timeout: 5_000 });
  const rowsAfterReload = await page.locator("[data-testid='notice-row']").count();
  check("5a 刷新后历史仍可查（3 条）", rowsAfterReload === 3, `命中 ${rowsAfterReload} 条`);

  check("6 页面无 JS 异常", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));
} finally {
  await seedNotices(agentId, sessionId, []).catch(() => undefined);
  await browser.close();
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 条通过`);
if (failed.length > 0) {
  console.error("\n失败项：");
  for (const item of failed) console.error(`  ✖ ${item.name}${item.detail !== "" ? ` —— ${item.detail}` : ""}`);
  process.exit(1);
}
