#!/usr/bin/env node
/**
 * 一轮里的**头数与折叠**（Task 0047 第二个现象）。
 *
 * 用户 2026-12-02 截图：一轮里冒出十几个「Architect 20:03」头，每一段工具各自成行，
 * 而正常的一轮应该只有「一个头 + 一个过程条 + 一份回复」。
 *
 * 现场（`architect/…/2026-12-02T10-20-41…jsonl`，真会话统计）：
 *
 * | 轮 | assistant 段数 | 其中 stopReason=error | 实际表现 |
 * |---|---|---|---|
 * | 1 | 26 | 0 | 正常折叠（1 个头） |
 * | 2 | 48 | 0 | 正常折叠（1 个头） |
 * | 3 | 36 | **1**（Cloudflare 520，中途） | **36 个头全摊开** |
 * | 4 | 6 | **1**（520，中途） | **6 个头全摊开** |
 *
 * 根因：折叠判据取的是「轮内有没有任何一段失败」，而中途一次 520 之后 Pi 继续跑完了。
 *
 * 这一条测**用户能看见的层**：页面上 `[data-testid="message-header"]` 的个数。
 * 纯函数判据在 `test/turn-fold.test.mjs`（T0047-F1..F7）。
 *
 * 用法：APP_URL=http://localhost:5181 node frontend/test/turn-heads.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EVENT_CHANNEL_STUB } from "./event-channel-stub.mjs";
import { homeTmpDir } from "../../scripts/home-tmp-core.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_URL = process.env.APP_URL ?? "http://localhost:5181";

const CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "../node_modules/playwright-core/index.js"),
  join(HERE, "../../node_modules/playwright-core/index.js"),
].filter(Boolean);
let pw;
for (const candidate of CANDIDATES) {
  if (!existsSync(candidate)) continue;
  pw = (await import(candidate)).default ?? (await import(candidate));
  break;
}
if (pw === undefined) throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✖"} ${name}${detail === "" ? "" : `  → ${detail}`}`);
};

const AGENT = { id: "lifeosagent", name: "Life Agent", description: "", defaultProjectId: "workspace", schemaVersion: 1, defaultSessionId: "sess-1" };
const PROJECT = { id: "workspace", name: "workspace", isDefault: true };
const row = () => ({
  sessionId: "sess-1", title: { raw: "轮内头数", display: "轮内头数" }, project: PROJECT, task: null, peer: null,
  counts: { user: 1, assistant: 36, toolResult: 36, system: 0, total: 73 },
  time: { createdAt: "2026-12-02T10:00:00.000Z", lastActivityAt: "2026-12-02T10:00:00.000Z", fileModifiedAt: "2026-12-02T10:00:00.000Z" },
  activity: { state: "idle" }, isDefault: false,
});

const T0 = Date.parse("2026-12-02T10:00:00.000Z");

/** 一段工具回复；`extra` 用来造"中途出错"或"结尾失败"。 */
const toolReply = (i, extra = {}) => ({
  id: `a-${i}`, role: "assistant", text: "", at: T0 + i * 1000,
  blocks: [{ type: "toolCall", id: `t-${i}`, name: "bash", arguments: { command: `grep -rn 'x' src #${i}` }, result: "ok", isError: false }],
  ...extra,
});

/**
 * 现场形状：一轮 36 段，第 18 段是**中途** 520（Pi 之后继续跑完了，尾部是正常 toolUse）。
 * 这是用户截图那一轮的直接复刻。
 */
const turnWithMidError = () => [
  { id: "u-1", role: "user", text: "查一下 markdown 渲染库", blocks: [{ type: "text", text: "查一下 markdown 渲染库" }], at: T0 },
  ...Array.from({ length: 36 }, (_, i) => (i === 18
    ? toolReply(i, { failure: "unknown", error: '520 {"type":"https://developers.cloudflare.com/support/..."}' })
    : toolReply(i))),
];

/** 对照组：**以失败结束**的一轮 —— 必须继续摊开（用户要看它停在哪）。 */
const turnEndedInFailure = () => [
  { id: "u-1", role: "user", text: "跑一下", blocks: [{ type: "text", text: "跑一下" }], at: T0 },
  ...Array.from({ length: 8 }, (_, i) => toolReply(i)),
  toolReply(9, { failure: "network", error: "ECONNREFUSED" }),
];

/** 对照组：中途出错、后面还有一段正文（真实形态里正文通常在最后）。 */
const turnWithMidErrorAndText = () => [
  { id: "u-1", role: "user", text: "查", blocks: [{ type: "text", text: "查" }], at: T0 },
  ...Array.from({ length: 10 }, (_, i) => (i === 5
    ? toolReply(i, { failure: "unknown", error: "520 upstream" })
    : toolReply(i))),
  { id: "a-text", role: "assistant", text: "结论是 XXX", blocks: [{ type: "text", text: "结论是 XXX" }], at: T0 + 20_000, stopReason: "stop" },
];

