#!/usr/bin/env node
/**
 * 房间 mention 展示与失败横幅契约（R2.1-132 · 0024；0027 收窄）。
 *
 * 修的两处误报（用户在 43120 实机截图指出）：
 *   A  Agent 正文里引用式 @（如「@了我」）被当成未知成员 → 红芯片 + 红字「没有叫 … 的成员」。
 *      判据是 `authorType === "user"`（纯函数 `mentionDisplayOf`，一处实现，主人/成员两个渲染点同调）；
 *      用户消息的 unknown 提示保留（A3 回归保护：打错名字仍要提示）。
 *   B  回合失败后、下一轮成功，失败横幅不消失：`applyRoomTurn` 的 done/skipped 现在与 running
 *      同一个 delete（纯函数层 B1/B2 已钉）；这里钉 UI 层「横幅出现 → done 后消失」。
 *
 * 0027 再收窄（未知 @ 只提「像打错」）：unknown 词只有**是某成员名的前缀**才提示——
 *   - A3 正对照改用 `@life`（Life OS Agent 的前缀，顺带验大小写不敏感）；原「@不存在」在新判据下
 *     会被静默，不再是正对照（判据变了，fixture 跟着变）；
 *   - 新增 A3b 负对照：`@了你`（非前缀）→ 无红字无红芯片，**与 A3 同页成对**——
 *     静默断言是「元素不存在」，必须靠同页活体正对照证明渲染机制活着（testing 2.15 防假绿）；
 *   - 新增 A3c 回归：`@Life OS Agent` 全名 → 后端命中，agent 芯片在、无红字（验收 #6）。
 *
 * 走法与防假绿（testing 2.15/2.20/2.25）：
 *   - owner 段走隔离实例（真后端 parseMentions）+ `EVENT_CHANNEL_STUB` 控事件流；
 *   - **A3 先立正对照**：真实 composer 发「@life …」→ 红字出现（证明链路通、夹具形状对），
 *     然后才允许 A1/A3b 做「无红字」的否定断言；
 *   - B3 断言到布局盒（offsetWidth），done 后复查两次（含 refreshState 回来后），防「闪现即清」假绿。
 *
 * guest 段（全打桩，同 guest-shell 模式）：成员视角同一缺陷的渲染点（guest-room.tsx 同调
 * mentionDisplayOf）——Agent 消息无红字无红芯片；用户消息前缀词红字仍在（正对照，GA3）、
 * 非前缀词静默（GA4，与 GA3 同页成对）；GA0 顺带钉访客顶栏头像条（0027 验收 #1）。
 *
 * 用法（只跑这一条契约，不全跑）：
 *   node frontend/test/run-isolated.mjs --seed frontend/test/ui-room-mentions.mjs
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";

// 与 ui-room-members.mjs 同一条加载链（playwright-core 是仓库依赖，不回退机器缓存）。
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

import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";

const failures = [];
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`  ✔ ${name}`);
  } else {
    failures.push(`${name}${detail === "" ? "" : ` —— ${detail}`}`);
    console.error(`  ✖ ${name}${detail === "" ? "" : ` —— ${detail}`}`);
  }
}

const NOW = "2026-12-14T10:00:00.000Z";
/** 与后端 publish 同形状（scheduler.ts:392/400）；经 EVENT_CHANNEL_STUB 包成服务端信封。 */
const push = async (page, event) => page.evaluate((data) => window.__ssePush?.(data.type, data), event);
/** Agent 消息夹具：形状抄 RoomMessage（rooms.ts:63-79）+ mention_json 下发形状。 */
const agentMessage = (id, seq, text, mentions) => ({
  id, roomId: "", seq, authorType: "agent", authorId: "lifeosagent", text, createdAt: NOW, state: "logged", mentions,
});

