#!/usr/bin/env node
/**
 * 手机端「切助手」不等 `/groups` 的浏览器契约（Task 0006）。
 *
 * 验收句（01-background）：
 * 1. 缓存命中：点助手 → 上次会话内容 **<100ms** 出现；`/groups` 人为延迟 800ms 也不阻塞；
 * 2. 缓存未命中：骨架先出，内容在 1 RTT 后出现（不要求 <100ms）；
 * 3. `/groups` 回来后：标题/项目/URL 按服务端事实校正；**不重复打开**会话；无 pageerror；
 * 4. `/groups` 失败：保留已画内容，列表不空白；
 * 5. 活性：把 `selectAgent` 改回 `await fetchGroups` 后，第 1 条必须红（手动验证，见 evidence）。
 *
 * 需要一套开发实例在跑（独立家目录，见 development-harness §7）。两种跑法：
 * - 生产构建：`pnpm build` 后 `node dist/server.mjs --port=<p>`，`APP_URL=http://127.0.0.1:<p>`；
 * - vite dev：`VITE_DEV_API=http://127.0.0.1:<backend> pnpm --dir frontend exec vite --port 5175`，
 *   `APP_URL=http://localhost:5175`（默认值）。
 *
 * 夹具：两个 Agent，各有一条带消息的会话（`scripts/seed-dev-home.mjs --session --agent <id>`）。
 * 脚本自己从 API 里挑文本针，不硬编码任何家目录内容。
 *
 * 三条纪律（`specs/code/testing`）：
 * - 每条用例先断言"测到东西了"（消息区里有文本针），空集上的"全都符合"恒真；
 * - 时间断言记录**实际毫秒**，失败时能看出是设计不对还是机器慢；
 * - 只对开发实例操作，不写真实用户数据。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const APP_URL = process.env.APP_URL ?? "http://localhost:5175";
const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(process.cwd(), "frontend/node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);
let playwright;
for (const candidate of CANDIDATES) {
  if (!existsSync(candidate)) continue;
  const loaded = await import(candidate);
  playwright = loaded.default ?? loaded;
  break;
}
if (playwright === undefined) throw new Error("找不到 playwright-core");

const failures = [];
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
  if (!ok) failures.push(name);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function api(path, options) {
  const response = await fetch(`${APP_URL}${path}`, options);
  const body = await response.json().catch(() => undefined);
  return { response, body };
}

/** 一条会话里**会进气泡**的文本（user / assistant；toolResult 与思考区不算）。 */
function bubbleTexts(detail) {
  const out = [];
  for (const message of detail?.messages ?? []) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = (message.blocks ?? [])
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (text.length >= 6) out.push(text);
  }
  return out;
}

/**
 * 夹具：两个不同的 Agent，各挑一条有消息的会话。
 *
 * 为什么"文本针"要跨 Agent 比对：同一个开发实例里两条种子会话的文案可能相同
 * （`seed-dev-home.mjs` 的模板），针不唯一就测不出"内容换成了 B 的"。
 * 从 B 的最后一条往前找，取第一条**不在 A 全文里**的文本。
 */
async function pickAgents() {
  const agents = (await api("/api/agents")).body?.items ?? [];
  const candidates = [];
  for (const agent of agents) {
    const groups = (await api(`/api/agents/${agent.id}/groups`)).body?.items ?? [];
    let picked;
    for (const group of groups) {
      const row = group.sessions.find((session) => (session.counts?.total ?? 0) >= 4);
      if (row === undefined) continue;
      const detail = (await api(`/api/agents/${agent.id}/sessions/${row.sessionId}?tail=50&deferThinking=1&deferToolPayload=1`)).body;
      const texts = bubbleTexts(detail);
      if (texts.length === 0) continue;
      picked = {
        agentId: agent.id,
        name: agent.name,
        projectId: group.project.id,
        projectName: group.project.name,
        sessionId: row.sessionId,
        title: row.title?.display ?? row.title?.raw ?? "",
        texts,
        all: texts.join(" "),
        detail,
      };
      break;
    }
    if (picked !== undefined) candidates.push(picked);
  }
  if (candidates.length < 2) {
    throw new Error(`开发实例里需要两个各带消息会话的 Agent，实际 ${candidates.length} 个（用 scripts/seed-dev-home.mjs --session --agent <id> 造）`);
  }
  /*
   * 选一对：**B 必须有一条文本不在 A 的全文里**（否则"内容真的是 B 的"无法证明）。
   * A 的针只要在 A 里即可——它只用来等 A 先加载完；
   * 不要求它也不在 B 里（种子夹具常常是前缀关系，B 包含 A 的全部文案）。
   */
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = 0; j < candidates.length; j += 1) {
      if (i === j) continue;
      const a = candidates[i];
      const b = candidates[j];
      const needleB = [...b.texts].reverse().find((text) => !a.all.includes(text.slice(0, 24)));
      if (needleB !== undefined) return { a, b, needleA: a.texts.at(-1), needleB };
    }
  }
  throw new Error("两个 Agent 的会话文本完全重合，造不出唯一的文本针（换 --session 夹具）");
}

