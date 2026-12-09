#!/usr/bin/env node
/**
 * guest-m1.mjs — 场景一 M1（邀请码/访客身份）的零模型 E2E harness。
 *
 * 默认（mock 模式）：起一个 scripts/e2e/guest-m1-mock.mjs（内存 mock），跑 M1 的 5 组检查，
 *   落 report.json / report.md / evidence/。后端 M1（src/guest/）未交付时用它自测契约端点。
 * --real：对真实 Life OS 实例（--base 指已运行的，或 --start 让 harness 起一个临时 HOME/端口）
 *   跑同一批断言；后端 M1 交付后使用。
 *
 * 零模型、零运行时依赖（只用 Node 24 自带 http/fetch/crypto）。
 * 契约：15-scenario1-contract.md §1/§2/§7/§8；任务书：18-e2e-M1-taskbook.md。
 *
 * 检查（5 组，对应契约 §10 M1 验收句）：
 *   M1-1 建码 → 注册 → 自动登录（12 位码、备注/到期、列表；注册 200+cookie；/me；重复 409；错码 401）
 *   M1-2 换设备用一次性登录码（6 位码；错码/复用 401；新 token 可读 /me）
 *   M1-3 禁用即时失效（旧 token 401/403；恢复后 200）
 *   M1-4 轮换/撤销生效（旧码失败、新码成功；撤销后注册失败；maxUses 用尽 401）
 *   M1-5 scope 与限流（/scopes 只返回 allowed；越界 agent/project 被拒；注册/登录 429；登录码 5 次锁）
 *
 * 退出码：0 全部通过（skip 不计失败）；1 至少一条断言失败；2 环境/启动/参数错误。
 */

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const OPTION_SPEC = {
  real: "real",
  keep: "keep",
  out: "out",
  base: "base",
  start: "start",
  agent: "agent",
  project: "project",
  timeout: "timeout",
  "start-timeout": "startTimeout",
};

const USAGE = `场景一 M1（邀请码/访客身份）E2E，零模型

用法：
  node scripts/e2e/guest-m1.mjs [--out <dir>]
  node scripts/e2e/guest-m1.mjs --real --start "<cmd>" [--out <dir>]
  node scripts/e2e/guest-m1.mjs --real --base <url> [--agent <id>] [--project <pid>] [--out <dir>]

参数：
  --real               用真实 Life OS 实例（默认起内存 mock）
  --out <dir>          报告/证据目录（默认 tmp/e2e-guest-m1-<时间戳>，总是保留）
  --start <cmd>        --real：起一个主人实例（sh -c；注入 LIFEOS_HOME / PORT / E2E_PORT）
  --base <url>         --real：已运行的主人实例地址（与 --start 二选一）
  --agent <id>         --real：邀请码 allowed 用的 agent（默认取 GET /api/agents 第一个）
  --project <pid>      --real：邀请码 allowed 用的 project（默认取该 agent 的第一个项目）
  --keep               --real --start：成功后也保留临时 HOME（取证用；默认删除）
  --timeout <ms>       单条请求超时，默认 15000
  --start-timeout <ms> 等实例/mock 就绪超时，默认 20000
  --help               打印本帮助

检查（5 组，契约 §10 M1）：
  M1-1 建码 → 注册 → 自动登录        （12 位码/备注/到期/列表；注册 200+cookie；/me；重复 409；错码 401）
  M1-2 换设备用一次性登录码          （6 位数字；错码/复用 401；新 token 读 /me）
  M1-3 禁用即时失效                  （旧 token 401/403；恢复后 200）
  M1-4 轮换/撤销生效                 （旧码注册失败、新码成功；撤销后注册失败；maxUses 用尽 401）
  M1-5 scope 与限流                  （/scopes 只返回 allowed；越界 agent/project 被拒；429；登录码锁定）

退出码：0 全部通过（skip 不计失败）；1 至少一条断言失败；2 环境/启动/参数错误

示例：
  node scripts/e2e/guest-m1.mjs
  node scripts/e2e/guest-m1.mjs --real --base http://127.0.0.1:5173
  node scripts/e2e/guest-m1.mjs --real --start 'cd /path/to/lifeos && node --experimental-strip-types src/install.ts && node --experimental-strip-types src/main.ts --port=$PORT'
`;

function usageError(message) {
  const error = new Error(message);
  error.usage = true;
  return error;
}

function parseCli(argv) {
  const opts = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "-h" || token === "--help") {
      opts.help = true;
      continue;
    }
    if (!token.startsWith("--")) throw usageError(`未知参数：${token}`);
    const eq = token.indexOf("=");
    const rawName = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const key = OPTION_SPEC[rawName];
    if (key === undefined) throw usageError(`未知参数：--${rawName}`);
    if (key === "real" || key === "keep") {
      opts[key] = true;
      continue;
    }
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    const value = inline === undefined ? argv[++index] : inline;
    if (value === undefined) throw usageError(`--${rawName} 缺少值`);
    opts[key] = value;
  }
  return opts;
}

function positiveInt(value, fallback, name) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw usageError(`--${name} 必须是正数（收到 ${value}）`);
  return Math.round(number);
}

function stampForDir(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function buildConfig(opts, argv) {
  if (opts.help) return { help: true };
  const mockMode = opts.real !== true;
  if (mockMode) {
    for (const [key, flag] of [
      [opts.base, "--base"],
      [opts.start, "--start"],
      [opts.agent, "--agent"],
      [opts.project, "--project"],
    ]) {
      if (key !== undefined) throw usageError(`${flag} 只在 --real 下使用；mock 固定 agent-e2e/lifeos`);
    }
  } else {
    if (opts.start !== undefined && opts.base !== undefined) throw usageError("--start 与 --base 只能给一个");
    if (opts.start === undefined && opts.base === undefined) throw usageError("--real 需要 --base 或 --start");
  }
  const timeoutMs = positiveInt(opts.timeout, 15000, "timeout");
  const startTimeoutMs = positiveInt(opts.startTimeout, 20000, "start-timeout");
  const outDir = resolve(opts.out ?? join("tmp", `e2e-guest-m1-${stampForDir()}`));
  return {
    mode: mockMode ? "mock" : "real",
    mockMode,
    outDir,
    base: opts.base === undefined ? undefined : normalizeBase(opts.base),
    start: opts.start,
    agent: opts.agent,
    project: opts.project,
    timeoutMs,
    startTimeoutMs,
    keep: opts.keep === true,
    argv,
  };
}

function normalizeBase(url) {
  return String(url).replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------
// 小工具：JSON / 脱敏 / 错误
// ---------------------------------------------------------------------------

const isoNow = () => new Date().toISOString();
const short = (value, max = 600) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text === undefined) return "（空）";
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

class CheckFailure extends Error {
  constructor(message, expected = "", actual = "") {
    super(message);
    this.name = "CheckFailure";
    this.expected = expected;
    this.actual = actual;
  }
}

class SkipCheck extends Error {
  constructor(reason) {
    super(reason);
    this.name = "SkipCheck";
    this.reason = reason;
  }
}

const SECRET_FIELD = /^(token|oneTimeCode|one_time_code|password|secret|code_hash)$/i;

function sanitize(value) {
  if (Array.isArray(value)) return value.map(sanitize);
  if (value === null || typeof value !== "object") return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) out[key] = SECRET_FIELD.test(key) ? "***" : sanitize(entry);
  return out;
}

function safeHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "cookie" || lower === "authorization" || lower === "set-cookie") out[key] = "***";
    else out[key] = value;
  }
  return out;
}

function safeJson(text) {
  if (text === undefined || text === null || text.trim() === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function describeError(error) {
  if (error?.name === "TimeoutError") return "请求超时（AbortSignal.timeout）";
  return String(error?.message ?? error);
}

function listOf(json) {
  if (Array.isArray(json)) return json;
  for (const key of ["items", "invites", "scopes", "data", "list"]) {
    if (Array.isArray(json?.[key])) return json[key];
  }
  return undefined;
}

function errorCodeOf(json) {
  if (json?.error && typeof json.error === "object" && typeof json.error.code === "string") return json.error.code;
  if (typeof json?.code === "string") return json.code;
  if (typeof json?.error === "string") return json.error;
  return undefined;
}

function inviteOf(json) {
  return json?.invite ?? json ?? {};
}

function userOf(json) {
  return json?.user ?? json ?? {};
}

function scopesOf(json) {
  if (Array.isArray(json?.scopes)) return json.scopes;
  return listOf(json);
}

// 契约 §1：12 位大写字母+数字，去掉易混字符 I/L/O/U/0/1
const INVITE_CHARS = new Set("ABCDEFGHJKMNPQRSTVWXYZ23456789");
function isInviteCode(value) {
  if (typeof value !== "string" || value.length !== 12) return false;
  return [...value].every((char) => INVITE_CHARS.has(char));
}

// ---------------------------------------------------------------------------
// 证据
// ---------------------------------------------------------------------------

class Evidence {
  constructor(outDir) {
    this.dir = join(outDir, "evidence");
    mkdirSync(this.dir, { recursive: true });
  }

  append(kind, payload) {
    appendFileSync(join(this.dir, `${kind}.jsonl`), `${JSON.stringify({ ts: isoNow(), ...payload })}\n`);
  }
}

// ---------------------------------------------------------------------------
// HTTP（带 cookie 与 Set-Cookie 观察）
// ---------------------------------------------------------------------------

function makeHttp(ctx) {
  return async function request({ service = "owner", method = "GET", url, body, headers = {}, note = "", timeoutMs, cookieToken }) {
    const started = performance.now();
    const budget = Math.max(1, Math.min(timeoutMs ?? ctx.config.timeoutMs, 120000));
    const requestHeaders = { ...headers };
    if (body !== undefined) requestHeaders["content-type"] = "application/json";
    if (cookieToken !== undefined) requestHeaders.cookie = `lifeos_guest=${cookieToken}`;
    try {
      const response = await fetch(url, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(budget),
      });
      const text = await response.text();
      const json = safeJson(text);
      let setCookie = [];
      try {
        setCookie = response.headers.getSetCookie?.() ?? (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")] : []);
      } catch {
        setCookie = [];
      }
      const durationMs = Math.round(performance.now() - started);
      ctx.evidence.append("http", {
        service,
        method,
        url,
        status: response.status,
        durationMs,
        note,
        request: { headers: safeHeaders(requestHeaders), body: sanitize(body) },
        response: { body: sanitize(json ?? text), setCookie: setCookie.map(() => "***") },
      });
      return { status: response.status, ok: response.ok, json, text, durationMs, setCookie };
    } catch (error) {
      const durationMs = Math.round(performance.now() - started);
      ctx.evidence.append("http", {
        service,
        method,
        url,
        status: null,
        durationMs,
        note,
        error: describeError(error),
      });
      throw new CheckFailure(`${method} ${url} 失败`, "请求完成", describeError(error));
    }
  };
}

function tokenFromSetCookie(setCookie = []) {
  for (const entry of setCookie) {
    const match = String(entry).match(/^lifeos_guest=([^;]+);/);
    if (match) return { token: match[1], raw: entry };
  }
  return undefined;
}

function hasCookieAttributes(raw) {
  const lower = String(raw).toLowerCase();
  return { httpOnly: lower.includes("httponly"), sameSiteLax: lower.includes("samesite=lax") };
}

// ---------------------------------------------------------------------------
// 进程与端口
// ---------------------------------------------------------------------------

async function freeTcpPort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

function portIsOpen(port, timeoutMs = 400) {
  return new Promise((resolveOpen) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    const done = (open) => {
      socket.destroy();
      resolveOpen(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function waitPortClosed(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await portIsOpen(port))) return true;
    await sleep(100);
  }
  return !(await portIsOpen(port));
}

function startProcess({ label, command, env, logPath }) {
  const fd = openSync(logPath, "a");
  const child = spawn("/bin/sh", ["-c", command], { env, stdio: ["ignore", fd, fd], detached: true });
  let settled;
  const exited = new Promise((resolveExit) => {
    child.once("exit", (code, signal) => {
      settled = { code, signal };
      resolveExit(settled);
    });
    child.once("error", (error) => {
      settled = { code: null, signal: null, error: error.message };
      resolveExit(settled);
    });
  });
  return { label, child, pid: child.pid, exited, settle: () => settled };
}

async function stopProcess(service, evidence) {
  if (service.settle() !== undefined) return service.settle();
  const kill = (signal) => {
    try {
      process.kill(-service.child.pid, signal);
    } catch {
      try {
        service.child.kill(signal);
      } catch {
        // already gone
      }
    }
  };
  kill("SIGTERM");
  const graceful = await Promise.race([service.exited.then(() => true), sleep(3000).then(() => false)]);
  if (!graceful) {
    kill("SIGKILL");
    await Promise.race([service.exited, sleep(1500)]);
  }
  const result = service.settle() ?? { code: null, signal: graceful ? "SIGTERM" : "SIGKILL" };
  evidence?.append("service", { event: "stop", label: service.label, pid: service.pid, ...result });
  return result;
}

function tailLog(path, lines = 20) {
  try {
    const text = readFileSync(path, "utf8").trimEnd().split("\n");
    return text.slice(-lines).join("\n");
  } catch {
    return "（日志不可读）";
  }
}

async function waitForHealth(url, label, timeoutMs, service, logPath) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "未知";
  while (Date.now() < deadline) {
    if (service?.settle() !== undefined) {
      throw new CheckFailure(`${label} 启动后退出`, "服务保持运行", `${JSON.stringify(service.settle())}\n${tailLog(logPath)}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return await safeJson(await response.text()) ?? { ok: true };
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = describeError(error);
    }
    await sleep(200);
  }
  throw new CheckFailure(`${label} 就绪超时（${timeoutMs}ms）`, "health 返回 200", `${lastError}\n${tailLog(logPath)}`);
}

// ---------------------------------------------------------------------------
// 环境准备
// ---------------------------------------------------------------------------

function mockScriptPath() {
  return join(import.meta.dirname, "guest-m1-mock.mjs");
}

async function setupMock(ctx) {
  const port = await freeTcpPort();
  ctx.base = `http://127.0.0.1:${port}`;
  ctx.port = port;
  ctx.agentId = "agent-e2e";
  ctx.projectId = "lifeos";
  const logPath = join(ctx.outDir, "evidence", "service.log");
  const mock = startProcess({
    label: "owner-mock",
    command: `"${process.execPath}" "${mockScriptPath()}" --port ${port} --label guest-m1`,
    env: process.env,
    logPath,
  });
  ctx.services.push(mock);
  ctx.evidence.append("service", { event: "start", label: mock.label, pid: mock.pid, mode: "mock", base: ctx.base });
  const health = await waitForHealth(`${ctx.base}/__mock/health`, "mock", ctx.config.startTimeoutMs, mock, logPath);
  ctx.evidence.append("service", { event: "ready", label: mock.label, health });
}

function withEnv(base, extra) {
  return { ...process.env, ...base, ...extra };
}

async function setupReal(ctx) {
  let logPath;
  if (ctx.config.start !== undefined) {
    const port = await freeTcpPort();
    const home = join(ctx.outDir, "homes", "owner");
    mkdirSync(home, { recursive: true });
    ctx.base = `http://127.0.0.1:${port}`;
    ctx.port = port;
    logPath = join(ctx.outDir, "evidence", "service.log");
    const service = startProcess({
      label: "owner",
      command: ctx.config.start,
      env: withEnv(process.env, { LIFEOS_HOME: home, PORT: String(port), E2E_PORT: String(port), LIFEOS_E2E_PORT: String(port) }),
      logPath,
    });
    ctx.services.push(service);
    ctx.evidence.append("service", {
      event: "start",
      label: service.label,
      pid: service.pid,
      mode: "real",
      base: ctx.base,
      lifeosHome: home,
      command: ctx.config.start,
    });
    await waitForHealth(`${ctx.base}/api/agents`, "真实例", ctx.config.startTimeoutMs, service, logPath);
  } else {
    ctx.base = ctx.config.base;
    ctx.environment = "base";
  }

  const agents = await ctx.http({ url: `${ctx.base}/api/agents`, note: "发现 agent" });
  if (agents.status !== 200) {
    throw new CheckFailure("真实例 /api/agents 不可用", "GET /api/agents → 200", `HTTP ${agents.status} ${short(agents.text, 240)}`);
  }
  const items = listOf(agents.json) ?? [];
  if (items.length === 0) throw new CheckFailure("真实例没有 agent", "GET /api/agents items ≥ 1", short(agents.json));
  ctx.agentId = ctx.config.agent ?? items[0].id;
  if (!items.some((item) => item.id === ctx.agentId)) {
    throw new CheckFailure(`--agent ${ctx.agentId} 不存在`, "agent 在 GET /api/agents 里", short(items.map((item) => item.id)));
  }

  if (ctx.config.project !== undefined) {
    ctx.projectId = ctx.config.project;
  } else {
    const projects = await ctx.http({ url: `${ctx.base}/api/agents/${ctx.agentId}/projects`, note: "发现 project" });
    if (projects.status !== 200) {
      throw new CheckFailure("真实例项目列表不可用", "GET /api/agents/:id/projects → 200", `HTTP ${projects.status} ${short(projects.text, 240)}`);
    }
    const projectItems = listOf(projects.json) ?? [];
    if (projectItems.length === 0) throw new CheckFailure("--project 未给且 agent 没有项目", "至少一个 project 或传 --project", short(projects.json));
    ctx.projectId = projectItems[0].id;
  }

  const external = await ctx.http({
    method: "PUT",
    url: `${ctx.base}/api/agents/${ctx.agentId}/external`,
    body: { enabled: true },
    note: "确保 agent external.enabled=true",
  });
  if (external.status === 404) {
    ctx.warnings.push("PUT /api/agents/:id/external 404：后端未交付 external 开关，假设 agent 已开放（否则 T1 建码会因 scope 校验失败）");
  } else if (external.status !== 200 && external.status !== 201) {
    throw new CheckFailure("开启 agent 对外失败", "PUT external → 200/201", `HTTP ${external.status} ${short(external.text, 240)}`);
  }
}

async function preflight(ctx) {
  if (ctx.config.mockMode) {
    const health = await ctx.http({ url: `${ctx.base}/__mock/health`, note: "preflight" });
    if (health.status !== 200) throw new CheckFailure("mock 健康检查失败", "200", `HTTP ${health.status}`);
    ctx.evidence.append("preflight", { mode: "mock", health: health.json });
    return;
  }
  const admin = await ctx.http({ url: `${ctx.base}/api/guest/invites`, note: "preflight guest admin（M1 是否交付）" });
  if (admin.status === 404) {
    throw new CheckFailure("后端 M1 未交付：/api/guest/invites 404", "GET /api/guest/invites → 200", short(admin.text, 300));
  }
  if (admin.status !== 200) throw new CheckFailure("guest admin 不可用", "GET /api/guest/invites → 200", `HTTP ${admin.status} ${short(admin.text, 300)}`);
  ctx.evidence.append("preflight", { mode: "real", invites: sanitize(admin.json) });
}

// ---------------------------------------------------------------------------
// 断言
// ---------------------------------------------------------------------------

function assertStatus(response, allowed, label) {
  const statuses = Array.isArray(allowed) ? allowed : [allowed];
  if (!statuses.includes(response.status)) {
    throw new CheckFailure(
      `${label} 状态码不符`,
      `HTTP ${statuses.join("/")}`,
      `HTTP ${response.status} ${errorCodeOf(response.json) ?? ""} ${short(response.text, 300)}`,
    );
  }
}

function assertError(response, status, code, label) {
  assertStatus(response, status, label);
  const actualCode = errorCodeOf(response.json);
  if (actualCode !== code) {
    throw new CheckFailure(`${label} 错误码不符`, `${status} ${code}`, `${response.status} ${actualCode ?? "（错误体无 code）"} ${short(response.text, 300)}`);
  }
}

function assertTrue(condition, label, expected, actual) {
  if (!condition) throw new CheckFailure(label, expected, actual);
}

// ---------------------------------------------------------------------------
// 检查 M1-1：建码 → 注册 → 自动登录
// ---------------------------------------------------------------------------

async function checkInviteRegister(ctx, rec) {
  const created = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/invites`,
    body: { note: "M1-T1", allowed: [{ agentId: ctx.agentId, projectId: ctx.projectId }] },
    note: "创建邀请码（M1-1）",
  });
  assertStatus(created, [200, 201], "创建邀请码");
  const invite = inviteOf(created.json);
  assertTrue(typeof invite.id === "string" && invite.id.length > 0, "邀请码有 id", "id 非空", short(invite, 200));
  assertTrue(isInviteCode(invite.code), "code 是 12 位（去 I/L/O/U/0/1）", "12 位合法字符", invite.code);
  assertTrue(invite.note === "M1-T1", "备注按请求写入", "M1-T1", invite.note);
  assertTrue(invite.readOnly === true, "readOnly 固定 true", "true", invite.readOnly);
  assertTrue(invite.autoReply === false, "autoReply 默认 false", "false", invite.autoReply);
  assertTrue(invite.requireApproval === false, "requireApproval 默认 false", "false", invite.requireApproval);
  const expiry = Date.parse(invite.expiresAt);
  const days = (expiry - Date.now()) / 86_400_000;
  assertTrue(Number.isFinite(expiry) && days > 28 && days < 32, "expiresAt 默认 30 天后", "≈30 天", `${invite.expiresAt}（${days.toFixed(1)} 天）`);

  const listed = await ctx.http({ url: `${ctx.base}/api/guest/invites`, note: "邀请码列表" });
  assertStatus(listed, 200, "邀请码列表");
  const invites = listOf(listed.json) ?? [];
  const row = invites.find((item) => item.id === invite.id);
  assertTrue(row !== undefined, "列表包含刚创建的邀请码（复制来源）", "id 命中", short(listed.json, 300));

  const registered = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: invite.code, username: "visitor1", email: "visitor1@example.com" },
    note: "注册（M1-1）",
  });
  assertStatus(registered, [200, 201], "注册");
  const user = userOf(registered.json);
  assertTrue(typeof user.id === "string" && user.id.length > 0, "注册返回 user.id", "非空", short(registered.json, 200));
  const session = tokenFromSetCookie(registered.setCookie);
  assertTrue(session !== undefined, "注册发 token cookie", "Set-Cookie lifeos_guest", short(registered.setCookie.map(() => "***"), 200));
  const attrs = hasCookieAttributes(session.raw);
  assertTrue(attrs.httpOnly && attrs.sameSiteLax, "cookie 属性 HttpOnly + SameSite=Lax", "HttpOnly; SameSite=Lax", session.raw.replace(/lifeos_guest=[^;]+/, "lifeos_guest=***"));
  ctx.state.mainToken = session.token;
  ctx.state.invite = invite;
  ctx.state.userId = user.id;

  const me = await ctx.http({ url: `${ctx.base}/api/guest/me`, cookieToken: ctx.state.mainToken, note: "自动登录 /me" });
  assertStatus(me, 200, "自动登录后 /me");
  const meUser = userOf(me.json);
  assertTrue(meUser.id === user.id, "/me 返回同一用户", user.id, meUser.id);
  assertTrue(meUser.username === "visitor1", "/me username 正确", "visitor1", meUser.username);
  assertTrue(meUser.email === "visitor1@example.com", "/me email 正确", "visitor1@example.com", meUser.email);
  assertTrue(meUser.status === "active", "默认注册即 active", "active", meUser.status);

  const dupUsername = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: invite.code, username: "visitor1", email: "visitor2@example.com" },
    note: "重复用户名",
  });
  assertError(dupUsername, 409, "user_exists", "重复用户名");

  const dupEmail = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: invite.code, username: "visitor2", email: "visitor1@example.com" },
    note: "重复邮箱",
  });
  assertError(dupEmail, 409, "user_exists", "重复邮箱");

  const badCode = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: "ZZZZZZZZZZZZ", username: "visitor3", email: "visitor3@example.com" },
    note: "错码注册",
  });
  assertError(badCode, 401, "invite_invalid", "错码注册");

  rec.expected = "12 位码/30 天/列表可见；注册 200+cookie；/me 同一用户；重复 409；错码 401";
  rec.actual = `code=${invite.code} id=${invite.id} user=${user.id}；重复 409 ×2；错码 401`;
  rec.details.push(`expiresAt=${invite.expiresAt}（${days.toFixed(1)} 天）`);
  rec.details.push("cookie: HttpOnly + SameSite=Lax 已核对");
}

// ---------------------------------------------------------------------------
// 检查 M1-2：换设备用一次性登录码
// ---------------------------------------------------------------------------

async function checkLoginCode(ctx, rec) {
  const generated = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/users/${ctx.state.userId}/login-code`,
    note: "主人生成一次性登录码（M1-2）",
  });
  assertStatus(generated, [200, 201], "生成登录码");
  const code = generated.json?.code ?? generated.json?.oneTimeCode ?? inviteOf(generated.json).code;
  assertTrue(typeof code === "string" && /^\d{6}$/.test(code), "登录码是 6 位数字", "6 位数字", short(generated.json, 200));
  const expires = generated.json?.expiresAt;
  if (expires !== undefined) {
    const ttl = (Date.parse(expires) - Date.now()) / 60_000;
    assertTrue(Number.isFinite(ttl) && ttl > 8 && ttl < 12, "登录码约 10 分钟有效", "≈10 分钟", `${expires}（${ttl.toFixed(1)} 分钟）`);
  }

  // 换设备：不带旧 cookie；先错码、再对码、最后复用
  const wrongCode = code === "000000" ? "000001" : "000000";
  const wrong = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/login`,
    body: { code: ctx.state.invite.code, username: "visitor1", email: "visitor1@example.com", oneTimeCode: wrongCode },
    note: "错码登录",
  });
  assertError(wrong, 401, "invalid_credentials", "错码登录");

  const login = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/login`,
    body: { code: ctx.state.invite.code, username: "visitor1", email: "visitor1@example.com", oneTimeCode: code },
    note: "换设备登录码登录（M1-2）",
  });
  assertStatus(login, [200, 201], "登录码登录");
  const newSession = tokenFromSetCookie(login.setCookie);
  assertTrue(newSession !== undefined, "登录发新 token cookie", "Set-Cookie lifeos_guest", short(login.setCookie.map(() => "***"), 200));
  assertTrue(newSession.token !== ctx.state.mainToken, "新 token 与旧 token 不同", "不同字符串", "相同");

  const me = await ctx.http({ url: `${ctx.base}/api/guest/me`, cookieToken: newSession.token, note: "新 token /me" });
  assertStatus(me, 200, "新 token /me");
  const meUser = userOf(me.json);
  assertTrue(meUser.id === ctx.state.userId, "新 token 对应同一用户", ctx.state.userId, meUser.id);

  const reuse = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/login`,
    body: { code: ctx.state.invite.code, username: "visitor1", email: "visitor1@example.com", oneTimeCode: code },
    note: "复用登录码",
  });
  assertError(reuse, 401, "invalid_credentials", "复用登录码");

  rec.expected = "6 位登录码；错码 401；换设备登录成功+新 token；复用 401";
  rec.actual = `登录码 ${code}（已打码）；错码 401；登录 200；复用 401`;
  if (expires !== undefined) rec.details.push(`登录码 expiresAt=${expires}`);
}

// ---------------------------------------------------------------------------
// 检查 M1-3：禁用即时失效
// ---------------------------------------------------------------------------

async function checkDisableEnable(ctx, rec) {
  const disabled = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/users/${ctx.state.userId}/disable`,
    note: "禁用用户（M1-3）",
  });
  assertStatus(disabled, [200, 201], "禁用用户");

  const blocked = await ctx.http({ url: `${ctx.base}/api/guest/me`, cookieToken: ctx.state.mainToken, note: "禁用后旧 token /me" });
  assertTrue(blocked.status === 401 || blocked.status === 403, "禁用后旧 token 被拒（401/403）", "401 或 403", `HTTP ${blocked.status} ${short(blocked.text, 200)}`);
  if (blocked.status === 403) {
    assertTrue(errorCodeOf(blocked.json) === "user_disabled", "禁用错误码 user_disabled", "user_disabled", errorCodeOf(blocked.json) ?? "（无 code）");
  } else {
    rec.details.push("禁用后返回 401（契约允许 403 user_disabled；token 级失效也可接受）");
  }

  const enabled = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/users/${ctx.state.userId}/enable`,
    note: "恢复用户",
  });
  assertStatus(enabled, [200, 201], "恢复用户");

  const recovered = await ctx.http({ url: `${ctx.base}/api/guest/me`, cookieToken: ctx.state.mainToken, note: "恢复后 /me" });
  assertStatus(recovered, 200, "恢复后 /me");
  assertTrue(userOf(recovered.json).status === "active", "恢复后状态 active", "active", userOf(recovered.json).status);

  rec.expected = "禁用后旧 token 401/403（403 时 user_disabled）；恢复后 200";
  rec.actual = `禁用→HTTP ${blocked.status}；恢复→200 active`;
}

// ---------------------------------------------------------------------------
// 检查 M1-4：轮换 / 撤销 / maxUses / 过期
// ---------------------------------------------------------------------------

async function checkRotateRevoke(ctx, rec) {
  const created = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/invites`,
    body: { note: "M1-T4", allowed: [{ agentId: ctx.agentId, projectId: ctx.projectId }] },
    note: "创建邀请码（M1-4）",
  });
  assertStatus(created, [200, 201], "创建邀请码（M1-4）");
  const invite = inviteOf(created.json);
  const oldCode = invite.code;

  const rotated = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/invites/${invite.id}/rotate`,
    note: "轮换邀请码",
  });
  assertStatus(rotated, [200, 201], "轮换邀请码");
  const rotatedInvite = inviteOf(rotated.json);
  assertTrue(isInviteCode(rotatedInvite.code), "轮换后新 code 合法", "12 位合法字符", rotatedInvite.code);
  assertTrue(rotatedInvite.code !== oldCode, "轮换后 code 变化", "不同", "相同");
  assertTrue(typeof rotatedInvite.rotatedAt === "string" && rotatedInvite.rotatedAt.length > 0, "rotatedAt 已写入", "时间戳", rotatedInvite.rotatedAt);

  const oldRegister = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: oldCode, username: "rotated1", email: "rotated1@example.com" },
    note: "轮换后旧码注册",
  });
  assertError(oldRegister, 401, "invite_invalid", "轮换后旧码注册");

  const newRegister = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: rotatedInvite.code, username: "rotated1", email: "rotated1@example.com" },
    note: "轮换后新码注册",
  });
  assertStatus(newRegister, [200, 201], "轮换后新码注册");

  const revoked = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/invites/${invite.id}/revoke`,
    note: "撤销邀请码",
  });
  assertStatus(revoked, [200, 201], "撤销邀请码");
  assertTrue(typeof inviteOf(revoked.json).revokedAt === "string" && inviteOf(revoked.json).revokedAt.length > 0, "revokedAt 已写入", "时间戳", inviteOf(revoked.json).revokedAt);

  const revokedRegister = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: rotatedInvite.code, username: "rotated2", email: "rotated2@example.com" },
    note: "撤销后注册",
  });
  assertError(revokedRegister, 401, "invite_invalid", "撤销后注册");

  // maxUses
  const capped = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/invites`,
    body: { note: "M1-T4-max", maxUses: 1, allowed: [{ agentId: ctx.agentId, projectId: ctx.projectId }] },
    note: "创建 maxUses=1 邀请码",
  });
  assertStatus(capped, [200, 201], "创建 maxUses=1 邀请码");
  const cappedInvite = inviteOf(capped.json);
  const firstUse = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: cappedInvite.code, username: "max1", email: "max1@example.com" },
    note: "maxUses 第 1 次注册",
  });
  assertStatus(firstUse, [200, 201], "maxUses 第 1 次注册");
  const overUse = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: cappedInvite.code, username: "max2", email: "max2@example.com" },
    note: "maxUses 用尽后注册",
  });
  assertError(overUse, 401, "invite_invalid", "maxUses 用尽");

  if (ctx.config.mockMode) {
    const expired = await ctx.http({
      method: "POST",
      url: `${ctx.base}/api/guest/invites`,
      body: { note: "M1-T4-expired", expiresAt: new Date(Date.now() - 60_000).toISOString(), allowed: [{ agentId: ctx.agentId, projectId: ctx.projectId }] },
      note: "创建已过期邀请码（mock 时钟钩子）",
    });
    assertStatus(expired, [200, 201], "创建已过期邀请码");
    const expiredRegister = await ctx.http({
      method: "POST",
      url: `${ctx.base}/api/guest/register`,
      body: { code: inviteOf(expired.json).code, username: "expired1", email: "expired1@example.com" },
      note: "过期码注册",
    });
    assertError(expiredRegister, 401, "invite_invalid", "过期码注册");
    rec.details.push("过期码：mock 用 expiresAt 过去时间验证 → 401 invite_invalid");
  } else {
    rec.details.push("过期码：真实例无时钟钩子，跳过（过期与 maxUses 同属 401 invite_invalid，已由 maxUses 覆盖）");
  }

  rec.expected = "轮换：旧码 401、新码 200、rotatedAt；撤销：注册 401、revokedAt；maxUses 用尽 401";
  rec.actual = `old=${oldCode} → 401；new=${rotatedInvite.code} → 200；revoked → 401；maxUses=1 第二次 → 401`;
}

// ---------------------------------------------------------------------------
// 检查 M1-5：scope 与限流
// ---------------------------------------------------------------------------

async function createInvite(ctx, note, extra = {}) {
  const response = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/invites`,
    body: { note, allowed: [{ agentId: ctx.agentId, projectId: ctx.projectId }], ...extra },
    note: `创建邀请码（${note}）`,
  });
  assertStatus(response, [200, 201], `创建邀请码（${note}）`);
  return inviteOf(response.json);
}

