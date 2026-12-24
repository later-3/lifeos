#!/usr/bin/env node
/**
 * 小组标记三处的浏览器契约（0006c2）。
 *
 * ## 这道门禁拦什么
 *
 * 任务书 §1 的三处显示 + §2 的四条硬约束。最容易被"顺手写错"的不是显示，是**不显示**：
 * - 组不存在 / 字段缺失时画了「（无）」或空串占位；
 * - 把成员名/头像/人数带进组标记（组一变界面就漂，C491）；
 * - 「同组」按**树父子**判定（父子已有缩进，再标一次等于同一事实两套符号）。
 *
 * ## 三处的 testid（实现侧契约）
 *
 * | 处 | 选择器 | 文案 |
 * |---|---|---|
 * | 会话头部 · 任务信息区 | `[data-testid="header-task-group"]` | `以小组完成 · 查看 group.json` |
 * | Room 行 / 房间头 | `[data-testid="room-group-<id>"]` / `[data-testid="room-group"]` | `小组的讨论室` |
 * | 会话树行 | `[data-testid="session-group-<sessionId>"]` | `同组` |
 *
 * ## U3 的口径（为什么断言的是"标签自己的子树"）
 *
 * 任务书 §2 行 4 明确「不改已有的头像/成员渲染」——房间头**整体**本来就有成员条与「N 位成员」。
 * 所以 U3 断言的是**这三处新增标签元素各自**不含成员信息：
 * 文本逐字相等、子树里 0 个 img/svg/头像/成员节点、不出现「位成员」。
 * 把成员名拼进标签 → U3 必红（活性见 Task log 的变异记录）。
 *
 * ## 假绿防线（testing 2.15 / 2.26）
 *
 * - 先断言夹具真的渲染出 **4 条会话行 / 2 个房间行**，再做"缺席"断言（空集上的"全都不存在"恒真）；
 * - 每条"存在"断言都带**布局盒**（宽高 > 0、offsetParent 非空）与 `data-group-id`（区分"是这个组"）；
 * - 正负成对：带组的那一行有标记，同一屏里不带组的那一行**没有**。
 *
 * ## 用法
 *
 *   node frontend/test/run-isolated.mjs frontend/test/group-marks.mjs   # 只起 vite（零 API 夹具，无需 seed）
 *   APP_URL=http://localhost:5173 node frontend/test/group-marks.mjs     # 调试已有实例
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";

const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(process.cwd(), "frontend/node_modules/playwright-core/index.js"),
  join(process.cwd(), "node_modules/playwright-core/index.js"),
].filter(Boolean);
let playwright;
for (const candidate of CANDIDATES) {
  if (!existsSync(candidate)) continue;
  const module = await import(candidate);
  playwright = module.default ?? module;
  break;
}
if (playwright === undefined) throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=...");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

/* ── 夹具 ── */

const AGENT = {
  id: "lifeosagent", name: "Life Agent", description: "", defaultProjectId: "workspace",
  schemaVersion: 1, defaultSessionId: "grp-root-0000-4000-8000-000000000001",
};
const WORKSPACE = { id: "workspace", name: "workspace", isDefault: true };
const LIFEOS = { id: "lifeos", name: "lifeos" };

const GROUP_A = "grp-m4k2n9-a7f3";
const GROUP_B = "grp-m4k2n9-b8e1";

const ROOT = "grp-root-0000-4000-8000-000000000001";   // 组 A：根会话（组长那条）
const CHILD = "grp-child-0000-4000-8000-000000000002";  // 组 A：同组子会话（树里 depth 1）
const OTHER = "grp-other-0000-4000-8000-000000000003"; // 组 B：异组
const PLAIN = "grp-plain-0000-4000-8000-000000000004"; // 没有组

const NOW = new Date().toISOString();
const COUNTS = { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 };
const TIME = { createdAt: NOW, lastActivityAt: NOW, fileModifiedAt: NOW };

