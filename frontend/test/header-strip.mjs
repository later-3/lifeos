#!/usr/bin/env node
/**
 * 头部三段（项目 / feature / task）的浏览器契约（Task 0011）。
 *
 * ## 这道门禁拦什么
 *
 * 头部副标题旧实现用「选中的项目」（`currentGroup`）冒充「会话的项目」，用
 * `currentGroup.project.id` 去查 task 标题，并且根本没有 feature 段：
 *
 *   `coder · workspace · amr-link-joey/deepseek-v4.1-flash · max · 0062`
 *
 * 三个现象同一个根因：**三段读的都不是会话自己的行对象**。
 *
 * ## 为什么夹具必须让「选中项目」与「行所属项目」不同
 *
 * 这条 bug 长期没被发现，是因为正常路径（刷新 / 从 URL 直接打开）里
 * `entryTargetOf()` 会把 `selectedProjectId` 对齐到会话所属项目。只有
 * **点另一个项目的会话行**（`openSession` 不改 `selectedProjectId`）才会错位。
 * 所以本测试先停在 workspace 草稿，再点 lifeos 分组里的会话——这正是用户遇到的那条路径。
 *
 * ## 活性（每条都能被错误实现弄红）
 *
 * - 项目段回退用 `currentGroup` → 断言 1 红（显示 workspace）；
 * - task 段改用 `meta.activeTaskId` + `/tasks` → 断言 2 红（夹具故意让 meta 与行不一致：
 *   meta 给 9999，行给 0062）；
 * - feature 段缺失 / `f-default` 隐藏 / 无 task 仍渲染 → 断言 3/4/5 分别红；
 * - 删掉「无会话 → 项目默认 Task」那条路径 → 断言 6 红。
 *
 * ## 假绿防线（testing 2.15 / 2.26）
 *
 * 先断言"夹具真的渲染出 4 行"，再断言头部；否则 0 行上的"什么都没显示"恒真。
 *
 * 用法：APP_URL=http://localhost:<port> node frontend/test/header-strip.mjs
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
  schemaVersion: 1, defaultSessionId: "ws-row-0000-4000-8000-000000000001",
};
const WORKSPACE = { id: "workspace", name: "workspace", isDefault: true };
const LIFEOS = { id: "lifeos", name: "lifeos" };

const FEATURE_ID = "f-5x5c34tk4m3g";
const FEATURE_TITLE = "多Agent群聊协作";
const TASK_ID = "0062";
const TASK_TITLE = "工具权限统一管理";

const WS_ROW = "ws-row-0000-4000-8000-000000000001";
const FEATURE_ROW = "header-feature-0000-4000-8000-000000000002";
const DEFAULT_ROW = "header-default-0000-4000-8000-000000000003";
const NOTASK_ROW = "header-notask-0000-4000-8000-000000000004";

/* 时间用"现在"：日期桶的「今天」默认展开，夹具才会真的画出来。 */
const NOW = new Date().toISOString();
const COUNTS = { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 };
const TIME = { createdAt: NOW, lastActivityAt: NOW, fileModifiedAt: NOW };

const rowOf = (sessionId, title, project, task) => ({
  sessionId, agentId: AGENT.id,
  title: { raw: title, display: title },
  project, task, peer: null, counts: COUNTS, time: TIME,
  activity: { state: "idle" }, isDefault: false,
});

const baseTask = { status: "进行中", type: "development" };
const FEATURE_TASK = { id: TASK_ID, title: TASK_TITLE, ...baseTask, featureId: FEATURE_ID, featureTitle: FEATURE_TITLE };
const DEFAULT_TASK = { id: "0001", title: "默认", ...baseTask, featureId: "f-default" };

const ROWS = {
  [WS_ROW]: rowOf(WS_ROW, "workspace 的会话", WORKSPACE, null),
  [FEATURE_ROW]: rowOf(FEATURE_ROW, "头部归属验证", LIFEOS, FEATURE_TASK),
  [DEFAULT_ROW]: rowOf(DEFAULT_ROW, "默认需求会话", LIFEOS, DEFAULT_TASK),
  [NOTASK_ROW]: rowOf(NOTASK_ROW, "没有任务的会话", LIFEOS, null),
};

