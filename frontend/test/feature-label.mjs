#!/usr/bin/env node
/**
 * 行上 feature 标签的浏览器契约（Task 0009）。
 *
 * 五个用例（brief §3 的验收表）：
 * 1. `f-default` 显示「默认」；
 * 2. 有 `featureTitle` 显示名字，**不是**裸 id；
 * 3. 有 id 无 title 回落 id；
 * 4. 没有 task 不显示；
 * 5. `row` 补丁整块替换 `task` 后，feature 名仍在（不回退 id）。
 *
 * ## 为什么用注入夹具而不是真后端
 *
 * 第 5 条要精确控制"补丁什么时候到、带什么字段"；真跑一个回合既慢又依赖模型。
 * 假 WebSocket（`event-channel-stub.mjs`）让我们手动推帧，REST 用**一个函数式 route**
 * 按 URL 分发（多条通配 route 的 LIFO 覆盖是踩过的坑，见 status-scenarios 的头注）。
 *
 * ## 假绿防线（testing 2.15 / 2.26）
 *
 * 先断言"夹具真的渲染出 4 行了"，再断言标签；否则 0 个元素上的"全都不存在"恒真。
 * 标签还断言**有布局盒**（宽高 > 0、offsetParent 非空）——只在 DOM 里但 0×0 等于没显示。
 *
 * 用法：APP_URL=http://localhost:5177 node frontend/test/feature-label.mjs
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";

const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(process.cwd(), "frontend/node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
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

/* ── 夹具：四种 task 形态各一行（顺序 = 渲染顺序） ── */
const TITLE_ROW = "feature-title-0000-4000-8000-000000000001";
const DEFAULT_ROW = "feature-default-0000-4000-8000-000000000002";
const ID_ONLY_ROW = "feature-idonly-0000-4000-8000-000000000003";
const NO_TASK_ROW = "feature-notask-0000-4000-8000-000000000004";
const FEATURE_ID = "f-5x5c34tk4m3g";
const FEATURE_TITLE = "多Agent群聊协作";

const AGENT = { id: "lifeosagent", name: "Life Agent", description: "", defaultProjectId: "workspace", schemaVersion: 1, defaultSessionId: TITLE_ROW };
const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
const COUNTS = { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 };
const TIME = { createdAt: "2026-12-08T00:00:00.000Z", lastActivityAt: "2026-12-08T00:00:00.000Z", fileModifiedAt: "2026-12-08T00:00:00.000Z" };

const rowOf = (sessionId, task) => ({
  sessionId, agentId: AGENT.id,
  title: { raw: `会话 ${sessionId.slice(0, 14)}`, display: `会话 ${sessionId.slice(0, 14)}` },
  project: PROJECT, task, peer: null, counts: COUNTS, time: TIME,
  activity: { state: "idle" }, isDefault: false,
});

const baseTask = { status: "进行中", type: "development" };
const ROWS = [
  rowOf(TITLE_ROW, { id: "0001", title: "任务一", ...baseTask, featureId: FEATURE_ID, featureTitle: FEATURE_TITLE }),
  rowOf(DEFAULT_ROW, { id: "0002", title: "任务二", ...baseTask, featureId: "f-default" }),
  rowOf(ID_ONLY_ROW, { id: "0003", title: "任务三", ...baseTask, featureId: "f-legacy0000000" }),
  rowOf(NO_TASK_ROW, null),
];

const browser = await playwright.chromium.launch({
  headless: true, executablePath: playwright.chromium.executablePath(),
  args: ["--no-proxy-server", "--font-render-hinting=none", "--disable-lcd-text"],
});
const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error).slice(0, 200)));

/* ── REST：一个函数式 route 按 URL 分发（不要多条通配，见头注） ── */
await page.route(/\/api\/(?:agents|entities).*$/, async (route) => {
  const path = new URL(route.request().url()).pathname;
  const json = (body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  if (path === "/api/agents") return json({ items: [AGENT] });
  if (path === "/api/entities") return json({ items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
  if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json({ items: [PROJECT] });
  if (/^\/api\/agents\/[^/]+\/groups$/.test(path)) return json({ items: [{ project: PROJECT, sessions: ROWS }] });
  if (/^\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/.test(path)) return json({ items: ROWS });
  if (/^\/api\/agents\/[^/]+\/config$/.test(path)) return json({ model: null, thinkingLevel: "medium" });
  if (/turns\/last$/.test(path)) return json({ turn: null });
  if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(path)) return json({ messages: [], meta: {} });
  return json({});
});
await page.route("**/api/profile", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ name: "me" }) }));
await page.route("**/api/runtime", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ running: [], draining: false }) }));
await page.route("**/api/events/focus", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));

/* ── 事件通道：假 WebSocket，补丁由脚本手动推（第 5 条要精确时序） ── */
await page.addInitScript(EVENT_CHANNEL_STUB);

