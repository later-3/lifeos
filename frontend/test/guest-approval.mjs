#!/usr/bin/env node
/**
 * M3 审批 UI（场景一收口 T3）的界面契约。数据全部 route-mock（owner API）。
 *
 * 锁什么：
 * 1. 「待批准」子块：数量、`username · 码备注 · 相对时间`、原稿 2 行截断；没有待批准就不渲染；
 * 2. 展开 → textarea 预填原稿；**批准（带改稿）** 发 `{text}`；**批准原文** 发 `{}`；**拒绝** 发 `{}`；
 * 3. 成功后该行从待批准列表消失、计数随之变；失败时保留输入并 toast 错误。
 *
 * 运行：`APP_URL=http://localhost:5176 node frontend/test/guest-approval.mjs`
 */
import pw from "/Users/xulater/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js";

const { chromium } = pw;
const APP_URL = process.env.APP_URL ?? "http://localhost:5173";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const NOW = Date.now();
const iso = (ms) => new Date(NOW - ms).toISOString();
const reply = (id, text, username, note) => ({
  id, sessionId: "gs_a1", text, state: "pending", createdAt: iso(5 * 60 * 1000),
  user: { id: "gu1", username }, invite: { id: "inv_x", note },
});

const browser = await chromium.launch({ headless: true });

async function bootstrap(page, { replies, approveFails = false }) {
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  const state = { pending: [...replies], calls: [] };
  const AGENT = { schemaVersion: 1, id: "lifeosagent", name: "Life OS Agent", defaultProjectId: "workspace" };
  const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
  const row = {
    sessionId: "gs_a1", title: { raw: "访客的问题", display: "访客的问题" }, project: PROJECT, task: null, peer: null,
    counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 },
    time: { createdAt: iso(3 * 60 * 60 * 1000), lastActivityAt: iso(10 * 60 * 1000), fileModifiedAt: iso(10 * 60 * 1000) },
    activity: { state: "idle" }, isDefault: false,
  };
  await page.route((url) => new URL(url).pathname.startsWith("/api/"), async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path === "/api/agents") return json(route, { items: [AGENT] });
    if (path === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (path === "/api/profile") return json(route, { id: "xu", name: "xu" });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(path)) return json(route, { items: [PROJECT] });
    if (/\/groups$/.test(path)) return json(route, { items: [{ project: PROJECT, sessions: [row] }] });
    if (path === "/api/guest/sessions") {
      return json(route, {
        items: [{
          sessionId: "gs_a1", agentId: "lifeosagent",
          title: { raw: "访客的问题", display: "访客的问题" },
          project: { id: "workspace", name: "workspace" },
          task: null, peer: null,
          counts: row.counts,
          time: { createdAt: row.time.createdAt, lastMessageAt: row.time.lastActivityAt, lastActivityAt: row.time.lastActivityAt, fileModifiedAt: row.time.fileModifiedAt },
          activity: { state: "idle" }, isDefault: false,
          guest: { userId: "gu1", inviteId: "inv_x", createdAt: iso(30 * 24 * 60 * 60 * 1000), lastActiveAt: row.time.lastActivityAt, username: "小明" },
        }],
      });
    }
    if (path === "/api/guest/replies" && route.request().method() === "GET") return json(route, { items: state.pending });
    const decide = /^\/api\/guest\/replies\/([^/]+)\/(approve|reject)$/.exec(path);
    if (decide !== null) {
      const [, id, action] = decide;
      const body = route.request().postDataJSON();
      state.calls.push({ id, action, body });
      if (approveFails && action === "approve") {
        return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "reply_not_pending", message: "这条回复已经处理过了" } }) });
      }
      const found = state.pending.find((entry) => entry.id === id);
      state.pending = state.pending.filter((entry) => entry.id !== id);
      return json(route, { ...(found ?? {}), state: action === "approve" ? "approved" : "rejected" });
    }
    return json(route, { items: [] });
  });
  return state;
}

