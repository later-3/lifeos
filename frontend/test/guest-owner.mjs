#!/usr/bin/env node
/**
 * 主人侧「访客」组（0039 · T4b/c 重构后）的界面契约。
 *
 * 锁什么：
 * 1. 左栏「访客」组**按邀请码分组**：组名 `name ?? note ?? 「未命名组」`（不显示 12 位码）；
 *    **room-only 码（allowed=[]）的组照常出现**——那是旧 allowedIds 判据的坑（A6 活性判据）；
 * 2. 组面板只读（用户列表 + 指路设置）；组头 hover **设置/删除**：设置=打开设置·邀请码并展开编辑，
 *    删除=revoke（文案照实「已登录的人当前会话仍可用」，不承诺"不能再登录"）；
 * 3. 取数**全局**（sessions 不带 ?agent=）；待批准去 agent 化；disabled 不列（去设置看全量）；
 * 4. 点会话 → 现有普通 session 视图；空态/错态（带重试）；
 * 5. 设置→访客的「添加用户」表单：选码 + username + email → POST /api/guest/users →
 *    201 上屏；400/404/409 错误可读。
 *
 * 运行：`node frontend/test/run-isolated.mjs frontend/test/guest-owner.mjs`
 * 数据全部 route-mock（0071 后端契约照抄：POST /users、invite.name）。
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
  {
    // 小李的会话挂在**别的 Agent**（ag3）上——0039 组是全局的，跨 Agent 也要看得到、点得开。
    sessionId: "gs_r1", agentId: "ag3",
    title: { raw: "房间里的讨论", display: "房间里的讨论" },
    project: { id: "workspace", name: "workspace" },
    task: null, peer: null,
    counts: { user: 1, assistant: 0, toolResult: 0, system: 0, total: 1 },
    time: { createdAt: iso(2 * 60 * 60 * 1000), firstMessageAt: iso(2 * 60 * 60 * 1000), lastMessageAt: iso(2 * 60 * 60 * 1000), lastActivityAt: iso(2 * 60 * 60 * 1000), fileModifiedAt: iso(2 * 60 * 60 * 1000) },
    activity: { state: "idle" }, isDefault: false,
    guest: { userId: "gu4", inviteId: "gi_w", createdAt: iso(1 * 24 * 60 * 60 * 1000), lastActiveAt: iso(2 * 60 * 60 * 1000), username: "小李" },
  },
];

/** 已注册用户（归属判据 = user.inviteId === invite.id，0039 唯一判据）。 */
const USERS = [
  { id: "gu1", inviteId: "gi_x", username: "小明", email: "ming@example.com", status: "active", createdAt: iso(30 * 24 * 60 * 60 * 1000), lastSeenAt: iso(10 * 60 * 1000), scopes: [{ agentId: "lifeosagent", projectId: "workspace" }], role: "viewer", rooms: [] },
  { id: "gu2", inviteId: "gi_y", username: "老张", email: "zhang@example.com", status: "active", createdAt: iso(20 * 24 * 60 * 60 * 1000), lastSeenAt: iso(5 * 60 * 60 * 1000), scopes: [{ agentId: "lifeosagent", projectId: "workspace" }], role: "viewer", rooms: [] },
  { id: "gu3", inviteId: "gi_z", username: "小陈", email: "chen@example.com", status: "active", createdAt: iso(2 * 24 * 60 * 60 * 1000), scopes: [{ agentId: "lifeosagent", projectId: "workspace" }], role: "viewer", rooms: [] },
  { id: "gu4", inviteId: "gi_w", username: "小李", email: "li@example.com", status: "active", createdAt: iso(1 * 24 * 60 * 60 * 1000), scopes: [{ agentId: "ag3", projectId: "workspace" }], role: "viewer", rooms: [] },
  { id: "gu5", inviteId: "gi_x", username: "老周", email: "zhou@example.com", status: "disabled", createdAt: iso(5 * 24 * 60 * 60 * 1000), disabledAt: iso(1 * 24 * 60 * 60 * 1000), scopes: [], role: "viewer", rooms: [] },
  { id: "gu6", inviteId: "gi_y", username: "小吴", email: "wu@example.com", status: "pending", createdAt: iso(2 * 60 * 60 * 1000), scopes: [], role: "viewer", rooms: [] },
];
/**
 * 邀请码（0039 join 用，0071 起 `name` 下发）：
 * - gi_x：**name「评审组」**（name 优先于 note）；
 * - gi_y：无 name 无 note → 「未命名组」（回退链第三档）；
 * - gi_z：note「试用组」（name 缺 → note）；
 * - gi_w：**room-only 码**（allowed=[] + rooms）+ name「房间组」——旧 allowedIds 判据会整组消失（A6 活性判据）。
 */
