#!/usr/bin/env node
/**
 * 人类实体「同一套渲染」契约（Task 0003 · A1）。
 *
 * 背景：点左栏「我」只看到一个 workspace 项目——旧 `selectHuman` 只调
 * `/api/agents/<humanId>/sessions` 再手动 `setGroups([workspace])`，**前端造数据**。
 * 0003 改为与 Agent 完全相同的取数：`/api/agents/<humanId>/groups`（空项目也渲染成组头）。
 *
 * 验收（reviewer：必须请求级断言）：
 *   H1 点「我」→ 命中 `GET /api/agents/<humanId>/groups`；且**不**命中旧列表端点 `GET /api/agents/<humanId>/sessions`；
 *   H2 8 个项目（含 7 个空项目）都渲染成组头——空组不回落到单组；
 *   H3 选一个空项目 → 发消息 → 命中 `POST /api/agents/<humanId>/projects/<pid>/sessions`，路径 pid = 选中项目；
 *   H4 活性：把 `selectHuman` 改回「写死 workspace 一组」→ H1/H2/H3 必红（本脚本即门禁）。
 *
 * 运行：node frontend/test/run-isolated.mjs frontend/test/human-projects.mjs
 * 夹具：route-mock（无后端也可以，但实例自带 vite 即可）；人类实体 + 1 个 AI + 8 个项目的 groups。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const APP = process.env.APP_URL ?? "http://127.0.0.1:43130";
const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(process.cwd(), "frontend/node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);
let pw;
for (const c of CANDIDATES) {
  if (!existsSync(c)) continue;
  const m = await import(c);
  pw = m.default ?? m;
  break;
}
if (pw === undefined) throw new Error("找不到 playwright-core");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const HUMAN_ID = "u-owner";
const AI_ID = "lifeosagent";
const AI = { schemaVersion: 1, id: AI_ID, name: "Life OS Agent", defaultProjectId: "p1" };
const HUMAN = { schemaVersion: 1, id: HUMAN_ID, name: "xu", kind: "human", isSelf: true };
/** 8 个项目：p1 有 1 条会话，p2…p8 全空（reviewer 要的空组渲染形态）。 */
const PROJECTS = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
const nowIso = () => new Date().toISOString();
const groupOf = (pid, sessions = []) => ({ project: { id: pid, name: pid === "p1" ? "项目一" : `项目${pid.slice(1)}`, isDefault: pid === "p1" }, sessions });
const HUMAN_GROUPS = [
  groupOf("p1", [{
    sessionId: "hs-1", title: { raw: "和 xu 的对话", display: "和 xu 的对话" }, project: { id: "p1", name: "项目一", isDefault: true },
    task: null, peer: null, counts: { user: 1, assistant: 0, toolResult: 0, system: 0, total: 1 },
    time: { createdAt: nowIso(), lastActivityAt: nowIso(), fileModifiedAt: nowIso() },
    activity: { state: "idle" }, isDefault: false,
  }]),
  ...PROJECTS.slice(1).map((pid) => groupOf(pid)),
];

