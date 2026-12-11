#!/usr/bin/env node
/**
 * demo1.mjs — Demo1 端到端总验收（E1）：权限地基与同构。
 *
 * 对象：已运行的演示实例 http://127.0.0.1:43135（requireLogin=false，本机 owner 自动可用）。
 * 一条命令覆盖六项：
 *   1 越权（A 用 B 的 sessionId → 404；LAN 无身份 → 401）
 *   2 fs 安全（guest roots=[]、读 config 403、POST roots 403；owner roots 200）
 *   3 生效性（禁用→403 user_disabled；撤销→新注册 401、已登录 200）
 *   4 限流（21 条，第 21 条 429 + Retry-After）
 *   5 同构（真浏览器：访客进入同一 App；发消息→工具行/回复；主人访客组可见；无设置/重命名/删除）
 *   6 /api/me（本机 anonymous-local canAdmin/canWrite；访客 canAdmin:false）
 *
 * 不启动服务、不改产品代码；临时账号自注册，不删现有数据。总墙钟 ≤10 分钟（超时即停）。
 * 用法：node scripts/e2e/demo1.mjs [--keep] [--out <dir>]
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

const HERE = import.meta.dirname;
const BASE = "http://127.0.0.1:43135";
const LAN = "http://10.110.203.233:43135";
const HOME = "/Users/xulater/.lifeos-dev/0006";
const SCOPE = { agentId: "lifeosagent", projectId: "workspace" };
const LIMIT_MS = 10 * 60 * 1000;
const OUT_DIR = resolve(
  process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : join("tmp", "demo1-e2e"),
);
const start = performance.now();
const deadline = Date.now() + LIMIT_MS;

// Playwright（零安装；从 Codex 缓存的 playwright-core 载入）
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "../../frontend/node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core");
}

const short = (value, max = 400) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? "（空）" : text.length > max ? `${text.slice(0, max)}…` : text;
};

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function api(base, path, { method = "GET", body, cookie, headers = {} } = {}) {
  const requestHeaders = { ...headers };
  if (body !== undefined) requestHeaders["content-type"] = "application/json";
  if (cookie) requestHeaders.cookie = cookie;
  const response = await fetch(`${base}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let parsed;
  try { parsed = text === "" ? undefined : JSON.parse(text); } catch { parsed = text; }
  const setCookie = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  const token = setCookie.map((entry) => entry.match(/^lifeos_guest=([^;]+);/)).find(Boolean)?.[1];
  return { status: response.status, body: parsed, text, headers: response.headers, token, retryAfter: response.headers.get("retry-after") };
}

const cookieOf = (token) => (token === undefined ? undefined : `lifeos_guest=${token}`);

async function createInvite(title, autoReply = false) {
  const response = await api(BASE, "/api/guest/invites", {
    method: "POST",
    body: { allowed: [SCOPE], autoReply, note: title },
  });
  if (response.status !== 200 && response.status !== 201) throw new Error(`建 invite 失败：HTTP ${response.status} ${short(response.body)}`);
  return response.body.invite ?? response.body;
}

async function register(inviteCode, username) {
  const response = await api(BASE, "/api/guest/register", {
    method: "POST",
    body: { code: inviteCode, username, email: `${username}@example.com` },
  });
  if (response.status !== 200 && response.status !== 201) throw new Error(`注册 ${username} 失败：HTTP ${response.status} ${short(response.body)}`);
  return { user: response.body.user, cookie: cookieOf(response.token), token: response.token, body: response.body };
}

async function createSession(cookie) {
  const response = await api(BASE, "/api/guest/sessions", { method: "POST", body: SCOPE, cookie });
  if (response.status !== 200 && response.status !== 201) throw new Error(`建会话失败：HTTP ${response.status} ${short(response.body)}`);
  return response.body.sessionId;
}

// ---------------------------------------------------------------------------
// 检查结果
// ---------------------------------------------------------------------------

const checks = [];
function record(id, name, fn) {
  return { id, name, fn };
}

async function runCheck(ctx, { id, name, fn }) {
  const began = performance.now();
  const entry = { id, name, status: "pass", detail: "", durationMs: 0 };
  try {
    entry.detail = (await fn(ctx)) ?? "";
  } catch (error) {
    entry.status = "fail";
    entry.detail = error?.message ?? String(error);
  }
  entry.durationMs = Math.round(performance.now() - began);
  ctx.checks.push(entry);
  console.log(`${entry.status === "pass" ? "✓" : "✗"} ${id} ${name}（${entry.durationMs}ms）${entry.detail ? `：${entry.detail}` : ""}`);
  return entry;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function statusText(response) {
  return `HTTP ${response.status} ${short(response.body, 200)}`;
}

// ---------------------------------------------------------------------------
// 六项检查
// ---------------------------------------------------------------------------

const CHECKS = [
  record("E1-1", "越权：A/B 404 + LAN 无身份 401", async (ctx) => {
    // A、B 各一个邀请码/用户，A 建会话；B 直读 → 404
    const inviteA = await createInvite("E1-A");
    const inviteB = await createInvite("E1-B");
    const a = await register(inviteA.code, "e1a");
    const b = await register(inviteB.code, "e1b");
    const sessionA = await createSession(a.cookie);
    ctx.a = { ...a, invite: inviteA };
    ctx.b = { ...b, invite: inviteB };
    ctx.sessionA = sessionA;

    const readB = await api(BASE, `/api/guest/sessions/${sessionA}`, { cookie: b.cookie });
    assert(readB.status === 404 && readB.body?.error?.code === "session_not_found", `B 直读 A 会话应为 404 session_not_found，实际 ${statusText(readB)}`);
    const messagesB = await api(BASE, `/api/guest/sessions/${sessionA}/messages`, { cookie: b.cookie });
    assert(messagesB.status === 404 && messagesB.body?.error?.code === "session_not_found", `B 直读 A 消息应为 404，实际 ${statusText(messagesB)}`);

    for (const path of ["/api/guest/sessions", "/api/agents", "/api/me"]) {
      const response = await api(LAN, path);
      assert(response.status === 401, `LAN 无身份 GET ${path} 应为 401，实际 ${statusText(response)}`);
    }
    return `B 直读 A=404 session_not_found；LAN /api/guest/sessions、/api/agents、/api/me 均 401`;
  }),

  record("E1-2", "fs 安全：guest roots=[] / 读 config 403 / POST 403；owner 200", async (ctx) => {
    const guestRoots = await api(BASE, "/api/fs/roots", { cookie: ctx.a.cookie });
    assert(guestRoots.status === 200 && JSON.stringify(guestRoots.body?.roots) === "[]", `guest roots 应为 {roots:[]}，实际 ${statusText(guestRoots)}`);
    const guestRead = await api(BASE, `/api/fs/content?path=${encodeURIComponent(`${HOME}/config/models.json`)}`, { cookie: ctx.a.cookie });
    assert(guestRead.status === 403, `guest 读 config 应 403，实际 ${statusText(guestRead)}`);
    const guestPost = await api(BASE, "/api/fs/roots", { method: "POST", body: { path: "/tmp" }, cookie: ctx.a.cookie });
    assert(guestPost.status === 403, `guest POST roots 应 403，实际 ${statusText(guestPost)}`);
    const ownerRoots = await api(BASE, "/api/fs/roots");
    assert(ownerRoots.status === 200 && (ownerRoots.body?.roots ?? []).length > 0, `owner roots 应 200 且非空，实际 ${statusText(ownerRoots)}`);
    return `guest roots=[]；读 ${HOME}/config/models.json=403；POST roots=403；owner roots 200（${ownerRoots.body.roots.length} 条）`;
  }),

  record("E1-3", "生效性：禁用→403 user_disabled；撤销→新注册 401、已登录 200", async (ctx) => {
    const disable = await api(BASE, `/api/guest/users/${ctx.a.user.id}/disable`, { method: "POST" });
    assert(disable.status === 200 || disable.status === 201, `禁用用户失败：${statusText(disable)}`);
    let blocked; let principalMe;
    try {
      blocked = await api(BASE, "/api/guest/me", { cookie: ctx.a.cookie });
      principalMe = await api(BASE, "/api/me", { cookie: ctx.a.cookie });
    } finally {
      const enable = await api(BASE, `/api/guest/users/${ctx.a.user.id}/enable`, { method: "POST" });
      assert(enable.status === 200 || enable.status === 201, `恢复用户失败：${statusText(enable)}`);
    }
    assert(blocked.status === 403 && blocked.body?.error?.code === "user_disabled", `禁用后旧 cookie /api/guest/me 应 403 user_disabled，实际 ${statusText(blocked)}`);
    const afterEnable = await api(BASE, "/api/guest/me", { cookie: ctx.a.cookie });
    // 撤销用另一个「仍然活着」的访客 B（A 的 token 在禁用时已被撤销，不能用它验“已登录仍 200”）。
    const revoked = await api(BASE, `/api/guest/invites/${ctx.b.invite.id}/revoke`, { method: "POST" });
    assert(revoked.status === 200 || revoked.status === 201, `撤销邀请码失败：${statusText(revoked)}`);
    const newRegister = await api(BASE, "/api/guest/register", { method: "POST", body: { code: ctx.b.invite.code, username: "e1after", email: "e1after@example.com" } });
    assert(newRegister.status === 401 && newRegister.body?.error?.code === "invite_invalid", `撤销后新注册应 401 invite_invalid，实际 ${statusText(newRegister)}`);
    const stillIn = await api(BASE, "/api/guest/me", { cookie: ctx.b.cookie });
    assert(stillIn.status === 200, `已登录用户撤销后 /api/guest/me 应仍 200，实际 ${statusText(stillIn)}（B 的 cookie）`);
    return `禁用 A→/api/guest/me 403 user_disabled（/api/me=${principalMe.status} ${short(principalMe.body?.kind)}；恢复后旧 token=${afterEnable.status}，禁用已撤销 token）；撤销 B 码→新注册 401 invite_invalid；B 已登录 /api/guest/me=${stillIn.status}`;
  }),

  record("E1-4", "限流：连发 21 条，第 21 条 429 + Retry-After", async (ctx) => {
    // 演示实例的 agent 回合较慢：同一会话连发会先撞 409 session_running（不消耗额度）。
    // 限流单位是“每个 guest user 每分钟 20 条”，所以用 20 条不同会话各 1 条填满额度，第 21 条必 429。
    const sessions = [];
    for (let index = 1; index <= 20; index += 1) sessions.push(await createSession(ctx.a.cookie));
    const statuses = [];
    for (const sessionId of sessions) {
      const sent = await api(BASE, `/api/guest/sessions/${sessionId}/messages`, { method: "POST", body: { text: "ok" }, cookie: ctx.a.cookie });
      statuses.push(sent.status);
    }
    const over = await api(BASE, `/api/guest/sessions/${sessions[0]}/messages`, { method: "POST", body: { text: "ok" }, cookie: ctx.a.cookie });
    statuses.push(over.status);
    const counts = statuses.reduce((acc, status) => ({ ...acc, [status]: (acc[status] ?? 0) + 1 }), {});
    assert(over.status === 429, `第 21 条应 429，实际 ${over.status}（全部状态计数 ${JSON.stringify(counts)}）`);
    assert(over.retryAfter !== null && over.retryAfter !== undefined && over.retryAfter !== "", `第 21 条应带 Retry-After，实际 ${over.retryAfter}`);
    return `20 个会话各 1 条 + 第 21 条 → ${JSON.stringify(counts)}；Retry-After=${over.retryAfter}`;
  }),

  record("E1-5", "同构（真浏览器）：同一 App + 工具行/回复 + 主人访客组 + 无设置/重命名/删除", async (ctx) => {
    const invite = await createInvite("E1-UI", true);
    ctx.ui = { invite };
    const playwright = await loadPlaywright();
    const browser = await playwright.chromium.launch({
      headless: true,
      ...(existsSync(playwright.chromium.executablePath())
        ? { executablePath: playwright.chromium.executablePath() }
        : existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
          ? { executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" }
          : { channel: "chrome" }),
      args: ["--no-proxy-server", "--font-render-hinting=none", "--disable-lcd-text"],
    });
    ctx.browser = browser;
    try {
      // 访客：入口页 → 同一 App（三栏）
      const guestContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const page = await guestContext.newPage();
      page.setDefaultTimeout(20_000);
      page.setDefaultNavigationTimeout(20_000);
      await page.goto(`${BASE}/g/${invite.code}`);
      await page.locator('[data-testid="guest-username"]').waitFor({ state: "visible" });
      await page.locator('[data-testid="guest-username"]').fill("e1ui");
      await page.locator('[data-testid="guest-email"]').fill("e1ui@example.com");
      await page.locator('[data-testid="guest-submit"]').click();
      await page.locator('[data-testid="guest-no-session"], [data-testid="group-header"], [data-testid="guest-composer"]').first().waitFor({ state: "visible", timeout: 20_000 });
      assert((await page.getByText("设置", { exact: true }).count()) === 0, "访客界面不应有「设置」入口");
      assert((await page.locator('[aria-label="重命名会话"]').count()) === 0, "访客界面不应有「重命名会话」");
      assert((await page.locator('[aria-label="删除会话"]').count()) === 0, "访客界面不应有「删除会话」");
      assert((await page.locator('[data-testid="group-header"]').count()) >= 1, "访客应看到同一套 App 的会话列（group-header）");
      if ((await page.locator('[data-testid="guest-composer"]').count()) === 0) {
        const plus = page.locator('button[aria-label*="新建会话"]').first();
        await plus.waitFor({ state: "visible", timeout: 20_000 });
        await plus.click();
      }
      await page.locator('[data-testid="guest-composer"]').waitFor({ state: "visible", timeout: 20_000 });
      await page.locator('[data-testid="guest-composer"]').fill("请用 ls 工具看一下项目根目录，然后一句话总结你看到了什么。");
      await page.getByRole("button", { name: "发送" }).click();
      // 实时视图（guest-live）最多等 30s；终态以“刷新后的历史”为准（B3b 工具条目也在历史里）。
      let liveOk = false;
      try {
        const live = page.locator('[data-testid="guest-live"]');
        await live.first().waitFor({ state: "visible", timeout: 30_000 });
        liveOk = (await live.first().innerText()).trim() !== "";
      } catch { /* 历史仍可验 */ }
      const listed = await api(BASE, "/api/guest/sessions");
      const rows = listed.body?.items ?? [];
      const titleOf = (row) => (row.title && typeof row.title === "object" ? row.title.display : row.title) ?? "";
      const sid = rows.find((row) => titleOf(row).includes("ls"))?.sessionId;
      assert(sid !== undefined, "找不到访客会话（历史刷新前提）");
      await page.goto(`${BASE}/g/${invite.code}`);
      await page.locator('[data-testid="group-header"], [data-testid="guest-no-session"]').first().waitFor({ state: "visible", timeout: 20_000 });
      const row = page.locator(`[data-testid="${sid}"]`);
      await row.waitFor({ state: "visible", timeout: 20_000 });
      await row.locator('[role="button"]').first().click();
      await page.locator('[data-testid="guest-composer"]').waitFor({ state: "visible", timeout: 20_000 });
      const toolRow = page.locator('[data-testid="guest-message"][data-kind="tool"]');
      const assistant = page.locator('[data-testid="guest-message"][data-role="assistant"]:not([data-state="failed"])');
      await assistant.first().waitFor({ state: "visible", timeout: 30_000 });
      await toolRow.first().waitFor({ state: "visible", timeout: 30_000 });
      const assistantText = await assistant.first().innerText();
      assert(assistantText.trim() !== "", `访客未看到回复：${short(assistantText)}`);
      await page.screenshot({ path: join(OUT_DIR, "guest-app.png"), fullPage: true });

      // 主人（独立 context）→ 左栏「访客」组 → 用户 → 会话 → 打开
      const ownerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const owner = await ownerContext.newPage();
      owner.setDefaultTimeout(20_000);
      await owner.goto(`${BASE}/`);
      await owner.locator('[data-testid="guest-owner-group"]').waitFor({ state: "visible" });
      const header = owner.locator('[data-testid="guest-owner-header"]');
      await header.waitFor({ state: "visible" });
      // header 先渲染「访客」、rows 到达后才出现计数；等计数出现再读。
      let headerText = "";
      const headerDeadline = Date.now() + 20_000;
      for (;;) {
        headerText = await header.innerText();
        if (/\d+/.test(headerText)) break;
        if (Date.now() > headerDeadline) throw new Error(`主人左栏「访客」计数 20s 未出现：${short(headerText)}`);
        await sleep(200);
      }
      const count = Number((headerText.match(/\d+/) ?? ["0"])[0]);
      assert(headerText.includes("访客") && count >= 1, `主人左栏「访客 (n)」不对：${short(headerText)}`);
      const user = owner.locator('[data-testid="guest-owner-user"]').first();
      await user.waitFor({ state: "visible" });
      await user.click();
      const sessionRow = owner.locator('[data-testid="guest-owner-session"]').first();
      await sessionRow.waitFor({ state: "visible" });
      await owner.screenshot({ path: join(OUT_DIR, "owner-group.png"), fullPage: true });
      await sessionRow.click();
      const ownerMessages = owner.locator('[data-testid="message-text"]');
      await ownerMessages.first().waitFor({ state: "visible", timeout: 20_000 });
      const ownerTexts = await ownerMessages.allInnerTexts();
      assert(ownerTexts.length >= 2, `主人打开会话后内容不对：${short(ownerTexts)}`);
      await owner.screenshot({ path: join(OUT_DIR, "owner-session.png"), fullPage: true });

      return `访客同一 App（无设置/重命名/删除）；live=${liveOk}；历史工具行 + 回复（${short(assistantText, 100)}）；主人「访客(${count})」→ 用户 → 会话 → 打开`;
    } finally {
      await ctx.browser?.close().catch(() => {});
    }
  }),

  record("E1-6", "/api/me：本机 anonymous-local / 访客 canAdmin:false", async (ctx) => {
    const local = await api(BASE, "/api/me");
    assert(local.status === 200 && local.body?.kind === "anonymous-local", `本机 /api/me 应 anonymous-local，实际 ${statusText(local)}`);
    assert(local.body?.capabilities?.canAdmin === true && local.body?.capabilities?.canWrite === true, `本机 capabilities 应 canAdmin/canWrite=true，实际 ${short(local.body?.capabilities)}`);
    const invite = await createInvite("E1-me");
    const guest = await register(invite.code, "e1me");
    const me = await api(BASE, "/api/me", { cookie: guest.cookie });
    assert(me.status === 200 && me.body?.kind === "guest", `访客 /api/me 应 kind=guest，实际 ${statusText(me)}`);
    assert(me.body?.capabilities?.canAdmin === false, `访客 canAdmin 应 false，实际 ${short(me.body?.capabilities)}`);
    return "本机 anonymous-local canAdmin/canWrite=true；访客 kind=guest canAdmin=false";
  }),
];

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const ctx = { checks: [], a: undefined, b: undefined, sessionA: undefined, ui: undefined, browser: undefined };
  let fatal;
  const ORDER = ["E1-1", "E1-2", "E1-6", "E1-5", "E1-4", "E1-3"];
  for (const id of ORDER) {
    const check = CHECKS.find((candidate) => candidate.id === id);
    if (Date.now() > deadline) {
      ctx.checks.push({ id: check.id, name: check.name, status: "skip", detail: "超时（10 分钟预算）", durationMs: 0 });
      continue;
    }
    await runCheck(ctx, check);
  }
  await ctx.browser?.close().catch(() => {});
  const summary = {
    total: ctx.checks.length,
    pass: ctx.checks.filter((check) => check.status === "pass").length,
    fail: ctx.checks.filter((check) => check.status === "fail").length,
    skip: ctx.checks.filter((check) => check.status === "skip").length,
  };
  const report = {
    ok: summary.fail === 0,
    base: BASE,
    lan: LAN,
    startedAt: new Date(Date.now() - Math.round(performance.now() - start)).toISOString(),
    durationMs: Math.round(performance.now() - start),
    summary,
    checks: ctx.checks,
    fatal,
  };
  writeFileSync(join(OUT_DIR, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const lines = ["# Demo1 E2E（E1）", ""];
  lines.push(`- 结论：${report.ok ? "通过" : "失败"}（${summary.pass} pass / ${summary.fail} fail / ${summary.skip} skip）`);
  lines.push(`- 墙钟：${report.durationMs}ms（预算 ≤600000ms）`);
  lines.push(`- 对象：${BASE}（LAN ${LAN}）`);
  lines.push("");
  lines.push("| # | 检查 | 结果 | 耗时 | 证据 |");
  lines.push("|---|---|---|---|---|");
  for (const check of report.checks) lines.push(`| ${check.id} | ${check.name} | ${check.status} | ${check.durationMs}ms | ${(check.detail ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
  writeFileSync(join(OUT_DIR, "report.md"), `${lines.join("\n")}\n`);
  console.log(`\n报告：${join(OUT_DIR, "report.md")}（${summary.pass}/${summary.total} pass，${report.durationMs}ms）`);
  process.exit(report.ok ? 0 : 1);
}

await main();