const INVITES = [
  { id: "gi_x", code: "AXQM9XPW4TRZ", name: "评审组", note: null, allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 60 * 60 * 1000), uses: 1, createdAt: iso(30 * 24 * 60 * 60 * 1000) },
  { id: "gi_y", code: "BYQM9XPW4TRZ", allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 60 * 60 * 1000), uses: 1, createdAt: iso(20 * 24 * 60 * 60 * 1000) },
  { id: "gi_z", code: "CZQM9XPW4TRZ", note: "试用组", allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 60 * 60 * 1000), uses: 1, createdAt: iso(2 * 24 * 60 * 60 * 1000) },
  { id: "gi_w", code: "DWQM9XPW4TRZ", name: "房间组", allowed: [], rooms: [{ roomId: "r1" }], readOnly: true, autoReply: true, requireApproval: false, expiresAt: iso(-7 * 24 * 60 * 60 * 1000), uses: 1, createdAt: iso(1 * 24 * 60 * 60 * 1000) },
];
/** 待批准（0039 全局化）：gr1 挂 gs_a1、gr2 挂 gs_other——两条都显示（按 Agent 裁的断言随 0039 作废）。 */
const PENDING = [
  { id: "gr1", sessionId: "gs_a1", text: "帮我看看这个", state: "pending", createdAt: iso(20 * 60 * 1000), user: { id: "gu1", username: "小明" }, invite: { id: "gi_x", note: null } },
  { id: "gr2", sessionId: "gs_other", text: "别家的回复", state: "pending", createdAt: iso(15 * 60 * 1000), user: { id: "gu4", username: "小李" }, invite: { id: "gi_w", note: null } },
];

const browser = await chromium.launch({ headless: true });