async function checkScopeRateLimit(ctx, rec) {
  // scope：只返回 allowed
  const scopes = await ctx.http({ url: `${ctx.base}/api/guest/scopes`, cookieToken: ctx.state.mainToken, note: "GET /scopes（M1-5）" });
  assertStatus(scopes, 200, "GET /scopes");
  const scopeItems = scopesOf(scopes.json);
  assertTrue(Array.isArray(scopeItems), "/scopes 返回数组", "scopes/items 数组", short(scopes.json, 300));
  assertTrue(scopeItems.length === 1, "/scopes 只返回 1 个 allowed（不泄露其他）", "1 条", scopeItems.length);
  assertTrue(scopeItems[0]?.agentId === ctx.agentId, "/scopes agentId 等于 allowed", ctx.agentId, scopeItems[0]?.agentId);
  assertTrue(scopeItems[0]?.projectId === ctx.projectId, "/scopes projectId 等于 allowed", ctx.projectId, scopeItems[0]?.projectId);

  // 越界 agent/project 被拒
  const before = listOf((await ctx.http({ url: `${ctx.base}/api/guest/invites`, note: "越界创建前计数" })).json) ?? [];
  const badAgent = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/invites`,
    body: { note: "M1-T5-bad-agent", allowed: [{ agentId: "agent-does-not-exist", projectId: ctx.projectId }] },
    note: "越界 agent 建码",
  });
  assertTrue(badAgent.status >= 400 && badAgent.status < 500, "越界 agent 建码被拒（4xx）", "4xx", `HTTP ${badAgent.status} ${short(badAgent.text, 200)}`);
  const badAgentCode = errorCodeOf(badAgent.json);
  assertTrue(badAgentCode === "invalid_request" || badAgentCode === "scope_forbidden", "越界 agent 错误码合法", "invalid_request 或 scope_forbidden", badAgentCode ?? "（无 code）");

  const badProject = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/invites`,
    body: { note: "M1-T5-bad-project", allowed: [{ agentId: ctx.agentId, projectId: "no-such-project" }] },
    note: "越界 project 建码",
  });
  assertTrue(badProject.status >= 400 && badProject.status < 500, "越界 project 建码被拒（4xx）", "4xx", `HTTP ${badProject.status} ${short(badProject.text, 200)}`);
  const badProjectCode = errorCodeOf(badProject.json);
  assertTrue(badProjectCode === "invalid_request" || badProjectCode === "scope_forbidden", "越界 project 错误码合法", "invalid_request 或 scope_forbidden", badProjectCode ?? "（无 code）");

  const after = listOf((await ctx.http({ url: `${ctx.base}/api/guest/invites`, note: "越界创建后计数" })).json) ?? [];
  assertTrue(after.length === before.length, "越界邀请码未落库", `保持 ${before.length} 条`, `${after.length} 条`);

  // 注册限流：同一邀请码 10 次非法请求后 → 429
  const rateInvite = await createInvite(ctx, "M1-T5-rate");
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const response = await ctx.http({
      method: "POST",
      url: `${ctx.base}/api/guest/register`,
      body: { code: rateInvite.code, username: `burst${attempt}`, email: "not-an-email" },
      note: `注册限流第 ${attempt} 次（预期 400）`,
    });
    assertError(response, 400, "invalid_request", `注册限流第 ${attempt} 次`);
  }
  const registerLimited = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: rateInvite.code, username: "burst-over", email: "burst-over@example.com" },
    note: "注册第 11 次（预期 429）",
  });
  assertError(registerLimited, 429, "rate_limited", "注册限流（第 11 次）");

  // 登录限流：同一邀请码 10 次后 → 429
  const loginInvite = await createInvite(ctx, "M1-T5-login");
  const loginUser = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: loginInvite.code, username: "loginburst", email: "loginburst@example.com" },
    note: "登录限流夹具注册",
  });
  assertStatus(loginUser, [200, 201], "登录限流夹具注册");
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const response = await ctx.http({
      method: "POST",
      url: `${ctx.base}/api/guest/login`,
      body: { code: loginInvite.code, username: "loginburst", email: "wrong@example.com", oneTimeCode: "000000" },
      note: `登录限流第 ${attempt} 次（预期 401）`,
    });
    assertError(response, 401, "invalid_credentials", `登录限流第 ${attempt} 次`);
  }
  const loginLimited = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/login`,
    body: { code: loginInvite.code, username: "loginburst", email: "wrong@example.com", oneTimeCode: "000000" },
    note: "登录第 11 次（预期 429）",
  });
  assertError(loginLimited, 429, "rate_limited", "登录限流（第 11 次）");

  // 登录码失败 5 次锁 10 分钟
  const lockInvite = await createInvite(ctx, "M1-T5-lock");
  const lockRegister = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/register`,
    body: { code: lockInvite.code, username: "lockuser", email: "lockuser@example.com" },
    note: "登录码锁定夹具注册",
  });
  assertStatus(lockRegister, [200, 201], "登录码锁定夹具注册");
  const lockUser = userOf(lockRegister.json);
  const lockCodeResponse = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/users/${lockUser.id}/login-code`,
    note: "生成锁定夹具登录码",
  });
  assertStatus(lockCodeResponse, [200, 201], "生成锁定夹具登录码");
  const lockCode = lockCodeResponse.json?.code ?? lockCodeResponse.json?.oneTimeCode;
  assertTrue(typeof lockCode === "string" && /^\d{6}$/.test(lockCode), "锁定夹具登录码为 6 位", "6 位数字", lockCode);
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await ctx.http({
      method: "POST",
      url: `${ctx.base}/api/guest/login`,
      body: { code: lockInvite.code, username: "lockuser", email: "lockuser@example.com", oneTimeCode: "999999" },
      note: `登录码错码第 ${attempt} 次（预期 401）`,
    });
    assertError(response, 401, "invalid_credentials", `登录码错码第 ${attempt} 次`);
  }
  const locked = await ctx.http({
    method: "POST",
    url: `${ctx.base}/api/guest/login`,
    body: { code: lockInvite.code, username: "lockuser", email: "lockuser@example.com", oneTimeCode: lockCode },
    note: "第 6 次用正确码（预期 429 已锁）",
  });
  assertError(locked, 429, "rate_limited", "登录码失败 5 次后锁定");

  rec.expected = "/scopes 仅 allowed；越界 agent/project 4xx；注册 11 次 429；登录 11 次 429；登录码 5 错后 429";
  rec.actual = `scopes=${scopeItems.length} 条；越界 agent/project 4xx ×2 未落库；注册 429；登录 429；登录码锁 429`;
}

// ---------------------------------------------------------------------------
// 运行与报告
// ---------------------------------------------------------------------------

const CHECKS = [
  ["M1-1", "建码 → 注册 → 自动登录", checkInviteRegister],
  ["M1-2", "换设备用一次性登录码", checkLoginCode],
  ["M1-3", "禁用即时失效", checkDisableEnable],
  ["M1-4", "轮换 / 撤销 / maxUses", checkRotateRevoke],
  ["M1-5", "scope 与限流", checkScopeRateLimit],
];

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
  const mark = record.status === "pass" ? "✓" : record.status === "skip" ? "–" : "✗";
  console.log(`${mark} ${id} ${name}（${record.durationMs}ms）${record.status === "fail" ? `：${record.failure}` : ""}`);
  return record;
}

function escapeCell(text) {
  return String(text ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function renderReport(report) {
  const lines = [];
  lines.push(`# 场景一 M1 E2E（${report.mode} 模式）`);
  lines.push("");
  lines.push(`- 结论：${report.ok ? "通过" : "失败"}（${report.summary.pass} pass / ${report.summary.fail} fail / ${report.summary.skip} skip）`);
  lines.push(`- 墙钟：${report.durationMs}ms`);
  lines.push(`- 退出码：${report.exitCode}`);
  lines.push(`- 开始：${report.startedAt}`);
  lines.push(`- 实例：${report.config.base ?? "（未启动）"}`);
  lines.push("");
  lines.push("## 检查（契约 §10 M1 验收句）");
  lines.push("");
  lines.push("| # | 检查 | 结果 | 耗时 | 期望 | 实际 |");
  lines.push("|---|---|---|---|---|---|");
  for (const check of report.checks) {
    lines.push(`| ${check.id} | ${check.name} | ${check.status} | ${check.durationMs}ms | ${escapeCell(check.expected)} | ${escapeCell(check.actual)} |`);
  }
  for (const check of report.checks.filter((candidate) => candidate.details.length > 0)) {
    lines.push("");
    lines.push(`### ${check.id} 关键事实`);
    lines.push("");
    for (const detail of check.details) lines.push(`- ${detail}`);
  }
  if (report.checks.some((check) => check.status === "fail")) {
    lines.push("");
    lines.push("## 失败详情");
    for (const check of report.checks.filter((candidate) => candidate.status === "fail")) {
      lines.push("");
      lines.push(`### ${check.id} ${check.name}`);
      lines.push("");
      lines.push(`- 原因：${check.failure ?? "（未记录）"}`);
      lines.push(`- 期望：${check.expected || "（未记录）"}`);
      lines.push(`- 实际：${check.actual || "（未记录）"}`);
      if (check.stack) lines.push(`- 栈：\`${check.stack.split("\n")[0]}\``);
    }
  }
  lines.push("");
  lines.push("## 收尾");
  lines.push("");
  if (report.cleanup.services.length === 0) lines.push("- 进程：无（未起服务）");
  for (const service of report.cleanup.services) lines.push(`- 进程 ${service.label}（pid ${service.pid}）：${service.result}`);
  for (const port of report.cleanup.ports) lines.push(`- 端口 ${port.port}：${port.released ? "已释放" : "仍被占用"}`);
  lines.push(`- 临时 HOME：${report.cleanup.homeCleanup}`);
  lines.push("");
  lines.push("## 已知假设（契约未列 / 有歧义）");
  lines.push("");
  for (const assumption of report.assumptions) lines.push(`- ${assumption}`);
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
  lines.push("");
  lines.push("## 证据");
  lines.push("");
  lines.push("- `evidence/http.jsonl`：每个请求/响应（token、oneTimeCode、cookie 已脱敏）");
  lines.push("- `evidence/service.log`：mock/实例的原始 stdout/stderr");
  lines.push("- `evidence/service.jsonl`：启动/就绪/停止记录");
  lines.push("");
  return lines.join("\n");
}

