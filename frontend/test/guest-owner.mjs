#!/usr/bin/env node
/**
 * 主人侧「访客」组（场景一 M2d）的界面契约。
 *
 * 锁什么：
 * 1. 左栏有「访客」组，计数 = owner API 的会话数；展开是**用户**，再展开是**会话**（按日期分桶）；
 * 2. 行里只有用户名/会话信息，**不出现邀请码明文**；
 * 3. 点一条会话 → 走现有普通 session 视图（能读到那条会话的消息）；
 * 4. 空态、错态（带重试）。
 *
 * 运行：`APP_URL=http://localhost:5176 node frontend/test/guest-owner.mjs`
 * 数据全部 route-mock（owner API 在 M2a 后端里，M2d 只做前端）。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const { chromium } = pw;
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const NOW = Date.now();
const iso = (ms) => new Date(NOW - ms).toISOString();
const ROWS = [
  // **照真 API 抄**（2026-12-09 从 43135 curl 到的形状；C4 同款：夹具不自己编字段）。
  {
    sessionId: "gs_a1", agentId: "lifeosagent",
    title: { raw: "怎么开始看这个项目", display: "怎么开始看这个项目" },
    project: { id: "workspace", name: "workspace" },
    task: null, peer: null,
    counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
    time: { createdAt: iso(3 * 60 * 60 * 1000), firstMessageAt: iso(3 * 60 * 60 * 1000), lastMessageAt: iso(10 * 60 * 1000), lastActivityAt: iso(10 * 60 * 1000), fileModifiedAt: iso(10 * 60 * 1000) },
    activity: { state: "idle" }, isDefault: false,
    guest: { userId: "gu1", inviteId: "gi_x", createdAt: iso(30 * 24 * 60 * 60 * 1000), lastActiveAt: iso(10 * 60 * 1000), username: "小明" },
  },
  {
    sessionId: "gs_a2", agentId: "lifeosagent",
    title: { raw: "昨天的那个问题", display: "昨天的那个问题" },
    project: { id: "workspace", name: "workspace" },
    task: null, peer: null,
    counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
    time: { createdAt: iso(30 * 60 * 60 * 1000), firstMessageAt: iso(30 * 60 * 60 * 1000), lastMessageAt: iso(26 * 60 * 60 * 1000), lastActivityAt: iso(26 * 60 * 60 * 1000), fileModifiedAt: iso(26 * 60 * 60 * 1000) },
    activity: { state: "idle" }, isDefault: false,
    guest: { userId: "gu1", inviteId: "gi_x", createdAt: iso(30 * 24 * 60 * 60 * 1000), lastActiveAt: iso(10 * 60 * 1000), username: "小明" },
  },
  {
    sessionId: "gs_b1", agentId: "lifeosagent",
    // 空标题：显示「还没有消息」，不显示 sessionId（真后端 title.display 可能为空）
    title: { raw: "", display: "" },
    project: { id: "workspace", name: "workspace" },
    task: null, peer: null,
    counts: { user: 0, assistant: 0, toolResult: 0, system: 0, total: 0 },
    time: { createdAt: iso(6 * 60 * 60 * 1000), firstMessageAt: iso(6 * 60 * 60 * 1000), lastMessageAt: iso(5 * 60 * 60 * 1000), lastActivityAt: iso(5 * 60 * 60 * 1000), fileModifiedAt: iso(5 * 60 * 60 * 1000) },
    activity: { state: "idle" }, isDefault: false,
    guest: { userId: "gu2", inviteId: "gi_y", createdAt: iso(30 * 24 * 60 * 60 * 1000), lastActiveAt: iso(5 * 60 * 60 * 1000), username: "老张" },
  },
];

const browser = await chromium.launch({ headless: true });

async function bootstrap(page, { ownerFail = false, empty = false } = {}) {
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  let failedOnce = false;
  /** 重拉计数（T11/T12/T13 的打桩断言用）。 */
  const state = { sessionsLoads: 0, repliesLoads: 0 };
  const AGENT = { schemaVersion: 1, id: "lifeosagent", name: "Life OS Agent", defaultProjectId: "workspace" };
  const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
  const row = {
    sessionId: "gs_a1", title: { raw: "怎么开始看这个项目", display: "怎么开始看这个项目" }, project: PROJECT,
    task: null, peer: null, counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
    time: { createdAt: iso(3 * 60 * 60 * 1000), lastActivityAt: iso(10 * 60 * 1000), fileModifiedAt: iso(10 * 60 * 1000) },
    activity: { state: "idle" }, isDefault: false,
  };
  await page.route((url) => {
    const path = new URL(url).pathname;
    return path.startsWith("/api/") && !path.startsWith("/api/guest/invite/");
  }, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/agents") return json(route, { items: [AGENT] });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
    if (/\/groups$/.test(path)) return json(route, { items: [{ project: PROJECT, sessions: [row] }] });
    if (/\/sessions\/[^/]+$/.test(path) && path.startsWith("/api/agents/")) {
      return json(route, {
        messages: [{ id: "m1", role: "user", text: "访客的问题请回答", blocks: [{ type: "text", text: "访客的问题请回答" }] }],
        meta: { running: false },
      });
    }
    if (path === "/api/guest/sessions") {
      state.sessionsLoads += 1;
      if (ownerFail && !failedOnce) { failedOnce = true; return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "读不到访客会话" } }) }); }
      return json(route, { items: empty ? [] : ROWS });
    }
    // 待批准子块（T3）也会拉；这里没有回复数据，只计数（T11 要断言它跟着重拉）。
    if (path === "/api/guest/replies" && route.request().method() === "GET") {
      state.repliesLoads += 1;
      return json(route, { items: [] });
    }
    return json(route, { items: [] });
  });
  return state;
}