const TASK_GROUP_LINE = "以小组完成 · 查看 group.json";
const ROOM_GROUP_LABEL = "小组的讨论室";
const SAME_GROUP_LABEL = "同组";

const taskOf = (id, title, groupId) => ({
  id, title, status: "进行中", type: "development", featureId: "f-3mf1yfwkjnii", featureTitle: "小组",
  ...(groupId === undefined ? {} : { groupId }),
});

const rowOf = (sessionId, title, task, parentSessionId) => ({
  sessionId, agentId: AGENT.id,
  title: { raw: title, display: title },
  project: LIFEOS, task, peer: null,
  /* 0082 起行头叠头像的身份事实由后端下发（`RowParticipant`）；缺了 `ParticipantToken` 直接崩
     （读 `participants.length`）——夹具必须跟住实现的取数路径（testing 2.26）。 */
  participants: [{ kind: "agent", id: AGENT.id, name: "Life Agent" }],
  ...(parentSessionId === undefined ? {} : { parentSessionId }),
  counts: COUNTS, time: TIME, activity: { state: "idle" }, isDefault: false,
});

const ROWS = {
  [ROOT]: rowOf(ROOT, "组长的会话", taskOf("0001", "小组的任务", GROUP_A)),
  [CHILD]: rowOf(CHILD, "组员的会话", taskOf("0001", "小组的任务", GROUP_A), ROOT),
  [OTHER]: rowOf(OTHER, "别的组的会话", taskOf("0002", "另一个任务", GROUP_B)),
  [PLAIN]: rowOf(PLAIN, "没有组的老会话", taskOf("0003", "老任务")),
};

const MEMBERS = [
  { principalType: "user", principalId: "u-owner", role: "owner", displayName: "我" },
  { principalType: "agent", principalId: "coder", role: "member", displayName: "coder" },
];

const ROOM_GROUP = {
  id: "room-grouped", title: "小组的讨论室（房）", ownerUserId: "u-owner", speakMode: "all",
  createdAt: NOW, groupId: GROUP_A, members: MEMBERS,
};
const ROOM_PLAIN = {
  id: "room-plain", title: "普通房间", ownerUserId: "u-owner", speakMode: "all",
  createdAt: NOW, members: MEMBERS,
};

const META = { model: null, thinkingLevel: "medium", running: false, context: null, activeTaskId: "0001" };

const browser = await playwright.chromium.launch({
  headless: true, executablePath: playwright.chromium.executablePath(),
  args: ["--no-proxy-server", "--font-render-hinting=none", "--disable-lcd-text"],
});
const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 200)));


/* ── REST：一个函数式 route 按 URL 分发（多条通配 route 的 LIFO 覆盖是踩过的坑） ── */
await page.route(/^https?:\/\/[^/]+\/api\/.*$/, async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

  if (path === "/api/agents") return json({ items: [AGENT] });
  if (path === "/api/entities") return json({ items: [{ ...AGENT, kind: "ai" }] });
  if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json({ items: [WORKSPACE, LIFEOS] });
  if (/^\/api\/agents\/[^/]+\/groups$/.test(path)) {
    return json({ items: [{ project: LIFEOS, sessions: [ROWS[ROOT], ROWS[CHILD], ROWS[OTHER], ROWS[PLAIN]] }] });
  }
  if (/^\/api\/agents\/[^/]+\/config$/.test(path)) return json({ model: null, thinkingLevel: "medium" });
  if (/^\/api\/agents\/[^/]+\/notices$/.test(path)) return json({ items: [] });
  if (/turns\/last$/.test(path)) return json({ turn: null });
  if (/^\/api\/agents\/[^/]+\/projects\/[^/]+\/tasks$/.test(path)) return json({ items: [] });
  if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(path)) return json({ messages: [], meta: META });

  /* 房间：列表两条（一带组一不带）；详情 / 消息 / 状态按 id 回。 */
  if (path === "/api/rooms") {
    return json({ items: [
      { ...ROOM_PLAIN, unread: 0, dmUnread: 0, unreadKnown: true },
      { ...ROOM_GROUP, unread: 0, dmUnread: 0, unreadKnown: true },
    ] });
  }
  const roomDetail = /^\/api\/rooms\/([^/]+)$/.exec(path);
  if (roomDetail !== null) {
    const room = [ROOM_GROUP, ROOM_PLAIN].find((item) => item.id === roomDetail[1]);
    return json({ room });
  }
  if (/^\/api\/rooms\/[^/]+\/messages$/.test(path)) return json({ items: [] });
  if (/^\/api\/rooms\/[^/]+\/state$/.test(path)) return json({ state: { members: MEMBERS, cursors: [] } });
  if (/^\/api\/rooms\/[^/]+\/read$/.test(path)) return json({ consumerType: "user", consumerId: "u-owner", readSeq: 0 });
  if (/^\/api\/rooms\/[^/]+\/sessions$/.test(path)) return json({ items: [] });
  return json({});
});
await page.route("**/api/profile", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ name: "me" }) }));
await page.route("**/api/runtime", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ running: [], draining: false }) }));
await page.route("**/api/events/focus", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));