async function ownerSection(browser) {
  console.log("▶ owner 视角（隔离实例真后端 + 事件打桩）");
  const { chromium } = loadPlaywright();
  const browser_ = browser ?? await chromium.launch();
  const page = await browser_.newPage({ viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(8000);
  await page.addInitScript(EVENT_CHANNEL_STUB);
  await page.goto(APP_URL, { waitUntil: "domcontentloaded" });

  // fixture：建房走 API（被测链路是 mention 展示与横幅，不是建房）。
  const created = await page.evaluate(async () => {
    const response = await fetch("/api/rooms", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "mention 契约房", agentIds: ["lifeosagent"] }),
    });
    if (!response.ok) return { ok: false, status: response.status };
    return { ok: true, id: (await response.json()).room.id };
  });
  check("fixture：建房成功（含 lifeosagent）", created.ok, JSON.stringify(created));
  if (!created.ok) {
    await page.context().close();
    if (browser === undefined) await browser_.close();
    return;
  }
  const roomId = created.id;

  await page.getByTestId("rooms-entry").click();
  await page.getByTestId(`room-row-${roomId}`).click();
  await page.getByTestId("room-view").waitFor({ state: "visible" });
  await page.waitForTimeout(600); // Composer 受控值/草稿恢复异步就绪（evidence/debug-send 实测：立刻 fill 会丢）

  // —— A3（正对照，先立）：用户消息 @前缀词 → 红芯片 + 红字，一条不少 ——
  // 「life」是 Life OS Agent 的前缀（0027 判据：像打错/打一半），且是小写——顺带验大小写不敏感。
  // 定位收窄到房间视图内：主会话 composer 也在 DOM（后台渲染），room-view 外层有第二个。
  const composer = page.getByTestId("room-view").locator("textarea");
  // 等 POST 回包而非固定 sleep：POST 没发生 = Enter 没触发发送（可诊断）。
  const posted = page.waitForResponse(
    (r) => r.url().includes(`/api/rooms/${roomId}/messages`) && r.request().method() === "POST",
    { timeout: 6000 },
  ).catch(() => null);
  await composer.fill("@life 你好");
  await composer.press("Enter");
  const post = await posted;
  check("A3 发送：POST /messages 201（Enter 真的发出去了）", post !== null && post.status() === 201,
    post === null ? "POST 未发生（Enter 未触发发送）" : `status=${post.status()}`);
  // 三条用户消息（A3/A3b/A3c = 新房间前三条，seq 1/2/3）全部用 data-seq 锚定——
  // 不用 .last()：发送后 .last() 会重指向最新行，同页正对照的锚定就失效（2026-12-14 实测 3 红）。
  const a3row = page.locator('[data-testid="room-message"][data-seq="1"]');
  await a3row.waitFor({ state: "visible" });
  const a3hint = a3row.locator('[data-testid="room-unknown-mention"]');
  await a3hint.waitFor({ state: "visible" });
  const a3hintText = await a3hint.innerText();
  check("A3 用户消息 @life（成员名前缀，小写）→ 红字出现（回归保护：打一半仍提示）", a3hintText.includes("life"), a3hintText);
  check("A3 用户消息 → 红色 unknown 芯片在",
    await a3row.locator('[data-mention-kind="unknown"]').count() === 1);

  // —— A3b（负对照，与 A3 同页成对）：用户消息 @非前缀词 → 静默（0027 收窄主场景） ——
  const postedB = page.waitForResponse(
    (r) => r.url().includes(`/api/rooms/${roomId}/messages`) && r.request().method() === "POST",
    { timeout: 6000 },
  ).catch(() => null);
  await composer.fill("@了你 你好");
  await composer.press("Enter");
  check("A3b 发送：POST 201", await postedB !== null);
  const a3brow = page.locator('[data-testid="room-message"][data-seq="2"]');
  await a3brow.waitFor({ state: "visible" });
  await page.waitForTimeout(300); // 打桩事件不会来（真后端回包已落位），稍稳再断言
  check("A3b 用户消息 @了你（非前缀）→ 无红字（0027 静默；A3 同页红字仍在 = 渲染机制活着）",
    await a3brow.locator('[data-testid="room-unknown-mention"]').count() === 0
    && await a3hint.count() === 1);
  check("A3b → 无红色 unknown 芯片（同页 A3 红芯片仍在）",
    await a3brow.locator('[data-mention-kind="unknown"]').count() === 0
    && (await a3row.locator('[data-mention-kind="unknown"]').count()) === 1);

  // —— A3c（回归）：用户消息 @全名 → 后端命中，agent 芯片在、无红字（验收 #6） ——
  const postedC = page.waitForResponse(
    (r) => r.url().includes(`/api/rooms/${roomId}/messages`) && r.request().method() === "POST",
    { timeout: 6000 },
  ).catch(() => null);
  await composer.fill("@Life Agent 你好"); // 种子真名（隔离实例 .lifeos/agents/lifeosagent/agent.json name="Life Agent"）
  await composer.press("Enter");
  check("A3c 发送：POST 201", await postedC !== null);
  const a3crow = page.locator('[data-testid="room-message"][data-seq="3"]');
  await a3crow.waitFor({ state: "visible" });
  await a3crow.locator('[data-mention-kind="agent"]').waitFor({ state: "visible" }); // 等回包 mention_json 落位再断言
  check("A3c @全名 → 后端命中：agent 芯片在且无红字无 unknown 芯片",
    await a3crow.locator('[data-mention-kind="agent"]').count() === 1
    && await a3crow.locator('[data-testid="room-unknown-mention"]').count() === 0
    && await a3crow.locator('[data-mention-kind="unknown"]').count() === 0);

  // —— A1（否定断言，正对照已立）：Agent 消息引用式 @ → 无红字、无红芯片 ——
  await push(page, {
    type: "room_message", roomId,
    message: agentMessage("rm_a1", 100, "（就是现在这条，@了我）", { agents: [], users: [], all: false, unknown: ["了我"] }),
  });
  const a1row = page.locator('[data-testid="room-message"][data-seq="100"]');
  await a1row.waitFor({ state: "visible" });
  check("A1 Agent 消息引用 @了我 → 上屏（事件链路通）", await a1row.count() === 1);
  check("A1 Agent 消息 → 无红字（房间主人视角）", await a1row.locator('[data-testid="room-unknown-mention"]').count() === 0);
  check("A1 Agent 消息 → 无红色 unknown 芯片", await a1row.locator('[data-mention-kind="unknown"]').count() === 0);

  // —— A2：Agent 消息 @真实成员 → 已解析芯片保留（不误伤） ——
  await push(page, {
    type: "room_message", roomId,
    message: agentMessage("rm_a2", 101, "@lifeosagent 我在", { agents: ["lifeosagent"], users: [], all: false, unknown: [] }),
  });
  const a2row = page.locator('[data-testid="room-message"][data-seq="101"]');
  await a2row.waitFor({ state: "visible" });
  check("A2 Agent 消息 @真实成员 → 芯片保留且非红",
    await a2row.locator('[data-mention-kind="agent"]').count() === 1
    && await a2row.locator('[data-mention-kind="unknown"]').count() === 0);

  // —— B3：失败横幅出现 → done 后消失（终态清错），refreshState 回来后仍消失 ——
  await push(page, { type: "room_turn", roomId, turn: { id: "t1", agentId: "lifeosagent", triggerSeq: 1, state: "error" } });
  const banner = page.locator('[data-testid="room-turn-error-lifeosagent"]');
  await banner.waitFor({ state: "visible" });
  const bannerBox = await banner.evaluate((el) => ({ w: el.offsetWidth, parent: el.offsetParent !== null }));
  check("B3 error → 横幅出现且有布局盒（testing 2.15：不认 0×0）", bannerBox.w > 0 && bannerBox.parent, JSON.stringify(bannerBox));
  await push(page, { type: "room_turn", roomId, turn: { id: "t1", agentId: "lifeosagent", triggerSeq: 1, state: "done" } });
  await banner.waitFor({ state: "detached" });
  // refreshState（终态后真发 GET /state）回来时用 previous.errors 保留本地错误——
  // 这里等它回来再查一次，防「闪现即清」与「refresh 复活」两种假象。
  await page.waitForTimeout(700);
  check("B3 done → 横幅消失且 refreshState 回来后不复活", await banner.count() === 0);

  await page.context().close();
  if (browser === undefined) await browser_.close();
}