/**
 * 重试风暴（Task 0047 · 用户 21:08 现场）：网断时同一轮里 Pi 自动重试，
 * 每次失败落一条**纯失败**回复（无过程块、无正文）。尾条带 stopReason=error。
 * 用户看到的是 4 个头 + 4 张一样的错误卡；期望是收成 1 个头。
 */
const retryStorm = () => [
  { id: "u-1", role: "user", text: "继续", blocks: [{ type: "text", text: "继续" }], at: T0 },
  ...[0, 1, 2, 3].map((i) => ({
    id: `a-retry-${i}`, role: "assistant", text: "", at: T0 + (60 + i * 45) * 1000,
    blocks: [], failure: "network", error: "fetch failed: ECONNREFUSED", stopReason: "error",
  })),
];

const browser = await pw.chromium.launch({ headless: true });

// 截图落家内 tmp（<home>/tmp/turn-heads/<YYYYMMDD>/run-*/）：本脚本在 `pnpm test:quick` 门禁内、
// 不经过 test wrapper，用 tmpdir() 仍是系统 /tmp。通过即删；失败留现场并打印路径（超龄由 reclaim 收）。
const SHOT_ROOT = homeTmpDir("turn-heads");
mkdirSync(SHOT_ROOT, { recursive: true });
const SHOT_DIR = mkdtempSync(join(SHOT_ROOT, "run-"));
// 失败/中途抛错 → 留现场并打印路径（通过时在末尾删目录并置 shotCleaned）
let shotCleaned = false;
process.on("exit", () => {
  if (!shotCleaned && existsSync(SHOT_DIR)) console.log(`截图现场：${SHOT_DIR}`);
});

async function open(messages) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 950 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 300)));
  const json = (route, body) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });

  await page.route(/\/api\/(?:agents|entities).*$/, async (route) => {
    const p = new URL(route.request().url()).pathname;
    if (p === "/api/agents") return json(route, { items: [AGENT] });
    if (p === "/api/entities") return json(route, { items: [AGENT].map((entry) => ({ ...entry, kind: "ai" })) });
    if (/^\/api\/agents\/[^/]+\/projects$/.test(p)) return json(route, { items: [PROJECT] });
    if (/^\/api\/agents\/[^/]+\/groups$/.test(p)) return json(route, { items: [{ project: PROJECT, sessions: [row()] }] });
    if (/^\/api\/agents\/[^/]+\/projects\/[^/]+\/sessions$/.test(p)) return json(route, { items: [row()] });
    if (/^\/api\/agents\/[^/]+\/config$/.test(p)) return json(route, { model: null, thinkingLevel: "medium" });
    if (/turns\/last$/.test(p)) return json(route, { turn: { state: "done" } });
    if (/\/annotations$/.test(p)) return json(route, { annotations: [] });
    if (/\/rail$/.test(p)) return json(route, { items: [] });
    if (/\/queue$/.test(p)) return json(route, { items: [] });
    if (/^\/api\/agents\/[^/]+\/sessions\/[^/]+$/.test(p)) {
      return json(route, {
        sessionId: "sess-1", messages, total: messages.length, tailStart: 0, hasOlder: false,
        meta: { model: { provider: "p", id: "m" }, thinkingLevel: "medium", running: false },
      });
    }
    return json(route, {});
  });
  await page.route("**/api/profile", (r) => json(r, { name: "me" }));
  await page.route("**/api/runtime", (r) => json(r, { running: [] }));
  await page.route("**/api/events/focus", (r) => json(r, {}));
  await page.route("**/api/ui-prefs", (r) => json(r, {}));
  await page.route("**/api/media/catalog**", (r) => json(r, { items: [] }));

  await page.addInitScript(EVENT_CHANNEL_STUB);
  await page.goto(`${APP_URL}/?agent=${AGENT.id}&project=workspace&session=sess-1`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('[data-testid="message"][data-role="assistant"]', { timeout: 30000 });
  await page.waitForFunction(() => typeof window.__ssePush === "function", null, { timeout: 20000 });
  await page.waitForTimeout(500);
  await page.evaluate(([n, d]) => window.__ssePush?.(n, JSON.stringify(d)), ["snapshot", { seq: 1, connectionId: "t", running: [], unread: [] }]);
  await page.waitForTimeout(700);

  /** 页面上的"头"与"过程条"各有多少个。 */
  const heads = () => page.evaluate(() => {
    const assistant = [...document.querySelectorAll('[data-testid="message"][data-role="assistant"]')];
    return {
      // 只数**助手**消息的头：用户消息也有 header（它是"我说的话"那一行），与本条无关
      headers: assistant.filter((m) => m.querySelector(':scope > [data-testid="message-header"]') !== null).length,
      replies: assistant.length,
      bars: document.querySelectorAll('[data-testid="response-bar"]').length,
      // 过程组标题只在过程区**展开**时才渲染（折叠态看不到），所以 0 也可能是正常的
      steps: document.querySelectorAll('[data-testid="activity-group"]').length,
    };
  });

  return { page, errors, heads, close: async () => { await ctx.close(); } };
}

