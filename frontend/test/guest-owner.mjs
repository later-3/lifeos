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

/* 6 审计（P3）：中文动作名 / 按邀请码过滤 / 空态 */
async function openGuestSection(page, calls, auditRows) {
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    if (path === "/api/guest/invite/__probe__") return json(route, { valid: true, reason: null });
    if (path === "/api/agents") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" }] });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [{ id: "workspace", name: "workspace", isDefault: true }] });
    if (/\/groups$/.test(path)) return json(route, { items: [] });
    if (/\/sessions$/.test(path) && !path.startsWith("/api/guest")) return json(route, { items: [] });
    if (path === "/api/guest/invites") return json(route, { items: [{ id: "inv_x", code: "K7QM9XPW4TRZ", note: "邀请码甲", allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], readOnly: true, autoReply: true, requireApproval: false, expiresAt: NOW, uses: 1, createdAt: NOW }] });
    if (path === "/api/guest/users") return json(route, { items: [{ id: "gu-1", inviteId: "inv_x", username: "小明", email: "ming@example.com", status: "active", createdAt: NOW }] });
    if (path === "/api/guest/audit") {
      calls.push(`AUDIT ${url.search}`);
      return json(route, { items: auditRows, total: auditRows.length });
    }
    if (path === "/api/guest/sessions") return json(route, { items: [] });
    if (path === "/api/guest/replies") return json(route, { items: [] });
    void method;
    return json(route, {});
  });
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForTimeout(500);
  await page.locator('nav[aria-label="左侧图标轨"] button[aria-label="设置"]').click();
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    [...document.querySelectorAll('nav[aria-label="设置分区"] button')].find((b) => (b.innerText ?? "").includes("访客"))?.click();
  });
  await page.waitForSelector('[data-testid="guest-audit-card"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(500);
}

{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  const calls = [];
  await openGuestSection(page, calls, [
    { id: "a1", action: "reply_approved", createdAt: new Date(NOW - 5 * 60 * 1000).toISOString(), userId: "gu-1", inviteId: "inv_x", sessionId: "gs_a1" },
    { id: "a2", action: "user_disabled", createdAt: new Date(NOW - 10 * 60 * 1000).toISOString(), userId: "gu-1", inviteId: "inv_x" },
    // 与码/会话无关的动作：后端写的是 null（43120 上崩掉访客面板的就是这种行）
    { id: "a3", action: "agent_external_changed", createdAt: new Date(NOW - 60 * 1000).toISOString(), userId: null, inviteId: null, sessionId: null },
  ]);
  const text = await page.locator('[data-testid="guest-audit-card"]').innerText();
  check("T17 审计列表渲染中文动作名（已批准 / 禁用用户）", /已批准/.test(text) && /禁用用户/.test(text), text.replace(/\n/g, " | ").slice(0, 120));
  check("T18 审计行带用户/邀请码/时间", /小明/.test(text) && /邀请码甲/.test(text), text.replace(/\n/g, " | ").slice(0, 120));
  // inviteId/userId/sessionId 为 null 的行必须正常渲染成「—」，不许把 null 传进 groupCode（43120 的面板崩溃）。
  check("T18a null 归属行正常渲染（显示 —，面板不崩）",
    /调整 Agent 对外开放/.test(text) && /—/.test(text) && !/面板加载失败|面板渲染出错/.test(text),
    text.replace(/\n/g, " | ").slice(0, 160));

  await page.locator('[data-testid="guest-audit-invite-filter"]').selectOption("inv_x");
  await page.waitForTimeout(600);
  const filtered = calls.filter((entry) => entry.startsWith("AUDIT ")).pop() ?? "";
  check("T19 按邀请码过滤 → 请求带 invite=inv_x", filtered.includes("invite=inv_x"), filtered);
  await context.close();
}

{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  await openGuestSection(page, [], []);
  const text = await page.locator('[data-testid="guest-audit-card"]').innerText();
  check("T20 审计空态", /还没有审计记录/.test(text), text.replace(/\n/g, " | ").slice(0, 80));
  await context.close();
}