/* 会话详情：**故意让 meta 与行对象不一致**（meta 给 9999），
   证明 task 段读的是行，不是 meta + `/tasks`。 */
const META_TASK_DECOY = "9999";
const META = {
  model: { provider: "amr-link-joey", id: "deepseek-v4.1-flash" },
  thinkingLevel: "max",
  running: false,
  context: null,
  activeTaskId: META_TASK_DECOY,
};

const browser = await playwright.chromium.launch({
  headless: true, executablePath: playwright.chromium.executablePath(),
  args: ["--no-proxy-server", "--font-render-hinting=none", "--disable-lcd-text"],
});
const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 200)));

/* ── REST：一个函数式 route 按 URL 分发（不要多条通配，见 feature-label 头注） ── */
/* 只拦应用 API（`/api/...`）：`/src/api/header-strip.ts` 这类模块也含 `/api/`，
   宽正则会把模块请求也 fulfill 成 JSON → 浏览器报 MIME 错误、页面整页空白。 */
await page.route(/^https?:\/\/[^/]+\/api\/.*$/, async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

  if (path === "/api/agents") return json({ items: [AGENT] });
  if (path === "/api/entities") return json({ items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
  if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json({ items: [WORKSPACE, LIFEOS] });
  if (/^\/api\/agents\/[^/]+\/groups$/.test(path)) {
    return json({ items: [
      { project: WORKSPACE, sessions: [ROWS[WS_ROW]] },
      { project: LIFEOS, sessions: [ROWS[FEATURE_ROW], ROWS[DEFAULT_ROW], ROWS[NOTASK_ROW]] },
    ] });
  }
  if (/^\/api\/agents\/[^/]+\/config$/.test(path)) return json({ model: null, thinkingLevel: "medium" });
  if (/^\/api\/agents\/[^/]+\/notices$/.test(path)) return json({ items: [] });
  if (/turns\/last$/.test(path)) return json({ turn: null });
  /* 无会话（草稿）时的默认 Task；有会话时**不该**被调用——真被调用也只会给出诱饵标题。 */
  if (/^\/api\/agents\/[^/]+\/projects\/[^/]+\/tasks$/.test(path)) {
    return json({ items: [{ id: META_TASK_DECOY, title: "诱饵任务（meta/清单来源）", status: "进行中", type: "development", category: "A" },
      { id: "0001", title: "默认", status: "进行中", type: "development", category: "A", isDefault: true }] });
  }
  if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(path)) return json({ messages: [], meta: META });
  return json({});
});
await page.route("**/api/profile", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ name: "me" }) }));
await page.route("**/api/runtime", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ running: [], draining: false }) }));
await page.route("**/api/events/focus", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));

await page.addInitScript(EVENT_CHANNEL_STUB);

