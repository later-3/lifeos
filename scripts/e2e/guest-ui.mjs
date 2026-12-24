#!/usr/bin/env node
/**
 * guest-ui.mjs — 场景一 访客 UI 的 Playwright 真浏览器 flow（M2 的 UI 缺口）。
 *
 * 能力证明 P1–P3（11 号 plan §4）：
 *   P1 一条命令跑通：主人建 invite（autoReply=false）→ 访客 /g/:code 注册 → 空态 →
 *      新建会话 → 发消息 → 「等待主人处理」→ 置 approved → 刷新后回复出现、提示消失 →
 *      主人侧能打开该会话看到完整对话 → 截图 2 张。
 *   P2 `--break <selector>`：把 flow 里一个 testid 选择器故意改坏 → 必红，并指出是哪一步/哪个选择器。
 *   P3 由外部连跑 3 次（每次都是本脚本的正常模式）。
 *
 * 载入方式抄 `frontend/test/ui-contract.mjs:41-58`；启动抄 `:265-269`（仓库已有的 playwright-core，零安装）。
 * 不调真实模型：M2b 的 stub（`getSession(session).prompt` 打桩）；服务是同进程的真 HTTP（test/server-harness.mjs）。
 *
 * 用法：
 *   node --experimental-strip-types scripts/e2e/guest-ui.mjs [--keep] [--out <dir>] [--break <selector-key>]
 *
 * 退出码：0 全绿；1 某一步失败（报告指出步骤与选择器）；2 环境/启动错误。
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

import { installHome } from "../../src/home.ts";
import { startOn } from "../../test/server-harness.mjs";
import { getSession } from "../../src/agent-host.ts";
import { closeGuestDb } from "../../src/guest/db.ts";
import { homeTmpDir } from "../../home-tmp-core.mjs";

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, "..", "..");
const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };
const GUEST_TEXT = "你好，我是访客";
const REPLY_TEXT = "主人批准过的回答";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const outIndex = argv.indexOf("--out");
const breakIndex = argv.indexOf("--break");
const keep = argv.includes("--keep");
const help = argv.includes("--help") || argv.includes("-h");
const BREAK = breakIndex === -1 ? undefined : argv[breakIndex + 1];
const startedAt = new Date();
const pad = (value) => String(value).padStart(2, "0");
const stamp = `${startedAt.getFullYear()}${pad(startedAt.getMonth() + 1)}${pad(startedAt.getDate())}-${pad(startedAt.getHours())}${pad(startedAt.getMinutes())}${pad(startedAt.getSeconds())}`;
const outDir = resolve(outIndex === -1 ? join(REPO_ROOT, "tmp", `e2e-guest-ui-${stamp}`) : argv[outIndex + 1]);

if (help) {
  console.log(`访客 UI Playwright flow（P1–P3）
用法：node --experimental-strip-types scripts/e2e/guest-ui.mjs [--keep] [--out <dir>] [--break <selector-key>]
  --break <key>  故意把某个 testid 选择器改坏（如 guest-composer），用于证明断言会红
  --keep         成功后也保留临时 HOME（失败总是保留）
  --out <dir>    报告/截图/证据目录`);
  process.exit(0);
}

// 静态文件 root 是 ./frontend/dist（server.ts），必须从仓库根起服务。
process.chdir(REPO_ROOT);

// ---------------------------------------------------------------------------
// 选择器（P2 的故障注入点）
// ---------------------------------------------------------------------------

const SEL = {
  username: "guest-username",
  email: "guest-email",
  submit: "guest-submit",
  home: "guest-home",
  sessions: "guest-sessions",
  newSession: "guest-new-session",
  chat: "guest-chat",
  composer: "guest-composer",
  send: "guest-send",
  pending: "guest-pending",
  message: "guest-message",
  sessionRow: "guest-session-row",
};

let lastSelector = "";
function sel(key) {
  const id = SEL[key];
  if (id === undefined) throw new Error(`未知选择器 key：${key}`);
  const broken = BREAK === key || BREAK === id;
  lastSelector = `[data-testid="${broken ? `${id}-BROKEN` : id}"]`;
  return lastSelector;
}

// ---------------------------------------------------------------------------
// Playwright（载入/启动抄 ui-contract）
// ---------------------------------------------------------------------------

// playwright-core 是仓库依赖（2026-12-09 起，见 knowledge/architecture/browser-capability.md）；
// 不再回退 Codex 缓存副本 —— 那个路径只在装了 Codex 的机器上存在。
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "../../frontend/node_modules/playwright-core/index.js"),
  join(HERE, "../../node_modules/playwright-core/index.js"),
].filter(Boolean);

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core：设置 PLAYWRIGHT_CORE=/path/to/playwright-core/index.js");
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const short = (value, max = 500) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? "（空）" : text.length > max ? `${text.slice(0, max)}…` : text;
};

class StepFailure extends Error {
  constructor(step, cause, selector) {
    super(`${cause?.message ?? cause}`);
    this.name = "StepFailure";
    this.step = step;
    this.selector = selector;
    this.causeName = cause?.name;
  }
}

async function waitFor(label, fn, timeoutMs = 15_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() >= deadline) throw new Error(`${label} 超时（${timeoutMs}ms）`);
    await sleep(intervalMs);
  }
}

// ---------------------------------------------------------------------------
// 后台 HTTP（建 invite / 主人侧读会话，不经浏览器）
// ---------------------------------------------------------------------------

async function api(base, path, init = {}) {
  const headers = { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...(init.headers ?? {}) };
  const response = await fetch(`${base}${path}`, { ...init, headers });
  const text = await response.text();
  let body;
  try { body = text === "" ? undefined : JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
}

// ---------------------------------------------------------------------------
// stub（M2b `stubPrompt` 同形；不调真实模型）
// ---------------------------------------------------------------------------

function stubPrompt(state, replyText) {
  state.session.prompt = async (text) => {
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    state.session.sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: replyText }],
      timestamp: Date.now(),
      stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
      api: "stub",
      provider: "stub",
      model: "stub",
    });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
}

// ---------------------------------------------------------------------------
// guest.db：等待 pending 投影 → 直接置 approved（M3 的批准 API 未交付）
// ---------------------------------------------------------------------------

function openGuestDb(home) {
  const db = new DatabaseSync(join(home, "state", "guest.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

async function waitPendingReply(home, sessionId) {
  return waitFor("guest_replies 出现 pending", () => {
    const db = openGuestDb(home);
    try {
      const row = db.prepare("SELECT id, state, text FROM guest_replies WHERE session_id = ? ORDER BY created_at DESC LIMIT 1").get(sessionId);
      return row?.state === "pending" ? row : undefined;
    } finally {
      db.close();
    }
  });
}

function approveReply(home, replyId) {
  const db = openGuestDb(home);
  try {
    db.prepare("UPDATE guest_replies SET state = 'approved', approved_at = ?, approved_by = 'e2e' WHERE id = ?")
      .run(new Date().toISOString(), replyId);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  mkdirSync(join(outDir, "evidence"), { recursive: true });
  const steps = [];
  let exitCode = 0;
  let fatal;
  let browser;
  let server;
  let home;
  let base;
  const startedMs = performance.now();
  let repoCommit = "";
  try { repoCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch { /* 取证可选 */ }

  const runStep = async (name, fn, allowKnownIssue = false) => {
    const started = performance.now();
    const record = { name, status: "pass", durationMs: 0, detail: "" };
    lastSelector = "";
    try {
      record.detail = (await fn()) ?? "";
      console.log(`✓ ${name}（${Math.round(performance.now() - started)}ms）${record.detail}`);
    } catch (error) {
      record.durationMs = Math.round(performance.now() - started);
      if (allowKnownIssue && error?.knownIssue === true) {
        record.status = "known-issue";
        record.failure = error?.message ?? String(error);
        record.selector = error?.selector ?? lastSelector;
        steps.push(record);
        console.log(`– ${name}（${record.durationMs}ms）已知缺陷：${record.failure}`);
        return;
      }
      record.status = "fail";
      record.failure = error?.message ?? String(error);
      record.selector = error?.selector ?? lastSelector;
      record.causeName = error?.causeName ?? error?.name;
      steps.push(record);
      console.log(`✗ ${name}（${record.durationMs}ms）：${record.failure}${record.selector ? `（selector=${record.selector}）` : ""}`);
      throw new StepFailure(name, error, record.selector);
    }
    record.durationMs = Math.round(performance.now() - started);
    steps.push(record);
  };

  try {
    await runStep("boot", async () => {
      const tmpRoot = homeTmpDir("e2e");
      mkdirSync(tmpRoot, { recursive: true });
      home = await mkdtemp(join(tmpRoot, "lifeos-guest-ui-"));
      await installHome(REPO_ROOT, home);
      ({ server, base } = await startOn(home));
      const ext = await api(base, `/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
      if (ext.status !== 200 && ext.status !== 201) throw new Error(`打开 external 失败：HTTP ${ext.status} ${short(ext.body)}`);
      return `home=${home} base=${base}`;
    });

    const playwright = await loadPlaywright();
    browser = await playwright.chromium.launch({
      headless: true,
      executablePath: playwright.chromium.executablePath(),
      args: ["--no-proxy-server", "--font-render-hinting=none", "--disable-lcd-text"],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const pageLogs = [];
    const pageErrors = [];
    page.on("console", (message) => { if (message.type() === "error" || message.type() === "warning") pageLogs.push(`${message.type()}: ${message.text()}`); });
    page.on("pageerror", (error) => { pageErrors.push(`pageerror: ${error?.message ?? error}`); pageLogs.push(`pageerror: ${error?.message ?? error}`); });
    page.on("requestfailed", (request) => pageLogs.push(`requestfailed: ${request.url()} ${request.failure()?.errorText ?? ""}`));
    page.setDefaultTimeout(BREAK === undefined ? 20_000 : 4_000);
    page.setDefaultNavigationTimeout(20_000);
    const shot = (name) => join(outDir, "evidence", name);
    let invite;
    let sessionId;
    let ctxSendAt;

    await runStep("P1-1 invite + register + empty", async () => {
      const created = await api(base, "/api/guest/invites", {
        method: "POST",
        body: JSON.stringify({ allowed: [SCOPE], autoReply: false, note: "P1 UI flow" }),
      });
      if (created.status !== 200 && created.status !== 201) throw new Error(`建 invite 失败：HTTP ${created.status} ${short(created.body)}`);
      invite = created.body.invite ?? created.body;
      await page.goto(`${base}/g/${invite.code}`);
      await page.locator(sel("username")).waitFor({ state: "visible" });
      await page.locator(sel("username")).fill("ui访客");
      await page.locator(sel("email")).fill("ui@example.com");
      await page.locator(sel("submit")).click();
      await page.locator(sel("home")).waitFor({ state: "visible" });
      await waitFor("空态文案出现", async () => (await page.locator(sel("sessions")).innerText()).includes("还没有对话"), 8_000, 100);
      const sessionsText = await page.locator(sel("sessions")).innerText();
      if (!sessionsText.includes("还没有对话")) throw new Error(`空态文案不符：${short(sessionsText)}`);
      const cookies = await context.cookies();
      return `code=${invite.code}（访客注册成功、列表空态；cookie=${short(cookies.map((cookie) => `${cookie.name}@${cookie.domain}${cookie.path} secure=${cookie.secure} httpOnly=${cookie.httpOnly} sameSite=${cookie.sameSite}`))}）`;
    });

    await runStep("P1-2 new session + send → pending", async () => {
      await page.locator(sel("newSession")).click();
      await page.locator(sel("chat")).waitFor({ state: "visible" });
      const found = await waitFor("主人侧看到新会话", async () => {
        const listed = await api(base, `/api/guest/sessions?invite=${encodeURIComponent(invite.id)}`);
        const items = listed.body?.items ?? [];
        return items.length > 0 ? items[0] : undefined;
      }, 10_000);
      sessionId = found.sessionId;
      const state = await getSession(AGENT, sessionId);
      if (state === undefined) throw new Error(`getSession 返回 undefined（session=${sessionId}）`);
      stubPrompt(state, REPLY_TEXT);
      await page.locator(sel("composer")).fill(GUEST_TEXT);
      await page.locator(sel("send")).click();
      ctxSendAt = Date.now();
      await page.locator(sel("pending")).waitFor({ state: "visible" });
      const pendingText = await page.locator(sel("pending")).innerText();
      if (!pendingText.includes("等待主人处理")) throw new Error(`pending 文案不符：${short(pendingText)}`);
      await waitFor("访客消息出现", async () => (await page.locator(`${sel("message")}[data-role="user"]`).count()) >= 1, 8_000, 100);
      const userMessages = await page.locator(`${sel("message")}[data-role="user"]`).allInnerTexts();
      if (!userMessages.some((text) => text.includes(GUEST_TEXT))) throw new Error(`访客消息未出现：${short(userMessages)}`);
      return `session=${sessionId}；202 后显示「等待主人处理」`;
    });

    await runStep("P1-3 approve → 回复可见（3s 轮询）", async () => {
      const pending = await waitPendingReply(home, sessionId);
      // 访客页 pending 期间每 3s 轮询一次；把批准对齐到下一個轮询 tick 前，降低 P3 墙钟抖动。
      const waitMs = Math.max(0, 2_900 - (Date.now() - (ctxSendAt ?? Date.now())));
      if (waitMs > 0) await sleep(waitMs);
      approveReply(home, pending.id);
      // 访客页 pending 期间每 3s 轮询一次；批准后聊天页应自动出现回复、提示消失。
      const assistant = page.locator(`${sel("message")}[data-role="assistant"]`);
      await waitFor("approved 回复出现（轮询）", async () => (await assistant.count()) >= 1, 10_000, 200);
      const texts = await assistant.allInnerTexts();
      if (!texts.some((text) => text.includes(REPLY_TEXT))) throw new Error(`approved 回复未出现：${short(texts)}`);
      await waitFor("pending 提示消失", async () => (await page.locator(sel("pending")).count()) === 0, 6_000, 200);
      await page.screenshot({ path: shot("p1-guest.png"), fullPage: true });
      return "批准后轮询到回复、pending 提示消失；截图 evidence/p1-guest.png";
    });

    await runStep("P1-3b 刷新访客首页（不得有 pageerror）", async () => {
      pageErrors.length = 0;
      await page.goto(`${base}/g/${invite.code}`);
      await page.locator(sel("home")).waitFor({ state: "visible" });
      await page.waitForFunction(() => document.body.innerText.includes("还没有对话") === false && document.querySelector('[data-testid="guest-sessions"]') !== null, undefined, { timeout: 8_000 }).catch(() => {});
      const bodyText = await page.locator("body").innerText();
      if (bodyText.includes("面板加载失败")) throw new Error(`刷新后显示「面板加载失败」：${short(bodyText)}`);
      if (pageErrors.length > 0) throw new Error(`刷新后出现 pageerror：${short(pageErrors)}`);
      await page.screenshot({ path: shot("p1-refresh.png"), fullPage: true });
      return "会话已存在时刷新 /g/:code → guest-home 正常、无 pageerror；截图 evidence/p1-refresh.png";
    });

    await runStep("P1-4 主人访客组 → 用户 → 会话 → 打开", async () => {
      // 主人与访客是两台“设备”：用独立 context（不带 guest cookie），否则 /api/guest/sessions
      // 会落到访客视角（有 cookie 就是“只看自己”），主人组字段（row.guest）不存在。
      const ownerContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
      const ownerPage = await ownerContext.newPage();
      ownerPage.setDefaultTimeout(20_000);
      await ownerPage.goto(`${base}/`);
      await ownerPage.locator('[data-testid="guest-owner-group"]').waitFor({ state: "visible" });
      const header = ownerPage.locator('[data-testid="guest-owner-header"]');
      try {
        await header.waitFor({ state: "visible", timeout: 10_000 });
      } catch (error) {
        const groupText = await ownerPage.locator('[data-testid="guest-owner-group"]').innerText().catch(() => "（读不到）");
        await ownerPage.screenshot({ path: shot("p1-owner-debug.png"), fullPage: true }).catch(() => {});
        throw new Error(`访客组 header 不可见：groupText=${short(groupText)}`);
      }
      const headerText = await header.innerText();
      const count = Number((headerText.match(/\d+/) ?? ["0"])[0]);
      if (!headerText.includes("访客")) throw new Error(`左栏没有「访客」组：${short(headerText)}`);
      if (count < 1) throw new Error(`「访客」组计数为 0：${short(headerText)}`);
      const user = ownerPage.locator('[data-testid="guest-owner-user"]').first();
      await user.waitFor({ state: "visible" });
      await user.click();
      const session = ownerPage.locator('[data-testid="guest-owner-session"]').first();
      await session.waitFor({ state: "visible" });
      await ownerPage.screenshot({ path: shot("p1-owner-group.png"), fullPage: true });
      await session.click();
      const messageTexts = ownerPage.locator('[data-testid="message-text"]');
      await messageTexts.first().waitFor({ state: "visible" });
      await waitFor("主人侧看到两条消息", async () => (await messageTexts.count()) >= 2, 10_000);
      const texts = await messageTexts.allInnerTexts();
      if (!texts.some((text) => text.includes(GUEST_TEXT))) throw new Error(`主人侧看不到访客消息：${short(texts)}`);
      if (!texts.some((text) => text.includes(REPLY_TEXT))) throw new Error(`主人侧看不到完整回复：${short(texts)}`);
      await ownerPage.screenshot({ path: shot("p1-owner.png"), fullPage: true });
      return `访客(${count}) → 用户 → 会话 → 打开，看到完整对话；截图 evidence/p1-owner-group.png + p1-owner.png`;
    });

    await runStep("P1-5 screenshots", async () => {
      for (const name of ["p1-guest.png", "p1-refresh.png", "p1-owner-group.png", "p1-owner.png"]) {
        const file = shot(name);
        if (!existsSync(file) || statSync(file).size < 10_000) throw new Error(`截图缺失或过小：${file}`);
      }
      return "evidence/p1-guest.png + p1-refresh.png + p1-owner-group.png + p1-owner.png";
    });
  } catch (error) {
    exitCode = error instanceof StepFailure ? 1 : 2;
    fatal = error instanceof StepFailure
      ? `[${error.step}] ${error.message}${error.selector ? `（selector=${error.selector}）` : ""}`
      : `${error?.stack ?? error}`;
  } finally {
    try { await browser?.close(); } catch { /* 已关 */ }
    if (server !== undefined) await new Promise((resolveClose) => server.close(resolveClose));
    closeGuestDb();
    let homeState = "已删除";
    if (home !== undefined) {
      if (exitCode !== 0 || keep) homeState = `保留（${exitCode !== 0 ? "失败取证" : "--keep"}）：${home}`;
      else rmSync(home, { recursive: true, force: true });
    }
    const summary = {
      total: steps.length,
      pass: steps.filter((step) => step.status === "pass").length,
      fail: steps.filter((step) => step.status === "fail").length,
      known: steps.filter((step) => step.status === "known-issue").length,
    };
    const report = {
      ok: exitCode === 0 && summary.fail === 0,
      exitCode,
      mode: "playwright-real-ui",
      repoCommit,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startedMs),
      break: BREAK === undefined ? undefined : { key: BREAK, broke: true },
      assumption: "主人侧「访客组」UI 由 M2d 提供；P1-4 走左栏「访客 (n)」→ 用户 → 会话 → 打开（不再用普通会话列表代替）。",
      knownIssues: steps.filter((step) => step.status === "known-issue").map((step) => ({ step: step.name, failure: step.failure })),
      screenshots: steps.some((step) => step.name === "P1-5 screenshots" && step.status === "pass")
        ? [join("evidence", "p1-guest.png"), join("evidence", "p1-refresh.png"), join("evidence", "p1-owner-group.png"), join("evidence", "p1-owner.png")]
        : [],
      summary,
      steps,
      fatal,
      cleanup: { home: homeState, server: server === undefined ? "未启动" : "已关闭" },
    };
    writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    const lines = [];
    lines.push(`# 访客 UI Playwright flow（${report.ok ? "通过" : "失败"}）`);
    lines.push("");
    lines.push(`- 墙钟：${report.durationMs}ms`);
    lines.push(`- 退出码：${exitCode}`);
    lines.push(`- 结果：${summary.pass} pass / ${summary.fail} fail / ${summary.known} known-issue`);
    lines.push(`- 实例：${base ?? "（未启动）"}（真实 HTTP + frontend/dist + M2b stub）`);
    if (BREAK !== undefined) lines.push(`- 故障注入：--break ${BREAK}`);
    lines.push("");
    lines.push("## 步骤");
    lines.push("");
    lines.push("| # | 步骤 | 结果 | 耗时 | 说明 |");
    lines.push("|---|---|---|---|---|");
    for (const step of steps) {
      lines.push(`| ${step.name} | ${step.status} | ${step.durationMs}ms | ${(step.detail || step.failure || "").replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
    }
    if (report.knownIssues.length > 0) {
      lines.push("");
      lines.push("## 已知缺陷（不修产品，只报）");
      for (const issue of report.knownIssues) lines.push(`- ${issue.step}：${issue.failure}`);
    }
    if (report.screenshots.length > 0) {
      lines.push("");
      lines.push("## 截图");
      for (const file of report.screenshots) lines.push(`- \`evidence/${file.split("/").at(-1)}\``);
    }
    lines.push("");
    lines.push("## 已知假设");
    lines.push("");
    lines.push(`- ${report.assumption}`);
    if (fatal) {
      lines.push("");
      lines.push("## 错误");
      lines.push("");
      lines.push("```text");
      lines.push(fatal);
      lines.push("```");
    }
    writeFileSync(join(outDir, "report.md"), `${lines.join("\n")}\n`);
    console.log(`\n报告：${join(outDir, "report.md")}（${summary.pass}/${summary.total} pass，exit=${exitCode}）`);
  }
  process.exit(exitCode);
}

await main();
