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

/** 已注册用户（#152）：gu3 注册了但没会话（验收 3）；gu4 的邀请码不含 lifeosagent（验收 4）。 */
const USERS = [
  { id: "gu1", inviteId: "gi_x", username: "小明", email: "ming@example.com", status: "active", createdAt: iso(30 * 24 * 60 * 60 * 1000), lastSeenAt: iso(10 * 60 * 1000) },
  { id: "gu2", inviteId: "gi_y", username: "老张", email: "zhang@example.com", status: "active", createdAt: iso(20 * 24 * 60 * 60 * 1000), lastSeenAt: iso(5 * 60 * 60 * 1000) },
  { id: "gu3", inviteId: "gi_z", username: "小陈", email: "chen@example.com", status: "active", createdAt: iso(2 * 24 * 60 * 60 * 1000) },
  { id: "gu4", inviteId: "gi_w", username: "小李", email: "li@example.com", status: "active", createdAt: iso(1 * 24 * 60 * 60 * 1000) },
  { id: "gu5", inviteId: "gi_x", username: "老周", email: "zhou@example.com", status: "disabled", createdAt: iso(5 * 24 * 60 * 60 * 1000), disabledAt: iso(1 * 24 * 60 * 60 * 1000) },
  { id: "gu6", inviteId: "gi_y", username: "小吴", email: "wu@example.com", status: "pending", createdAt: iso(2 * 60 * 60 * 1000) },
];
/** 邀请码（#152 join 用）：gi_z 只开放给 lifeosagent（小陈显示）；gi_w 开放给不在列表里的 ag3（小李哪都不显示，且 ag2 真 0 访客）。 */
const INVITES = [
  { id: "gi_x", code: "AXQM9XPW4TRZ", allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 60 * 60 * 1000), uses: 1, createdAt: iso(30 * 24 * 60 * 60 * 1000) },
  { id: "gi_y", code: "BYQM9XPW4TRZ", allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 60 * 60 * 1000), uses: 1, createdAt: iso(20 * 24 * 60 * 60 * 1000) },
  { id: "gi_z", code: "CZQM9XPW4TRZ", allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 60 * 60 * 1000), uses: 1, createdAt: iso(2 * 24 * 60 * 60 * 1000) },
  { id: "gi_w", code: "DWQM9XPW4TRZ", allowed: [{ agentId: "ag3", projectId: "workspace" }], readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 60 * 60 * 1000), uses: 1, createdAt: iso(1 * 24 * 60 * 60 * 1000) },
];
/** 待批准（T-A5）：gr1 挂在本 Agent 会话 gs_a1 上；gr2 挂在别的 Agent 的会话上——只该显示 1 条。 */
const PENDING = [
  { id: "gr1", sessionId: "gs_a1", text: "帮我看看这个", state: "pending", createdAt: iso(20 * 60 * 1000), user: { id: "gu1", username: "小明" }, invite: { id: "gi_x", note: null } },
  { id: "gr2", sessionId: "gs_other", text: "别家的回复", state: "pending", createdAt: iso(15 * 60 * 1000), user: { id: "gu4", username: "小李" }, invite: { id: "gi_w", note: null } },
];

const browser = await chromium.launch({ headless: true });