const urlOf = (entry) =>
  `${APP_URL}/?agent=${encodeURIComponent(entry.agentId)}&project=${encodeURIComponent(entry.projectId)}&session=${encodeURIComponent(entry.sessionId)}`;

/** 消息区里有没有这段文本（只数气泡，不数抽屉列表的标题）。 */
const IN_MESSAGES = (needle) =>
  [...document.querySelectorAll('[data-testid="message"]')].some((node) => (node.innerText ?? "").includes(needle));

async function waitNeedleInMessages(page, needle, timeout = 12_000) {
  await page.waitForFunction(IN_MESSAGES, needle, { timeout });
  return true;
}

async function messageText(page) {
  return await page.evaluate(() => [...document.querySelectorAll('[data-testid="message"]')].map((node) => node.innerText ?? "").join(" "));
}

/** 先打开该 Agent 一次：写 lastSession / groups / 尾窗（同 context 后续页面共享 localStorage + IDB）。 */
async function warm(context, entry) {
  const page = await context.newPage();
  await page.goto(urlOf(entry), { waitUntil: "domcontentloaded" });
  await waitNeedleInMessages(page, entry.texts.at(-1).slice(0, 24));
  await sleep(1200); // 让 IDB 尾窗、lastSession 落盘
  await page.close();
}

/** 打开手机导航，并确保停在「助手」一级。 */
async function openAgentLevel(page) {
  if ((await page.locator('[data-testid="mobile-nav"]').count()) === 0) {
    if ((await page.locator('[data-testid="mobile-chat-back"]').count()) > 0) {
      await page.locator('[data-testid="mobile-chat-back"]').click();
    } else {
      await page.locator('button[aria-label="打开导航"]').click();
    }
  }
  await page.locator('[data-testid="mobile-nav"]').waitFor({ timeout: 5000 });
  for (let step = 0; step < 2; step += 1) {
    if ((await page.locator('[data-testid="mobile-nav"]').getAttribute("data-mobile-level")) === "agents") return;
    await page.locator('button[aria-label="返回上一级"]').click();
    await sleep(80);
  }
  if ((await page.locator('[data-testid="mobile-nav"]').getAttribute("data-mobile-level")) !== "agents") {
    throw new Error("导航没有停在「助手」一级");
  }
}

/** 点某个 Agent 行；在**点击事件里**记 `performance.now()`，把测量起点钉在用户动作上。 */
async function clickAgent(page, entry) {
  const rows = page.locator('[data-testid="mobile-agent-row"]');
  const index = await page.evaluate((name) => {
    const nodes = [...document.querySelectorAll('[data-testid="mobile-agent-row"]')];
    return nodes.findIndex((node) => (node.innerText ?? "").includes(name));
  }, entry.name);
  if (index < 0) throw new Error(`导航里找不到 Agent 行：${entry.name}`);
  await page.evaluate(({ name }) => {
    const node = [...document.querySelectorAll('[data-testid="mobile-agent-row"]')].find((item) => (item.innerText ?? "").includes(name));
    node.addEventListener("click", () => { window.__switchStart = performance.now(); }, { capture: true, once: true });
  }, { name: entry.name });
  await rows.nth(index).click();
  return rows.nth(index);
}

const browser = await playwright.chromium.launch({ headless: true, args: ["--no-proxy-server"] });