/* 7 W7：对外开关刷新不回弹 + 创建邀请码带角色 */
{
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  let enabled = false;
  let createdBody = undefined;
  let invites = [];
  const AGENT = { schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" };
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    if (path === "/api/guest/invite/__probe__") return json(route, { valid: true, reason: null });
    if (path === "/api/agents" && method === "GET") return json(route, { items: [{ ...AGENT, external: { enabled } }] });
    if (/^\/api\/agents\/[^/]+\/external$/.test(path) && method === "PUT") {
      enabled = JSON.parse(route.request().postData() ?? "{}").enabled === true;
      return json(route, { ...AGENT, external: { enabled } });
    }
    if (path === "/api/agents/lifeosagent") return json(route, { ...AGENT, external: { enabled } });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [{ id: "workspace", name: "workspace", isDefault: true }] });
    if (/\/groups$/.test(path)) return json(route, { items: [] });
    if (path === "/api/guest/invites" && method === "GET") return json(route, { items: invites });
    if (path === "/api/guest/invites" && method === "POST") {
      createdBody = JSON.parse(route.request().postData() ?? "{}");
      const created = { id: "inv_new", code: "NEWCODE23456", role: createdBody.role ?? "viewer", allowed: createdBody.allowed ?? [], readOnly: true, autoReply: true, requireApproval: false, expiresAt: NOW, uses: 0, createdAt: NOW };
      invites = [created, ...invites];
      return json(route, created, 201);
    }
    if (path === "/api/guest/users") return json(route, { items: [] });
    if (path === "/api/guest/audit") {
      // 开关被点过 → 后端会写一条 inviteId=null 的 agent_external_changed（43120 面板崩溃的那类行）。
      const items = enabled ? [{ id: "a9", action: "agent_external_changed", createdAt: NOW, userId: null, inviteId: null, sessionId: null }] : [];
      return json(route, { items, total: items.length });
    }
    if (path === "/api/guest/sessions") return json(route, { items: [] });
    if (path === "/api/guest/replies") return json(route, { items: [] });
    return json(route, {});
  });
  const openSection = async () => {
    await page.waitForTimeout(400);
    await page.locator('nav[aria-label="左侧图标轨"] button[aria-label="设置"]').click();
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      [...document.querySelectorAll('nav[aria-label="设置分区"] button')].find((b) => (b.innerText ?? "").includes("访客"))?.click();
    });
    await page.waitForSelector('[data-testid="guest-admin"]', { timeout: 8000 });
    await page.waitForTimeout(400);
  };
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await openSection();
  await page.locator('[data-testid="guest-agent-switch-lifeosagent"]').click();
  await page.waitForTimeout(700);
  check("T36 开关初次点击后为开", (await page.locator('[data-testid="guest-agent-switch-lifeosagent"]').getAttribute("aria-checked")) === "true");

  await page.reload({ waitUntil: "networkidle" });
  await openSection();
  check("T37 agents 刷新/整页刷新后开关仍是「已开放」（不回弹）",
    (await page.locator('[data-testid="guest-agent-switch-lifeosagent"]').getAttribute("aria-checked")) === "true",
    `enabled(server)=${enabled}`);
  // Critical：先点开关再打开访客面板 → 审计里那条 null 归属的行不许把面板打崩。
  const panelText = await page.locator('[data-testid="guest-admin"]').innerText().catch(() => "");
  check("T37a 点过开关后打开访客面板不崩（无「面板加载失败」，审计显示 —）",
    !/面板加载失败|面板渲染出错/.test(panelText) && /调整 Agent 对外开放/.test(panelText),
    panelText.replace(/\n/g, " | ").slice(0, 160));

  // 创建 runner 码：角色选「可运行」，请求体必须带 role
  await page.locator('[data-testid="guest-create-invite"]').click();
  await page.waitForSelector('[data-testid="guest-invite-form"]');
  await page.locator('input[name="guest-note"]').fill("runner 码");
  await page.getByRole("button", { name: "可运行", exact: true }).click();
  await page.waitForTimeout(300);
  await page.locator('[data-testid="guest-scope-project"]').first().selectOption("workspace");
  await page.waitForTimeout(300);
  // W8：表单能力说明跟角色走，不得再出现「始终只读」（与可选角色矛盾）。表单还开着时断言。
  const summary = await page.locator('[data-testid="guest-role-summary"]').innerText().catch(() => "");
  const formText = await page.locator('[data-testid="guest-invite-form"]').innerText().catch(() => "");
  check("T40 角色说明按角色给（runner：能运行命令、不能改文件），全文无「始终只读」",
    /运行命令/.test(summary) && /不能改/.test(summary) && !/始终只读/.test(formText) && !/始终只读/.test(panelText),
    `summary=${summary} | formHasAlwaysReadOnly=${/始终只读/.test(formText)}`);
  await page.locator('[data-testid="guest-save-invite"]').click();
  await page.waitForTimeout(800);
  check("T38 创建 runner 码 → POST body 含 role:\"runner\"", createdBody?.role === "runner", JSON.stringify(createdBody).slice(0, 120));
  const rowsText = await page.locator('[data-testid="guest-invites-card"]').innerText();
  check("T39 列表显示角色（可运行）", /角色：可运行/.test(rowsText), rowsText.replace(/\n/g, " | ").slice(0, 120));

  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败：${failed.map((entry) => entry.name).join("、")}`);
  process.exitCode = 1;
}