async function bootstrap(page, { ownerFail = false, empty = false, createUser = undefined } = {}) {
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  let failedOnce = false;
  /** 重拉计数（T11/T12/T13）；lastAgentQuery 记录 sessions 最近一次的 ?agent=（0039 后应为 null）。 */
  const state = { sessionsLoads: 0, repliesLoads: 0, lastAgentQuery: undefined, revokeCalls: [], createUserCalls: [] };
  const AGENT = { schemaVersion: 1, id: "lifeosagent", name: "Life OS Agent", defaultProjectId: "workspace" };
  const AGENT2 = { schemaVersion: 1, id: "ag2", name: "Second Agent", defaultProjectId: "workspace" };
  const AGENT3 = { schemaVersion: 1, id: "ag3", name: "Third Agent", defaultProjectId: "workspace" };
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
    const method = route.request().method();
    if (path === "/api/agents") return json(route, { items: [AGENT, AGENT2, AGENT3] });
    if (path === "/api/entities") return json(route, { items: [{ ...AGENT, kind: "ai" }, { schemaVersion: 1, id: "u-owner", name: "xu", kind: "human", isSelf: true }] });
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
      return json(route, { items: empty ? [] : ROWS });
    }
    if (path === "/api/guest/replies" && method === "GET") {
      state.repliesLoads += 1;
      return json(route, { items: empty ? [] : PENDING });
    }
    // 添加用户（0039 · T4b）：0071 契约——201 {user} / 400 / 404 invite_not_found / 409 invite_invalid / 409 user_exists。
    if (path === "/api/guest/users" && method === "POST") {
      const body = JSON.parse(route.request().postData() ?? "{}");
      state.createUserCalls.push(body);
      if (createUser !== undefined) return json(route, createUser.body ?? { error: { code: "user_exists", message: "用户名或邮箱已被使用" } }, createUser.status ?? 409);
      const user = { id: "gu_new", inviteId: body.inviteId, username: body.username, email: body.email, status: "active", createdAt: NOW };
      return json(route, { user }, 201);
    }
    if (/^\/api\/guest\/invites\/[^/]+\/revoke$/.test(path) && method === "POST") {
      const id = path.split("/")[4];
      state.revokeCalls.push(id);
      const invite = INVITES.find((entry) => entry.id === id);
      return json(route, { ...invite, revokedAt: NOW }, 200);
    }
    if (path === "/api/guest/users" && method === "GET") return json(route, { items: empty ? [] : USERS });
    if (path === "/api/guest/invites" && method === "GET") {
      // 撤销后组头要出现「已撤销」小标：返回把被撤销的码标上 revokedAt（revoke 的幂等回读）。
      const items = empty ? [] : INVITES.map((invite) => (state.revokeCalls.includes(invite.id) ? { ...invite, revokedAt: NOW } : invite));
      return json(route, { items });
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

  /* 0039 分组语义：四个码四个组；组名回退链与 room-only 码组 */
  const groupText = await page.locator('[data-testid="guest-owner-group"]').innerText();
  check("T2a 组名 name 优先（gi_x →「评审组」）", /评审组/.test(groupText), groupText.slice(0, 100).replace(/\n/g, " | "));
  check("T2b note 兜底（gi_z →「试用组」）", /试用组/.test(groupText));
  check("T2c 无 name 无 note →「未命名组」（gi_y）", /未命名组/.test(groupText));
  check("T2d room-only 码组照常出现（gi_w →「房间组」；旧 allowedIds 判据会整组消失）",
    (await page.locator('[data-testid="guest-invite-group-gi_w"]').count()) === 1);
  check("T2e 组名不显示 12 位码", !/AXQM9XPW4TRZ|BYQM9XPW4TRZ|CZQM9XPW4TRZ|DWQM9XPW4TRZ/.test(groupText));

  await page.waitForSelector('[data-testid="guest-owner-user"]', { timeout: 8000 }).catch(() => {});
  const userCount = await page.locator('[data-testid="guest-owner-user"]').count();
  check("T3 用户全列（5 = 小明/老张/小陈/小李/小吴；老周 disabled 不列）", userCount === 5, `${userCount} 人`);
  check("T3b 小李（room-only 码）在组里", /小李/.test(groupText));
  const xiaowuPending = await page.locator('[data-testid="guest-owner-user"][data-user-id="gu6"]').innerText();
  check("T3c pending 用户带「待批准」标", /待批准/.test(xiaowuPending), xiaowuPending.replace(/\n/g, " "));

  /* 取数全局：sessions 不带 ?agent=（T-A1 的取代） */
  check("T-H0 sessions 请求不带 ?agent=（0039 全局组）", state.lastAgentQuery === null || state.lastAgentQuery === undefined,
    `agent=${state.lastAgentQuery}`);

  /* 待批准全局化（T-A5 的取代）：gr1 + gr2 都显示 */
  const pendingCount = await page.locator('[data-testid="guest-pending-count"]').innerText().catch(() => "");
  check("T-A5g 待批准全局（2 条）", pendingCount.trim() === "2", `count=${pendingCount}`);

  /* 真形状回归（保留）：时间取 time.*；用户名来自注册表；空标题 → 「还没有消息」。
   * 0001 后：树是两层（人 → 共享 agents → 会话）——先展人，再展它的第一个 agent。 */
  const xiaomingRow = await page.locator('[data-testid="guest-owner-user"]').filter({ hasText: "小明" }).first();
  await xiaomingRow.getByRole("button").first().click();
  await page.waitForTimeout(300);
  await page.locator('[data-testid="guest-owner-user"]').filter({ hasText: "小明" }).first()
    .locator('[data-testid="guest-owner-agent"]').first().getByRole("button").first().click();
  await page.waitForTimeout(300);
  const sessionsText = await page.locator('[data-testid="guest-owner-group"]').innerText();
  check("T6a 会话时间来自 time.lastActivityAt", !/时间未知/.test(sessionsText) && /10分钟前/.test(sessionsText), sessionsText.replace(/\n/g, " | ").slice(0, 160));
  check("T6b 用户行显示注册表用户名", /小明/.test(sessionsText) && /老张/.test(sessionsText));
  await page.locator('[data-testid="guest-owner-user"]').filter({ hasText: "老张" }).first().getByRole("button").first().click();
  await page.waitForTimeout(300);
  await page.locator('[data-testid="guest-owner-user"]').filter({ hasText: "老张" }).first()
    .locator('[data-testid="guest-owner-agent"]').first().getByRole("button").first().click();
  await page.waitForTimeout(300);
  const zhangText = await page.locator('[data-testid="guest-owner-group"]').innerText();
  check("T6c 空标题显示「还没有消息」而不是 sessionId", /还没有消息/.test(zhangText) && !/gs_b1/.test(zhangText), zhangText.replace(/\n/g, " | ").slice(0, 160));

  /* 点跨 Agent 会话（小李、ag3）→ 现有 session 视图（agentFor 反查属主） */
  const liRow = await page.locator('[data-testid="guest-owner-user"]').filter({ hasText: "小李" }).first();
  await liRow.getByRole("button").first().click();
  await page.waitForTimeout(300);
  // 0001 后两层：展小李 → 展它的 agent（ag3）→ 会话语在 agent 下
  await page.locator('[data-testid="guest-owner-user"]').filter({ hasText: "小李" }).first()
    .locator('[data-testid="guest-owner-agent"]').first().getByRole("button").first().click();
  await page.waitForTimeout(300);
  await page.waitForTimeout(300);
  await page.locator('[data-testid="guest-owner-session"]').filter({ hasText: "房间里的讨论" }).first().click();
  await page.waitForTimeout(1200);
  const openedText = await page.locator("body").innerText();
  check("T7 点会话（跨 Agent）打开现有 session 视图", /访客的问题请回答/.test(openedText), openedText.replace(/\n/g, " | ").slice(0, 120));

  /* T11/T12/T13：focus 静默重拉、不可见不拉（语义保留，组是全局的） */
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-owner-user"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(400);
  const before = { sessions: state.sessionsLoads, replies: state.repliesLoads };
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  await page.waitForTimeout(600);
  const afterFocus = { sessions: state.sessionsLoads, replies: state.repliesLoads };
  check("T11 window.focus → 静默重拉", afterFocus.sessions > before.sessions && afterFocus.replies > before.replies,
    `${JSON.stringify(before)} → ${JSON.stringify(afterFocus)}`);
  const stillShown = await page.locator('[data-testid="guest-owner-user"]').count();
  check("T12 重拉是静默的（列表不清空）", stillShown === 5, `${stillShown} 人`);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(400);
  const afterHidden = { sessions: state.sessionsLoads, replies: state.repliesLoads };
  check("T13 页面不可见时不重拉", afterHidden.sessions === afterFocus.sessions && afterHidden.replies === afterFocus.replies,
    `${JSON.stringify(afterFocus)} → ${JSON.stringify(afterHidden)}`);

  /* 组头 hover 设置/删除：设置 → 设置·访客 + 展开该码编辑表单 */
  const giX = page.locator('[data-testid="guest-invite-group-gi_x"]');
  await giX.getByTestId("guest-invite-group-edit-gi_x").click();
  await page.waitForTimeout(600);
  const settingsShown = await page.evaluate(() => document.body.innerText.includes("访客"));
  const formShown = await page.locator('[data-testid="guest-invite-form"]').count();
  check("T-H1 组头「设置」→ 设置·访客 + 展开该码编辑表单", settingsShown && formShown === 1, `form=${formShown}`);
  await page.evaluate(() => document.body.innerText.length); // 保持页面活着

  /* 组头「删除」→ 确认框照实文案 → revoke → 组保留 + 已撤销小标 */
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-invite-group-gi_x"]', { timeout: 8000 }).catch(() => {});
  await page.getByTestId("guest-invite-group-revoke-gi_x").click();
  const dialogText = await page.locator("body").innerText();
  check("T-H2 删除确认文案照实（含 仍可用，不含 不能再登录）",
    /已登录的人当前会话仍可用/.test(dialogText) && !/不能再登录/.test(dialogText), dialogText.replace(/\n/g, " | ").slice(0, 160));
  await page.getByRole("button", { name: "撤销邀请码" }).click();
  await page.waitForTimeout(700);
  check("T-H3 revoke 请求打到该码", state.revokeCalls.includes("gi_x"), state.revokeCalls.join(","));
  const revokedBadge = await page.locator('[data-testid="guest-invite-group-gi_x"] [data-testid="guest-invite-group-revoked"]').count();
  check("T-H4 撤销后组保留 + 「已撤销」小标", revokedBadge === 1 && /小李|评审组/.test(await page.locator('[data-testid="guest-owner-group"]').innerText()));
  await context.close();
}