await page.goto(`${APP_URL}/?agent=${AGENT.id}&project=workspace`, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[data-shot-mask="session-rows"] [data-testid]', { timeout: 20000 });
await page.waitForTimeout(400);

const read = () => page.evaluate(() => {
  const box = document.querySelector('[data-shot-mask="session-rows"]');
  if (box === null) return { rows: 0, list: [] };
  /* 行 = 每棵树的 wrapper（`data-tree-depth`），行根才是 `data-testid`：
     直接按 `[data-testid]` 数会把行内的按钮/计数也算成一行（实测 4 行报 8）。 */
  const wrappers = [...box.querySelectorAll("[data-tree-depth]")];
  return {
    rows: wrappers.length,
    list: wrappers.map((wrapper) => ({
      testid: wrapper.querySelector("[data-testid]")?.getAttribute("data-testid") ?? null,
      text: (wrapper.textContent ?? "").trim(),
      chips: [...wrapper.querySelectorAll("[data-feature-id]")].map((chip) => {
        const rect = chip.getBoundingClientRect();
        return {
          featureId: chip.getAttribute("data-feature-id"),
          text: (chip.textContent ?? "").trim(),
          title: chip.getAttribute("title") ?? "",
          visible: rect.width > 0 && rect.height > 0 && chip.offsetParent !== null,
        };
      }),
    })),
  };
});

let snapshot = await read();
check("夹具注入成功：列表里渲染出 4 行（0 行 = 没测）", snapshot.rows === 4, `rows=${snapshot.rows}`);
const byRow = () => new Map(snapshot.list.map((row) => [row.testid, row.chips]));
const chipOf = (sessionId) => (byRow().get(sessionId) ?? [])[0];

/* 1) 有 featureTitle：显示名字，不是裸 id（活性：用 id 渲染 → 红） */
const titleChip = chipOf(TITLE_ROW);
check("1 有 title 显示名字（不是裸 id）",
  titleChip !== undefined && titleChip.text === FEATURE_TITLE && titleChip.text !== FEATURE_ID && titleChip.featureId === FEATURE_ID,
  JSON.stringify(titleChip));
check("1 标签有真实布局盒（0×0 = 没显示）", titleChip?.visible === true, JSON.stringify(titleChip));
check("1 悬停保留完整信息（名字 + id）", titleChip?.title === `所属需求：${FEATURE_TITLE}（${FEATURE_ID}）`, `title=${titleChip?.title}`);

/* 2) f-default：显式显示「默认」（活性：改回隐藏 → 红） */
const defaultChip = chipOf(DEFAULT_ROW);
check("2 f-default 显示「默认」", defaultChip !== undefined && defaultChip.text === "默认" && defaultChip.featureId === "f-default",
  JSON.stringify(defaultChip));

/* 3) 有 id 无 title：回落 id（不编名字） */
const idOnlyChip = chipOf(ID_ONLY_ROW);
check("3 有 id 无 title 回落显示 id", idOnlyChip !== undefined && idOnlyChip.text === "f-legacy0000000" && idOnlyChip.featureId === "f-legacy0000000",
  JSON.stringify(idOnlyChip));

/* 4) 没有 task：不显示（活性：恒显示 → 红） */
check("4 没有 task 的行不显示 feature", (byRow().get(NO_TASK_ROW) ?? []).length === 0,
  JSON.stringify(byRow().get(NO_TASK_ROW)));

/* 5) 补丁整块替换 task：feature 名不能回退成 id。
   活性：前端若在 applyRowPatch 里重拼 task、丢掉未知字段 → 这里红；
   服务端若漏带 featureTitle，由后端契约 `test/row-task-feature.test.mjs` T29e 先红。 */
await page.waitForFunction(() => typeof window.__ssePush === "function", null, { timeout: 15000 });
await page.evaluate(([sessionId, featureId, featureTitle]) => {
  window.__ssePush("row", {
    type: "row", agentId: "lifeosagent", sessionId, projectId: "workspace",
    patch: {
      task: {
        id: "0009", title: "切换后的任务", status: "进行中", type: "development",
        featureId, featureTitle,
      },
    },
  });
}, [TITLE_ROW, FEATURE_ID, FEATURE_TITLE]);
await page.waitForTimeout(250);

snapshot = await read();
const patchedChip = chipOf(TITLE_ROW);
const patchedRow = snapshot.list.find((row) => row.testid === TITLE_ROW);
check("5 补丁后 feature 名仍在（没有回退成裸 id）",
  patchedChip !== undefined && patchedChip.text === FEATURE_TITLE && patchedChip.text !== FEATURE_ID,
  JSON.stringify(patchedChip));
check("5 补丁后悬停信息仍完整", patchedChip?.title === `所属需求：${FEATURE_TITLE}（${FEATURE_ID}）`, `title=${patchedChip?.title}`);
check("5 补丁确实替换了 Task（否则这条测的是空气）",
  patchedRow !== undefined && patchedRow.text.includes("0009 切换后的任务"), `text=${patchedRow?.text.slice(0, 80)}`);

check("无 JS 报错", pageErrors.length === 0, pageErrors.slice(0, 1).join());

/* 截图留给人眼（形状类问题断言不出来）：进 gitignore 的 shots 目录。 */
await page.screenshot({ path: join(process.cwd(), ".visual-matrix-shots", "feature-label.png"), fullPage: false }).catch(() => undefined);

await context.close();
await browser.close();

const failed = results.filter((item) => !item.ok).length;
console.log(`\n${results.length - failed}/${results.length} 通过${failed > 0 ? `；${failed} 项失败` : ""}`);
process.exit(failed === 0 ? 0 : 1);