/* guest 段：全打桩（同 guest-shell 模式）。成员视角渲染点 guest-room.tsx 与主人同调 mentionDisplayOf。 */
async function guestSection(browser) {
  console.log("▶ guest（成员）视角（全打桩）");
  const { chromium } = loadPlaywright();
  const browser_ = browser ?? await chromium.launch();
  const context = await browser_.newContext({ viewport: { width: 1500, height: 1000 } });
  const page = await context.newPage();
  await page.addInitScript(EVENT_CHANNEL_STUB);
  const ROOM = {
    id: "room_demo", title: "前端组同步", ownerUserId: "usr_owner", speakMode: "all", createdAt: NOW,
    members: [
      { principalType: "user", principalId: "usr_owner", role: "owner", displayName: "房主" },
      { principalType: "agent", principalId: "lifeosagent", role: "member", displayName: "Life OS Agent" },
      { principalType: "user", principalId: "gu-1", role: "member", displayName: "小明" },
    ],
  };
  const roomMessages = [
    // 用户消息带 unknown 前缀词：guest 视角的正对照（红字必须渲染——链路活着；0027 起用「小」=小明前缀）
    { id: "rm_1", roomId: ROOM.id, seq: 1, authorType: "user", authorId: "usr_owner", text: "@小 谁在", createdAt: NOW, state: "logged", mentions: { agents: [], users: [], all: false, unknown: ["小"] } },
    // Agent 消息引用式 @：同一缺陷在成员视角的第二个渲染点
    { id: "rm_2", roomId: ROOM.id, seq: 2, authorType: "agent", authorId: "lifeosagent", text: "（就是现在这条，@了我）", createdAt: NOW, state: "logged", mentions: { agents: [], users: [], all: false, unknown: ["了我"] } },
    // 用户消息非前缀词：GA4 静默负对照（与 GA3 同页成对，防「页面没渲染」假绿）
    { id: "rm_3", roomId: ROOM.id, seq: 3, authorType: "user", authorId: "usr_owner", text: "@了你 你好", createdAt: NOW, state: "logged", mentions: { agents: [], users: [], all: false, unknown: ["了你"] } },
  ];
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const path = new URL(route.request().url()).pathname;
    // 前端身份探测用固定码 __probe__（guest.ts:352），无效形状会被当「未登录」落入口页。
    if (path === "/api/guest/invite/__probe__") return json(route, { valid: true, reason: null });
    if (path.startsWith("/api/guest/invite/")) return json(route, { valid: true, reason: null, alreadyMember: true, roomId: ROOM.id, roomTitle: ROOM.title });
    if (path === "/api/rooms") return json(route, { items: [{ id: ROOM.id, title: ROOM.title, createdAt: ROOM.createdAt }] });
    if (path === `/api/rooms/${ROOM.id}/messages`) return json(route, { items: roomMessages });
    if (path === `/api/rooms/${ROOM.id}/state`) return json(route, { state: { members: ROOM.members, cursors: [], running: [], pending: [] } });
    if (path === `/api/rooms/${ROOM.id}/read`) return json(route, { cursor: { consumerType: "user", consumerId: "gu-1", readSeq: roomMessages.length } });
    if (path === `/api/rooms/${ROOM.id}`) return json(route, { room: ROOM });
    if (path === "/api/guest/me") return json(route, { user: { id: "gu-1", inviteId: "gi-1", username: "小明", email: "ming@example.com", status: "active", createdAt: NOW }, invite: { id: "gi-1", note: "邀请", expiresAt: NOW } });
    if (path === "/api/guest/scopes") return json(route, { items: [{ agentId: "lifeosagent", agentName: "Life OS Agent", projectId: "workspace", projectName: "workspace" }] });
    if (path === "/api/guest/sessions") return json(route, { items: [] });
    if (path === "/api/agents") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life OS Agent", defaultProjectId: "workspace" }] });
    if (path === "/api/entities") return json(route, { items: [{ schemaVersion: 1, id: "lifeosagent", name: "Life OS Agent", defaultProjectId: "workspace" }].map((entry) => ({ ...entry, kind: "ai" })) });
    if (path === "/api/profile") return json(route, { id: "usr_owner", name: "房主" });
    return json(route, {});
  });
  await page.on("console", (m) => { if (m.type() === "error") console.log("[guest console.error]", m.text().slice(0, 250)); });
  await page.goto(`${APP_URL}/g/K7QM9XPW4TRZ`, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-room"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(600);
  await page.waitForSelector('[data-testid="guest-room"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(600);

  const gUserRow = page.locator('[data-testid="guest-room-message"][data-seq="1"]');
  const gAgentRow = page.locator('[data-testid="guest-room-message"][data-seq="2"]');
  const gTypoRow = page.locator('[data-testid="guest-room-message"][data-seq="3"]');
  const rows = await page.locator('[data-testid="guest-room-message"]').count();
  check("G-fixture 三条消息上屏（用户×2 + Agent）", rows === 3, `rows=${rows}`);
  // GA0（0027 验收 #1）：访客顶栏是头像条——至少 2 个成员项（头像+名字），不再是「N 位成员」纯文字。
  const memberStack = page.locator('[data-testid="guest-room-members"]');
  const stackItems = await memberStack.locator('[data-testid^="room-member-"]').count();
  const stackText = stackItems > 0 ? await memberStack.innerText() : "";
  check("GA0 访客顶栏头像条：3 个成员项且含名字（不再是纯文字）",
    stackItems === 3 && stackText.includes("房主") && stackText.includes("Life OS Agent"),
    `items=${stackItems} text=${JSON.stringify(stackText.slice(0, 60))}`);
  check("GA3 用户消息 @小（小明前缀）→ 红字仍在（guest 视角正对照）",
    rows === 3 && await gUserRow.locator('[data-testid="guest-room-unknown-mention"]').count() === 1);
  check("GA4 用户消息 @了你（非前缀）→ 无红字（0027 静默；GA3 同页红字仍在 = 不是页面没渲染）",
    await gTypoRow.locator('[data-testid="guest-room-unknown-mention"]').count() === 0
    && await gUserRow.locator('[data-testid="guest-room-unknown-mention"]').count() === 1);
  check("GA4 → 无红色 unknown 芯片（GA3 红芯片同页仍在）",
    await gTypoRow.locator('[data-mention-kind="unknown"]').count() === 0
    && (await gUserRow.locator('[data-mention-kind="unknown"]').count()) === 1);
  check("GA1 Agent 消息引用 @了我 → 无红字", await gAgentRow.locator('[data-testid="guest-room-unknown-mention"]').count() === 0);
  check("GA1 Agent 消息 → 无红色 unknown 芯片", await gAgentRow.locator('[data-mention-kind="unknown"]').count() === 0);

  await context.close();
  if (browser === undefined) await browser_.close();
}

function finish() {
  if (failures.length > 0) {
    console.error(`\n✖ ${failures.length} 条失败：\n- ${failures.join("\n- ")}`);
    process.exit(1);
  }
  console.log("\n✔ 全部通过");
  process.exit(0);
}

await ownerSection(undefined);
await guestSection(undefined);
finish();