await page.addInitScript(EVENT_CHANNEL_STUB);
/*
 * 本脚本不推 snapshot 帧（租约只验证"组标记有没有画出来"，不要启动时序），
 * 而启动门的"连不上后端"横幅会在 10s 后弹出、盖住房间头的返回钮（点不到）。
 * `__lifeosBootTimeoutMs` 是 App 自己读的测试缝（`App.tsx` 的 bootTimedOut effect），放长它。
 */
await page.addInitScript(() => { window.__lifeosBootTimeoutMs = 120_000; });

/* ── 读标签几何/内容（三处共用一份，U3 各断言一次） ── */
const readTag = (selector) => page.evaluate((sel) => {
  const element = document.querySelector(sel);
  if (element === null) return { found: false };
  const rect = element.getBoundingClientRect();
  const text = (element.textContent ?? "").trim();
  return {
    found: true,
    text,
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    painted: element.offsetParent !== null,
    media: element.querySelectorAll("img, svg, [data-testid*='avatar'], [data-testid*='member']").length,
    memberWords: /位成员|成员：|member/i.test(text),
    groupId: element.getAttribute("data-group-id") ?? "",
  };
}, selector);
const countOf = (selector) => page.evaluate((sel) => document.querySelectorAll(sel).length, selector);
const openSession = async (sessionId) => {
  await page.click(`[data-testid="${sessionId}"] [role="button"]`);
  await page.waitForTimeout(250);
};

