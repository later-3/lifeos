#!/usr/bin/env node
/**
 * 「定时任务」署名的**界面契约**（Task T3 · f-97foptuixy5f）。
 *
 * ## 为什么必须真浏览器
 *
 * 判据都在几何与交互上：消息头上画的是谁、队列气泡能不能被编辑、拖选之后引用前缀写什么。
 * jsdom 没有布局（`getBoundingClientRect` 全 0），断言"看得见"会假绿（testing 2.15）。
 *
 * ## 夹具策略
 *
 * - **会话详情走 route mock**：T1（后端 TurnOrigin 第五型）还没合并，真数据造不出 schedule 签名；
 *   但前端消费的契约就是响应里的 `author` / `speaker` 两个字段（`api/user-message.ts`），
 *   所以把详情里的第 2 条用户消息换成 schedule 署名——测的正是前端自己的分支。
 * - **队列走落盘文件**：与 `queue-contract.mjs` 同法（`state/queued/<agent>/<session>.json`），
 *   等价于"这几条确实在排队"。
 * - 列表用真实数据（mock 列表会被 SSE 重载覆盖，copy-on-select.mjs 的实测结论）。
 *
 * ## 锁什么
 *
 * 1. 定时消息：署名「定时任务 S1」+ 中性徽标；不是用户头像、不是 Agent 头像；
 * 2. 回归：普通用户消息的署名不变（仍是档案名字）；
 * 3. 队列：定时项来源「定时任务 S1」，**没有**编辑/立即发送；用户项照旧有；
 * 4. 引用：`定时任务 S1 说：“…”`；复制：剪贴板里没有「我说：」（原样复制）；
 * 5. 无 pageerror / console error（只断言文案会漏掉崩溃，案例 C4）。
 *
 * 用法（独立实例）：`node frontend/test/run-isolated.mjs --seed frontend/test/schedule-speaker-ui.mjs`
 * 直跑：`APP_URL=http://localhost:5176 API_URL=http://127.0.0.1:43139 LIFEOS_HOME=/tmp/xxx node frontend/test/schedule-speaker-ui.mjs`
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "..", "..", "node_modules/playwright-core/index.js"),
  join(HERE, "node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);

const APP_URL = process.env.APP_URL ?? "http://localhost:5176";
// 缺省走 vite 同源代理（run-isolated 的隔离实例只暴露 appUrl）；直连后端时显式传 API_URL
const API_URL = process.env.API_URL ?? APP_URL;
const HOME = process.env.LIFEOS_HOME ?? join(homedir(), ".lifeos-dev", "t3");
const SHOT_DIR = process.env.EVIDENCE_DIR ?? join(process.cwd(), "evidence");

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

const failures = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "✔" : "✖"} ${name}${detail !== "" ? ` —— ${detail}` : ""}`);
  if (!ok) failures.push(name);
}

/** 前置：接口活着，挑一条**已落盘**的会话；顺便取用户档案名（回归断言用）。 */
async function preflight() {
  const agentList = await (await fetch(`${API_URL}/api/agents`)).json();
  let agentId;
  let sessionId;
  for (const item of agentList.items ?? []) {
    const sessions = await (await fetch(`${API_URL}/api/agents/${item.id}/sessions`)).json();
    const found = sessions.items?.[0]?.sessionId;
    if (found !== undefined) { agentId = item.id; sessionId = found; break; }
  }
  if (agentId === undefined) throw new Error("前置失败：没有已落盘的会话（后端没起来或家目录不对）");
  const projects = await (await fetch(`${API_URL}/api/agents/${agentId}/projects`)).json();
  const projectId = projects.items?.[0]?.id ?? "workspace";
  const profile = await (await fetch(`${API_URL}/api/profile`)).json();
  return { agentId, sessionId, projectId, profileName: profile.name };
}

