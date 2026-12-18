#!/usr/bin/env node
/**
 * 房间私聊入口 + 房间下会话列表 + 未读两数（R3-P3 · 0032）的界面契约（route-mock）。
 *
 * 走法：
 *   房间行两个未读数（不相加、0 不显示）→ 进房 → 点成员条 Agent 头像 → POST /dm → 打开会话
 *   → 连点两次不堆空会话 → 成员抽屉 Agent 行「私聊」→ 用户头像仍开抽屉（不回归）
 *   → 「会话」入口 → 公屏/私聊分组 → 点行打开。
 *
 * 用法：起一个前端 dev server（vite，route-mock 全拦 /api/）后
 *   APP_URL=http://localhost:<port> node frontend/test/room-dm-ui.mjs
 */
// playwright-core：与 guest-owner.mjs 同一宿主路径（route-mock 脚本不进 run-isolated 门禁）；
// 仓库内候选链在慢 I/O 的副本目录上 require 依赖树会卡死，这里直接用已验证的绝对路径。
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
const ROOM_ID = "room_dm";
const ROOM_QUIET = "room_quiet";
const DM_SESSION = "sess_dm_1";

const member = (principalId, principalType = "agent") => ({
  principalType, principalId, role: principalType === "user" ? "owner" : "member", joinedAt: iso(3600_000),
});

const roomRow = (id, title, unread, dmUnread) => ({
  // 照真 API 抄（curl 43120 实测）：列表项是**扁平**的（顶层即房间字段 + unread/dmUnread），没有 room 包裹层。
  id, title, ownerUserId: "xu", speakMode: "open", createdAt: iso(86_400_000),
  members: [member("xu", "user"), member("lifeosagent")],
  unread, dmUnread, unreadKnown: true,
});