async function bootstrap(page, { ownerFail = false, empty = false } = {}) {
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  let failedOnce = false;
  /** 重拉计数（T11/T12/T13 的打桩断言用）；lastAgentQuery 记录 sessions 最近一次带的 ?agent=（T-A1）。 */
  const state = { sessionsLoads: 0, repliesLoads: 0, lastAgentQuery: undefined };
  const AGENT = { schemaVersion: 1, id: "lifeosagent", name: "Life OS Agent", defaultProjectId: "workspace" };
  const AGENT2 = { schemaVersion: 1, id: "ag2", name: "Second Agent", defaultProjectId: "workspace" };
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
    if (path === "/api/agents") return json(route, { items: [AGENT, AGENT2] });
    if (path === "/api/entities") return json(route, { items: [AGENT, AGENT2].map((entry) => ({ ...entry, kind: "ai" })) });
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
      const url = new URL(route.request().url());
      state.lastAgentQuery = url.searchParams.get("agent");
      if (ownerFail && !failedOnce) { failedOnce = true; return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "internal", message: "读不到访客会话" } }) }); }
      // ag2 没有任何访客会话（验收 1/2 的 mock 侧）；lifeosagent 返回全量夹具。
      return json(route, { items: empty || state.lastAgentQuery === "ag2" ? [] : ROWS });
    }
    // 待批准子块（T3）也会拉；这里带两条（gr1 挂本 Agent 会话、gr2 挂别家），前端该只显示 gr1（T-A5）。
    if (path === "/api/guest/replies" && route.request().method() === "GET") {
      state.repliesLoads += 1;
      return json(route, { items: empty ? [] : PENDING });
    }
    if (path === "/api/guest/users") return json(route, { items: empty ? [] : USERS });
    if (path === "/api/guest/invites") return json(route, { items: empty ? [] : INVITES });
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
  // 152：头部计数是访客人数（小明 + 老张 + 小陈 + 老周 = 4）；用户行只给用户名/会话数/状态点。
  check("T2 组头显示访客人数（4）", /访客/.test(headerText) && /4/.test(headerText), headerText.replace(/\n/g, " | "));

  await page.waitForSelector('[data-testid="guest-owner-user"]', { timeout: 8000 }).catch(() => {});
  const userCount = await page.locator('[data-testid="guest-owner-user"]').count();
  check("T3 展开组 → 用户列表（4 人）", userCount === 4, `${userCount} 人`);

  // T-A7（2026-12-15 追加）：用户行收紧为「N 条 / 还没开始」，不再有「最近 X」（时间在会话行里）。
  const rowText = await page.locator('[data-testid="guest-owner-group"]').innerText();
  check("T-A7 用户行无「最近」（只用户名+条数+状态点）", !/最近/.test(rowText) && /2 条/.test(rowText), rowText.replace(/\n/g, " | ").slice(0, 140));

  // T-A5（#152）：待批准只计当前 Agent 会话上的（gr1 挂 gs_a1 显示；gr2 挂 gs_other 不显示）。
  const pendingCount = await page.locator('[data-testid="guest-pending-count"]').innerText().catch(() => "");
  check("T-A5 待批准只计本 Agent 会话的（1 条）", pendingCount.trim() === "1", `count=${pendingCount}`);

  const bodyText = await page.locator('[data-testid="guest-owner-group"]').innerText();
  check("T4 不显示邀请码明文（只有用户名）", /小明/.test(bodyText) && !/inv_x|inv_y|gi_w/.test(bodyText), bodyText.replace(/\n/g, " | ").slice(0, 120));
  // 验收 3/4（#152）：注册了没会话的小陈显示「还没开始」；邀请码不含本 Agent 的小李不出现。
  check("T-A3 无会话用户显示「还没开始」", /小陈/.test(bodyText) && /还没开始/.test(bodyText), bodyText.replace(/\n/g, " | ").slice(0, 160));
  check("T-A4 邀请码不含本 Agent 的用户不出现", !/小李/.test(bodyText), bodyText.replace(/\n/g, " | ").slice(0, 160));
  // 2026-12-15 architect 拍板：不列 disabled（设置里看全量）；pending 列且带「待批准」。
  check("T-A6 disabled 用户不出现（老周）", !/老周/.test(bodyText), bodyText.replace(/\n/g, " | ").slice(0, 140));
  const wuRow = await page.locator('[data-testid="guest-owner-user"][data-user-id="gu6"]').innerText().catch(() => "");
  check("T-A6a pending 用户出现且带「待批准」标记", /小吴/.test(wuRow) && /待批准/.test(wuRow), wuRow.replace(/\n/g, " | "));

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
  await page.waitForSelector('[data-testid="guest-owner-user"]', { timeout: 8000 }).catch(() => {});
  const stillShown = await page.locator('[data-testid="guest-owner-user"]').count();
  check("T12 重拉是静默的（列表不清空、不闪骨架）", stillShown === 4, `${stillShown} 人`);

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
  check("T10 重试后恢复出用户", (await page.locator('[data-testid="guest-owner-user"]').count()) === 4);
  await context.close();
}

