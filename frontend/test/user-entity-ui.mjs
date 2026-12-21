#!/usr/bin/env node
/**
 * 0038 · T4a 界面契约：用户进左栏列表（分隔线）+ human 会话发送分支。
 *
 * 锁什么（断言到几何/文本，testing 2.15）：
 * 1. A1 左栏「用户」段存在、显示「我」、**不在 `agent-rows` 容器内**（6 个"第一个助手行"锚点的活性前提）；
 *    点用户行 → 打开 human 会话（composer 可见）。
 * 2. A2 发一条文本 → POST 到 human 实体的 messages 端点 → 消息上屏（1 条、role=user）、
 *    **无 assistant 占位、无 busy 指示**（T2 透传：201 transport:"human"，无事件无回合）。
 * 3. A3 控件分叉：human 会话无 SessionBar（composer-dock）/无「添加图片」/斜杠面板无 AI 命令（/compact、/abort）
 *    且保留通用命令（/name）；切回 AI 助手 → SessionBar 回归。
 * 4. A6 活性锚点：本测试的 T1b（容器外断言）即活性断言——把用户段移回 agent-rows 内 → 必红。
 *
 * 运行：`node frontend/test/run-isolated.mjs frontend/test/user-entity-ui.mjs`（全 route-mock，无后端）。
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
const AI = { schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" };
const HUMAN = { schemaVersion: 1, id: "u-owner", name: "owner", kind: "human", isSelf: true };   // 0001：isSelf 由后端下发（0006），显示名读实体 + 「· 我」小标
const HUMAN_SESSION = "hs_1";

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
const page = await context.newPage();
page.setDefaultTimeout(10000);
const calls = [];
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

// 谓词按 pathname 判（`**/api/**` 通配会把 /src/api/*.ts 的**模块请求**也截走——返回 JSON 让 app 直接挂）。
await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
  const path = new URL(route.request().url()).pathname;
  const method = route.request().method();
  calls.push(`${method} ${path}`);
  if (path === "/api/entities") {
    return json(route, { items: [AI, HUMAN] });
  }
  if (path === "/api/agents") return json(route, { items: [AI] });
  if (path === "/api/me") return json(route, { capabilities: { canWrite: true, canAdmin: true } });
  if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
  if (path === "/api/ui-prefs") return json(route, {});
  if (path === "/api/logs" && method === "POST") return json(route, {});
  if (/\/runtime$/.test(path)) return json(route, { running: [], draining: false });
  if (path === "/api/events/focus") return json(route, {});
  if (/^\/api\/agents\/[^/]+\/notices/.test(path)) return json(route, { items: [] });
  if (/^\/api\/agents\/[^/]+\/config$/.test(path)) return json(route, { model: null, thinkingLevel: "medium" });
  if (/turns\/last$/.test(path)) return json(route, { turn: null });
  if (/^\/api\/agents\/[^/]+\/queue/.test(path)) return json(route, { items: [] });
  // AI 助手：projects + groups（一条无消息会话即可，不点开它）
  if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [{ id: "workspace", name: "workspace", isDefault: true }] });
  // 0003：人走 /groups（与 Agent 同一套）——夹具给 workspace 组，里面放那条既有会话（否则点了人没有可打开的会话）
  if (path === `/api/agents/${HUMAN.id}/groups`) {
    return json(route, { items: [{ project: { id: "workspace", name: "workspace", isDefault: true }, sessions: [{
      sessionId: HUMAN_SESSION, agentId: HUMAN.id, entityKind: "human",
      title: { raw: "给owner的会话", display: "给owner的会话" },
      project: { id: "workspace", name: "workspace" },
      task: null, peer: null,
      counts: { user: 1, assistant: 0, toolResult: 0, system: 0, total: 1 },
      time: { createdAt: NOW, lastMessageAt: NOW, lastActivityAt: NOW, fileModifiedAt: NOW },
      activity: { state: "idle" }, isDefault: false,
    }] }] });
  }
  // 0003：人发消息按项目建会话（新契约）；旧 /sessions POST 保留无害
  if (new RegExp(`^/api/agents/${HUMAN.id}/projects/[^/]+/sessions$`).test(path) && method === "POST") {
    calls.push(`CREATE-PROJECT ${path}`);
    return json(route, { sessionId: "hs_new" }, 201);
  }
  if (/^\/api\/agents\/[^/]+\/groups$/.test(path)) {
    return json(route, { items: [{ project: { id: "workspace", name: "workspace", isDefault: true }, sessions: [] }] });
  }
  // human：会话列表（一条已有会话）+ 详情 + 发送
  if (path === `/api/agents/${HUMAN.id}/sessions` && method === "GET") {
    return json(route, { items: [{
      sessionId: HUMAN_SESSION, agentId: HUMAN.id, entityKind: "human",
      title: { raw: "给owner的会话", display: "给owner的会话" },
      project: { id: "workspace", name: "workspace" },
      // 行形状照 SessionRow（task 恒有，null = 无任务）：漏了会以 undefined 过 `!== null` 判据 → 渲染崩（实测）。
      task: null, peer: null,
      counts: { user: 1, assistant: 0, toolResult: 0, system: 0, total: 1 },
      time: { createdAt: NOW, lastMessageAt: NOW, lastActivityAt: NOW, fileModifiedAt: NOW },
      activity: { state: "idle" }, isDefault: false,
    }] });
  }
  if (path === `/api/agents/${HUMAN.id}/sessions` && method === "POST") {
    calls.push(`CREATE ${path}`);
    return json(route, { sessionId: "hs_new" }, 201);
  }
  if (path === `/api/agents/${HUMAN.id}/sessions/${HUMAN_SESSION}` && method === "GET") {
    return json(route, { messages: [], meta: { running: false, model: null, context: undefined, payload: undefined } });
  }
  if (path === `/api/agents/${HUMAN.id}/sessions/${HUMAN_SESSION}/annotations`) return json(route, { items: [] });
  if (path === `/api/agents/${HUMAN.id}/sessions/${HUMAN_SESSION}/messages` && method === "POST") {
    const body = JSON.parse(route.request().postData() ?? "{}");
    calls.push(`SEND ${path} ${JSON.stringify(body)}`);
    return json(route, { accepted: true, transport: "human", messageId: "m1", turnId: "t1" }, 201);
  }
  if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+\/messages$/.test(path) && method === "POST") {
    calls.push(`SEND-OTHER ${path}`);
    return json(route, { accepted: true }, 201);
  }
  return json(route, {});
});
// 页面内钩 console.error（Playwright 拿不到 %o 的对象本体）：序列化进 window.__errs，崩溃栈可读。
await page.addInitScript(() => {
  window.__errs = [];
  const original = console.error;
  console.error = (...parts) => {
    try {
      window.__errs.push(parts.map((p) => {
        if (p instanceof Error) return `${p.name}: ${p.message}\n${(p.stack ?? "").slice(0, 600)}`;
        if (typeof p === "object" && p !== null) return JSON.stringify(p)?.slice(0, 300) ?? "null";
        return String(p);
      }).join(" | "));
    } catch { /* 忽略 */ }
    original(...parts);
  };
});
await page.addInitScript(EVENT_CHANNEL_STUB);
await page.goto(`${APP_URL}/`, { waitUntil: "domcontentloaded" });
await page.getByTestId("agent-rows-mask").waitFor({ state: "attached", timeout: 15000 }).catch(() => {});
const errs = [];
page.on("pageerror", (e) => errs.push(String(e).slice(0, 400)));
page.on("console", async (m) => {
  if (m.type() !== "error") return;
  try {
    const parts = await Promise.all(m.args().map((a) => a.jsonValue().catch(() => "<unser>")));
    errs.push(parts.map((p) => (typeof p === "object" && p !== null ? JSON.stringify(p)?.slice(0, 500) : String(p).slice(0, 500))).join(" | "));
  } catch { errs.push(m.text().slice(0, 300)); }
});
await page.locator('[data-shot-mask="agent-rows"]').waitFor({ state: "visible", timeout: 15000 }).catch(async () => {
  console.log("DIAG body:", (await page.evaluate(() => document.body.innerText)).slice(0, 200));
  console.log("DIAG root:", (await page.evaluate(() => document.getElementById("root")?.innerHTML?.length ?? document.querySelector("#app")?.innerHTML?.length ?? -1)));
  console.log("DIAG errs:", errs.join(" | ") || "(none)");
  console.log("DIAG calls:", calls.slice(0, 12).join(","));
});
await page.waitForTimeout(600);

