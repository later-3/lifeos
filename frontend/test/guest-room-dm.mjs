#!/usr/bin/env node
/**
 * 0037 · 客侧私聊入口 + 打开会话按 agentId + 文案（reviewer 0010 A-7 / B-5 / 3c）。
 *
 * 锁什么（界面契约断言到几何/文本，testing 2.15）：
 * 1. A1 入口：客侧房间成员抽屉里 **agent 行有「私聊」、user/房主行没有**；
 *    点 agent 的私聊 → `POST /api/rooms/:id/dm {agentId}` → 打开会话（guest-conversation）。
 * 2. A1 失败态：/dm 回 403 → `guest-room-dm-error` 横幅可读可关，不静默。
 * 3. A2 打开按 agentId：打开的是 agent 乙的私聊 →
 *    ① 标题 = 打开时随带的成员显示名（房间私聊不在访客普通列表，guestTitleOf 查不到 → meta 兜底）；
 *    ② `sendFocus` 的 agentId 与 sessionId 对得上（旧实现拿 agents[0]+新 sessionId 发焦点）。
 * 4. A3 文案：访客的房间会话抽屉空态**不含「公屏」**（3c：公屏只房主可见）。
 *
 * 运行：`node frontend/test/run-isolated.mjs frontend/test/guest-room-dm.mjs`
 *（全 route-mock，不起后端；与 guest-shell.mjs 同一形态）。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const { chromium } = pw;
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const NOW = new Date().toISOString();
const USER = { id: "gu-1", inviteId: "gi-1", username: "小明", email: "ming@example.com", status: "active", createdAt: NOW };

/** 房间：房主 + 我 + 两个 agent 成员（agent-b 的 displayName 是「助手乙」，标题断言用它）。 */
function roomFixture() {
  return {
    id: "r1", title: "评审房", ownerUserId: "u-owner", speakMode: "all", createdAt: NOW,
    members: [
      { principalType: "user", principalId: "u-owner", role: "owner", joinedAt: NOW, displayName: "房主" },
      { principalType: "user", principalId: "gu-1", role: "member", joinedAt: NOW, displayName: "小明" },
      { principalType: "agent", principalId: "lifeosagent", role: "member", joinedAt: NOW, displayName: "Life Agent" },
      { principalType: "agent", principalId: "agent-b", role: "member", joinedAt: NOW, displayName: "助手乙" },
    ],
    messages: [],
    readSeq: {},
  };
}

/** 全 route-mock（与 guest-shell.mjs 同形态）：双 agent scopes + 一间房；/dm 行为可注入。 */
async function mockApi(page, calls, options = {}) {
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  const dmStatus = options.dmStatus ?? 201;
  const dmBody = options.dmBody ?? { sessionId: "dm_b", reused: false };
  const sessionItems = options.sessionItems ?? [];
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    calls.push(path);
    if (path === "/api/guest/invite/__probe__") return json(route, { valid: true, reason: null });
    if (path === "/api/guest/me") return json(route, { user: USER, invite: { id: "gi-1", note: "邀请", expiresAt: NOW } });
    if (path === "/api/guest/scopes") {
      return json(route, { items: [
        { agentId: "lifeosagent", agentName: "Life Agent", projectId: "workspace", projectName: "workspace" },
        { agentId: "agent-b", agentName: "助手乙", projectId: "workspace", projectName: "workspace" },
      ] });
    }
    if (path === "/api/guest/sessions" && route.request().method() === "GET") return json(route, { items: [] });
    if (/^\/api\/guest\/sessions\/[^/]+\/messages$/.test(path) && route.request().method() === "GET") return json(route, { items: [] });
    if (path === "/api/guest/replies") return json(route, { items: [] });
    if (path === "/api/events/focus" && route.request().method() === "PUT") {
      calls.push(`FOCUS ${route.request().postData() ?? ""}`);
      return json(route, {});
    }
    if (path === "/api/rooms") return json(route, { items: [{ id: "r1", title: "评审房", createdAt: NOW }] });
    if (path === "/api/rooms/r1/dm" && route.request().method() === "POST") {
      calls.push(`DM ${route.request().postData() ?? ""}`);
      return json(route, dmBody, dmStatus);
    }
    if (path === "/api/rooms/r1/sessions") return json(route, { items: sessionItems });
    if (path === "/api/rooms/r1/messages" && route.request().method() === "GET") return json(route, { items: [] });
    if (path === "/api/rooms/r1/messages" && route.request().method() === "POST") return json(route, { message: {} });
    if (path === "/api/rooms/r1/read") return json(route, { cursor: { consumerType: "user", consumerId: "gu-1", readSeq: 0 } });
    if (path === "/api/rooms/r1") return json(route, { room: roomFixture() });
    if (path === "/api/fs/roots") return json(route, { roots: [] });
    if (path === "/api/agents") return json(route, { items: [] });
    if (path === "/api/entities") return json(route, { items: [].map((entry) => ({ ...entry, kind: "ai" })) });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    return json(route, {});
  });
}