// ── 场景 1：中途一个 520（用户截图那一轮）→ 只能有 1 个头 ─────────────────
{
  const app = await open(turnWithMidError());
  const snap = await app.heads();
  check("H0 前置：夹具真的进了页面（36 段回复都在）", snap.replies >= 1, JSON.stringify(snap));
  check("H1 一轮 36 段 + 中途 1 个 520 → 页面上只有 1 个头（用户截图里是 36 个）",
    snap.headers === 1, `headers=${snap.headers}（修前 ${snap.replies}）`);
  check("H2 这一轮的回复被收成 1 条（过程条 + 正文），不是 36 条", snap.replies === 1, `replies=${snap.replies}`);
  /*
   * 过程组标题只在**过程区展开**时才渲染，所以这里先点开再数：
   * 36 段同名工具必须收成**1 个**组标题（`bash × 36`），而不是 36 行。
   */
  await app.page.evaluate(() => {
    for (const bar of document.querySelectorAll('[data-testid="response-bar"]')) {
      const button = bar.querySelector('button[aria-controls]');
      if (button?.getAttribute("aria-expanded") === "false") button.click();
    }
  });
  await app.page.waitForTimeout(400);
  const expanded = await app.heads();
  check("H3 展开过程区后：36 段同名工具收成 1 个组标题（bash × 36），不是 36 行",
    expanded.steps === 1, `groups=${expanded.steps}`);
  check("H4 无页面异常", app.errors.length === 0, app.errors[0] ?? "");
  await app.page.screenshot({ path: join(SHOT_DIR, "miderror.png") });
  await app.close();
}

// ── 场景 2：以失败结束的一轮 → 仍然摊开（不许把对照组一起收掉）─────────────
{
  const app = await open(turnEndedInFailure());
  const snap = await app.heads();
  check("H5 以失败结束的一轮**仍然摊开**（用户要看它停在哪、为什么停）",
    snap.replies > 1, `replies=${snap.replies}`);
  check("H6 失败轮的头数 = 回复数（每条都带自己的头，没有被折叠）",
    snap.headers === snap.replies, `headers=${snap.headers} replies=${snap.replies}`);
  check("H7 失败原因可见（失败块在）", await app.page.evaluate(() =>
    document.querySelectorAll('[data-testid="failure-reason"]').length > 0));
  await app.close();
}

// ── 场景 3：中途出错 + 结尾有正文 → 收成 1 头，正文在外 ────────────────────
{
  const app = await open(turnWithMidErrorAndText());
  const snap = await app.heads();
  check("H8 中途出错 + 结尾正文：1 个头", snap.headers === 1, `headers=${snap.headers}`);
  check("H9 结论正文留在过程区之外（一眼可读，不被折进去）", await app.page.evaluate(() => {
    const body = [...document.querySelectorAll('[data-testid="message-text"]')].map((n) => (n.textContent ?? "").trim());
    return body.some((t) => t.includes("结论是 XXX"));
  }));
  await app.close();
}

// ── 场景 4：重试风暴（网断，4 次重试）→ 收成 1 个头 ─────────────────────
{
  const app = await open(retryStorm());
  const snap = await app.heads();
  check("R0 前置：夹具真的进了页面（错误卡在）", await app.page.evaluate(() =>
    document.querySelectorAll('[data-testid="failure-reason"]').length >= 1));
  check("R1 同一轮 4 条纯失败 → 页面上只有 1 个头（用户截图里是 4 个）",
    snap.headers === 1, `headers=${snap.headers}`);
  check("R2 只渲染 1 条回复（尾条：它带结论与失败原因）", snap.replies === 1, `replies=${snap.replies}`);
  check("R3 失败原因可见（只有尾条这一张，早先的重复卡被收起）",
    await app.page.evaluate(() => document.querySelectorAll('[data-testid="failure-reason"]').length === 1));
  check("R4 被收起的卡不再带「历史记录」标签（它们根本不渲染）", await app.page.evaluate(() =>
    !document.body.textContent?.includes("历史记录")));
  check("R5 无页面异常", app.errors.length === 0, app.errors[0] ?? "");
  await app.page.screenshot({ path: join(SHOT_DIR, "retrystorm.png") });
  await app.close();
}

await browser.close();

const failed = results.filter((r) => r.ok !== true);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log("失败：\n" + failed.map((r) => `  - ${r.name}${r.detail === "" ? "" : ` → ${r.detail}`}`).join("\n"));
  process.exitCode = 1;
} else {
  rmSync(SHOT_DIR, { recursive: true, force: true });
  // 顺手收掉空的日期目录（并发时还有别的 run-* → rmdir 失败，忽略）
  try { rmdirSync(SHOT_ROOT); } catch { /* 非空或已删 */ }
  shotCleaned = true;
}