/* 1 A1：用户段在 agent-rows 容器之外；显示「我」 */
{
  const containment = await page.evaluate(() => {
    const mask = document.querySelector('[data-shot-mask="agent-rows"]');
    const users = document.querySelector('[data-testid="user-rows"]');
    return { hasUsers: users !== null, inside: users !== null && mask !== null && mask.contains(users), rows: users?.querySelectorAll('[role="button"]').length ?? 0 };
  });
  check("T1a 用户段存在、不在 agent-rows 容器内（A6 活性锚点：移回容器内此条必红）",
    containment.hasUsers && !containment.inside && containment.rows === 1,
    JSON.stringify(containment));
  const label = await page.locator('[data-testid^="user-row-"]').innerText();
  check("T1b 用户行显示「我」", label.trim().endsWith("我"), label);
}

/* 2 点用户行 → human 会话打开（复用已有会话，不建新） */
await page.locator('[data-testid^="user-row-"]').click();
const composerShown = await page.locator('[data-testid="composer"]').waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);
const composerVisible = await page.locator('[data-testid="composer"]').count();
const humanChat = await page.evaluate(() => document.body.innerText.includes("给owner的会话"));
if (!composerShown) {
  console.log("DIAG2 body:", (await page.evaluate(() => document.body.innerText)).slice(0, 300));
  console.log("DIAG2 errs:", errs.join(" || ").slice(0, 800));
  console.log("DIAG2 winErrs:", JSON.stringify(await page.evaluate(() => window.__errs ?? [])).slice(0, 1500));
  const served = await page.evaluate(async () => {
    const text = await (await fetch("/src/App.tsx")).text();
    const lines = text.split("\n");
    return { 4360: lines[4359], 4185: lines[4184], 4182: lines[4181], 4163: lines[4162] };
  });
  console.log("DIAG2 served:", JSON.stringify(served).slice(0, 900));
  console.log("DIAG2 calls:", calls.filter((c) => c.includes("u-owner")).join(",") || "(无 u-owner 请求)");
}
check("T2a 点用户行 → human 会话视图打开", composerVisible >= 1 && humanChat, `composer=${composerVisible} 标题含会话名=${humanChat}`);