/* #152 验收 1/2/6：切到没有访客的 Agent → 组整组消失；请求必须带 ?agent=。 */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const state = await bootstrap(page);
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-owner-group"]', { timeout: 8000 }).catch(() => {});
  check("T-A1 访客会话请求带 ?agent=lifeosagent", state.lastAgentQuery === "lifeosagent", `agent=${state.lastAgentQuery}`);
  // 切到第二个 Agent（ag2：mock 里 0 会话、邀请码也不含它）。
  await page.locator('[data-shot-mask="agent-rows"] [role="button"]').nth(1).click();
  await page.waitForSelector('[data-testid="guest-owner-group"]', { state: "detached", timeout: 8000 }).catch(() => {});
  const gone = await page.locator('[data-testid="guest-owner-group"]').count();
  check("T-A2 切到无访客的 Agent → 组整组消失（验收 1/6）", gone === 0 && state.lastAgentQuery === "ag2", `group=${gone} agent=${state.lastAgentQuery}`);
  // 切回 lifeosagent → 组回来，仍是那 3 人（验收 2）。
  await page.locator('[data-shot-mask="agent-rows"] [role="button"]').first().click();
  await page.waitForSelector('[data-testid="guest-owner-user"]', { timeout: 8000 }).catch(() => {});
  const back = await page.locator('[data-testid="guest-owner-user"]').count();
  check("T-A2a 切回 lifeosagent → 组回来（4 人，验收 2）", back === 4 && state.lastAgentQuery === "lifeosagent", `users=${back} agent=${state.lastAgentQuery}`);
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

/* 6 设置·访客：三块（对外开关 / 邀请码 / 访客用户）——W10 已删审计整块 */
async function openGuestSection(page, calls) {
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    if (path === "/api/guest/invite/__probe__") return json(route, { valid: true, reason: null });
    if (path === "/api/agents") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" }] });
    if (path === "/api/entities") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" }].map((entry) => ({ ...entry, kind: "ai" })) });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [{ id: "workspace", name: "workspace", isDefault: true }] });
    if (/\/groups$/.test(path)) return json(route, { items: [] });
    if (/\/sessions$/.test(path) && !path.startsWith("/api/guest")) return json(route, { items: [] });
    if (path === "/api/guest/invites") return json(route, { items: [{ id: "inv_x", code: "K7QM9XPW4TRZ", note: "邀请码甲", allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], readOnly: true, autoReply: true, requireApproval: false, expiresAt: NOW, uses: 1, createdAt: NOW }] });
    if (path === "/api/guest/users") return json(route, { items: [{ id: "gu-1", inviteId: "inv_x", username: "小明", email: "ming@example.com", status: "active", createdAt: NOW }] });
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
  await page.waitForSelector('[data-testid="guest-admin"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(500);
}

{
  // W10：审计已从设置里删除 —— 面板只剩三块，且没有任何「审计/活动/历史」字样或 testid。
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  await openGuestSection(page, []);
  const panel = await page.evaluate(() => {
    const root = document.querySelector('[data-testid="guest-admin"]');
    const text = root?.innerText ?? "";
    const sections = [...(root?.querySelectorAll("section") ?? [])].map((node) => node.getAttribute("data-testid"));
    return {
      text,
      sections,
      switch_: document.querySelector('[data-testid="guest-agent-switch-lifeosagent"]')?.getAttribute("aria-checked") ?? "",
    };
  });
  check("T17 访客面板只剩三块（对外开关 / 邀请码 / 访客用户）",
    JSON.stringify(panel.sections) === JSON.stringify(["guest-agents-card", "guest-invites-card", "guest-users-card"]),
    JSON.stringify(panel.sections));
  check("T18 面板上没有任何「审计 / 活动 / 历史」字样",
    !/审计|活动|历史/.test(panel.text), panel.text.replace(/\n/g, " | ").slice(0, 140));
  check("T18a 面板正常渲染（不是错误态，开关可操作）",
    !/加载失败|渲染出错/.test(panel.text) && panel.switch_ !== "",
    `switch=${panel.switch_}`);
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
    if (path === "/api/entities") return json(route, { items: [{ ...AGENT, external: { enabled } }].map((entry) => ({ ...entry, kind: "ai" })) });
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
  // W10：先点开关再打开访客面板 —— 面板仍正常渲染（三块都在、开关回显「已开放」），
  // 判据不再依赖审计存在（审计已从设置删除）。
  const panelText = await page.locator('[data-testid="guest-admin"]').innerText().catch(() => "");
  const panelSections = await page.locator('[data-testid="guest-admin"] section').evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid")));
  check("T37a 点过开关后打开访客面板不崩（三块都在、无错误态）",
    !/加载失败|渲染出错/.test(panelText)
    && JSON.stringify(panelSections) === JSON.stringify(["guest-agents-card", "guest-invites-card", "guest-users-card"]),
    `${JSON.stringify(panelSections)} | ${panelText.replace(/\n/g, " | ").slice(0, 100)}`);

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
