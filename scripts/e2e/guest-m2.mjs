#!/usr/bin/env node
/**
 * guest-m2.mjs — 场景一 M2e（访客会话 / 聊天 / 可见性）的零模型 E2E harness。
 *
 * 与 M1 的 guest-m1.mjs 不同：M2 的 Agent 回合必须可控，所以在**同一进程**里起服务
 * （复用 M2b 的测试夹具 `test/server-harness.mjs` 与 `getSession` 打桩方式），不调真实模型：
 *   - 服务是真 HTTP（createAdaptorServer + listen），跑的是合流后的 src/ 与 frontend build；
 *   - `session.prompt` 换成"写 user 消息 + 写 assistant 文本"（stubPrompt），失败路径换成一个 throw；
 *   - 不启动前端浏览器（本仓无 Playwright/浏览器依赖，UI 未覆盖，报告里写明）。
 *
 * 用法：
 *   node --experimental-strip-types scripts/e2e/guest-m2.mjs [--keep] [--out <dir>]
 *
 * 契约：15-scenario1-contract.md §3/§4/§7/§8。
 * 检查 5 组：
 *   M2-1 建会话/列表/隔离（A 1 条、B 0 条、B 直读 404、匿名 401）
 *   M2-2 autoReply=true：202 approved；读侧 user + approved（stub 固定回复）；主人看到完整会话
 *   M2-3 autoReply=false：202 pending；pending 不下发；主人能看到原文
 *   M2-4 failed：失败行可见（state=failed、通用文案、原始错误不外泄）
 *   M2-5 主人列表/过滤（?user/?invite/?agent）+ 普通 session 可打开
 *
 * 退出码：0 全部通过；1 至少一条断言失败；2 环境/启动/参数错误。
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { performance } from "node:perf_hooks";

import { installHome } from "../../src/home.ts";
import { startOn } from "../../test/server-harness.mjs";
import { getSession } from "../../src/agent-host.ts";
import { closeGuestDb } from "../../src/guest/db.ts";
import { homeTmpDir } from "../../home-tmp-core.mjs";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const outIndex = argv.indexOf("--out");
const outDir = resolve(outIndex === -1 ? join("tmp", `e2e-guest-m2-${stamp()}`) : argv[outIndex + 1]);
const keep = argv.includes("--keep");
const help = argv.includes("--help") || argv.includes("-h");

function stamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

if (help) {
  console.log(`场景一 M2e（访客会话/聊天）E2E（零模型，stub agent）

用法：node --experimental-strip-types scripts/e2e/guest-m2.mjs [--keep] [--out <dir>]

  --keep        成功后也保留临时 HOME（失败总是保留）
  --out <dir>   报告/证据目录（默认 tmp/e2e-guest-m2-<时间戳>）

检查：M2-1 建会话/隔离；M2-2 approved；M2-3 pending；M2-4 failed；M2-5 主人列表/过滤。
UI：不覆盖（本仓无 Playwright/浏览器依赖）；M2c 的 mock 测试覆盖 UI 行为。
退出码：0 全绿；1 断言失败；2 环境/启动/参数错误。`);
  process.exit(0);
}

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };
const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const TIMEOUT_MS = 10_000;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const isoNow = () => new Date().toISOString();
const short = (value, max = 500) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? "（空）" : text.length > max ? `${text.slice(0, max)}…` : text;
};
const SECRET_FIELD = /^(token|oneTimeCode|one_time_code|cookie|set-cookie|authorization|secret)$/i;

function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) out[key] = SECRET_FIELD.test(key) ? "***" : sanitize(entry);
  return out;
}

class CheckFailure extends Error {
  constructor(message, expected = "", actual = "") {
    super(message);
    this.expected = expected;
    this.actual = actual;
  }
}

class SkipCheck extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

class Evidence {
  constructor(dir) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, "requests.jsonl");
  }
  append(payload) {
    appendFileSync(this.file, `${JSON.stringify({ ts: isoNow(), ...payload })}\n`);
  }
}

function assertStatus(response, statuses, label) {
  const list = Array.isArray(statuses) ? statuses : [statuses];
  if (!list.includes(response.status)) {
    throw new CheckFailure(`${label} 状态码不符`, `HTTP ${list.join("/")}`, `HTTP ${response.status} ${short(response.body, 300)}`);
  }
}

function errorCodeOf(body) {
  return body?.error?.code ?? body?.code;
}

function assertError(response, status, code, label) {
  assertStatus(response, status, label);
  if (errorCodeOf(response.body) !== code) {
    throw new CheckFailure(`${label} 错误码不符`, `${status} ${code}`, `${response.status} ${errorCodeOf(response.body) ?? "（无 code）"} ${short(response.body, 300)}`);
  }
}

function assertTrue(condition, label, expected, actual) {
  if (!condition) throw new CheckFailure(label, expected, actual);
}

async function waitFor(label, fn, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await fn();
    if (last === true) return;
    if (Date.now() >= deadline) throw new CheckFailure(`${label} 超时（${timeoutMs}ms）`, label, short(last, 300));
    await sleep(20);
  }
}

// ---------------------------------------------------------------------------
// HTTP（in-process server）
// ---------------------------------------------------------------------------

function makeHttp(ctx) {
  return async function api({ method = "GET", path, body, cookie, note = "" }) {
    const started = performance.now();
    const headers = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (cookie !== undefined) headers.cookie = cookie;
    const response = await fetch(`${ctx.base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed;
    try { parsed = text === "" ? undefined : JSON.parse(text); } catch { parsed = text; }
    const durationMs = Math.round(performance.now() - started);
    const setCookie = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    ctx.evidence.append({
      method, path, status: response.status, durationMs, note,
      request: sanitize(body), response: sanitize(parsed ?? text),
    });
    return { status: response.status, body: parsed, setCookie };
  };
}

function cookieOf(response) {
  const first = response.setCookie[0] ?? "";
  return first.split(";")[0];
}

// ---------------------------------------------------------------------------
// 打桩（与 test/guest-messages.test.mjs 的 stubPrompt 同形，不调真实模型）
// ---------------------------------------------------------------------------

function stubPrompt(state, replyText) {
  const prompts = [];
  state.session.prompt = async (text) => {
    prompts.push(text);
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
  return prompts;
}

function stubFailure(state, secret) {
  state.session.prompt = async (text) => {
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    throw new Error(`provider exploded: ${secret}`);
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
}

// ---------------------------------------------------------------------------
// 启动 / 关停
// ---------------------------------------------------------------------------

async function boot(ctx) {
  const tmpRoot = homeTmpDir("e2e");
  mkdirSync(tmpRoot, { recursive: true });
  ctx.home = await mkdtemp(join(tmpRoot, "lifeos-guest-m2e-"));
  await installHome(REPO_ROOT, ctx.home);
  const started = await startOn(ctx.home);
  ctx.server = started.server;
  ctx.base = started.base;
  ctx.evidence.append({ kind: "boot", home: ctx.home, base: ctx.base });
}

async function close(ctx) {
  if (ctx.server !== undefined) {
    const current = ctx.server;
    ctx.server = undefined;
    await new Promise((resolveClose) => current.close(resolveClose));
  }
  closeGuestDb();
}

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

async function createInvite(ctx, autoReply, note) {
  const response = await ctx.api({
    method: "POST", path: "/api/guest/invites",
    body: { allowed: [SCOPE], autoReply, note },
    note: `创建邀请码（autoReply=${autoReply}）`,
  });
  assertStatus(response, [200, 201], "创建邀请码");
  return response.body.invite ?? response.body;
}

async function register(ctx, invite, username, email) {
  const response = await ctx.api({
    method: "POST", path: "/api/guest/register",
    body: { code: invite.code, username, email },
    note: `注册 ${username}`,
  });
  assertStatus(response, [200, 201], `注册 ${username}`);
  return { user: response.body.user, cookie: cookieOf(response) };
}

async function createSession(ctx, cookie, who) {
  const response = await ctx.api({
    method: "POST", path: "/api/guest/sessions", body: SCOPE, cookie,
    note: `${who} 建会话`,
  });
  assertStatus(response, [200, 201], `${who} 建会话`);
  const sessionId = response.body.sessionId;
  assertTrue(typeof sessionId === "string" && sessionId.length > 0, "建会话返回 sessionId", "非空", short(response.body));
  return sessionId;
}

async function sendMessage(ctx, cookie, sessionId, text, note) {
  return ctx.api({
    method: "POST", path: `/api/guest/sessions/${sessionId}/messages`,
    body: { text }, cookie, note: note ?? `发消息：${text}`,
  });
}

async function readMessages(ctx, cookie, sessionId, note) {
  return ctx.api({ path: `/api/guest/sessions/${sessionId}/messages`, cookie, note: note ?? "读消息" });
}

async function masterSession(ctx, sessionId) {
  return ctx.api({ path: `/api/agents/${AGENT}/sessions/${sessionId}`, note: "主人侧打开会话" });
}

// ---------------------------------------------------------------------------
// 检查
// ---------------------------------------------------------------------------

async function checkSessionsIsolation(ctx, rec) {
  const invite = await createInvite(ctx, true, "M2e-1");
  const a = await register(ctx, invite, "guesta", "a@example.com");
  const b = await register(ctx, invite, "guestb", "b@example.com");

  const sessionA = await createSession(ctx, a.cookie, "A");
  await waitFor("A 会话列表出现", async () => {
    const list = await ctx.api({ path: "/api/guest/sessions", cookie: a.cookie, note: "A 自己的会话列表" });
    return list.status === 200 && (list.body.items ?? []).length === 1;
  });

  const listA = await ctx.api({ path: "/api/guest/sessions", cookie: a.cookie, note: "A 会话列表（断言）" });
  assertTrue(listA.body.items[0]?.sessionId === sessionA, "A 列表 1 条且就是自己的会话", sessionA, listA.body.items[0]?.sessionId);

  const listB = await ctx.api({ path: "/api/guest/sessions", cookie: b.cookie, note: "B 会话列表" });
  assertStatus(listB, 200, "B 列表");
  assertTrue((listB.body.items ?? []).length === 0, "B 列表 0 条", "0", (listB.body.items ?? []).length);

  const readB = await ctx.api({ path: `/api/guest/sessions/${sessionA}`, cookie: b.cookie, note: "B 直读 A 会话" });
  assertError(readB, 404, "session_not_found", "B 直读 A 会话");

  const messagesB = await readMessages(ctx, b.cookie, sessionA, "B 直读 A 消息");
  assertError(messagesB, 404, "session_not_found", "B 直读 A 消息");

  const anonymous = await sendMessage(ctx, undefined, sessionA, "匿名插话", "匿名发消息");
  assertStatus(anonymous, 401, "匿名发消息");

  ctx.fixture = { inviteA: invite, a, b, sessionA };
  rec.expected = "A 列表 1；B 列表 0；B 直读/直发 404 session_not_found；匿名 401";
  rec.actual = `A=1（${sessionA}）；B=0；B 读/发 404；匿名 401`;
}

async function checkApproved(ctx, rec) {
  const { a, sessionA } = ctx.fixture;
  const state = await getSession(AGENT, sessionA);
  assertTrue(state !== undefined, "拿到会话 state（stub 前置）", "state 存在", "undefined");
  const prompts = stubPrompt(state, "主人批准过的回答");

  const sent = await sendMessage(ctx, a.cookie, sessionA, "你好，我是访客");
  assertStatus(sent, 202, "发消息");
  assertTrue(sent.body.state === "approved", "autoReply=true → 202 state=approved", "approved", sent.body.state);
  assertTrue(typeof sent.body.messageId === "string" && sent.body.messageId.length > 0, "202 带 messageId", "非空", short(sent.body));

  await waitFor("stub 进入 prompt", async () => prompts.length === 1);
  await waitFor("读侧出现 approved 回复", async () => {
    const list = await readMessages(ctx, a.cookie, sessionA);
    return list.status === 200 && (list.body.items ?? []).some((item) => item.role === "assistant");
  });

  const list = await readMessages(ctx, a.cookie, sessionA, "读 messages（断言）");
  assertStatus(list, 200, "读 messages");
  const items = list.body.items ?? [];
  assertTrue(items.map((item) => item.role).join(",") === "user,assistant", "读侧 user + assistant", "user,assistant", items.map((item) => item.role).join(","));
  assertTrue(items[0].text === "你好，我是访客", "user 正文正确", "你好，我是访客", items[0].text);
  assertTrue(items[0].id === sent.body.messageId, "202 messageId 即读侧 user 行 id", sent.body.messageId, items[0].id);
  assertTrue(items[1].text === "主人批准过的回答", "approved 回复正文逐字相等", "主人批准过的回答", items[1].text);
  assertTrue(items.every((item) => typeof item.at === "string" && item.at.includes("T")), "at 是 ISO 时间", "ISO", short(items.map((item) => item.at)));
  assertTrue(!("state" in items[0]), "user 行不带 state", "无 state", short(items[0]));
  assertTrue(items[1].state === undefined || items[1].state === "approved", "assistant 行 state=approved（或省略）", "approved/省略", items[1].state);

  const master = await masterSession(ctx, sessionA);
  assertStatus(master, 200, "主人打开会话");
  const masterMessages = master.body.messages ?? [];
  assertTrue(masterMessages.some((m) => m.role === "assistant" && m.text === "主人批准过的回答"), "主人看到 assistant 原文", "原文存在", short(masterMessages, 400));
  const visitorTurn = masterMessages.find((m) => m.role === "user" && m.text === "你好，我是访客");
  assertTrue(visitorTurn?.speaker?.kind === "guest" && visitorTurn?.speaker?.userId === a.user.id, "主人侧能看出是访客说的（speaker.kind=guest + userId）", "guest + A userId", short(visitorTurn?.speaker));

  rec.expected = "202 approved + messageId；读侧 user+assistant 逐字；at ISO；主人看到原文与 guest 归属";
  rec.actual = `approved；messages=${items.length}；messageId=${sent.body.messageId}；master 原文与 speaker guest`;
}

async function checkPending(ctx, rec) {
  const invite = await createInvite(ctx, false, "M2e-3");
  const c = await register(ctx, invite, "guestc", "c@example.com");
  const sessionC = await createSession(ctx, c.cookie, "C");
  const state = await getSession(AGENT, sessionC);
  assertTrue(state !== undefined, "拿到 C 会话 state", "state 存在", "undefined");
  const prompts = stubPrompt(state, "还没被批准的回答");

  const sent = await sendMessage(ctx, c.cookie, sessionC, "问题一");
  assertStatus(sent, 202, "C 发消息");
  assertTrue(sent.body.state === "pending", "autoReply=false → 202 state=pending", "pending", sent.body.state);

  await waitFor("stub 进入 prompt", async () => prompts.length === 1);
  await waitFor("主人侧看到原文（证明回合已完成）", async () => {
    const master = await masterSession(ctx, sessionC);
    return master.status === 200 && (master.body.messages ?? []).some((m) => m.role === "assistant" && m.text === "还没被批准的回答");
  });

  const list = await readMessages(ctx, c.cookie, sessionC, "读 messages（pending 断言）");
  assertStatus(list, 200, "读 messages");
  const items = list.body.items ?? [];
  assertTrue(items.length === 1 && items[0].role === "user" && items[0].text === "问题一", "pending 不下发：只看到自己那条", "user 1 条", short(items, 300));

  const master = await masterSession(ctx, sessionC);
  assertTrue((master.body.messages ?? []).some((m) => m.role === "assistant" && m.text === "还没被批准的回答"), "主人能看到 pending 原文", "原文存在", short(master.body.messages, 400));

  ctx.fixture.pending = { invite, c, sessionC };
  rec.expected = "202 pending；读侧只有 user；主人看得到 assistant 原文";
  rec.actual = "state=pending；访客 messages=1（user）；master 原文可见";
}

async function checkFailed(ctx, rec) {
  const invite = await createInvite(ctx, true, "M2e-4");
  const d = await register(ctx, invite, "guestd", "d@example.com");
  const sessionD = await createSession(ctx, d.cookie, "D");
  const state = await getSession(AGENT, sessionD);
  assertTrue(state !== undefined, "拿到 D 会话 state", "state 存在", "undefined");
  const secret = "secret-token-xyz";
  stubFailure(state, secret);

  const sent = await sendMessage(ctx, d.cookie, sessionD, "这一轮会失败");
  assertStatus(sent, 202, "D 发消息");

  await waitFor("读侧出现 failed 行", async () => {
    const list = await readMessages(ctx, d.cookie, sessionD);
    return list.status === 200 && (list.body.items ?? []).length === 2;
  });
  const list = await readMessages(ctx, d.cookie, sessionD, "读 messages（failed 断言）");
  const items = list.body.items ?? [];
  assertTrue(items.map((item) => item.role).join(",") === "user,assistant", "读侧 user + 失败提示", "user,assistant", items.map((item) => item.role).join(","));
  assertTrue(items[1].text === "处理失败，请稍后再试", "失败文案是通用文案", "处理失败，请稍后再试", items[1].text);
  assertTrue(items[1].state === "failed", "失败行带 state=failed", "failed", items[1].state);
  assertTrue(!JSON.stringify(list.body).includes(secret), "原始错误不外泄", "不含 secret", "含 secret");
  assertTrue(!("state" in items[0]), "user 行不带 state", "无 state", short(items[0]));

  ctx.fixture.failed = { invite, d, sessionD };
  rec.expected = "202；读侧 user + failed 行（通用文案、state=failed）；不含原始错误";
  rec.actual = "failed 行可见；文案正确；secret 未出现";
}

async function checkOwnerList(ctx, rec) {
  if (ctx.fixture.pending === undefined || ctx.fixture.failed === undefined) {
    throw new CheckFailure("前置检查未完成，无法断言主人列表", "M2-3/M2-4 已建会话", "fixture 缺失");
  }
  const { a, b, inviteA, sessionA } = ctx.fixture;
  const { c, sessionC } = ctx.fixture.pending;
  const { sessionD } = ctx.fixture.failed;

  const all = await ctx.api({ path: "/api/guest/sessions", note: "主人列表（无 cookie）" });
  assertStatus(all, 200, "主人列表");
  const items = all.body.items ?? [];
  assertTrue(items.length >= 3, "主人列表包含全部访客会话（≥3）", "≥3", items.length);
  const rowA = items.find((row) => row.sessionId === sessionA);
  assertTrue(rowA !== undefined, "主人列表里有 A 的会话", sessionA, short(items.map((row) => row.sessionId)));
  assertTrue(typeof rowA.guest === "object" && rowA.guest?.userId === a.user.id, "主人行带 guest 关联（userId）", `userId=${a.user.id}`, short(rowA.guest));

  const byUser = await ctx.api({ path: `/api/guest/sessions?user=${encodeURIComponent(a.user.id)}`, note: "主人列表 ?user=A" });
  assertStatus(byUser, 200, "主人列表 ?user");
  assertTrue((byUser.body.items ?? []).length === 1 && byUser.body.items[0].sessionId === sessionA, "?user=A 只剩 A 的会话", `1 条 ${sessionA}`, short(byUser.body.items, 300));

  const byInvite = await ctx.api({ path: `/api/guest/sessions?invite=${encodeURIComponent(inviteA.id)}`, note: "主人列表 ?invite=A 码" });
  assertStatus(byInvite, 200, "主人列表 ?invite");
  assertTrue((byInvite.body.items ?? []).every((row) => row.sessionId === sessionA), "?invite=邀请码 过滤到该码的会话", "只有 A 的", short(byInvite.body.items.map((row) => row.sessionId)));

  const byAgent = await ctx.api({ path: `/api/guest/sessions?agent=${encodeURIComponent(AGENT)}`, note: "主人列表 ?agent" });
  assertStatus(byAgent, 200, "主人列表 ?agent");
  assertTrue((byAgent.body.items ?? []).length >= 3, "?agent=lifeosagent 包含 ≥3 条", "≥3", (byAgent.body.items ?? []).length);

  const masterC = await masterSession(ctx, sessionC);
  assertStatus(masterC, 200, "主人打开 C 会话");
  const masterD = await masterSession(ctx, sessionD);
  assertStatus(masterD, 200, "主人打开 D 会话");

  assertTrue(b.user.id !== a.user.id, "两个访客是不同用户", "不同", short([a.user.id, b.user.id]));
  rec.expected = "主人列表全部（≥3，带 guest）；?user/?invite/?agent 过滤正确；主人能打开普通 session";
  rec.actual = `all=${items.length}；?user=1；?invite=1；?agent=≥3；master 打开 C/D 200`;
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

const UI_NOTE = "UI smoke 未覆盖：本仓无 Playwright/浏览器依赖（package.json 无 playwright），无法真浏览器跑 /g/:code；M2c 的 mock 测试（frontend/test/guest-m2.mjs，按任务书 15/15）已覆盖 UI 行为，真 UI 未覆盖。";

function renderReport(report) {
  const lines = [];
  lines.push("# 场景一 M2e E2E（in-process 真 HTTP + stub agent）");
  lines.push("");
  lines.push(`- 结论：${report.ok ? "通过" : "失败"}（${report.summary.pass} pass / ${report.summary.fail} fail / ${report.summary.skip} skip）`);
  lines.push(`- 墙钟：${report.durationMs}ms（测试段）`);
  lines.push(`- 退出码：${report.exitCode}`);
  lines.push(`- 实例：${report.base ?? "（未启动）"}（进程内 createAdaptorServer；不调真实模型）`);
  lines.push(`- 临时 HOME：${report.homeDir ?? "（无）"}`);
  lines.push("");
  lines.push("## 检查（契约 §3/§4/§7）");
  lines.push("");
  lines.push("| # | 检查 | 结果 | 耗时 | 期望 | 实际 |");
  lines.push("|---|---|---|---|---|---|");
  for (const check of report.checks) {
    lines.push(`| ${check.id} | ${check.name} | ${check.status} | ${check.durationMs}ms | ${escapeCell(check.expected)} | ${escapeCell(check.actual)} |`);
  }
  for (const check of report.checks.filter((candidate) => candidate.details?.length > 0)) {
    lines.push("");
    lines.push(`### ${check.id} 关键事实`);
    for (const detail of check.details) lines.push(`- ${detail}`);
  }
  if (report.checks.some((check) => check.status === "fail")) {
    lines.push("");
    lines.push("## 失败详情");
    for (const check of report.checks.filter((candidate) => candidate.status === "fail")) {
      lines.push("");
      lines.push(`### ${check.id} ${check.name}`);
      lines.push(`- 原因：${check.failure ?? "（未记录）"}`);
      lines.push(`- 期望：${check.expected || "（未记录）"}`);
      lines.push(`- 实际：${check.actual || "（未记录）"}`);
    }
  }
  lines.push("");
  lines.push("## UI");
  lines.push("");
  lines.push(`- ${UI_NOTE}`);
  lines.push("");
  lines.push("## 收尾");
  lines.push("");
  lines.push(`- 服务：${report.cleanup.server}`);
  lines.push(`- 临时 HOME：${report.cleanup.home}`);
  lines.push("");
  lines.push("## 证据");
  lines.push("");
  lines.push("- `evidence/requests.jsonl`：每个 HTTP 请求/响应（cookie/secret 已脱敏）");
  lines.push("- `report.json`：机器可读结论");
  if (report.warnings.length > 0) {
    lines.push("");
    lines.push("## 警告");
    for (const warning of report.warnings) lines.push(`- ${warning}`);
  }
  if (report.fatal) {
    lines.push("");
    lines.push("## 环境/启动错误");
    lines.push("");
    lines.push("```text");
    lines.push(report.fatal);
    lines.push("```");
  }
  return lines.join("\n");
}

function escapeCell(text) {
  return String(text ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

async function runCheck(ctx, id, name, fn) {
  const started = performance.now();
  const record = { id, name, status: "pass", durationMs: 0, expected: "", actual: "", details: [] };
  try {
    await fn(ctx, record);
  } catch (error) {
    if (error instanceof SkipCheck) {
      record.status = "skip";
      record.actual = `skip：${error.reason}`;
    } else if (error instanceof CheckFailure) {
      record.status = "fail";
      record.failure = error.message;
      record.expected = error.expected || record.expected;
      record.actual = error.actual || record.actual;
    } else {
      record.status = "fail";
      record.failure = `${error?.name ?? "Error"}：${error?.message ?? error}`;
      record.stack = short(error?.stack ?? "", 1200);
    }
  }
  record.durationMs = Math.round(performance.now() - started);
  ctx.checks.push(record);
  console.log(`${record.status === "pass" ? "✓" : record.status === "skip" ? "–" : "✗"} ${id} ${name}（${record.durationMs}ms）${record.status === "fail" ? `：${record.failure}` : ""}`);
  return record;
}

const CHECKS = [
  ["M2-1", "建会话 / 列表 / 隔离", checkSessionsIsolation],
  ["M2-2", "autoReply=true → approved", checkApproved],
  ["M2-3", "autoReply=false → pending 不下发", checkPending],
  ["M2-4", "failed 行可见、原文不外泄", checkFailed],
  ["M2-5", "主人列表 / 过滤 / 普通 session", checkOwnerList],
];

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  mkdirSync(outDir, { recursive: true });
  const startedAt = isoNow();
  const startedMs = performance.now();
  const evidence = new Evidence(join(outDir, "evidence"));
  let repoCommit = "";
  try { repoCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(); } catch { /* 取证可选 */ }

  const ctx = {
    outDir,
    evidence,
    checks: [],
    warnings: [],
    home: undefined,
    server: undefined,
    base: undefined,
    fixture: {},
    cleanup: { server: "（未执行）", home: "（未执行）" },
  };
  ctx.api = makeHttp(ctx);
  let exitCode = 0;
  let fatal;

  try {
    console.log(`场景一 M2e E2E：out=${outDir}（in-process + stub，不调模型）`);
    await boot(ctx);
    const external = await ctx.api({
      method: "PUT", path: `/api/agents/${AGENT}/external`, body: { enabled: true },
      note: "打开 agent 对外开关",
    });
    if (external.status !== 200 && external.status !== 201) {
      throw new CheckFailure("打开 agent 对外开关失败", "PUT external → 200/201", `HTTP ${external.status} ${short(external.body, 300)}`);
    }
    for (const [id, name, fn] of CHECKS) await runCheck(ctx, id, name, fn);
    exitCode = ctx.checks.some((check) => check.status === "fail") ? 1 : 0;
  } catch (error) {
    exitCode = 2;
    fatal = error instanceof CheckFailure
      ? `[${error.message}]\n期望：${error.expected}\n实际：${error.actual}`
      : `${error?.stack ?? error}`;
    console.error(`环境/启动错误：${fatal}`);
  } finally {
    await close(ctx).catch(() => {});
    const failed = exitCode !== 0;
    let homeState = "已删除";
    if (failed || keep) homeState = `保留（${failed ? "失败取证" : "--keep"}）：${ctx.home ?? "（无）"}`;
    else if (ctx.home !== undefined) rmSync(ctx.home, { recursive: true, force: true });
    ctx.cleanup = { server: "已关闭（进程内 http server）", home: homeState };

    const summary = {
      total: ctx.checks.length,
      pass: ctx.checks.filter((check) => check.status === "pass").length,
      fail: ctx.checks.filter((check) => check.status === "fail").length,
      skip: ctx.checks.filter((check) => check.status === "skip").length,
    };
    const report = {
      ok: exitCode === 0 && summary.fail === 0,
      exitCode,
      mode: "in-process-stub",
      repoCommit,
      startedAt,
      finishedAt: isoNow(),
      durationMs: Math.round(performance.now() - startedMs),
      homeDir: ctx.home,
      base: ctx.base,
      summary,
      checks: ctx.checks,
      ui: UI_NOTE,
      warnings: ctx.warnings,
      cleanup: ctx.cleanup,
      fatal,
    };
    writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(outDir, "report.md"), `${renderReport(report)}\n`);
    console.log(`\n报告：${join(outDir, "report.md")}（${summary.pass}/${summary.total} pass，exit=${exitCode}）`);
  }
  process.exit(exitCode);
}

await main();