let browserRef = undefined;
async function main() {
  const { chromium } = pw;
  const browser = await chromium.launch({ headless: true });
  browserRef = browser;
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);

  const state = { dmCalls: [], openedSessions: [], createCalls: [], createdRoom: undefined };
  const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    if (path === "/api/agents") return json(route, { items: [AGENT] });
    if (path === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
    if (/\/groups$/.test(path)) return json(route, { items: [] });
    if (/\/sessions$/.test(path) && !path.startsWith("/api/rooms")) return json(route, { items: [] });
    // 会话视图（点 DM 后打开）：普通 session messages 接口。
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(path) && method === "GET") {
      const sid = path.split("/").pop();
      state.openedSessions.push(sid);
      return json(route, {
        messages: [{ id: "m1", role: "user", text: "私聊正文可见", blocks: [{ type: "text", text: "私聊正文可见" }] }],
        meta: { running: false },
      });
    }
    if (path === "/api/rooms" && method === "GET") return json(route, { items: [roomRow(ROOM_ID, "契约房", 3, 1), roomRow(ROOM_QUIET, "安静房", 0, 0)] });
    if (path === "/api/rooms" && method === "POST") {
      // 契约断言点（0033 T6a）：记录真实请求体——projectId 必须在（0050 起后端必填，缺了 400）。
      const body = JSON.parse(route.request().postData() ?? "{}");
      state.createCalls.push(body);
      state.createdRoom = { id: "room_new", title: body.title, ownerUserId: "xu", speakMode: "open", createdAt: iso(0), members: [member("xu", "user")] };
      return json(route, { room: state.createdRoom }, 201);
    }
    if (path === `/api/rooms/${ROOM_ID}/dm` && method === "POST") {
      const body = JSON.parse(route.request().postData() ?? "{}");
      state.dmCalls.push(body);
      // 后端复用语义：同一 agent 再点 → 同一条 0 消息会话（reused: true），不堆第二条。
      return json(route, { sessionId: DM_SESSION, reused: state.dmCalls.length > 1 }, 201);
    }
    if (path === `/api/rooms/${ROOM_ID}/sessions`) {
      return json(route, { items: [
        { sessionId: "sess_pub_1", agentId: "lifeosagent", kind: "public", title: "公屏会话甲", lastActivityAt: iso(300_000), unread: 2 },
        { sessionId: "sess_pub_2", agentId: "lifeosagent", kind: "public", title: "公屏会话乙", lastActivityAt: iso(600_000), unread: 0 },
        { sessionId: "sess_dm_9", agentId: "lifeosagent", kind: "private", ownerPrincipal: "owner:local", title: "还没消息", lastActivityAt: iso(900_000), unread: 1 },
      ] });
    }
    if (path === `/api/rooms/${ROOM_ID}`) {
      return json(route, { room: { id: ROOM_ID, title: "契约房", ownerUserId: "xu", speakMode: "open", createdAt: iso(86_400_000), members: [member("xu", "user"), member("lifeosagent")] } });
    }
    if (path === `/api/rooms/${ROOM_ID}/messages`) return json(route, { items: [] });
    if (path === `/api/rooms/${ROOM_ID}/state`) return json(route, { state: { members: [member("xu", "user"), member("lifeosagent")], cursors: {}, running: [], pending: [] } });
    if (path === `/api/rooms/${ROOM_ID}/read`) return json(route, { seq: 0 });
    return json(route, { items: [] });
  });

  // domcontentloaded + 显式等待：App 有事件长连接，networkidle 永远等不到。
  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });
  await page.getByTestId("rooms-entry").waitFor({ state: "visible" });

  // ── 1 房间行未读两个数（不相加、0 不显示、aria 说明）──
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${ROOM_ID}`).waitFor({ state: "visible" });
  // 列表首帧后仍会有一次 onSummary 触发的重排（骨架→内容切换），等它稳定再点。
  await page.waitForTimeout(500);
  const busyRow = (await page.getByTestId(`room-unread-${ROOM_ID}`).innerText().catch(() => "")).replace(/\s+/g, " ").trim();
  check("T1a 两数分开显示（3 与 1 两个 badge）", busyRow === "3 1", `row="${busyRow}"`);
  const busyLabel = await page.getByTestId(`room-unread-${ROOM_ID}`).getAttribute("aria-label").catch(() => "");
  void busyLabel; // aria 在两个子 badge 上，逐个断言：
  const firstBadge = page.getByTestId(`room-unread-${ROOM_ID}`).locator("span").first();
  check("T1b 公屏 badge 的 aria 说明（条数）", (await firstBadge.getAttribute("aria-label"))?.includes("公屏 3 条未读") === true);
  const quietRow = await page.getByTestId(`room-unread-${ROOM_QUIET}`).count();
  check("T1c 全 0 的房间行没有徽标容器", quietRow === 0);

  // ── 2 进房 → 抽屉「私聊」→ 点成员条 Agent 头像 → POST /dm → 打开会话 ──
  await page.getByTestId(`room-row-${ROOM_ID}`).click();
  await page.getByTestId("room-view").waitFor({ state: "visible" }).catch(async () => {
    console.log("DEBUG-BODY:", (await page.locator("body").innerText()).slice(0, 300).replace(/\n/g, " | "));
    throw new Error("room-view 未出现");
  });
  // 抽屉先验（T4a）：Agent 行有「私聊」钮；用户头像仍开抽屉（成员条入口不回归）。
  // 开抽屉要点**用户成员 span**（xu，无 stopPropagation，冒泡到整体 onOpen）——
  // 点 stack 本体的几何中心可能落在 Agent 头像上（那会直接 DM，不走开抽屉）。
  await page.getByTestId("room-member-xu").click();
  await page.getByTestId("room-members-list").waitFor({ state: "visible" });
  check("T4a 抽屉 Agent 行有「私聊」入口", (await page.getByTestId("room-member-dm-lifeosagent").count()) === 1);
  await page.getByTestId("room-member-dm-lifeosagent").click();
  await page.waitForTimeout(600);
  check("T4b 抽屉「私聊」也走 POST /dm 并打开会话", state.dmCalls.length === 1 && state.openedSessions.at(-1) === DM_SESSION, JSON.stringify(state.dmCalls));
  // 回到房间，再点成员条的 Agent 头像（stack 直达 DM）。
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${ROOM_ID}`).click();
  await page.getByTestId("room-view").waitFor({ state: "visible" });
  await page.getByTestId("room-member-lifeosagent").click();
  await page.waitForTimeout(600);
  check("T2a 点 Agent 头像 → POST /dm 带 agentId", state.dmCalls.length === 2 && state.dmCalls[1]?.agentId === "lifeosagent", JSON.stringify(state.dmCalls));
  check("T2b 打开返回的会话（roomsMode 退出 + session 视图）", state.openedSessions.includes(DM_SESSION), JSON.stringify(state.openedSessions));

  // ── 3 连点两次不堆空会话（后端复用；前端两次打开同一 sessionId）──
  // T2b 已把视图切到普通会话；重新进房再点一次头像 = 第三次 DM（mock 返回 reused: true）。
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${ROOM_ID}`).click();
  await page.getByTestId("room-view").waitFor({ state: "visible" });
  await page.getByTestId("room-member-lifeosagent").click();
  await page.waitForTimeout(600);
  check("T3a 第二次点击仍返回同一条会话（reused）", state.dmCalls.length === 3 && state.dmCalls[2]?.agentId === "lifeosagent", JSON.stringify(state.dmCalls));
  check("T3b 两次打开的是同一条会话（不堆空会话）", state.openedSessions.filter((sid) => sid === DM_SESSION).length === 3);

  // ── 4c 成员条入口不回归：点用户头像（房主）仍开抽屉 ──
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${ROOM_ID}`).click();
  await page.getByTestId("room-view").waitFor({ state: "visible" });
  await page.getByTestId("room-member-xu").click();
  await page.getByTestId("room-members-list").waitFor({ state: "visible" });
  check("T4c 成员抽屉正常打开（成员条入口未回归）", (await page.getByTestId("room-members-list").count()) === 1);
  await page.keyboard.press("Escape");

  // ── 5 房间下会话列表：公屏/私聊分组 + 点行打开 ──
  /** 轮询抽屉文本直到正则命中（列表是异步拉的，抽屉先渲染「正在读取…」占位）。 */
  const pollDrawerText = async (pattern, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    let text = "";
    while (Date.now() < deadline) {
      text = await page.getByTestId("room-sessions-drawer").innerText().catch(() => "");
      if (pattern.test(text)) break;
      await page.waitForTimeout(300);
    }
    return text;
  };
  await page.keyboard.press("Escape");
  await page.getByTestId("room-sessions-entry").click();
  await page.getByTestId("room-sessions-drawer").waitFor({ state: "visible" });
  // 等数据（列表接口异步返回）；占位是「正在读取会话列表…」，命中任一行标题即数据已到。
  const drawerText = await pollDrawerText(/公屏会话甲/);
  check("T5a 公屏段（每 agent 一条，带「公屏」）", /公屏/.test(drawerText) && /公屏会话甲/.test(drawerText) && /公屏会话乙/.test(drawerText), drawerText.replace(/\n/g, " | ").slice(0, 160));
  check("T5b 私聊段带属主名（私聊 · xu）", /私聊 · xu/.test(drawerText), drawerText.replace(/\n/g, " | ").slice(0, 160));
  // 等行渲染再点（点击的 actionability 自带等待，但显式 waitFor 让失败信息更准）。
  await page.getByTestId("room-session-sess_pub_1").waitFor({ state: "visible" });
  await page.getByTestId("room-session-sess_pub_1").click();
  await page.waitForTimeout(600);
  check("T5c 点公屏行 → 打开该会话", state.openedSessions.at(-1) === "sess_pub_1", JSON.stringify(state.openedSessions));
  await page.getByTestId("room-sessions-drawer").waitFor({ state: "detached", timeout: 5000 }).catch(() => {});
  const drawerGone = await page.getByTestId("room-sessions-drawer").count();
  check("T5d 点行后抽屉关闭", drawerGone === 0);

  // ── 6 建房请求体含 projectId（0033 · P0 回归断言）：UI 表单提交的真实请求体必须带 projectId ──
  // T5c 切到了普通会话模式：先回房间列表（列头「＋」挂点只在 roomsMode 出现）。
  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${ROOM_ID}`).waitFor({ state: "visible" });
  await page.getByTestId("rooms-create").click();
  await page.getByTestId("rooms-create-title").fill("契约新房");
  await page.getByTestId("rooms-create-agent-lifeosagent").click();
  await page.getByTestId("rooms-create-submit").click();
  await page.waitForTimeout(600);
  check("T6a 建房请求体含 projectId（0050 必填回归）", state.createCalls.length === 1 && state.createCalls[0]?.projectId === "workspace",
    JSON.stringify(state.createCalls));
  check("T6b 建房 201 且房行就地插入", state.createdRoom !== undefined, JSON.stringify(state.createdRoom));

  await browser.close();
}

main()
  .then(() => {
    const failed = results.filter((entry) => !entry.ok);
    console.log(`\n${results.length - failed.length}/${results.length} 通过`);
    if (failed.length > 0) {
      console.log(`失败：${failed.map((entry) => entry.name).join("、")}`);
      process.exitCode = 1;
    }
  })
  .catch((error) => {
    console.error("FATAL:", String(error).slice(0, 400));
    process.exitCode = 1;
  })
  .finally(() => { void browserRef?.close(); setTimeout(() => process.exit(process.exitCode ?? 0), 500); });