{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const state = await bootstrap(page);
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-owner-group"]', { timeout: 8000 }).catch(() => {});
  check("T1 左栏出现「访客」组", (await page.locator('[data-testid="guest-owner-group"]').count()) === 1);

  const headerText = await page.locator('[data-testid="guest-owner-header"]').innerText().catch(() => "");
  check("T2 组头显示计数（3）", /访客/.test(headerText) && /3/.test(headerText), headerText.replace(/\n/g, " | "));

  await page.waitForSelector('[data-testid="guest-owner-user"]', { timeout: 8000 }).catch(() => {});
  const userCount = await page.locator('[data-testid="guest-owner-user"]').count();
  check("T3 展开组 → 用户列表（2 人）", userCount === 2, `${userCount} 人`);

  const bodyText = await page.locator('[data-testid="guest-owner-group"]').innerText();
  check("T4 不显示邀请码明文（只有用户名）", /小明/.test(bodyText) && !/inv_x|inv_y/.test(bodyText), bodyText.replace(/\n/g, " | ").slice(0, 120));

  // 展开小明 → 会话（今天/昨天）
  await page.locator('[data-testid="guest-owner-user"]').filter({ hasText: "小明" }).first().getByRole("button").first().click();
  await page.waitForSelector('[data-testid="guest-owner-session"]', { timeout: 8000 }).catch(() => {});
  const sessionCount = await page.locator('[data-testid="guest-owner-session"]').count();
  const sessionsText = await page.locator('[data-testid="guest-owner-group"]').innerText();
  check("T5 展开用户 → 会话列表（2 条）", sessionCount === 2, `${sessionCount} 条`);
  check("T6 按日期分桶（今天/昨天）", /今天/.test(sessionsText) && /昨天/.test(sessionsText), sessionsText.replace(/\n/g, " | ").slice(0, 160));
  // 真形状回归（C4 同款）：时间取 time.*，不能是「时间未知」；用户名来自 guest.username。
  check("T6a 会话时间来自 time.lastActivityAt（不是「时间未知」）",
    !/时间未知/.test(sessionsText) && /10分钟前/.test(sessionsText), sessionsText.replace(/\n/g, " | ").slice(0, 160));
  check("T6b 用户行显示 guest.username", /小明/.test(sessionsText) && /老张/.test(sessionsText), sessionsText.replace(/\n/g, " | ").slice(0, 160));
  // 空标题 → 「还没有消息」，不显示 sessionId（展开老张那一条）
  await page.locator('[data-testid="guest-owner-user"]').filter({ hasText: "老张" }).first().getByRole("button").first().click();
  await page.waitForTimeout(300);
  const zhangText = await page.locator('[data-testid="guest-owner-group"]').innerText();
  check("T6c 空标题显示「还没有消息」而不是 sessionId", /还没有消息/.test(zhangText) && !/gs_b1/.test(zhangText), zhangText.replace(/\n/g, " | ").slice(0, 160));

  // 点会话 → 现有普通 session 视图
  await page.locator('[data-testid="guest-owner-session"]').first().click();
  await page.waitForTimeout(1200);
  const openedText = await page.locator("body").innerText();
  check("T7 点会话打开现有 session 视图（读到消息）", /访客的问题请回答/.test(openedText), openedText.replace(/\n/g, " | ").slice(0, 120));

  /*
   * T11/T12（2026-12-09 演示卡住）：访客在另一台设备上新建会话/发消息时后端不广播，
   * 主界面必须在 focus / 可见时**静默重拉**；页面不可见时不拉（不空转）。
   */
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-owner-user"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(400);
  const before = { sessions: state.sessionsLoads, replies: state.repliesLoads };
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  await page.waitForTimeout(600);
  const afterFocus = { sessions: state.sessionsLoads, replies: state.repliesLoads };
  check("T11 window.focus → 静默重拉访客列表与待批准",
    afterFocus.sessions > before.sessions && afterFocus.replies > before.replies,
    `${JSON.stringify(before)} → ${JSON.stringify(afterFocus)}`);
  const stillShown = await page.locator('[data-testid="guest-owner-user"]').count();
  check("T12 重拉是静默的（列表不清空、不闪骨架）", stillShown === 2, `${stillShown} 人`);

  // 页面不可见 → visibilitychange 不触发重拉
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(400);
  const afterHidden = { sessions: state.sessionsLoads, replies: state.repliesLoads };
  check("T13 页面不可见时不重拉", afterHidden.sessions === afterFocus.sessions && afterHidden.replies === afterFocus.replies,
    `${JSON.stringify(afterFocus)} → ${JSON.stringify(afterHidden)}`);

  await context.close();
}

