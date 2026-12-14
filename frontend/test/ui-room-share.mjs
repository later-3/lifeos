#!/usr/bin/env node
/**
 * 分享卡片失败可达 + 管理页房间码行分离（R2-fix-128 · 0023）的界面契约。
 *
 * D3 锁什么（failure 可达，不永转；三态互斥不动）：
 *   1. GET /share 500 → 错误条（failureTextOf 文案）+ 重试，**不是 spinner**；
 *   2. 点重试 → 请求次数 +1（三段等：等 count===1 → 点 → 等 count===2，
 *      防打开卡片的首载把计数撑成「修不修都绿」——architect 2026-12-14 拍板）；
 *   3. 403 → 「请求被拒绝」文案（信封原文可见），可行动，不转圈；
 *   4. 网络失败 → 「连不上后端」文案（architect 补充：500/403/网络三处各断一次，不只测 500）；
 *   5. 失败期间「还没有分享链接」这句确定性断言不出现（读不到就不该说没有）；
 *   6. 放行路由后重试 → 回到正常态（生成区恢复）；成功路径 empty/ready 不变；
 *   7. **失败态只给重试，生成区整块不渲染**（复检残余，2026-12-14）：未知状态下 POST 异设置
 *      会被后端判成轮换（撤旧建新）——断言整个失败回合后端没收到任何 POST/DELETE。
 *   403 用 route 注入而非第二个用户：隔离实例只有主人身份（ui-room-members 同款理由），
 *   注入的信封形状照真 API 抄（{error:{code,message}}，契约 v1.3），锁的是**失败种类**。
 *
 * D4 锁什么（房间码与普通码分离；**真链路不走 mock**——architect 拍板）：
 *   房码由 D3 成功路径里 UI「生成链接」真 POST 造出（同一隔离真后端）→ 管理列表里它
 *   看得出是房间码（房间链接标签 + 指路文案），**编辑/轮换/撤销三个钮都无**（逐个断，防
 *   「搬走入口」被部分验证），复制链接保留；普通码 UI 建出 → 三钮都在，真点编辑改备注
 *   → 保存 → 列表回显新备注（真 PATCH 零回归）。
 *
 * 用法：node frontend/test/run-isolated.mjs --seed frontend/test/ui-room-share.mjs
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
async function finish(browser) {
  if (browser !== undefined) await browser.close();
  if (failures.length > 0) {
    console.error(`\nui-room-share：${failures.length} 条红`);
    process.exit(1);
  }
  console.log("\nui-room-share：全绿");
  process.exit(0);
}

async function main() {
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(8000);

  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });

  // ── fixture：建房走 API（owner 身份；被测链路是卡片与列表，不是建房）。
  const created = await page.evaluate(async () => {
    const response = await fetch("/api/rooms", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "分享卡片契约房", agentIds: [] }),
    });
    if (!response.ok) return { ok: false, status: response.status };
    const body = await response.json();
    return { ok: true, id: body.room.id };
  });
  check("fixture：建房成功（owner 身份）", created.ok, JSON.stringify(created));
  if (!created.ok) return finish(browser);

  /* ── 成功路径控制组（验收「成功路径不变」的另一半）：真 GET 无链接 → empty；生成 → ready。 */
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${created.id}`).click();
  await page.getByTestId("room-view").waitFor({ state: "visible" });
  await page.getByTestId("room-share-entry").click();
  await page.getByTestId("room-share-empty").waitFor({ state: "visible" });
  check("成功路径：无链接 → empty（spinner 退场，empty 态可达）",
    (await page.getByTestId("room-share-loading").count()) === 0);
  await page.getByTestId("room-share-generate").click();
  await page.getByTestId("room-share-url").waitFor({ state: "visible" });
  const shareUrl = await page.getByTestId("room-share-url").inputValue();
  check("成功路径：生成后 ready（URL /g/<码>）", shareUrl.startsWith("/g/"), shareUrl);
  await page.keyboard.press("Escape");
  await page.getByTestId("room-share-entry").waitFor({ state: "visible" });

  // ── fixture：失败段用一间**无链接**的房——「生成区藏/恢复」要在真实空态房上断（有链接房的
  //    失败恢复会落到 ready，混入另一种分支）。这间房在失败回合内不建链接，管理页也不会多一行。
  const failRoom = await page.evaluate(async () => {
    const response = await fetch("/api/rooms", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "失败态契约房", agentIds: [] }),
    });
    if (!response.ok) return { ok: false, status: response.status };
    const body = await response.json();
    return { ok: true, id: body.room.id };
  });
  check("fixture：失败段建房（无链接）", failRoom.ok, JSON.stringify(failRoom));
  if (!failRoom.ok) return finish(browser);

  /* ── D3：失败注入（route 层；只拦失败房的 GET）。写操作（POST/DELETE）**计数不拦**：
      判据 2 要的是「后端一次写都没收到」——UI 若发了写，计数非零即红，且真链路照常可见。 */
  let shareGetCount = 0;
  let shareWriteCount = 0;
  let failMode = "pass"; // "500" | "403" | "network" | "pass"
  await page.route("**/api/rooms/*/share", async (route) => {
    const request = route.request();
    if (!request.url().includes(`/${failRoom.id}/share`)) return route.fallback();
    if (request.method() !== "GET") { shareWriteCount += 1; return route.fallback(); }
    if (failMode === "pass") return route.fallback();
    shareGetCount += 1;
    if (failMode === "500") {
      return route.fulfill({ status: 500, contentType: "application/json",
        body: JSON.stringify({ error: { code: "internal", message: "模拟后端错误" } }) });
    }
    if (failMode === "403") {
      return route.fulfill({ status: 403, contentType: "application/json",
        body: JSON.stringify({ error: { code: "forbidden", message: "非房主不能读分享链接" } }) });
    }
    return route.abort("connectionrefused");
  });
  /** 三段等的中段：等计数到 target（首载会把计数先撑到 1，点击前后必须分段断）。 */
  const waitCount = async (target) => {
    for (let i = 0; i < 100; i += 1) {
      if (shareGetCount >= target) return true;
      await page.waitForTimeout(100);
    }
    return false;
  };
  /** 首载落定：dev StrictMode 把挂载 effect 跑两遍 → 首载可能两条 GET（main.tsx:80；prod 不双跑）。
   *  先让计数停止变化再取基线，重试后断「恰好 +1」——防首载被算进重试的假绿，不依赖 dev/prod 差异。 */
  const waitSettled = async () => {
    let current = shareGetCount;
    for (;;) {
      await page.waitForTimeout(400);
      if (shareGetCount === current) return current;
      current = shareGetCount;
    }
  };

  failMode = "500";
  // 进失败房再开卡片：无链接房 + 首载即失败 = 「状态未知 + 表单在场」的原始事故形态。
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${failRoom.id}`).click();
  await page.getByTestId("room-view").waitFor({ state: "visible" });
  await page.getByTestId("room-share-entry").click();
  const dialog = page.getByRole("dialog", { name: /分享链接/ });
  await dialog.waitFor({ state: "visible" });
  check("D3-1 首载 GET 已发出（count=1）", await waitCount(1), `count=${shareGetCount}`);
  const baseline = await waitSettled();
  await page.getByTestId("room-share-loading").waitFor({ state: "detached" }).catch(() => {});
  const text500 = await dialog.innerText();
  check("D3-1 500 → 错误条（failureTextOf：后端报错 HTTP 500）+ 重试，不是 spinner",
    text500.includes("后端报错（HTTP 500）") && text500.includes("重试")
      && (await page.getByTestId("room-share-loading").count()) === 0,
    text500.replace(/\n/g, " | ").slice(0, 160));
  check("D3-1b 失败期间不出现「还没有分享链接」确定性断言", !text500.includes("还没有分享链接"), text500.slice(0, 80));
  check("D3-1c 失败态只给重试（判据 1）：生成按钮/设置区/空态块整块不渲染，重试钮恰一个",
    (await page.getByTestId("room-share-generate").count()) === 0
      && (await page.getByTestId("room-share-empty").count()) === 0
      && (await dialog.locator('select[name="room-share-days"]').count()) === 0
      && (await dialog.getByRole("button", { name: "重试" }).count()) === 1,
    `generate=${await page.getByTestId("room-share-generate").count()} retry=${await dialog.getByRole("button", { name: "重试" }).count()}`);

  await dialog.getByRole("button", { name: "重试" }).click();
  let expected = baseline + 1;
  check("D3-2 点重试 → 请求次数 +1（基线落定后点，恰好 +1；三段等）",
    await waitCount(expected) && shareGetCount === expected, `baseline=${baseline} count=${shareGetCount}`);
  await page.getByTestId("room-share-loading").waitFor({ state: "detached" }).catch(() => {});
  const text500b = await dialog.innerText();
  check("D3-2b 重试仍失败 → 错误条持续可行动（不落空态、不永转），生成区仍不在场",
    text500b.includes("后端报错（HTTP 500）") && (await page.getByTestId("room-share-loading").count()) === 0
      && (await page.getByTestId("room-share-generate").count()) === 0,
    text500b.replace(/\n/g, " | ").slice(0, 120));

  failMode = "network";
  await dialog.getByRole("button", { name: "重试" }).click();
  expected += 1;
  check("D3-3 网络失败请求已发出（恰好 +1）", await waitCount(expected) && shareGetCount === expected, `count=${shareGetCount}`);
  await page.getByTestId("room-share-loading").waitFor({ state: "detached" }).catch(() => {});
  const textNet = await dialog.innerText();
  check("D3-3 网络失败 → 连不上后端文案（failureTextOf network 分支）",
    textNet.includes("连不上后端"), textNet.replace(/\n/g, " | ").slice(0, 120));

  failMode = "403";
  await dialog.getByRole("button", { name: "重试" }).click();
  expected += 1;
  check("D3-4 403 请求已发出（恰好 +1）", await waitCount(expected) && shareGetCount === expected, `count=${shareGetCount}`);
  await page.getByTestId("room-share-loading").waitFor({ state: "detached" }).catch(() => {});
  const text403 = await dialog.innerText();
  check("D3-4 403 → 请求被拒绝文案 + 信封原文可见（非 owner 也可行动，不转圈）",
    text403.includes("请求被拒绝（HTTP 403") && text403.includes("非房主不能读分享链接"),
    text403.replace(/\n/g, " | ").slice(0, 160));

  failMode = "pass";
  await dialog.getByRole("button", { name: "重试" }).click();
  await page.getByTestId("room-share-empty").waitFor({ state: "visible" });
  const textOk = await dialog.innerText();
  check("D3-5 放行后重试 → 恢复正常空态，生成区回来了（判据 2 前半），错误条退场",
    (await page.getByTestId("room-share-generate").count()) === 1
      && !textOk.includes("后端报错") && !textOk.includes("连不上后端") && !textOk.includes("请求被拒绝"),
    textOk.replace(/\n/g, " | ").slice(0, 120));
  check("D3-5b 整个失败回合（4 次失败 GET + 1 次恢复）后端没收到任何 POST/DELETE（判据 2 后半：无意轮换不可能发生）",
    shareWriteCount === 0, `writes=${shareWriteCount}`);
  await page.keyboard.press("Escape");
  await page.getByTestId("room-share-entry").waitFor({ state: "visible" });
  await page.unroute("**/api/rooms/*/share");

  /* ── D4：管理页混排列表（真后端；房码来自上面 UI 生成的真 POST）。 */
  await page.locator('nav[aria-label="左侧图标轨"] button[aria-label="设置"]').click();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    [...document.querySelectorAll('nav[aria-label="设置分区"] button')]
      .find((button) => (button.innerText ?? "").includes("访客"))?.click();
  });
  await page.waitForSelector('[data-testid="guest-admin"]', { timeout: 8000 });
  const roomRow = page.locator('[data-testid="guest-invite-room-row"]');
  await roomRow.waitFor({ state: "visible" });
  const roomRowText = await roomRow.innerText();
  check("D4-1 房码行看得出是房间码（房间链接标签 + 指路文案，不是默默少按钮）",
    roomRowText.includes("房间链接") && roomRowText.includes("这里只展示"),
    roomRowText.replace(/\n/g, " | ").slice(0, 140));
  for (const name of ["编辑", "轮换", "撤销"]) {
    check(`D4-2 房码行无「${name}」钮（400 源头与语义相反的轮换都被搬走）`,
      (await roomRow.getByRole("button", { name }).count()) === 0);
  }
  check("D4-3 房码行保留「复制链接」（同一条 /g/<码>，无语义分叉）",
    (await roomRow.getByRole("button", { name: "复制链接" }).count()) === 1);

  // 普通码：UI 建出（真 POST），三钮都在。
  await page.locator('[data-testid="guest-agent-switch-lifeosagent"]').click();
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="guest-create-invite"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  await page.locator('[data-testid="guest-create-invite"]').click();
  await page.waitForSelector('[data-testid="guest-invite-form"]');
  await page.locator('input[name="guest-note"]').fill("普通契约码");
  await page.locator('[data-testid="guest-scope-project"]').first().selectOption("workspace");
  await page.locator('[data-testid="guest-save-invite"]').click();
  const normalRow = page.locator('[data-testid="guest-invite-row"]');
  await normalRow.waitFor({ state: "visible" });
  for (const name of ["编辑", "轮换", "撤销", "复制链接"]) {
    check(`D4-4 普通码行有「${name}」钮`, (await normalRow.getByRole("button", { name }).count()) >= 1);
  }

  // 编辑零回归（真 PATCH + 真回读）：改备注 → 保存 → 列表回显。
  await normalRow.getByRole("button", { name: "编辑" }).click();
  await page.waitForSelector('[data-testid="guest-invite-form"]');
  const noteInput = page.locator('input[name="guest-note"]');
  const noteBefore = await noteInput.inputValue();
  check("D4-5 编辑表单回显原备注", noteBefore === "普通契约码", noteBefore);
  await noteInput.fill("改过的备注");
  await page.locator('[data-testid="guest-save-invite"]').click();
  await page.waitForSelector('[data-testid="guest-invite-form"]', { state: "detached" });
  await page.waitForTimeout(600);
  const normalRowText = await normalRow.innerText();
  check("D4-6 保存后列表回显新备注（普通码编辑零回归）",
    normalRowText.includes("改过的备注"), normalRowText.replace(/\n/g, " | ").slice(0, 140));

  await finish(browser);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