/** 访客登录并等到房间视图（默认进房：room 检测到且未 dismiss）。 */
async function bootGuestRoom(browser, calls, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  await mockApi(page, calls, options);
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "networkidle" });
  await page.getByTestId("guest-room").waitFor({ state: "visible", timeout: 15000 });
  return { context, page };
}

const browser = await chromium.launch({ headless: true });

/* 1 A1：agent 行有「私聊」，user/房主行没有；点 agent-b → POST /dm → 打开会话 */
{
  const calls = [];
  const { context, page } = await bootGuestRoom(browser, calls);
  await page.getByTestId("guest-room-members").click();
  await page.getByTestId("room-members-list").waitFor({ state: "visible", timeout: 5000 });
  const dmAgentA = await page.getByTestId("room-member-dm-lifeosagent").count();
  const dmAgentB = await page.getByTestId("room-member-dm-agent-b").count();
  const dmOwner = await page.getByTestId("room-member-dm-u-owner").count();
  const dmMe = await page.getByTestId("room-member-dm-gu-1").count();
  check("T1a agent 行有「私聊」，user/房主行没有",
    dmAgentA === 1 && dmAgentB === 1 && dmOwner === 0 && dmMe === 0,
    `agentA=${dmAgentA} agentB=${dmAgentB} owner=${dmOwner} me=${dmMe}`);

  await page.getByTestId("room-member-dm-agent-b").click();
  const dmCall = calls.find((entry) => entry.startsWith("DM "));
  check("T1b 点私聊 → POST /dm {agentId: agent-b}", dmCall === "DM {\"agentId\":\"agent-b\"}", dmCall ?? "无请求");

  await page.getByTestId("guest-conversation").waitFor({ state: "visible", timeout: 5000 });
  const title = await page.locator('[data-testid="guest-conversation"] h1').innerText();
  check("T2a 标题随开随带（成员显示名，不是「对话」/uuid）", title === "助手乙", title);
  const focusCalls = calls.filter((entry) => entry.startsWith("FOCUS "));
  const lastFocus = focusCalls.at(-1) ?? "";
  check("T2b sendFocus 的 agentId/sessionId 对上（agent-b + dm_b）",
    lastFocus.includes('"agentId":"agent-b"') && lastFocus.includes('"sessionId":"dm_b"'),
    lastFocus.slice(0, 120));
  await context.close();
}

/* 2 A1 失败态：/dm 403 → 横幅可读可关 */
{
  const calls = [];
  const { context, page } = await bootGuestRoom(browser, calls, {
    dmStatus: 403, dmBody: { error: { code: "forbidden", message: "只有房间成员能建私聊" } },
  });
  await page.getByTestId("guest-room-members").click();
  await page.getByTestId("room-member-dm-agent-b").waitFor({ state: "visible", timeout: 5000 });
  await page.getByTestId("room-member-dm-agent-b").click();
  const banner = page.getByTestId("guest-room-dm-error");
  await banner.waitFor({ state: "visible", timeout: 5000 });
  const text = await banner.innerText();
  check("T3 /dm 403 → 失败横幅可读（服务端 message），不静默", /只有房间成员能建私聊/.test(text), text.slice(0, 80));
  await banner.getByRole("button", { name: "关闭提示" }).click();
  check("T3b 横幅可关闭", (await banner.count()) === 0 || (await banner.isVisible()) === false);
  await context.close();
}

/* 3 A3：访客的房间会话抽屉空态不含「公屏」（3c：公屏只房主可见） */
{
  const calls = [];
  const { context, page } = await bootGuestRoom(browser, calls, { sessionItems: [] });
  await page.getByTestId("guest-room-sessions-drawer-entry").click();
  const empty = page.getByTestId("room-sessions-empty");
  await empty.waitFor({ state: "visible", timeout: 5000 });
  const text = await empty.innerText();
  check("T4a 访客抽屉空态不写「公屏」，指向私聊入口",
    !text.includes("公屏") && /私聊/.test(text), text);
  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length > 0 ? 1 : 0);
