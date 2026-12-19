#!/usr/bin/env node
/**
 * 0040 · T6b 客侧多房间的界面契约：rooms[] + 切换器 + F3/F4 两处单房假设修复。
 *
 * 锁什么（断言到几何/文本，testing 2.15）：
 * 1. A1 多间房：>1 间**不自动进**（会话视图）+ 顶部「我的房间」入口 → 切换器 Modal 列两间
 *    （选中态 aria-current）→ 切换 → guest-room 标题/消息跟着变（换 prop 重拉）；
 * 2. A2（F3 修）：房内点左栏会话 → 房间视图退出、会话可见；点房间入口 → 回到同一间；
 * 3. A4 单间房：体验不变（自动进、标题不可点——无切换器）；0 间：房间入口结构性缺席；
 * 4. A6 活性锚点：A2 的"点左栏会话房间退出"断言——openSession 访客分支删掉清 activeRoomId 一行 → 必红。
 *
 * 运行：`node frontend/test/run-isolated.mjs frontend/test/guest-rooms-switcher.mjs`（全 route-mock，无后端）。
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";

const { chromium } = pw;
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const NOW = new Date().toISOString();
const USER = { id: "gu-1", inviteId: "gi-1", username: "小明", email: "ming@example.com", status: "active", createdAt: NOW };
const SCOPES = { items: [{ agentId: "lifeosagent", agentName: "Life Agent", projectId: "workspace", projectName: "workspace" }] };
const ROOM_A = { id: "room-a", title: "甲房", createdAt: "2026-12-14T00:00:00.000Z" };
const ROOM_B = { id: "room-b", title: "乙房", createdAt: "2026-12-13T00:00:00.000Z" };

/** guest 壳的 route-mock：房间列表/消息可按 options 变；工作台等主人端点回空。 */
async function mockApi(page, calls, options = {}) {
  const rooms = options.rooms ?? [ROOM_A, ROOM_B];
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    calls.push(path);
    if (path === "/api/guest/invite/__probe__") return json(route, { valid: true, reason: null });
    if (path === "/api/guest/me") return json(route, { user: USER, invite: { id: "gi-1", note: "邀请", expiresAt: NOW } });
    if (path === "/api/guest/scopes") return json(route, SCOPES);
    if (path === "/api/guest/sessions" && method === "GET") {
      return json(route, { items: [
        { sessionId: "gsx", agentId: "lifeosagent", entityKind: "ai",
          title: { raw: "左栏的会话", display: "左栏的会话" },
          project: { id: "workspace", name: "workspace" }, task: null, peer: null,
          counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
          time: { createdAt: NOW, lastMessageAt: NOW, lastActivityAt: NOW, fileModifiedAt: NOW },
          activity: { state: "idle" }, isDefault: false,
          guest: { userId: "gu-1", inviteId: "gi-1", username: "小明" } },
      ] });
    }
    if (/^\/api\/guest\/sessions\/[^/]+\/messages$/.test(path) && method === "GET") {
      return json(route, { items: [{ id: "m1", role: "user", text: "左栏会话的历史消息", at: NOW }] });
    }
    if (path === "/api/guest/replies") return json(route, { items: [] });
    if (path === "/api/events/focus" && method === "PUT") return json(route, {});
    if (path === "/api/rooms" && method === "GET") return json(route, { items: rooms });
    if (/^\/api\/rooms\/[^/]+\/messages$/.test(path) && method === "GET") {
      const roomId = path.split("/")[3];
      return json(route, { items: [
        { id: `rm_${roomId}_1`, roomId, seq: 1, authorType: "agent", authorId: "lifeosagent", text: `${roomId} 的房间消息`, createdAt: NOW, state: "logged", mentions: { agents: [], users: [], all: false, unknown: [] } },
      ] });
    }
    if (/^\/api\/rooms\/[^/]+$/.test(path) && method === "GET") {
      const roomId = path.split("/")[3];
      return json(route, { room: { id: roomId, title: rooms.find((room) => room.id === roomId)?.title ?? roomId, createdAt: NOW, members: [{ principalType: "agent", principalId: "lifeosagent", role: "member", joinedAt: NOW, displayName: "Life Agent" }], readSeq: {} } });
    }
    if (/^\/api\/rooms\/[^/]+\/read$/.test(path)) return json(route, { cursor: { consumerType: "user", consumerId: "gu-1", readSeq: 1 } });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (path === "/api/agents") return json(route, { items: [] });
    if (path === "/api/fs/roots") return json(route, { roots: [] });
    return json(route, {});
  });
}

async function boot(browser, rooms, calls) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  await mockApi(page, calls, { rooms });
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "domcontentloaded" });
  return { context, page };
}

const browser = await chromium.launch({ headless: true });

/* 1 A4：单间房 → 自动进、标题不可点（无切换器）；0 间 → 入口缺席 */
{
  const calls = [];
  const { context, page } = await boot(browser, [ROOM_A], calls);
  await page.getByTestId("guest-room").waitFor({ state: "visible", timeout: 15000 });
  const title = await page.getByTestId("guest-room-title").innerText();
  check("T1 单间房 → 自动进（体验不变）", title.trim() === "甲房", title);
  check("T1b 单间房标题不可点（无切换器对象）", (await page.getByTestId("guest-room-switch").count()) === 0);
  await context.close();

  const calls0 = [];
  const ctx0 = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  const page0 = await ctx0.newPage();
  await mockApi(page0, calls0, { rooms: [] });
  await page0.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "domcontentloaded" });
  await page0.waitForTimeout(800);
  check("T2 0 间房 → 房间入口结构性缺席（A4）", (await page0.getByTestId("guest-open-room").count()) === 0);
  await ctx0.close();
}