{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await bootstrap(page, { empty: true });
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-owner-group"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(600);
  // G10（收口 T2）：0 条会话时**整组不渲染**（未使用该功能的人看不到空「访客」）。
  const emptyGroup = await page.locator('[data-testid="guest-owner-group"]').count();
  check("T8 0 条会话时不渲染访客组", emptyGroup === 0, `group=${emptyGroup}`);
  await context.close();
}

{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await bootstrap(page, { ownerFail: true });
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-owner-error"]', { timeout: 8000 }).catch(() => {});
  check("T9 错态可见并带重试", (await page.locator('[data-testid="guest-owner-error"]').count()) === 1);
  await page.getByRole("button", { name: "重试" }).first().click();
  await page.waitForSelector('[data-testid="guest-owner-user"]', { timeout: 8000 }).catch(() => {});
  check("T10 重试后恢复出用户", (await page.locator('[data-testid="guest-owner-user"]').count()) === 2);
  await context.close();
}

/* 5 访客链接：纯函数（回环 → LAN / 非回环原样 / 无 LAN 保留回环） */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await bootstrap(page);
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  const links = await page.evaluate(async () => {
    const mod = await import("/src/api/guest.ts");
    return {
      loopbackLan: mod.guestLinkOf({ code: "ABCD2345", origin: "http://127.0.0.1:43135", lanList: ["172.20.10.10"] }),
      external: mod.guestLinkOf({ code: "ABCD2345", origin: "http://10.0.0.5:43135", lanList: ["172.20.10.10"] }),
      loopbackEmpty: mod.guestLinkOf({ code: "ABCD2345", origin: "http://localhost:43135", lanList: [] }),
    };
  });
  check("T14 回环 + 有 LAN → 用 LAN 地址（带端口）", links.loopbackLan === "http://172.20.10.10:43135/g/ABCD2345", links.loopbackLan);
  check("T15 非回环 → 原样用当前 origin", links.external === "http://10.0.0.5:43135/g/ABCD2345", links.external);
  check("T16 回环 + 空 LAN 列表 → 保留回环（不编假地址）", links.loopbackEmpty === "http://localhost:43135/g/ABCD2345", links.loopbackEmpty);
  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败：${failed.map((entry) => entry.name).join("、")}`);
  process.exitCode = 1;
}