function writeReport(ctx, exitCode) {
  const summary = {
    total: ctx.checks.length,
    pass: ctx.checks.filter((check) => check.status === "pass").length,
    fail: ctx.checks.filter((check) => check.status === "fail").length,
    skip: ctx.checks.filter((check) => check.status === "skip").length,
  };
  const report = {
    ok: exitCode === 0 && summary.fail === 0,
    exitCode,
    mode: ctx.config.mode,
    startedAt: ctx.startedAt,
    finishedAt: isoNow(),
    durationMs: Math.round(performance.now() - ctx.startedMs),
    runId: ctx.runId,
    summary,
    config: {
      base: ctx.base,
      agentId: ctx.agentId,
      projectId: ctx.projectId,
      timeoutMs: ctx.config.timeoutMs,
      startTimeoutMs: ctx.config.startTimeoutMs,
      keep: ctx.config.keep,
      argv: ctx.config.argv,
    },
    assumptions: ctx.assumptions,
    checks: ctx.checks,
    warnings: ctx.warnings,
    cleanup: ctx.cleanup,
    fatal: ctx.fatal,
  };
  writeFileSync(join(ctx.outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(ctx.outDir, "report.md"), `${renderReport(report)}\n`);
  return report;
}

// ---------------------------------------------------------------------------
// 清理
// ---------------------------------------------------------------------------

async function cleanup(ctx) {
  const services = [];
  const ports = [];
  for (const service of [...ctx.services].reverse()) {
    const result = await stopProcess(service, ctx.evidence);
    services.push({
      label: service.label,
      pid: service.pid,
      result: result === undefined ? "未启动" : `exit=${result.code} signal=${result.signal}`,
    });
  }
  if (ctx.port !== undefined) {
    const released = await waitPortClosed(ctx.port, 2000);
    ports.push({ port: ctx.port, released });
    ctx.evidence.append("service", { event: "port", port: ctx.port, released });
  }

  let homeCleanup = "无临时 HOME（mock/--base 模式不落盘）";
  if (ctx.config.mode === "real" && ctx.config.start !== undefined) {
    const failed = ctx.fatal !== undefined || ctx.checks.some((check) => check.status === "fail");
    if (failed) homeCleanup = "保留（有失败/环境错误，便于取证）";
    else if (ctx.config.keep) homeCleanup = "保留（--keep）";
    else {
      rmSync(join(ctx.outDir, "homes"), { recursive: true, force: true });
      homeCleanup = "已删除";
    }
  }
  ctx.cleanup = { services, ports, homeCleanup };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  const argv = process.argv.slice(2);
  let config;
  try {
    config = buildConfig(parseCli(argv), argv);
  } catch (error) {
    if (error?.usage) {
      console.error(`错误：${error.message}\n`);
      console.error(USAGE);
      process.exit(2);
    }
    throw error;
  }
  if (config.help) {
    console.log(USAGE);
    process.exit(0);
  }

  mkdirSync(config.outDir, { recursive: true });
  const ctx = {
    config,
    outDir: config.outDir,
    evidence: new Evidence(config.outDir),
    startedAt: isoNow(),
    startedMs: performance.now(),
    runId: `${stampForDir()}-${Math.floor(Math.random() * 9999)}`,
    checks: [],
    services: [],
    state: {},
    warnings: [],
    assumptions: [
      "错误体形如 {error:{code}}（契约 §8 的错误码表）；除 401/403/409/429 等状态外，另核 code。",
      "GET /api/guest/scopes 的数组字段接受 scopes / items；allowed 项至少含 agentId + projectId。",
      "邀请码默认 30 天（契约 §1）；过期码只在 mock 模式用 expiresAt 过去时间验证，真实例以 maxUses 用尽覆盖同一 401 invite_invalid。",
      "登录码 10 分钟过期不在本次等待验证（T2 只验成功/错码/复用；锁定由 T5 的 5 次失败验证）。",
      "注册/登录限流按“请求次数”计数（契约 §8：10 次/10 分钟/邀请码+IP）；mock 与真实例按同一口径。",
      "PUT /api/agents/:id/external 若 404（场景二后端未合入），真实例假设 agent 已开放并给出警告。",
    ],
    cleanup: { services: [], ports: [], homeCleanup: "（未执行）" },
  };
  ctx.http = makeHttp(ctx);
  let exitCode = 0;
  try {
    console.log(`场景一 M1 E2E：mode=${config.mode} out=${config.outDir}`);
    if (config.mockMode) await setupMock(ctx);
    else await setupReal(ctx);
    await preflight(ctx);
    for (const [id, name, fn] of CHECKS) await runCheck(ctx, id, name, fn);
    exitCode = ctx.checks.some((check) => check.status === "fail") ? 1 : 0;
  } catch (error) {
    exitCode = 2;
    ctx.fatal = error instanceof CheckFailure
      ? `[${error.message}]\n期望：${error.expected}\n实际：${error.actual}`
      : `${error?.stack ?? error}`;
    console.error(`环境/启动错误：${ctx.fatal}`);
  } finally {
    await cleanup(ctx);
    const report = writeReport(ctx, exitCode);
    console.log(`\n报告：${join(config.outDir, "report.md")}（${report.summary.pass}/${report.summary.total} pass，exit=${exitCode}）`);
  }
  process.exit(exitCode);
}

await main();