await page.goto(`${APP_URL}/?agent=${AGENT.id}&project=workspace`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(`[data-shot-mask="session-rows"] [data-testid="${ROOT}"]`, { timeout: 20000 });
await page.waitForTimeout(300);

/* 夹具注入成功：0 行 = 没测（testing 2.26）。先 3 行：子会话按 Task 0008 · D3 默认折叠。 */
const rowCount = await countOf('[data-shot-mask="session-rows"] [data-tree-depth]');
check("夹具注入成功：会话列表渲染出 3 行根行（0 行 = 没测）", rowCount === 3, `rows=${rowCount}`);

/* 展开根会话的子树：子会话默认折叠（Task 0008 · D3）——不展开就断言不到树里的「同组」。 */
await page.click(`[data-testid="${ROOT}"] [data-tree-toggle]`);
await page.waitForSelector(`[data-shot-mask="session-rows"] [data-testid="${CHILD}"]`, { timeout: 8000 });
const expandedCount = await countOf('[data-shot-mask="session-rows"] [data-tree-depth]');
check("夹具注入成功：展开后 4 行（折叠开关真的接的是这棵树）", expandedCount === 4, `rows=${expandedCount}`);
const childDepth = await page.evaluate((sid) => {
  const row = document.querySelector(`[data-shot-mask="session-rows"] [data-testid="${sid}"]`);
  return row?.parentElement?.getAttribute("data-tree-depth") ?? "";
}, CHILD);
check("同组子会话真的在树里（depth=1），不是另一条平铺行", childDepth === "1", `depth=${childDepth}`);

/* ── 处 1：会话头部 · 任务信息区 ── */
await openSession(ROOT);
const headerTag = await readTag('[data-testid="header-task-group"]');
check("G1 头部：带组的会话 → 出现「以小组完成 · 查看 group.json」",
  headerTag.found && headerTag.text === TASK_GROUP_LINE, JSON.stringify(headerTag));
check("G1 头部：有布局盒且已挂载（不是 0×0 / display:none）",
  headerTag.found && headerTag.width > 0 && headerTag.height > 0 && headerTag.painted,
  `w=${headerTag.width} h=${headerTag.height} painted=${headerTag.painted}`);
check("G1 头部：带的是这一行的组 id（不是任意组）", headerTag.groupId === GROUP_A, headerTag.groupId);
const inMetaLine = await page.evaluate(() =>
  document.querySelector('[data-testid="header-task-group"]')?.closest('[data-testid="header-meta"]') !== null);
check("G1 头部：标签在任务信息那一行里（header-meta）", inMetaLine);
/* U3-a：头部这处不含成员信息 */
check("U3-a 头部组标签不含成员：文本逐字相等、子树 0 头像/img/svg、不出现「位成员」",
  headerTag.found && headerTag.text === TASK_GROUP_LINE && headerTag.media === 0 && headerTag.memberWords === false,
  `text=${headerTag.text} media=${headerTag.media} memberWords=${headerTag.memberWords}`);

/* ── 处 3：会话树「同组」 ── */
const sameTag = await readTag(`[data-testid="session-group-${CHILD}"]`);
check("G3 树：同组子会话上有「同组」（几何 + 文案 + 组 id）",
  sameTag.found && sameTag.text === SAME_GROUP_LABEL && sameTag.width > 0 && sameTag.height > 0
    && sameTag.painted && sameTag.groupId === GROUP_A, JSON.stringify(sameTag));
/* U3-c：树这处不含成员信息 */
check("U3-c 树「同组」标签不含成员：文本逐字相等、子树 0 头像/img/svg、不出现「位成员」",
  sameTag.found && sameTag.text === SAME_GROUP_LABEL && sameTag.media === 0 && sameTag.memberWords === false,
  `text=${sameTag.text} media=${sameTag.media} memberWords=${sameTag.memberWords}`);
check("G3 树：异组行没有「同组」", (await countOf(`[data-testid="session-group-${OTHER}"]`)) === 0);
check("G3 树：无组行没有「同组」", (await countOf(`[data-testid="session-group-${PLAIN}"]`)) === 0);
check("G3 树：当前会话自己不打「同组」", (await countOf(`[data-testid="session-group-${ROOT}"]`)) === 0);

/* 对称性：从子会话进去，根会话也该被标「同组」 */
await openSession(CHILD);
check("G3 树：从组员会话进入 → 组长那条被标「同组」（关系对称）",
  (await countOf(`[data-testid="session-group-${ROOT}"]`)) === 1);
check("G3 树：此时子会话自己不打标", (await countOf(`[data-testid="session-group-${CHILD}"]`)) === 0);

/* ── 处 1 的反例：无组的会话 → 头部整块不出现（不是空串、不是「（无）」） ── */
await openSession(PLAIN);
check("G1b 头部：无组的会话 → 组块命中 0 个（整块不出现）",
  (await countOf('[data-testid="header-task-group"]')) === 0);
check("G3 树：当前会话无组 → 全树没有「同组」",
  (await countOf('[data-testid^="session-group-"]')) === 0);

/* ── 处 2：Room 列表行 + 房间头 ── */
await page.getByTestId("rooms-entry").click();
await page.waitForSelector('[data-testid="room-row-room-grouped"]', { timeout: 15000 });
await page.waitForTimeout(250);
const roomRowCount = await countOf('[data-testid^="room-row-"]');
check("夹具注入成功：房间列表渲染出 2 个房间行（0 = 没测）", roomRowCount === 2, `rows=${roomRowCount}`);

const rowTag = await readTag('[data-testid="room-group-room-grouped"]');
check("G2 房间行：带组的房 → 出现「小组的讨论室」（几何 + 组 id）",
  rowTag.found && rowTag.text === ROOM_GROUP_LABEL && rowTag.width > 0 && rowTag.height > 0
    && rowTag.painted && rowTag.groupId === GROUP_A, JSON.stringify(rowTag));
check("G2 房间行：无组的房没有小标",
  (await countOf('[data-testid="room-group-room-plain"]')) === 0);
/* U3-b-列表：房间行小标不含成员信息 */
check("U3-b 房间行小标不含成员：文本逐字相等、子树 0 头像/img/svg、不出现「位成员」",
  rowTag.found && rowTag.text === ROOM_GROUP_LABEL && rowTag.media === 0 && rowTag.memberWords === false,
  `text=${rowTag.text} media=${rowTag.media} memberWords=${rowTag.memberWords}`);

await page.getByTestId("room-row-room-grouped").click();
await page.getByTestId("room-view").waitFor({ state: "visible", timeout: 10000 });
await page.waitForTimeout(250);
const headerRoomTag = await readTag('[data-testid="room-group"]');
check("G2b 房间头：带组的房 → 副标题出现「小组的讨论室」（几何 + 组 id）",
  headerRoomTag.found && headerRoomTag.text === ROOM_GROUP_LABEL && headerRoomTag.width > 0
    && headerRoomTag.height > 0 && headerRoomTag.painted && headerRoomTag.groupId === GROUP_A,
  JSON.stringify(headerRoomTag));
const inSubtitle = await page.evaluate(() =>
  document.querySelector('[data-testid="room-group"]')?.closest("p")?.textContent?.includes("房间 ·") === true);
check("G2b 房间头：标签在属性副标题行里（不是标题）", inSubtitle);
/* U3-b-头：房间头小标不含成员信息 */
check("U3-b 房间头小标不含成员：文本逐字相等、子树 0 头像/img/svg、不出现「位成员」",
  headerRoomTag.found && headerRoomTag.text === ROOM_GROUP_LABEL && headerRoomTag.media === 0
    && headerRoomTag.memberWords === false,
  `text=${headerRoomTag.text} media=${headerRoomTag.media} memberWords=${headerRoomTag.memberWords}`);

/* 无组的房：进房后房间头命中 0 个 */
await page.getByTestId("room-back").click();
await page.waitForTimeout(200);
await page.getByTestId("room-row-room-plain").click();
await page.getByTestId("room-view").waitFor({ state: "visible", timeout: 10000 });
await page.waitForTimeout(250);
check("G2b 房间头：无组的房 → 小标命中 0 个（整块不出现）",
  (await countOf('[data-testid="room-group"]')) === 0);

check("无 JS 报错", pageErrors.length === 0, pageErrors.slice(0, 1).join());

await page.screenshot({ path: join(process.cwd(), ".visual-matrix-shots", "group-marks.png"), fullPage: false }).catch(() => undefined);

await context.close();
await browser.close();

const failed = results.filter((item) => !item.ok).length;
console.log(`\n${results.length - failed}/${results.length} 通过${failed > 0 ? `；${failed} 项失败` : ""}`);
if (failed > 0) {
  console.log("失败项：");
  for (const item of results.filter((entry) => !entry.ok)) console.log(` - ${item.name}${item.detail === "" ? "" : `（${item.detail}）`}`);
}
process.exit(failed === 0 ? 0 : 1);
