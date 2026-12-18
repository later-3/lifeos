#!/usr/bin/env node
/**
 * 0037 · 3f 房间会话挂树（主人侧 RoomsPanel 房间行下展开子树）。
 *
 * 锁什么：
 * 1. 房间行行首有展开开关（默认收起，aria-expanded=false）；
 * 2. 展开 → 拉一次 `GET /api/rooms/:id/sessions` → 子树出现（公屏段 + 私聊段，
 *    行 testid 前缀 `room-tree-session-`，与抽屉不重号）；点行 → 打开该会话（openSession）；
 * 3. 折叠 → 子树消失；再展开 → **不重拉**（面板存活期缓存语义）；
 * 4. 拉取失败 → 行内可读错误 + 重试 → 重试成功 → 列表出现。
 *
 * 运行：`node frontend/test/run-isolated.mjs frontend/test/room-tree-ui.mjs`
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const NOW = Date.now();
const iso = (ms) => new Date(NOW - ms).toISOString();
const AGENT = { schemaVersion: 1, id: "lifeosagent", name: "Life OS Agent", defaultProjectId: "workspace" };
const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
const ROOM_ID = "room_tree";

const member = (principalId, principalType = "agent", displayName) => ({
  principalType, principalId, role: principalType === "user" ? "owner" : "member", joinedAt: iso(3600_000),
  ...(displayName !== undefined ? { displayName } : {}),
});

const roomRow = (id, title) => ({
  // 照真 API 抄：列表项是扁平的（顶层即房间字段 + unread/dmUnread），没有 room 包裹层。
  id, title, ownerUserId: "xu", speakMode: "open", createdAt: iso(86_400_000),
  members: [member("xu", "user", "xu"), member("lifeosagent", "agent", "Life OS Agent")],
  unread: 0, dmUnread: 0, unreadKnown: true,
});

const SESSIONS = [
  { sessionId: "sess_pub_1", agentId: "lifeosagent", kind: "public", title: "公屏会话甲", lastActivityAt: iso(300_000), unread: 2 },
  { sessionId: "sess_dm_9", agentId: "lifeosagent", kind: "private", ownerPrincipal: "owner:local", title: "房主的私聊", lastActivityAt: iso(900_000), unread: 1 },
];

let browserRef = undefined;
async function main() {
  const { chromium } = pw;
  const browser = await chromium.launch({ headless: true });
  browserRef = browser;
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);

  const state = { sessionFetches: 0, openedSessions: [], failFirst: true };
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    if (path === "/api/agents") return json(route, { items: [AGENT] });
    if (path === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
    if (/\/groups$/.test(path)) return json(route, { items: [] });
    if (/\/sessions$/.test(path) && !path.startsWith("/api/rooms")) return json(route, { items: [] });
    // 会话视图（点子树行后打开）：普通 session messages 接口。
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(path) && method === "GET") {
      const sid = path.split("/").pop();
      state.openedSessions.push(sid);
      return json(route, {
        messages: [{ id: "m1", role: "user", text: "会话正文", blocks: [{ type: "text", text: "会话正文" }] }],
        meta: { running: false },
      });
    }
    if (path === "/api/rooms") return json(route, { items: [roomRow(ROOM_ID, "挂树房")] });
    if (path === `/api/rooms/${ROOM_ID}/sessions`) {
      state.sessionFetches += 1;
      if (state.failFirst && state.sessionFetches === 1) return json(route, { error: { code: "server_error", message: "boom" } }, 500);
      return json(route, { items: SESSIONS });
    }
    if (path === `/api/rooms/${ROOM_ID}`) {
      return json(route, { room: { id: ROOM_ID, title: "挂树房", ownerUserId: "xu", speakMode: "open", createdAt: iso(86_400_000), members: [member("xu", "user", "xu"), member("lifeosagent")] } });
    }
    if (path === `/api/rooms/${ROOM_ID}/messages`) return json(route, { items: [] });
    if (path === `/api/rooms/${ROOM_ID}/state`) return json(route, { state: { members: [], cursors: {}, running: [], pending: [] } });
    if (path === `/api/rooms/${ROOM_ID}/read`) return json(route, { seq: 0 });
    if (path === "/api/events/focus" && method === "PUT") return json(route, {});
    return json(route, { items: [] });
  });

  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
  await page.getByTestId("rooms-entry").waitFor({ state: "visible" });
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${ROOM_ID}`).waitFor({ state: "visible" });

  // ── 1 开关默认收起 ──
  const toggle = page.getByTestId(`room-tree-toggle-${ROOM_ID}`);
  const expandedBefore = await toggle.getAttribute("aria-expanded");
  const treeBefore = await page.getByTestId(`room-tree-${ROOM_ID}`).count();
  check("T1 房间行行首有展开开关，默认收起", expandedBefore === "false" && treeBefore === 0, `aria-expanded=${expandedBefore} tree=${treeBefore}`);

  // ── 2 首次展开：先失败（行内可读 + 重试）→ 重试成功 → 列表出现 ──
  await toggle.click();
  const alert = page.locator(`[data-testid="room-tree-${ROOM_ID}"] [role="alert"]`);
  await alert.waitFor({ state: "visible", timeout: 5000 });
  const alertText = await alert.innerText();
  check("T2 首次拉取失败 → 行内可读错误 + 重试（不静默）", alertText.length > 0, alertText.slice(0, 60));
  await alert.getByRole("button", { name: "重试" }).click();
  await page.getByTestId("room-tree-session-sess_pub_1").waitFor({ state: "visible", timeout: 5000 });
  const treeText = await page.getByTestId(`room-tree-${ROOM_ID}`).innerText();
  check("T3 重试成功 → 公屏段 + 私聊段都在", /公屏会话甲/.test(treeText) && /房主的私聊/.test(treeText),
    treeText.replace(/\n/g, " | ").slice(0, 100));

  // ── 4 点行 → 打开该会话 ──
  await page.getByTestId("room-tree-session-sess_pub_1").click();
  await page.waitForTimeout(600);
  check("T4 点子树行 → 打开该会话（sess_pub_1）", state.openedSessions.includes("sess_pub_1"),
    state.openedSessions.join(","));

  // ── 5 折叠再展开：同一次面板存活期内缓存不重拉 ──
  // （点子树行后 roomsMode 关了，RoomsPanel 已卸载；重进来是全新面板：展开态与缓存都重置——
  //  “面板存活期缓存、不持久化”的语义，所以缓存断言要在同一次存活内做。）
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${ROOM_ID}`).waitFor({ state: "visible" });
  await page.getByTestId(`room-tree-toggle-${ROOM_ID}`).click(); // 展开（新面板，拉一次）
  await page.getByTestId("room-tree-session-sess_pub_1").waitFor({ state: "visible", timeout: 5000 });
  const fetchesAfterOpen = state.sessionFetches;
  await page.getByTestId(`room-tree-toggle-${ROOM_ID}`).click(); // 收起
  const treeGone = await page.getByTestId(`room-tree-${ROOM_ID}`).count();
  await page.getByTestId(`room-tree-toggle-${ROOM_ID}`).click(); // 再展开
  await page.getByTestId("room-tree-session-sess_pub_1").waitFor({ state: "visible", timeout: 5000 });
  const fetchesAfterReexpand = state.sessionFetches;
  check("T5 折叠 → 子树消失；再展开 → 缓存不重拉",
    treeGone === 0 && fetchesAfterReexpand === fetchesAfterOpen,
    `折叠后=${treeGone} 拉取数 ${fetchesAfterOpen}→${fetchesAfterReexpand}`);

  await browser.close();
  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length > 0 ? 1 : 0);
}

try {
  await main();
} catch (error) {
  console.error(error);
  await browserRef?.close().catch(() => {});
  process.exit(1);
}