/* 1 列表 + 批准带改稿 + 批准原文 */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const state = await bootstrap(page, { replies: [reply("r1", "原稿一：这个项目怎么开始？", "小明", "邀请码甲"), reply("r2", "原稿二：另一个问题", "老张", "邀请码乙")] });
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-pending-replies"]', { timeout: 8000 }).catch(() => {});
  check("T1 待批准子块渲染", (await page.locator('[data-testid="guest-pending-replies"]').count()) === 1);
  const header = await page.locator('[data-testid="guest-pending-replies"]').innerText();
  check("T2 计数为 2，行显示 username · 码备注", /待批准/.test(header) && /2/.test(header) && /小明 · 邀请码甲/.test(header), header.replace(/\n/g, " | ").slice(0, 120));

  await page.locator('[data-testid="guest-reply-row"]').first().click();
  await page.waitForSelector('[data-testid="guest-reply-draft"]', { timeout: 5000 }).catch(() => {});
  const prefilled = await page.locator('[data-testid="guest-reply-draft"]').inputValue();
  check("T3 展开后 textarea 预填原稿", prefilled === "原稿一：这个项目怎么开始？", prefilled);

  await page.locator('[data-testid="guest-reply-draft"]').fill("改稿后：从我上次说的那步开始");
  await page.locator('[data-testid="guest-approve-edited"]').click();
  await page.waitForTimeout(800);
  const editedCall = state.calls.find((call) => call.id === "r1" && call.action === "approve");
  check("T4 批准（带改稿）发出 {text}", editedCall?.body?.text === "改稿后：从我上次说的那步开始", JSON.stringify(editedCall));
  const afterFirst = await page.locator('[data-testid="guest-pending-count"]').innerText().catch(() => "");
  check("T5 批准后该行消失、计数变 1", afterFirst === "1" && (await page.locator('[data-testid="guest-reply-row"]').count()) === 1, `count=${afterFirst}`);

  await page.locator('[data-testid="guest-reply-row"]').first().click();
  await page.waitForSelector('[data-testid="guest-approve-original"]', { timeout: 5000 }).catch(() => {});
  await page.locator('[data-testid="guest-approve-original"]').click();
  await page.waitForTimeout(800);
  const originalCall = state.calls.find((call) => call.id === "r2" && call.action === "approve");
  check("T6 批准原文不带 text（body 为空对象）", originalCall !== undefined && (originalCall.body?.text === undefined), JSON.stringify(originalCall));
  check("T7 全部处理完 → 子块不渲染", (await page.locator('[data-testid="guest-pending-replies"]').count()) === 0);
  await context.close();
}

/* 2 拒绝 */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const state = await bootstrap(page, { replies: [reply("r3", "要拒绝的一条", "小明", "邀请码甲")] });
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-reply-row"]', { timeout: 8000 }).catch(() => {});
  await page.locator('[data-testid="guest-reply-row"]').first().click();
  await page.waitForSelector('[data-testid="guest-reject"]', { timeout: 5000 }).catch(() => {});
  await page.locator('[data-testid="guest-reject"]').click();
  await page.waitForTimeout(800);
  const rejectCall = state.calls.find((call) => call.id === "r3" && call.action === "reject");
  check("T8 拒绝发出 reject（未改稿时不带 text）", rejectCall !== undefined && rejectCall.body?.text === undefined, JSON.stringify(rejectCall));
  check("T9 拒绝后行消失", (await page.locator('[data-testid="guest-reply-row"]').count()) === 0);
  await context.close();
}

/* 3 空态 */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await bootstrap(page, { replies: [] });
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-owner-group"]', { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(600);
  check("T10 没有待批准时不渲染子块", (await page.locator('[data-testid="guest-pending-replies"]').count()) === 0);
  await context.close();
}

/* 4 失败态：保留输入 + toast */
{
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await bootstrap(page, { replies: [reply("r4", "失败用例的一条", "小明", "邀请码甲")], approveFails: true });
  await page.goto(APP_URL, { waitUntil: "networkidle" });
  await page.waitForSelector('[data-testid="guest-reply-row"]', { timeout: 8000 }).catch(() => {});
  await page.locator('[data-testid="guest-reply-row"]').first().click();
  await page.waitForSelector('[data-testid="guest-reply-draft"]', { timeout: 5000 }).catch(() => {});
  await page.locator('[data-testid="guest-reply-draft"]').fill("失败也要留住的文字");
  await page.locator('[data-testid="guest-approve-edited"]').click();
  await page.waitForTimeout(900);
  const bodyText = await page.locator("body").innerText();
  const kept = await page.locator('[data-testid="guest-reply-draft"]').inputValue().catch(() => "");
  check("T11 失败时 toast 报错且行仍在", /这条回复已经处理过了/.test(bodyText) && (await page.locator('[data-testid="guest-reply-row"]').count()) === 1, bodyText.replace(/\n/g, " | ").slice(-120));
  check("T12 失败时保留 textarea 输入", kept === "失败也要留住的文字", kept);
  await context.close();
}

await browser.close();
const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败：${failed.map((entry) => entry.name).join("、")}`);
  process.exitCode = 1;
}