/** 写一份队列夹具（等价于"这些消息确实在排队"）。 */
async function seedQueue(agentId, sessionId, items) {
  const dir = join(HOME, "state", "queued", agentId);
  await mkdir(dir, { recursive: true });
  const now = new Date().toISOString();
  await writeFile(join(dir, `${sessionId}.json`), JSON.stringify({
    schemaVersion: 1, agentId, sessionId,
    items: items.map((item, index) => ({
      id: `q-${index + 1}`, text: item.text, from: item.from, createdAt: now,
    })),
  }, null, 2), "utf8");
}

/* ---- 会话详情夹具：第 2 条用户消息是定时任务唤醒（author + speaker 双写，与后端契约同形） ---- */
const USER_TEXT = "我自己的话：帮我看看今天的安排。";
const SCHEDULE_TEXT = "到点了：该喝水了（这是定时任务的提醒正文）。";
/* 流式 `user_message` 事件插进来的消息只有 `speaker`（没有 `author`）——第二条定时消息走这条路径。 */
const SCHEDULE_LIVE_TEXT = "到点了：该活动一下（流式插入的那一条，只有 speaker）。";
/* 合并轮（TurnOrigin 第四型）：一批来自多个发起方——显式不带署名，**不得**画成「我」。放在最上面（滚动锚在底部）。 */
const BATCH_TEXT = "合并轮：三条一起下发的消息（batch 来源）。";
const detailFor = (sid) => ({
  sessionId: sid,
  meta: { thinkingLevel: "off", running: false, context: null },
  messages: [
    {
      role: "user", text: BATCH_TEXT, blocks: [{ type: "text", text: BATCH_TEXT }], id: "fx-u-0",
      speaker: { kind: "batch", origins: [{ kind: "user" }, { kind: "agent", agentId: "architect", name: "Architect" }] },
    },
    { role: "user", text: USER_TEXT, blocks: [{ type: "text", text: USER_TEXT }], id: "fx-u-1" },
    { role: "assistant", text: "好，我来安排。", blocks: [{ type: "text", text: "好，我来安排。" }], id: "fx-a-1" },
    {
      role: "user", text: SCHEDULE_TEXT, blocks: [{ type: "text", text: SCHEDULE_TEXT }], id: "fx-u-2",
      author: { kind: "schedule", id: "sch-1", name: "定时任务 S1" },
      speaker: { kind: "schedule", scheduleId: "sch-1", itemId: "S1" },
    },
    {
      role: "user", text: SCHEDULE_LIVE_TEXT, blocks: [{ type: "text", text: SCHEDULE_LIVE_TEXT }], id: "fx-u-3",
      speaker: { kind: "schedule", scheduleId: "sch-2", itemId: "S2" },
    },
  ],
  total: 5, tailStart: 0, hasOlder: false,
});

const playwright = await loadPlaywright();
const { agentId, sessionId, projectId, profileName } = await preflight();

await seedQueue(agentId, sessionId, [
  { text: "第一条：定时任务排的", from: { kind: "schedule", scheduleId: "sch-1", itemId: "S1" } },
  { text: "第二条：我自己排的", from: { kind: "user" } },
  { text: "第三条：Architect 排的", from: { kind: "agent", agentId: "architect", name: "Architect" } },
]);

const browser = await playwright.chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1120 } });
await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
const page = await context.newPage();

const pageErrors = [];
page.on("pageerror", (error) => pageErrors.push(String(error)));
page.on("console", (message) => {
  if (message.type() === "error") pageErrors.push(`console.error: ${message.text()}`);
});

const detailPath = `/api/agents/${agentId}/sessions/${sessionId}`;
await page.route((url) => url.pathname === detailPath, async (route) => {
  await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(detailFor(sessionId)) });
});

const target = `${APP_URL}/?agent=${encodeURIComponent(agentId)}&project=${encodeURIComponent(projectId)}&session=${encodeURIComponent(sessionId)}`;