/* 2 A1：两间房 → 不自动进；「我的房间」入口 → 切换器 → 切换 */
{
  const calls = [];
  const { context, page } = await boot(browser, [ROOM_A, ROOM_B], calls);
  await page.waitForTimeout(900);
  const inSession = await page.getByTestId("guest-conversation").count();
  const inRoom = await page.getByTestId("guest-room").count();
  const entry = await page.getByTestId("guest-open-room").count();
  const entryLabel = entry > 0 ? await page.getByTestId("guest-open-room").innerText() : "";
  check("T3a 两间房 → 不自动进（会话视图 + 入口「我的房间」）",
    inSession === 0 && inRoom === 0 && entry === 1 && entryLabel.includes("我的房间"),
    `session=${inSession} room=${inRoom} entry=${entry} label=${entryLabel}`);

  await page.getByTestId("guest-open-room").click();
  const switcher = page.getByTestId("guest-rooms-switcher");
  await switcher.waitFor({ state: "visible", timeout: 5000 });
  const itemA = switcher.getByTestId("guest-rooms-switcher-item-room-a");
  const itemB = switcher.getByTestId("guest-rooms-switcher-item-room-b");
  check("T3b 切换器列两间房", (await itemA.count()) === 1 && (await itemB.count()) === 1);
  check("T3c 未选中房无 aria-current（选中态可断言）", (await itemA.getAttribute("aria-current")) === null);

  // 切到甲房 → 房间视图出现、标题/消息是甲房的
  await itemA.click();
  await page.getByTestId("guest-room").waitFor({ state: "visible", timeout: 5000 });
  await page.waitForTimeout(400);
  const titleA = await page.getByTestId("guest-room-title").innerText();
  const msgA = await page.locator('[data-testid="guest-room-message"]').filter({ hasText: "room-a 的房间消息" }).count();
  check("T3d 切到甲房：标题与消息是甲房的", titleA.trim() === "甲房" && msgA === 1, `title=${titleA} msg=${msgA}`);
  const currentA = await switcherCount(page);
  check("T3e 入口在房内变成当前房名（guest-open-room 让位给房间视图标题）", currentA === "甲房", currentA);

  /* A6 活性锚点之一：房内标题可点（>1 间）→ 切换器 */
  await page.getByTestId("guest-room-switch").click();
  await switcher.waitFor({ state: "visible", timeout: 5000 });
  check("T3f 房内标题点击 → 切换器（同一入口）", (await switcher.count()) === 1);

  // 切到乙房 → 标题/消息跟着变（换 prop 重拉）
  await switcher.getByTestId("guest-rooms-switcher-item-room-b").click();
  await page.getByTestId("guest-room").waitFor({ state: "visible", timeout: 5000 });
  await page.waitForTimeout(400);
  const titleB = await page.getByTestId("guest-room-title").innerText();
  const msgB = await page.locator('[data-testid="guest-room-message"]').filter({ hasText: "room-b 的房间消息" }).count();
  const staleA = await page.locator('[data-testid="guest-room-message"]').filter({ hasText: "room-a 的房间消息" }).count();
  check("T3g 切到乙房：标题/消息是乙房的（无甲房残留）", titleB.trim() === "乙房" && msgB === 1 && staleA === 0,
    `title=${titleB} msgB=${msgB} staleA=${staleA}`);
  await context.close();
}

/* 3 A2（F3 修）：房内点左栏会话 → 房间退出；房间入口回同一间 */
{
  const calls = [];
  const { context, page } = await boot(browser, [ROOM_A, ROOM_B], calls);
  // 先进甲房（经切换器）
  await page.waitForTimeout(900);
  await page.getByTestId("guest-open-room").click();
  await page.getByTestId("guest-rooms-switcher-item-room-a").click();
  await page.getByTestId("guest-room").waitFor({ state: "visible", timeout: 5000 });
  // 左栏会话行（boot 夹具就有）；按可见文本点（SessionRow 的 testid 由列表自定，不钉内部名）
  const leftSessionRow = page.locator('[data-shot-mask="session-rows"] [role="button"]', { hasText: "左栏的会话" }).first();
  await leftSessionRow.waitFor({ state: "visible", timeout: 8000 });
  await leftSessionRow.click();
  await page.waitForTimeout(700);
  const roomGone = await page.getByTestId("guest-room").count();
  const sessionVisible = await page.getByTestId("guest-conversation").count();
  check("T4 F3 修：房内点左栏会话 → 房间退出、会话可见（A6 活性锚点：删清零行此条必红）",
    roomGone === 0 && sessionVisible === 1, `room=${roomGone} session=${sessionVisible}`);
  // 回房间：入口此时 label=「我的房间」（还有两间）→ 切换器 → 选甲房
  await page.getByTestId("guest-open-room").click();
  await page.getByTestId("guest-rooms-switcher-item-room-a").click();
  await page.getByTestId("guest-room").waitFor({ state: "visible", timeout: 5000 });
  const backTitle = await page.getByTestId("guest-room-title").innerText();
  check("T4b 点房间入口 → 回到同一间（甲房）", backTitle.trim() === "甲房", backTitle);
  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length > 0 ? 1 : 0);

/** 房间视图内读 guest-open-room 不存在——返回房内标题文本（用于断言"入口让位"）。 */
async function switcherCount(page) {
  return (await page.getByTestId("guest-room-title").innerText()).trim();
}