/* 起点 = workspace 草稿（选中项目 workspace）；会话行在 lifeos 分组里 —— 两者不同，bug 才会现形。 */
await page.goto(`${APP_URL}/?agent=${AGENT.id}&project=workspace`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(`[data-shot-mask="session-rows"] [data-testid="${FEATURE_ROW}"]`, { timeout: 20000 });
await page.waitForTimeout(300);

const readHeader = () => page.evaluate(() => ({
  title: document.querySelector("header h1")?.textContent?.trim() ?? "",
  meta: document.querySelector('[data-testid="header-meta"]')?.textContent?.trim() ?? "",
}));
const segmentsOf = (meta) => meta.split(" · ").map((part) => part.trim()).filter((part) => part !== "");

/* 夹具注入成功：0 行 = 没测（testing 2.26） */
const rowCount = await page.evaluate(() =>
  document.querySelectorAll('[data-shot-mask="session-rows"] [data-tree-depth]').length);
check("夹具注入成功：lifeos 分组渲染出 4 行（0 行 = 没测）", rowCount === 4, `rows=${rowCount}`);

/* 草稿态（无会话）：项目段仍用**选中项目**，task 段用项目默认 Task，feature 缺席。
   活性：把这条路径删掉 → 红。 */
const draft = await readHeader();
check("6 草稿态：项目段 = 选中项目 workspace，task 段 = 项目默认 Task",
  segmentsOf(draft.meta).includes("workspace") && draft.meta.includes("0001 默认"),
  draft.meta);
check("6 草稿态：没有 feature 段（没有 task，段缺席）",
  !draft.meta.includes(FEATURE_TITLE) && !draft.meta.includes("默认 ·"), draft.meta);

/* 点 lifeos 分组里的会话：selectedProjectId 仍是 workspace，会话属于 lifeos。 */
await page.click(`[data-testid="${FEATURE_ROW}"] [role="button"]`);
await page.waitForFunction(
  (want) => document.querySelector("header h1")?.textContent?.trim() === want,
  "头部归属验证", { timeout: 15000 },
);
await page.waitForTimeout(200);

let header = await readHeader();
let segments = segmentsOf(header.meta);

check("1 项目段 = 会话自己的项目 lifeos（不是选中的 workspace）",
  segments.includes("lifeos") && !segments.includes("workspace"),
  header.meta);
check("2 task 段 = 会话行自己的 Task（带标题），不是 meta/清单里的诱饵",
  segments.includes(`${TASK_ID} ${TASK_TITLE}`) && !header.meta.includes(META_TASK_DECOY),
  header.meta);
check("3 feature 段 = 多Agent群聊协作（位置在 project 之后、model 之前）",
  segments.indexOf("lifeos") === 1 && segments.indexOf(FEATURE_TITLE) === 2,
  segments.join(" | "));

/* f-default 的会话：feature 段显式「默认」。活性：隐藏 → 红。 */
await page.click(`[data-testid="${DEFAULT_ROW}"] [role="button"]`);
await page.waitForFunction(
  (want) => document.querySelector("header h1")?.textContent?.trim() === want,
  "默认需求会话", { timeout: 15000 },
);
await page.waitForTimeout(200);
header = await readHeader();
segments = segmentsOf(header.meta);
check("4 f-default：feature 段显示「默认」（不是隐藏、不是 f-default）",
  segments.includes("默认") && !segments.includes("f-default") && segments.indexOf("默认") === 2,
  header.meta);

/* 无 task 的会话：feature 段与 task 段都**缺席**（不是空串/占位）。
   活性：仍渲染空段 → segments 出现空项（上面 filter 掉空项后会少一项，这里用原始串断言双分隔符）。 */
await page.click(`[data-testid="${NOTASK_ROW}"] [role="button"]`);
await page.waitForFunction(
  (want) => document.querySelector("header h1")?.textContent?.trim() === want,
  "没有任务的会话", { timeout: 15000 },
);
await page.waitForTimeout(200);
header = await readHeader();
segments = segmentsOf(header.meta);
check("5 无 task：feature 段与 task 段都缺席，且不产生空段/占位",
  segments.length === 4 && !header.meta.includes("默认") && !header.meta.includes(META_TASK_DECOY)
    && !header.meta.includes(" ·  · "),
  header.meta);

check("无 JS 报错", pageErrors.length === 0, pageErrors.slice(0, 1).join());

/* 截图留给人眼（形状类问题断言不出来）：进 gitignore 的 shots 目录。 */
await page.screenshot({ path: join(process.cwd(), ".visual-matrix-shots", "header-strip.png"), fullPage: false }).catch(() => undefined);

await context.close();
await browser.close();

const failed = results.filter((item) => !item.ok).length;
console.log(`\n${results.length - failed}/${results.length} 通过${failed > 0 ? `；${failed} 项失败` : ""}`);
process.exit(failed === 0 ? 0 : 1);