try {
  await page.goto(target, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-testid='composer']", { timeout: 40_000 });
  await page.waitForSelector("[data-testid='message'][data-speaker='定时任务 S1']", { timeout: 20_000 });

  /* ── 1. 定时消息的署名 ─────────────────────────────────────────── */
  const scheduleMsg = page.locator("[data-testid='message'][data-speaker='定时任务 S1']").first();
  const headerText = (await scheduleMsg.locator("[data-testid='message-header']").innerText()).trim();
  const imgs = await scheduleMsg.locator("img").count();
  const speakerName = await scheduleMsg.getAttribute("data-speaker");
  check("1a 定时消息署名「定时任务 S1」", headerText.includes("定时任务 S1"), `header=${JSON.stringify(headerText)}`);
  check("1b 署名带 ⏰、不是用户/Agent 头像", headerText.includes("⏰") && imgs === 0, `header=${JSON.stringify(headerText)} img=${imgs}`);
  check("1c data-speaker 携带显示名（引用前缀用）", speakerName === "定时任务 S1", JSON.stringify(speakerName));
  check("1d 没有冒充用户（不含档案名）", !headerText.includes(profileName) && !headerText.includes("我"), `profile=${JSON.stringify(profileName)}`);
  /* 只有 speaker（流式 user_message 插入的那条）也必须署对：它走 authorOfMessage 的 speaker 分支 */
  const liveMsg = page.locator("[data-testid='message'][data-speaker='定时任务 S2']");
  const liveHeader = (await liveMsg.locator("[data-testid='message-header']").innerText().catch(() => "")).trim();
  check("1e speaker-only 的定时消息同样署名（流式路径）", (await liveMsg.count()) === 1 && liveHeader.includes("定时任务 S2"), `count=${await liveMsg.count()} header=${JSON.stringify(liveHeader)}`);

  /* ── 2. 回归：普通用户消息的署名不变 ───────────────────────────── */
  // 按正文定位“我自己那条”（batch 合并轮现在也在列表里，同样没有 data-speaker，不能用 first）
  const userMsg = page.locator("[data-testid='message'][data-role='user']", { hasText: USER_TEXT }).first();
  const userHeader = (await userMsg.locator("[data-testid='message-header']").innerText()).trim();
  check("2a 普通用户消息仍显示档案名", userHeader.includes(profileName), `header=${JSON.stringify(userHeader)}`);
  check("2b 普通用户消息没有 schedule 标记", (await userMsg.getAttribute("data-speaker")) === null);
  /* 合并轮（batch）：显式不带署名——没头部、没有名字，也不显示成「我」 */
  const batchMsg = page.locator("[data-testid='message']", { hasText: BATCH_TEXT }).first();
  const batchHeader = await batchMsg.locator("[data-testid='message-header']").count();
  check("2c batch 合并轮不画身份（不回落「我」）", batchHeader === 0 && (await batchMsg.getAttribute("data-speaker")) === null, `header=${batchHeader}`);

  /* ── 3. 队列：来源标签与动作收起 ───────────────────────────────── */
  await page.waitForSelector("[data-testid='pending-message']", { timeout: 15_000 });
  const pending = page.locator("[data-testid='pending-message']");
  check("3a 三条待发送都在消息流里", (await pending.count()) === 3, `count=${await pending.count()}`);
  const origins = await page.evaluate(() =>
    [...document.querySelectorAll("[data-testid='pending-message']")].map((node) => ({
      label: (node.querySelector("[data-testid='pending-origin']")?.textContent ?? "").trim(),
      sendNow: node.querySelector("[data-testid='pending-send-now']") !== null,
      edit: node.querySelector("[data-testid='pending-edit']") !== null,
    })));
  const scheduleEntry = origins.find((item) => item.label === "定时任务 S1");
  const userEntry = origins.find((item) => item.label === "我");
  const agentEntry = origins.find((item) => item.label === "Architect");
  check("3b 用户项来源仍是「我」", userEntry?.label === "我", JSON.stringify(userEntry));
  check("3c Agent 项来源仍是名字", agentEntry?.label === "Architect", JSON.stringify(agentEntry));
  check("3d 定时项来源是「定时任务 S1」", scheduleEntry?.label === "定时任务 S1", JSON.stringify(scheduleEntry));
  check("3e 定时项没有「立即发送」", scheduleEntry?.sendNow === false, JSON.stringify(scheduleEntry));
  check("3f 定时项没有「编辑」", scheduleEntry?.edit === false, JSON.stringify(scheduleEntry));
  check("3g 用户项两条动作都在（回归）", userEntry?.sendNow === true && userEntry?.edit === true, JSON.stringify(userEntry));

  /* ── 4. 拖选定时正文：复制不带前缀、引用前缀正确 ────────────────── */
  const textBox = await scheduleMsg.locator("[data-testid='message-text']").boundingBox();
  if (textBox === null) throw new Error("定时消息正文没有几何（被折叠/不可见），后续断言无意义");
  await page.mouse.move(textBox.x + 12, textBox.y + textBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(textBox.x + Math.min(220, textBox.width - 12), textBox.y + textBox.height / 2, { steps: 12 });
  await page.mouse.up();
  await page.waitForTimeout(300);

  const toast = (await page.locator("[data-testid='copy-feedback']").innerText().catch(() => "")).trim();
  check("4a 松手复制有反馈（已复制 · N 字）", /^已复制 · \d+ 字$/.test(toast), JSON.stringify(toast));
  const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => null));
  if (clip === null) {
    console.log("⚠ 4b 跳过：headless 下剪贴板不可读（复制无前缀由单测 + 代码路径保证）");
  } else {
    check("4b 剪贴板是原样正文，没有「我说：」", !clip.includes("我说：") && !clip.includes("说：") && clip.length > 0, JSON.stringify(clip.slice(0, 40)));
  }
  const composerAfterCopy = await page.locator("textarea[aria-label='输入消息']").inputValue();
  check("4c 复制不会往输入框塞字（前缀只属于引用）", composerAfterCopy === "", JSON.stringify(composerAfterCopy.slice(0, 40)));

  await page.waitForSelector("[data-testid='selection-toolbar']", { timeout: 5_000 });
  const quoteButton = page.locator("[data-testid='selection-toolbar'] [aria-label='引用到输入框']");
  await quoteButton.click();
  // 引用格式化与功能条都是**按需加载**的 chunk：等值出现，不靠固定停等
  await page.waitForFunction(() => {
    const box = document.querySelector("textarea[aria-label='输入消息']");
    return box !== null && box.value !== "";
  }, null, { timeout: 5_000 }).catch(() => undefined);
  const composerText = await page.locator("textarea[aria-label='输入消息']").inputValue();
  check("4d 引用前缀是「定时任务 S1 说：」", composerText.startsWith("定时任务 S1 说："), JSON.stringify(composerText.slice(0, 40)));
  check("4e 引用不是「我说：」", !composerText.startsWith("我说："));

  /* ── 5. 截图（判据 7：定时消息与用户消息一眼可区分） ──────────── */
  // 先把鼠标移开、等复制胶囊淡出，并把消息流滚到尾部（截图要同时看到消息与队列两条）
  await page.mouse.move(6, 6);
  await page.waitForTimeout(1200);
  await page.locator("[data-testid='pending-message']").last().scrollIntoViewIfNeeded();
  await page.waitForTimeout(300);
  await mkdir(SHOT_DIR, { recursive: true });
  const shot = join(SHOT_DIR, "schedule-speaker.png");
  await page.screenshot({ path: shot });
  console.log(`📸 ${shot}`);

  check("5a 没有 pageerror / console.error", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
} catch (error) {
  console.error(error);
  failures.push(String(error));
  await page.screenshot({ path: join(SHOT_DIR, "schedule-speaker-failure.png") }).catch(() => undefined);
} finally {
  await browser.close();
}

console.log(failures.length === 0
  ? `\n全部通过（${new Date().toISOString()}）`
  : `\n失败 ${failures.length} 项：\n- ${failures.join("\n- ")}`);
process.exit(failures.length === 0 ? 0 : 1);