{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await bootstrap(page, { empty: true });
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-owner-group"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(600);
  // G10：全局 0 用户 + 0 待批准 → 整组不渲染（语义保留，判据随全局化）。
  const emptyGroup = await page.locator('[data-testid="guest-owner-group"]').count();
  check("T8 0 用户时不渲染访客组", emptyGroup === 0, `group=${emptyGroup}`);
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
  check("T10 重试后恢复出用户", (await page.locator('[data-testid="guest-owner-user"]').count()) === 5);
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

/* 6 设置→对外→访客：「添加用户」表单（0039 · T4b）——四态 */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  let createUserStatus = 201;
  let createUserBody = undefined;
  const state = await bootstrap(page, { createUser: undefined });
  // 把 createUser 的回包做成可变的：直接改 state 上的钩子（bootstrap 里读闭包变量，这里换一种：
  // 用 route 顺序——bootstrap 的 handler 先注册，无法覆盖；改为在 bootstrap 外再包一层拦截 POST。
  const createdUsers = [];
  await page.route((url) => {
    const path = new URL(url).pathname;
    return path === "/api/guest/users";
  }, async (route) => {
    const method = route.request().method();
    if (method === "GET") {
      // GET 也要含新建的用户（真实后端 POST 后 GET 会带回；夹具列表是静态的，这里动态拼）。
      return json(route, { items: [...USERS, ...createdUsers] });
    }
    const body = JSON.parse(route.request().postData() ?? "{}");
    state.createUserCalls.push(body);
    if (createUserStatus !== 201) return json(route, createUserBody, createUserStatus);
    const user = { id: "gu_new", inviteId: body.inviteId, username: body.username, email: body.email, status: "active", createdAt: NOW };
    createdUsers.push(user);
    return json(route, { user }, 201);
  });
  // 第二条 route 需要 json helper（上面闭包里没有）——这里自带。
  function json(route, body, status = 200) {
    return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  }
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  // 打开设置 → 访客节：点 rail 的「设置」
  await page.getByRole("button", { name: "设置" }).first().click();
  // 设置默认进「外观」节：先切到 对外 → 访客（T-H1 已锁组头设置能直达；这里走手动路径）。
  await page.getByRole("button", { name: "访客", exact: true }).click().catch(() => {});
  await page.getByTestId("guest-users-card").waitFor({ state: "visible", timeout: 8000 });

  await page.getByTestId("guest-add-user").click();
  const form = page.getByTestId("guest-add-user-form");
  await form.waitFor({ state: "visible", timeout: 5000 });

  // 空提交 → 本地提示（不发请求）
  const callsBefore = state.createUserCalls.length;
  await page.getByTestId("guest-add-user-submit").click();
  await page.waitForTimeout(300);
  const emptyError = await page.locator('[data-testid="guest-add-user-error"]').innerText().catch(() => "");
  check("A3a 空表单不发请求 + 本地可读提示", state.createUserCalls.length === callsBefore && emptyError.length > 0, emptyError);

  // 选码 + 填字段 → 201 → 用户上屏（访客用户列表刷新后出现）
  await page.getByTestId("guest-add-user-invite").selectOption("gi_x");
  await page.getByTestId("guest-add-user-username").fill("小新");
  await page.getByTestId("guest-add-user-email").fill("xin@example.com");
  await page.getByTestId("guest-add-user-submit").click();
  await page.waitForTimeout(700);
  const usersCardText = await page.getByTestId("guest-users-card").innerText();
  check("A3b 201 → 新用户出现在访客用户列表", /小新/.test(usersCardText), usersCardText.replace(/\n/g, " | ").slice(0, 120));

  // 错误态：409 user_exists → 行内可读（表单重新展开）
  createUserStatus = 409;
  createUserBody = { error: { code: "user_exists", message: "用户名或邮箱已被使用" } };
  await page.getByTestId("guest-add-user").click();
  await page.getByTestId("guest-add-user-invite").selectOption("gi_x");
  await page.getByTestId("guest-add-user-username").fill("小新");
  await page.getByTestId("guest-add-user-email").fill("xin@example.com");
  await page.getByTestId("guest-add-user-submit").click();
  const conflictError = await page.locator('[data-testid="guest-add-user-error"]').innerText().catch(() => "");
  check("A3c 409 user_exists → 行内可读", /已被使用/.test(conflictError), conflictError);

  // 404 invite_not_found + 400 + 409 invite_invalid 各验一次可读
  createUserStatus = 404; createUserBody = { error: { code: "invite_not_found", message: "找不到这个邀请码" } };
  await page.getByTestId("guest-add-user-submit").click();
  check("A3d 404 invite_not_found 可读", /找不到这个邀请码/.test(await page.locator('[data-testid="guest-add-user-error"]').innerText().catch(() => "")));
  // 必填（本地校验前置）：username 清空 → 本地提示，请求不出门（400 的服务端形状已被本地挡住——
  // 这是分层的正确形态：本地挡格式、服务端挡状态）。断言本地提示即可。
  await page.getByTestId("guest-add-user-username").fill("");
  await page.getByTestId("guest-add-user-submit").click();
  check("A3e username 必填（本地可读提示）", /必填/.test(await page.locator('[data-testid="guest-add-user-error"]').innerText().catch(() => "")));
  await page.getByTestId("guest-add-user-username").fill("小新");
  createUserStatus = 409; createUserBody = { error: { code: "invite_invalid", message: "邀请码已撤销" } };
  await page.getByTestId("guest-add-user-submit").click();
  check("A3f 409 invite_invalid 可读（撤销/过期/用尽）", /邀请码已撤销/.test(await page.locator('[data-testid="guest-add-user-error"]').innerText().catch(() => "")));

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
    if (path === "/api/entities") return json(route, { items: [{ ...AGENT, external: { enabled }, kind: "ai" }, { schemaVersion: 1, id: "u-owner", name: "xu", kind: "human", isSelf: true }] });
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
process.exit(failed.length > 0 ? 1 : 0);