const browser = await pw.chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const calls = [];
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  const method = route.request().method();
  calls.push({ method, path, at: Date.now() });
  if (/^\/api\/guest\/invite\//.test(path)) return json(route, { valid: false, reason: "invalid" });   // probe → real 模式
  if (path === "/api/agents") return json(route, { items: [AI] });
  if (path === "/api/entities") return json(route, { items: [AI, { ...HUMAN, kind: "human", isSelf: true }] });
  if (path === "/api/profile") return json(route, { id: HUMAN_ID, name: "xu" });
  if (path === `/api/agents/${HUMAN_ID}/groups`) return json(route, { items: HUMAN_GROUPS });
  if (path === `/api/agents/${AI_ID}/groups`) return json(route, { items: [groupOf("p1")] });
  if (path === `/api/agents/${HUMAN_ID}/sessions`) return json(route, { items: [] });   // 旧端点：只用于断言"没被调"
  // 人发送：POST /api/agents/<human>/projects/<pid>/sessions
  if (new RegExp(`^/api/agents/${HUMAN_ID}/projects/[^/]+/sessions$`).test(path) && method === "POST") {
    return json(route, { sessionId: "hs-new" }, 201);
  }
  if (new RegExp(`^/api/agents/${HUMAN_ID}/sessions/[^/]+/messages$`).test(path) && method === "POST") {
    return json(route, { ok: true }, 201);
  }
  if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: PROJECTS.map((pid) => ({ id: pid, name: pid })) });
  if (/\/sessions$/.test(path) || /\/sessions\/[^/]+$/.test(path)) return json(route, { items: [], messages: [], meta: { running: false }, hasOlder: false });
  if (/\/config$/.test(path)) return json(route, { model: null });
  if (/turns\/last$/.test(path)) return json(route, { turn: null });
  if (/\/annotations$/.test(path)) return json(route, { annotations: [] });
  if (/\/rail$/.test(path)) return json(route, { items: [] });
  if (/\/notices$/.test(path)) return json(route, []);
  return json(route, {});
});
await page.route("**/api/runtime", (r) => json(r, { running: [], draining: false }));
await page.route("**/api/events**", (r) => json(r, {}));
await page.route("**/api/ui-prefs", (r) => json(r, {}));

await page.goto(APP, { waitUntil: "domcontentloaded" });
await page.waitForSelector('[data-testid="user-rows"]', { timeout: 15000 });
await page.waitForSelector('[data-shot-mask="agent-rows"] [role="button"]', { timeout: 15000 });

/* ── 点「我」 ── */
calls.length = 0;
await page.locator(`[data-testid="user-row-${HUMAN_ID}"]`).click();
await page.waitForTimeout(1200);

/* H1：命中 /groups，没命中旧列表端点 */
{
  const groupsCalls = calls.filter((c) => c.method === "GET" && c.path === `/api/agents/${HUMAN_ID}/groups`);
  const listCalls = calls.filter((c) => c.method === "GET" && c.path === `/api/agents/${HUMAN_ID}/sessions`);
  check("H1 点「我」→ 命中 GET /api/agents/<human>/groups（不是旧 /sessions 自造组）",
    groupsCalls.length >= 1 && listCalls.length === 0,
    `groups=${groupsCalls.length} sessions=${listCalls.length}`);
}

/* H2：8 个项目都渲染成组头（空组也渲染） */
{
  const groupIds = await page.locator("[data-project-id]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-project-id")));
  const panelText = await page.locator('[data-testid="groups-panel"]').innerText();
  const hasAll = PROJECTS.every((pid) => groupIds.includes(pid));
  check("H2 8 个组都渲染成组头（7 个空组不回落到单组）", hasAll && groupIds.length === 8,
    `组=${JSON.stringify(groupIds)}`);
  check("H2b 空组标题可见（项目2）", /项目2/.test(panelText), panelText.replace(/\n/g, " | ").slice(0, 120));
}

/* H3：在空项目 p3 建草稿 → 发消息 → POST 路径 pid = p3 */
{
  // 真实流程：项目行的「在 <项目> 新建会话」→ 草稿态（sessionId 清空、选中 = p3）→ 发送即建会话。
  await page.getByRole("button", { name: /在 项目3 新建会话/ }).first().click();
  await page.waitForTimeout(500);
  const selected = await page.locator('[data-project-id="p3"] [aria-current="true"]').count();
  calls.length = 0;
  const input = page.getByRole("textbox", { name: "输入消息" });
  await input.fill("给项目3的一条消息");
  const send = page.getByRole("button", { name: "发送" });
  const sendDisabled = await send.isDisabled();
  await send.click({ force: true }).catch(() => {});
  await page.waitForTimeout(800);
  const create = calls.find((c) => c.method === "POST" && /^\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/.test(c.path));
  check("H3 人发送命中 POST /api/agents/<human>/projects/<pid>/sessions 且 pid = 选中项目",
    create !== undefined && create.path === `/api/agents/${HUMAN_ID}/projects/p3/sessions`,
    `selected=${selected} sendDisabled=${sendDisabled} create=${create === undefined ? "无" : create.path}`);
}

await ctx.close();
await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length > 0 ? 1 : 0);
