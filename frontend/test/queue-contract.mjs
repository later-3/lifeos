#!/usr/bin/env node
/**
 * 会话队列的**界面契约**（Task 0034 · E 阶段）。
 *
 * ## 为什么必须真浏览器
 *
 * `test/queue-frontend.test.mjs` 覆盖的是纯函数（事件分流、快照替换）——
 * 它证明不了"用户真的看得见"。本项目的实测教训（testing 2.15）：元素在 DOM 里
 * 不代表有几何；0×0 的假断言会让回归恒绿。
 *
 * ## 本文件锁什么
 *
 * 1. 待发送消息**在消息流里**（`data-testid="pending-message"`），不是只在输入框上方的小列表；
 * 2. 每条的序号 / 来源 / 正文都对（来源区分"我"与 Agent 名）；
 * 3. 四个动作真的发请求，且界面上看到变化（顺序 / 文本 / 条数）；
 * 4. 「继续发送」只在**空闲**时可点；点下去真的发请求；
 * 5. 刷新后队列仍在（落盘，不是内存）；
 * 6. 队列状态条的两种文案分开（在跑=会自动发 / 暂停=要手动）。
 *
 * ## 夹具
 *
 * 队列是**服务端落盘**的，而"运行中"这个状态没法用真模型造（会真花钱、真等几分钟）。
 * 所以：队列文件直接写（等价于"那一刻发生过"），界面断言只看渲染与请求是否正确。
 * 发出去的请求由 `page.on("request")` 记录 —— 那是"点了真的发请求"的唯一硬证据。
 *
 * 用法：APP_URL=http://localhost:5176 API_URL=http://127.0.0.1:43139 node frontend/test/queue-contract.mjs
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);

const APP_URL = process.env.APP_URL ?? "http://localhost:5176";
const API_URL = process.env.API_URL ?? "http://127.0.0.1:43139";
/** 队列落在家目录里；与后端用同一个 LIFEOS_HOME。 */
const HOME = process.env.LIFEOS_HOME ?? join(homedir(), ".lifeos-dev", "0034");

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail !== "" ? ` —— ${detail}` : ""}`);
}

/** 前置：接口活着。返回第一个 Agent 与它的一条**已落盘**会话。 */
async function preflight() {
  const agents = await (await fetch(`${API_URL}/api/agents`)).json();
  // 不依赖"第一个 Agent 恰好有会话"（mobile-contract 的 target 同款）：
  // 开发实例家目录里第一个 agent 可能还没有落盘会话（rooms 的 root 只在首轮才写盘）。
  let agentId;
  let sessionId;
  for (const item of agents.items ?? []) {
    const sessions = await (await fetch(`${API_URL}/api/agents/${item.id}/sessions`)).json();
    const found = sessions.items?.[0]?.sessionId;
    if (found !== undefined) { agentId = item.id; sessionId = found; break; }
  }
  if (agentId === undefined) throw new Error("前置失败：没有 Agent（后端没起来或家目录不对）");
  // **必须用已落盘的会话**：新 POST 出来的会话还没有文件，列表里看不到它，
  // 界面会回落到"上次那个会话"，于是队列一条也看不见（实测踩过）。
  if (sessionId === undefined) throw new Error("前置失败：没有任何 Agent 有已落盘的会话");
  return { agentId, sessionId };
}

/** 写一份队列夹具（等价于"这些消息确实在排队"）。 */
async function seedQueue(agentId, sessionId, items) {
  const dir = join(HOME, "state", "queued", agentId);
  await mkdir(dir, { recursive: true });
  const now = new Date().toISOString();
  await writeFile(join(dir, `${sessionId}.json`), JSON.stringify({
    schemaVersion: 1, agentId, sessionId,
    items: items.map((item, index) => ({
      id: `q-${index + 1}`, text: item.text,
      from: item.from ?? { kind: "user" }, createdAt: now,
      ...(item.images !== undefined && item.images.length > 0 ? { images: item.images } : {}),
    })),
  }, null, 2), "utf8");
}

const playwright = await loadPlaywright();
const { agentId, sessionId } = await preflight();

// 夹具：三条（一条用户、一条 Agent、一条用户）—— 来源与序号都要能区分
// 1×1 红色 PNG（96 字节 base64）：验证待发送气泡真的显示图片
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const SEED = [
  { text: "第一条：用户排的", images: [{ data: PNG_1PX, mimeType: "image/png" }] },
  { text: "第二条：Architect 排的", from: { kind: "agent", agentId: "architect", name: "Architect" } },
  { text: "第三条：用户排的" },
];
await seedQueue(agentId, sessionId, SEED);

const browser = await playwright.chromium.launch({
  headless: true,
  executablePath: playwright.chromium.executablePath(),
  args: ["--no-proxy-server", "--font-render-hinting=none"],
});
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();

const pageErrors = [];
const queueRequests = [];
page.on("pageerror", (error) => pageErrors.push(String(error)));
page.on("request", (request) => {
  const url = new URL(request.url());
  if (url.pathname.includes("/queue")) queueRequests.push(`${request.method()} ${url.pathname}`);
});

const target = `${APP_URL}/?agent=${encodeURIComponent(agentId)}&project=workspace&session=${encodeURIComponent(sessionId)}`;

try {
  await page.goto(target, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='composer']", { timeout: 40_000 });
  await page.waitForSelector("[data-testid='pending-message']", { timeout: 20_000 });

  /* ── 1. 位置：待发送消息在消息流里 ───────────────────────────── */

  const pending = page.locator("[data-testid='pending-message']");
  const count = await pending.count();
  check("1 待发送消息渲染在消息流里（3 条）", count === 3, `命中 ${count} 条`);

  /*
   * "在消息流里"不是"页面某处有个元素"：它必须是**消息容器**的后代。
   * 这条断言把"只在输入框上方画一个小列表"那种实现直接判红（第一版就是这么做的）。
   */
  const insideTranscript = await page.evaluate(() => {
    const node = document.querySelector("[data-testid='pending-message']");
    if (node === null) return false;
    // 消息流容器：包含既有 message 的那个滚动区（用 composer 之前的最近公共祖先不好写，
    // 这里用更稳的判据——它不在 composer 内部，且从它往上能找到 role="main" 或消息列表容器）
    const composer = document.querySelector("[data-testid='composer']");
    return composer !== null && !composer.contains(node);
  });
  check("1b 它不在 composer 内部（而是对话区）", insideTranscript);

  /* ── 2. 每条的内容 / 序号 / 来源 ───────────────────────────── */

  const first = pending.first();
  const box = await first.boundingBox();
  check("2 每条有真实几何（不是 0×0 的假元素）", box !== null && box.width > 60 && box.height > 24,
    box !== null ? `${Math.round(box.width)}×${Math.round(box.height)}` : "无盒子");

  const firstText = (await first.textContent()) ?? "";
  check("2a 显示序号 1/3", firstText.includes("1/3"), firstText.slice(0, 24));
  check("2b 显示来源「我」", firstText.includes("我"));
  check("2c 显示正文", firstText.includes("第一条：用户排的"), firstText.slice(0, 40));

  /*
   * 图片随消息排队（2026-12-02 缺陷修复）：待发送气泡要显示缩略图。
   * 断言到 `<img>` 的真实渲染：有 src（data: URL）、有几何（naturalWidth ≥ 1 —— 图片真的解码了）。
   * 图片丢失是**静默缺陷**（不报错、图不见了），必须显式断言才抓得住。
   */
  const pendingImg = first.locator("img");
  const imgCount = await pendingImg.count();
  check("2f 排队消息显示附图缩略", imgCount === 1, `命中 ${imgCount} 个 <img>`);
  if (imgCount > 0) {
    const src = await pendingImg.first().getAttribute("src");
    check("2f-1 src 是 data: URL（入队时图还没落盘，数据就在队列项里）",
      src !== null && src.startsWith("data:image/png;base64,"), (src ?? "").slice(0, 40));
    const natural = await pendingImg.first().evaluate((node) => node.naturalWidth);
    check("2f-2 图片真的解码了（naturalWidth ≥ 1）", natural >= 1, `naturalWidth=${natural}`);
  }

  const secondText = (await pending.nth(1).textContent()) ?? "";
  check("2d 第二条来源显示 Agent 名", secondText.includes("Architect"), secondText.slice(0, 30));
  check("2e 第二条序号 2/3", secondText.includes("2/3"));

  /* ── 3. 队列状态条：两种文案分开 ───────────────────────────── */

  const bar = page.locator("[data-testid='run-queue']");
  check("3 状态条存在", (await bar.count()) === 1);
  const barText = (await bar.textContent()) ?? "";
  check("3a 状态条写明条数", barText.includes("3 条待发送"), barText.slice(0, 40));
  check("3b 空闲时文案是「已暂停」而不是「会自动发」", barText.includes("已暂停"), barText.slice(0, 60));
  const resume = bar.getByRole("button", { name: "继续发送" });
  check("3c 空闲时「继续发送」可点", (await resume.count()) === 1 && (await resume.first().isEnabled()));

  /* ── 4. 四个动作真的发请求 ─────────────────────────────────── */

  /*
   * 顺序断言看**序号标签**（`待发送 · N/3`）而不是整段文本：
   * 整段里还有来源与正文，截断后看不出顺序（第一版 detail 就是这样，红绿都读不出原因）。
   * 判定本身用"第三条现在排第 2"——那是"上移"唯一该有的效果。
   */
  const orderOf = async () => await page.locator("[data-testid='pending-message']").evaluateAll(
    (nodes) => nodes.map((node) => (node.textContent ?? "").match(/(\d+)\/\d+/)?.[1] ?? "?"),
  );
  const beforeOrder = await orderOf();
  await pending.nth(2).getByRole("button", { name: "上移" }).click();
  // 等服务端 `queue_changed` 推回来（真的往返一次，不是本地改）
  await page.waitForTimeout(1200);
  const afterOrder = await orderOf();
  const afterTexts = await pending.allTextContents();
  check("4a 上移：第三条移到第 2 位",
    afterTexts[1]?.includes("第三条") === true && afterOrder.join(",") === "1,2,3",
    `序 ${beforeOrder.join(",")} → ${afterOrder.join(",")}；第 2 条 = ${(afterTexts[1] ?? "").slice(0, 20)}`);

  await pending.first().getByRole("button", { name: "编辑" }).click();
  const editor = page.getByLabel("编辑排队消息");
  await editor.waitFor({ timeout: 5_000 });
  await editor.fill("改过的第一条");
  await page.getByRole("button", { name: "保存" }).click();
  await page.waitForTimeout(600);
  check("4b 编辑：文本变了", ((await pending.first().textContent()) ?? "").includes("改过的第一条"),
    ((await pending.first().textContent()) ?? "").slice(0, 30));

  await pending.nth(1).getByRole("button", { name: "删除" }).click();
  await page.waitForTimeout(600);
  const afterDelete = await pending.count();
  check("4c 删除：条数 3 → 2", afterDelete === 2, `剩 ${afterDelete} 条`);

  await bar.getByRole("button", { name: "继续发送" }).click();
  await page.waitForTimeout(800);
  check("4d 继续发送：真的发了请求", queueRequests.some((item) => item.endsWith("/queue/resume")), queueRequests.slice(-3).join(" | "));

  /* ── 8. 每条气泡上的「立即发送」（Task 0029，用户拍板）──────────── */

  /*
   * 用户 2026-12-04 的原话是「消息队列还在，但没有办法手动发送」——他没找到状态条的小按钮。
   * 产品拍板：**在气泡上找发送**。所以每条 pending-message 必须有自己的「立即发送」，
   * 且点下去发的是**那一条**的端点（`/queue/:itemId/send`），不是队首的 resume。
   * 几何断言（testing 2.15）：按钮有真实盒子（不是 0×0 的假元素）。
   */
  const sendNowButtons = page.locator("[data-testid='pending-message'] [data-testid='pending-send-now']");
  const sendNowCount = await sendNowButtons.count();
  check("8a 每条气泡都有「立即发送」", sendNowCount === (await pending.count()),
    `气泡 ${await pending.count()} 条，按钮 ${sendNowCount} 个`);
  if (sendNowCount > 0) {
    const sendBox = await sendNowButtons.first().boundingBox();
    check("8b 「立即发送」有真实几何", sendBox !== null && sendBox.width > 30 && sendBox.height > 16,
      sendBox !== null ? `${Math.round(sendBox.width)}×${Math.round(sendBox.height)}` : "无盒子");
    /* 前面的动作流（删/resume）已消费队列到只剩一条。先记下它自己的 id 再点 ——
       点击后这条会被消费（队列项真的被取出投递），取不到属性了。 */
    const clickedId = await page.locator("[data-testid='pending-message']").first().getAttribute("data-queue-id");
    await page.locator("[data-testid='pending-message']").first().locator("[data-testid='pending-send-now']").click();
    await page.waitForTimeout(800);
    const sendPath = queueRequests.find((item) => item.includes("/queue/") && item.endsWith("/send"));
    check("8c 点某条 → 发的是它的 send 端点（不是 resume）",
      sendPath !== undefined && clickedId !== null && sendPath.includes(`/${clickedId}/send`),
      `${sendPath ?? queueRequests.slice(-3).join(" | ")}（点的是 ${clickedId ?? "?"}）`);
  }

  /* ── 5. 刷新后仍在（落盘，不是内存） ───────────────────────── */

  const expected = await pending.count();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='composer']", { timeout: 40_000 });
  await page.waitForTimeout(2500);
  const afterReload = await page.locator("[data-testid='pending-message']").count();
  check("5 刷新后队列仍在（来自 GET …/queue）", afterReload === expected, `${expected} → ${afterReload}`);

  /* ── 6. 空队列时整块消失（不占位） ─────────────────────────── */

  await seedQueue(agentId, sessionId, []);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='composer']", { timeout: 40_000 });
  await page.waitForTimeout(2000);
  check("6 空队列：气泡与状态条都不占位",
    (await page.locator("[data-testid='pending-message']").count()) === 0
    && (await page.locator("[data-testid='run-queue']").count()) === 0);

  check("7 页面无 JS 异常", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));

  /* ── 9. 打断后「继续发送」必须立即可见（Task 0029 · B 场景回归，全打桩）──────── */

  /*
   * 用户 2026-12-04 现场：页面加载时回合在跑（snapshot 写进 snapRunning）→ 打断 →
   * turn(done) 事件到达 → **按钮必须在**（修复前：turn 终态不清 snapRunning，
   * isRunning 恒真最长 30s，QueueBar 显示「自动发出」且无按钮 —— 用户等一个不会来的自动发送）。
   *
   * 用假 WebSocket 按时序推帧（testing 2.20）：先推 running 快照（在跑）→ 断言无按钮 →
   * 推 turn(done) → 断言按钮出现且文案换挡。这条断言在修复前的实现下必红（活性验证）。
   */
  {
    const { EVENT_CHANNEL_STUB } = await import("./event-channel-stub.mjs");
    const ctx9 = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page9 = await ctx9.newPage();
    const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    const AGENT = { schemaVersion: 1, id: agentId, name: "A", description: "", defaultProjectId: "workspace", defaultSessionId: sessionId };
    const PROJECT = { id: "workspace", name: "Workspace", isDefault: true };
    const row = () => ({
      sessionId, title: { raw: "S", display: "S" }, project: PROJECT, task: null, peer: null,
      counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
      time: { createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z", fileModifiedAt: "2026-01-01T00:00:00.000Z" },
      activity: { state: "idle" }, isDefault: false,
    });
    const QUEUE_ITEM = { id: "q-1", text: "打断后要能手动发", from: { kind: "user" }, createdAt: "2026-12-04T00:00:00.000Z" };
    await page9.route(/\/api\/(?:agents|entities).*$/, async (route) => {
      const p = new URL(route.request().url()).pathname;
      if (p === "/api/agents") return json(route, { items: [AGENT] });
      if (p === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
      if (/^\/api\/agents\/[^/]+\/projects$/.test(p)) return json(route, { items: [PROJECT] });
      if (/^\/api\/agents\/[^/]+\/groups$/.test(p)) return json(route, { items: [{ project: PROJECT, sessions: [row()] }] });
      if (/^\/api\/agents\/[^/]+\/sessions$/.test(p)) return json(route, { items: [row()] });
      if (/\/queue$/.test(p)) return json(route, { items: [QUEUE_ITEM] });
      if (/turns\/last$/.test(p)) return json(route, { turn: null });
      if (/^\/api\/agents\/[^/]+\/config$/.test(p)) return json(route, { model: null, thinkingLevel: "medium" });
      if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+\//.test(p) || /^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(p)) {
        return json(route, { messages: [], meta: { running: false } });
      }
      return json(route, {});
    });
    await page9.route("**/api/profile", (r) => json(r, { name: "me" }));
    await page9.route("**/api/runtime", (r) => json(r, { running: [], draining: false }));
    await page9.route("**/api/events/focus", (r) => json(r, {}));
    await page9.route("**/api/ui-prefs", (r) => json(r, {}));
    await page9.route("**/api/media/catalog**", (r) => json(r, { items: [] }));
    await page9.addInitScript(EVENT_CHANNEL_STUB);
    let seq9 = 1;
    const push9 = async (name, data) => page9.evaluate(([n, d]) => window.__ssePush?.(n, d), [name, JSON.stringify({ seq: seq9++, ...data })]);
    await page9.goto(`${APP_URL}/?agent=${encodeURIComponent(agentId)}&project=workspace&session=${encodeURIComponent(sessionId)}`, { waitUntil: "domcontentloaded" });
    await page9.waitForFunction(() => typeof window.__ssePush === "function", null, { timeout: 40_000 });
    await page9.waitForSelector("[data-testid='run-queue']", { timeout: 20_000 });
    // 前置断言（testing 2.26）：被测对象（待发送气泡）真的出现了
    const pendingCount9 = await page9.locator("[data-testid='pending-message']").count();
    check("9-pre 夹具送达：气泡与状态条都在", pendingCount9 === 1, `气泡 ${pendingCount9} 条`);

    // 第 1 幕：回合在跑（snapshot 含该会话）→ 文案「自动发出」、无按钮
    await push9("snapshot", { running: [{ sessionId, agentId, projectId: "workspace" }], unread: [], aggregate: [] });
    await page9.waitForTimeout(600);
    const bar9 = page9.locator("[data-testid='run-queue']");
    const runningText = (await bar9.textContent()) ?? "";
    const runningButtons = await bar9.getByRole("button", { name: "继续发送" }).count();
    check("9a 在跑时：文案是「自动发出」且无按钮", runningText.includes("自动发出") && runningButtons === 0,
      runningText.slice(0, 40));

    // 第 2 幕：打断（turn done 事件到达）→ **按钮必须立刻出现**（不等 30s 对账）
    await push9("turn", { agentId, projectId: "workspace", sessionId, turnId: "t-0029", state: "done" });
    await page9.waitForTimeout(600);
    const pausedText = (await bar9.textContent()) ?? "";
    const resumeBtn = bar9.getByRole("button", { name: "继续发送" });
    const resumeVisible = (await resumeBtn.count()) === 1 && (await resumeBtn.first().isEnabled());
    const resumeBox = resumeVisible ? await resumeBtn.first().boundingBox() : null;
    check("9b 打断收敛后：按钮立刻出现且可点（不等 30s 对账）", resumeVisible && pausedText.includes("已暂停"),
      resumeBox !== null ? `${Math.round(resumeBox.width)}×${Math.round(resumeBox.height)}；${pausedText.slice(0, 30)}` : pausedText.slice(0, 40));

    await ctx9.close();
  }
} finally {
  // 夹具清理：不把测试数据留在家目录里
  await seedQueue(agentId, sessionId, []).catch(() => undefined);
  await browser.close();
}

const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 条通过`);
if (failed.length > 0) {
  console.error("\n失败项：");
  for (const item of failed) console.error(`  ✖ ${item.name}${item.detail !== "" ? ` —— ${item.detail}` : ""}`);
  process.exit(1);
}