/* 3 A3：human 会话无 SessionBar / 无图片入口 */
{
  const dock = await page.locator('[data-testid="composer-dock"]').count();
  const attach = await page.getByRole("button", { name: /添加图片/ }).count();
  check("T3a human 会话无 SessionBar（模型/turn/添加图片都在里面）", dock === 0, `dock=${dock}`);
  check("T3b human 会话无「添加图片」入口", attach === 0, `attach=${attach}`);
}

/* 4 A2：发一条文本 → 上屏、无 assistant 占位、无 busy */
await page.locator('[data-testid="composer"] textarea').first().fill("我的一条消息");
await page.locator('[data-testid="composer"] textarea').first().press("Enter");
await page.waitForTimeout(700);
const sent = calls.find((c) => c.startsWith(`SEND /api/agents/${HUMAN.id}/sessions/`));
const state = await page.evaluate(() => ({
  user: document.querySelectorAll('[data-testid="message"][data-role="user"]').length,
  assistant: document.querySelectorAll('[data-testid="message"][data-role="assistant"]').length,
  busySpinner: document.querySelectorAll('[data-testid="composer"] [aria-label*="停止"], [data-testid="stop"]').length,
  bodyHasMyLine: document.body.innerText.includes("我的一条消息"),
}));
check("T4a POST 打到 human 的 messages 端点且只带 text",
  sent !== undefined && JSON.parse(sent.slice(sent.indexOf("{"))).text === "我的一条消息",
  sent ?? "无请求");
check("T4b 消息上屏：user 1 条、无 assistant 占位、正文可见",
  state.user === 1 && state.assistant === 0 && state.bodyHasMyLine,
  JSON.stringify(state));
check("T4c 不进 busy/streaming（无停止钮/流式占位）", state.busySpinner === 0, JSON.stringify(state.busySpinner));

/* 5 斜杠命令：AI 命令缺席，通用命令保留 */
await page.locator('[data-testid="composer"] textarea').first().fill("/");
await page.waitForTimeout(300);
const paletteText = await page.evaluate(() => document.body.innerText);
check("T5a human 斜杠面板无 AI 命令（/compact /abort）", !paletteText.includes("/compact") && !paletteText.includes("/abort"));
check("T5b human 斜杠面板保留通用命令（/name /new）", paletteText.includes("/name") && paletteText.includes("/new"));
await page.locator('[data-testid="composer"] textarea').first().fill("");

/* 6 AI 回归：切回助手行 → SessionBar 回归、POST 走 AI 端点分支结构不变 */
await page.locator('[data-shot-mask="agent-rows"] [role="button"]').first().click();
await page.waitForTimeout(800);
const dockBack = await page.locator('[data-testid="composer-dock"]').count();
check("T6a 切回 AI 助手 → SessionBar（composer-dock）回归", dockBack === 1, `dock=${dockBack}`);
const aiCommands = await page.evaluate(async () => {
  const textarea = document.querySelector('[data-testid="composer"] textarea');
  return textarea !== null;
});
check("T6b AI 会话 composer 在位（回归）", aiCommands === true);
const attachBack = await page.getByRole("button", { name: /添加图片/ }).count();
check("T6c AI 会话「添加图片」回归（无消息会话可见）", attachBack === 1, `attach=${attachBack}`);

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length > 0 ? 1 : 0);