try {
  const { a, b, needleA, needleB } = await pickAgents();
  console.log(`A=${a.agentId}/${a.projectId}/${a.sessionId.slice(0, 8)} 标题=${JSON.stringify(a.title)}`);
  console.log(`B=${b.agentId}/${b.projectId}/${b.sessionId.slice(0, 8)} 标题=${JSON.stringify(b.title)}`);
  console.log(`文本针 A=${JSON.stringify(needleA.slice(0, 24))}`);
  console.log(`文本针 B=${JSON.stringify(needleB.slice(0, 24))}\n`);

  /* ── P1/P2 缓存命中：/groups 延迟 800ms，内容仍 <100ms ──────────────── */
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await warm(context, a);
    await warm(context, b);

    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const bDetail = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === `/api/agents/${b.agentId}/sessions/${b.sessionId}`) bDetail.push(Date.now());
    });

    // 打开 A 作为起点（这个页面里 messageCache 只有 A；B 的缓存只在 IDB/localStorage）
    await page.goto(urlOf(a), { waitUntil: "domcontentloaded" });
    await waitNeedleInMessages(page, needleA.slice(0, 24));
    await sleep(500);

    // 先断言"测到东西了"：B 的文本针此刻不在消息区
    check("P1a 夹具：切换前消息区不含 B 的内容", !(await messageText(page)).includes(needleB.slice(0, 24)));

    // 注入延迟：只慢 /groups，会话详情照常（计时的是"内容不被列表阻塞"）
    await page.route("**/api/agents/*/groups", async (route) => {
      await sleep(800);
      await route.continue();
    });
    const groupsResponse = page.waitForResponse(
      (response) => /\/api\/agents\/[^/]+\/groups$/.test(new URL(response.url()).pathname),
      { timeout: 5000 },
    );

    await openAgentLevel(page);
    await clickAgent(page, b);

    let elapsed = Number.POSITIVE_INFINITY;
    try {
      await waitNeedleInMessages(page, needleB.slice(0, 24), 3000);
      elapsed = await page.evaluate(() => performance.now() - window.__switchStart);
    } catch { /* elapsed 保持 Infinity */ }
    check("P1b 缓存命中：切助手后上次会话内容 <100ms 出现（/groups 延迟 800ms）",
      elapsed < 100, `${Number.isFinite(elapsed) ? Math.round(elapsed) : "∞"}ms`);
    const skeletonAtContent = await page.evaluate(() => document.querySelectorAll('[data-skeleton="message"]').length);
    check("P1c 缓存命中：内容出现时没有消息骨架", skeletonAtContent === 0, `skeleton=${skeletonAtContent}`);

    // 等 /groups 真正回来，再看校正结果
    await groupsResponse.catch(() => undefined);
    await sleep(400);

    const header = await page.locator("header h1").first().innerText();
    check("P2a groups 回来后标题按服务端行校正", header === b.title, `header=${JSON.stringify(header)}`);
    const params = new URL(page.url()).searchParams;
    check("P2b URL 三键指向服务端事实",
      params.get("agent") === b.agentId && params.get("project") === b.projectId && params.get("session") === b.sessionId,
      page.url());
    check("P2c 不重复打开会话（详情请求恰好 1 次）", bDetail.length === 1, `${bDetail.length} 次`);
    check("P2e 无 pageerror", errors.length === 0, errors.join(" | ").slice(0, 200));

    /* ── P4 groups 失败：保留缓存内容 ───────────────────────────────── */
    const second = await context.newPage();
    const errors2 = [];
    second.on("pageerror", (error) => errors2.push(error.message));
    await second.goto(urlOf(a), { waitUntil: "domcontentloaded" });
    await waitNeedleInMessages(second, needleA.slice(0, 24));
    await sleep(300);
    await second.route("**/api/agents/*/groups", (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "boom", message: "boom-测试拒绝" } }) }));
    await openAgentLevel(second);
    await clickAgent(second, b);
    let failElapsed = Number.POSITIVE_INFINITY;
    try {
      await waitNeedleInMessages(second, needleB.slice(0, 24), 3000);
      failElapsed = await second.evaluate(() => performance.now() - window.__switchStart);
    } catch { /* 保持 Infinity */ }
    check("P4a groups 失败时缓存内容仍先出现（<100ms）", failElapsed < 100, `${Number.isFinite(failElapsed) ? Math.round(failElapsed) : "∞"}ms`);
    await sleep(900);
    check("P4b groups 失败后已画内容不被清掉", (await messageText(second)).includes(needleB.slice(0, 24)));
    check("P4c groups 失败无 pageerror", errors2.length === 0, errors2.join(" | ").slice(0, 200));
    await second.close();

    /* ── P2f 过期的 lastSession：不把用户留在打不开的错误页上 ────────── */
    const stale = await context.newPage();
    const errors3 = [];
    stale.on("pageerror", (error) => errors3.push(error.message));
    const staleSid = "00000000-0000-4000-8000-000000000999";
    await stale.addInitScript(({ agentId, sid }) => {
      localStorage.setItem(`lifeos.lastSession.${agentId}`, sid);
    }, { agentId: b.agentId, sid: staleSid });
    await stale.goto(urlOf(a), { waitUntil: "domcontentloaded" });
    await waitNeedleInMessages(stale, needleA.slice(0, 24));
    await sleep(300);
    await openAgentLevel(stale);
    await clickAgent(stale, b);
    const recovered = await stale.waitForFunction(
      () => document.querySelectorAll('[data-testid="message"]').length > 0,
      undefined,
      { timeout: 6000 },
    ).then(() => true).catch(() => false);
    await sleep(300);
    const staleParams = new URL(stale.url()).searchParams;
    check("P2f 过期的上次会话：回落到有效会话（不留在错误页）", recovered && staleParams.get("session") !== staleSid,
      `session=${staleParams.get("session")}`);
    check("P2f2 过期会话回落无 pageerror", errors3.length === 0, errors3.join(" | ").slice(0, 200));
    await stale.close();

    await page.close();
    await context.close();
  }

  /* ── P3 冷切换：无缓存 → 骨架先出，内容 1 RTT 后出现 ───────────────── */
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const bDetail = [];
    const timeline = [];
    const record = (kind, path) => timeline.push({ kind, path, at: Date.now() });
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path === `/api/agents/${b.agentId}/sessions/${b.sessionId}`) { bDetail.push(Date.now()); record("请求详情", path); }
      if (path === `/api/agents/${b.agentId}/groups`) record("请求列表", path);
    });
    page.on("response", (response) => {
      const path = new URL(response.url()).pathname;
      if (path === `/api/agents/${b.agentId}/sessions/${b.sessionId}`) record("详情返回", path);
      if (path === `/api/agents/${b.agentId}/groups`) record("列表返回", path);
    });
    // 会话详情人为延迟 400ms（= 一次 RTT 的确定性替身）；/groups 不延迟
    await page.route("**/api/agents/*/sessions/*", async (route) => {
      if (route.request().method() === "GET" && /\/sessions\/[^/]+$/.test(new URL(route.request().url()).pathname)) await sleep(400);
      await route.continue();
    });

    await page.goto(urlOf(a), { waitUntil: "domcontentloaded" });
    await waitNeedleInMessages(page, needleA.slice(0, 24));
    await sleep(300);

    await openAgentLevel(page);
    await clickAgent(page, b);
    const clickWall = Date.now();

    /*
     * 冷切换（无任何缓存）的**现状**是 blank，不是骨架：Task 0042 · P5 明确把
     * "navigate 且还没内容"从 4 条灰气泡改成什么都不画（骨架与真实消息结构不同，出现即跳版）。
     * 这里不要求骨架——断言"还没有内容、也没有误报空态"，随后内容在一次 RTT 后出现。
     */
    await sleep(150);
    const before = await page.evaluate(() => ({
      messages: document.querySelectorAll('[data-testid="message"]').length,
      skeleton: document.querySelectorAll('[data-skeleton="message"]').length,
      body: document.body.innerText,
    }));
    check("P3a 冷切换在内容到达前不画旧内容、不立骨架（现状 blank）",
      before.messages === 0 && before.skeleton === 0, `messages=${before.messages} skeleton=${before.skeleton}`);

    let elapsed = Number.POSITIVE_INFINITY;
    try {
      await waitNeedleInMessages(page, needleB.slice(0, 24), 6000);
      elapsed = await page.evaluate(() => performance.now() - window.__switchStart);
    } catch { /* 保持 Infinity */ }
    check("P3b 冷切换内容在一次 RTT 后出现（延迟 400ms，不要求 <100ms）",
      elapsed >= 300 && elapsed < 3000, `${Number.isFinite(elapsed) ? Math.round(elapsed) : "∞"}ms`);
    console.log(`  时间线（点击后 ms）：${timeline.map((item) => `${item.kind}@${item.at - clickWall}`).join(" → ")}`);
    await sleep(400);
    check("P3c 冷切换不重复打开（详情请求恰好 1 次）", bDetail.length === 1, `${bDetail.length} 次`);
    check("P3d 冷切换无 pageerror", errors.length === 0, errors.join(" | ").slice(0, 200));
    await page.close();
    await context.close();
  }
} finally {
  await browser.close();
}

console.log(failures.length === 0 ? "\n全部通过" : `\n失败 ${failures.length} 项：${failures.join(" / ")}`);
process.exit(failures.length === 0 ? 0 : 1);
