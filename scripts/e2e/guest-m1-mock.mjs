#!/usr/bin/env node
/**
 * guest-m1-mock.mjs — 场景一 M1（邀请码/访客身份）的最小内存 mock。
 *
 * 用途：后端 M1（`src/guest/`）未交付前，guest-m1.mjs 用它自测契约端点与错误码；
 * 不是产品实现，不落盘、不接模型、零运行时依赖（Node 24 自带 http/crypto）。
 *
 * 契约：15-scenario1-contract.md §1/§2/§7/§8。
 * 覆盖端点（M1）：
 *   访客：GET /api/guest/invite/:code · POST register/login/logout · GET/PATCH me · GET scopes
 *   管理：GET/POST /api/guest/invites · PATCH/DELETE /:id · POST /:id/rotate · POST /:id/revoke
 *         GET /:id/users · POST /api/guest/users/:id/disable|enable|login-code · GET audit
 *   真机对齐用：GET /api/agents · GET /api/agents/:id/projects · PUT /api/agents/:id/external
 *   mock 专用：GET /__mock/health · POST /__mock/expire-invite
 *
 * 用法：node scripts/e2e/guest-m1-mock.mjs --port <port> [--label <name>]
 * 退出：SIGTERM/SIGINT 正常退出。
 */

import { createHash, randomBytes, randomInt } from "node:crypto";
import { createServer } from "node:http";

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
function argOf(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return argv[index + 1];
}
const PORT = Number(argOf("port", "0"));
const LABEL = argOf("label", "guest-m1");
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  console.error(`--port 非法：${argOf("port")}`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// 常量与小工具
// ---------------------------------------------------------------------------

// 12 位大写字母+数字，去掉易混字符 I/L/O/U/0/1（契约 §1）
const INVITE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const DAY_MS = 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const REGISTER_LIMIT = 10; // 10 次 / 10 分钟 / 邀请码+IP（契约 §8）
const LOGIN_LIMIT = 10;
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODE_MAX_ATTEMPTS = 5;
const LOGIN_CODE_LOCK_MS = 10 * 60 * 1000;
const TOKEN_TTL_MS = 30 * DAY_MS;

const isoNow = () => new Date().toISOString();
const sha256 = (value) => createHash("sha256").update(String(value)).digest("hex");
const norm = (value) => String(value).trim().toLowerCase();
const genInviteCode = () =>
  Array.from({ length: 12 }, () => INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)]).join("");
const genLoginCode = () => String(randomInt(0, 1000000)).padStart(6, "0");
const genToken = () => randomBytes(32).toString("base64url");
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[^\s@]{1,32}$/;

function has(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key) out[key] = part.slice(eq + 1).trim();
  }
  return out;
}

function cookieHeader(token, maxAgeSeconds) {
  return `lifeos_guest=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

// ---------------------------------------------------------------------------
// 内存状态
// ---------------------------------------------------------------------------

const state = {
  invites: new Map(), // id -> invite
  codes: new Map(), // code -> inviteId
  users: new Map(), // id -> user
  usernames: new Map(), // `${inviteId}|${usernameNorm}` -> userId
  emails: new Map(), // `${inviteId}|${emailNorm}` -> userId
  tokens: new Map(), // tokenHash -> { userId, createdAt, expiresAt, revokedAt }
  loginCodes: new Map(), // userId -> { hash, createdAt, expiresAt, usedAt, attempts, lockedUntil }
  rate: new Map(), // `${kind}|${inviteCode}|${ip}` -> { count, resetAt }
  audits: [], // { id, userId, inviteId, action, createdAt }
  agents: new Map([
    ["agent-e2e", { id: "agent-e2e", name: "E2E Owner Agent", external: true, projects: new Map([["lifeos", "lifeos"]]) }],
    ["agent-off", { id: "agent-off", name: "External Off Agent", external: false, projects: new Map([["lifeos", "lifeos"]]) }],
  ]),
};

function audit(userId, inviteId, action) {
  state.audits.push({ id: `audit_${state.audits.length + 1}`, userId, inviteId, action, createdAt: isoNow() });
}

function userOfInvite(inviteId, usernameNorm) {
  return state.users.get(state.usernames.get(`${inviteId}|${usernameNorm}`));
}

function inviteInvalidReason(invite) {
  if (!invite) return "not_found";
  if (invite.revokedAt) return "revoked";
  if (invite.expiresAt && Date.now() >= Date.parse(invite.expiresAt)) return "expired";
  return undefined;
}

function inviteView(invite) {
  return {
    id: invite.id,
    code: invite.code,
    note: invite.note,
    allowed: invite.allowed,
    readOnly: invite.readOnly,
    autoReply: invite.autoReply,
    requireApproval: invite.requireApproval,
    expiresAt: invite.expiresAt,
    maxUses: invite.maxUses,
    uses: invite.uses,
    rotatedAt: invite.rotatedAt,
    revokedAt: invite.revokedAt,
    createdAt: invite.createdAt,
    users: [...state.users.values()].filter((user) => user.inviteId === invite.id).length,
  };
}

function publicUser(user) {
  return {
    id: user.id,
    inviteId: user.inviteId,
    username: user.username,
    email: user.email,
    status: user.status,
    createdAt: user.createdAt,
    lastSeenAt: user.lastSeenAt,
  };
}

// ---------------------------------------------------------------------------
// HTTP 基础
// ---------------------------------------------------------------------------

function json(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

function error(res, status, code, message) {
  json(res, status, { error: { code, message } });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      text += chunk;
      if (text.length > 1024 * 512) reject(new Error("body too large"));
    });
    req.on("end", () => {
      if (text.trim() === "") {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error("invalid json"), { invalidRequest: true }));
      }
    });
    req.on("error", reject);
  });
}

function clientIp(req) {
  return req.socket?.remoteAddress ?? "127.0.0.1";
}

function rateHit(kind, code, ip, limit) {
  const key = `${kind}|${code}|${ip}`;
  const now = Date.now();
  let bucket = state.rate.get(key);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    state.rate.set(key, bucket);
  }
  if (bucket.count >= limit) return true;
  bucket.count += 1;
  return false;
}

function authOf(req) {
  const cookies = parseCookies(req.headers.cookie ?? "");
  const raw = cookies.lifeos_guest;
  if (!raw) return { status: 401, code: "invalid_credentials", message: "缺少 token" };
  const record = state.tokens.get(sha256(raw));
  if (!record || record.revokedAt || Date.parse(record.expiresAt) <= Date.now()) {
    return { status: 401, code: "invalid_credentials", message: "token 无效/过期" };
  }
  const user = state.users.get(record.userId);
  if (!user) return { status: 401, code: "invalid_credentials", message: "用户不存在" };
  if (user.status === "disabled") return { status: 403, code: "user_disabled", message: "用户已禁用" };
  if (user.status === "pending") return { status: 403, code: "user_pending", message: "用户待批准" };
  user.lastSeenAt = isoNow();
  record.lastSeenAt = user.lastSeenAt;
  const invite = state.invites.get(user.inviteId);
  return { user, invite };
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

async function route(req, res) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method ?? "GET";

  // mock 专用
  if (method === "GET" && path === "/__mock/health") {
    json(res, 200, { ok: true, label: LABEL, mode: "mock" });
    return;
  }
  if (method === "POST" && path === "/__mock/expire-invite") {
    const body = await readJson(req);
    const invite = state.invites.get(body.id);
    if (!invite) {
      error(res, 404, "invite_invalid", "邀请码不存在");
      return;
    }
    invite.expiresAt = new Date(Date.now() - 60_000).toISOString();
    json(res, 200, { invite: inviteView(invite) });
    return;
  }

  // 真机对齐：agents 发现与 external 开关（场景二沿用；mock 只实现 M1 需要的最小子集）
  if (method === "GET" && path === "/api/agents") {
    json(res, 200, { items: [...state.agents.values()].map((agent) => ({ id: agent.id, name: agent.name })) });
    return;
  }
  const agentProjects = path.match(/^\/api\/agents\/([^/]+)\/projects$/);
  if (agentProjects && method === "GET") {
    const agent = state.agents.get(decodeURIComponent(agentProjects[1]));
    if (!agent) {
      error(res, 404, "not_found", "agent 不存在");
      return;
    }
    json(res, 200, { items: [...agent.projects].map(([id, name]) => ({ id, name })) });
    return;
  }
  const agentExternal = path.match(/^\/api\/agents\/([^/]+)\/external$/);
  if (agentExternal && (method === "PUT" || method === "POST")) {
    const agent = state.agents.get(decodeURIComponent(agentExternal[1]));
    if (!agent) {
      error(res, 404, "not_found", "agent 不存在");
      return;
    }
    const body = await readJson(req);
    if (typeof body.enabled !== "boolean") {
      error(res, 400, "invalid_request", "enabled 必须是 boolean");
      return;
    }
    agent.external = body.enabled;
    json(res, 200, { agent: { id: agent.id, external: { enabled: agent.external } } });
    return;
  }

  // 访客：公开邀请码
  const inviteByCode = path.match(/^\/api\/guest\/invite\/([^/]+)$/);
  if (inviteByCode && method === "GET") {
    const code = decodeURIComponent(inviteByCode[1]);
    const invite = state.invites.get(state.codes.get(code));
    const reason = inviteInvalidReason(invite);
    if (reason) {
      json(res, 200, { valid: false, reason });
      return;
    }
    json(res, 200, {
      valid: true,
      expired: false,
      revoked: false,
      note: invite.note,
      expiresAt: invite.expiresAt,
      requireApproval: invite.requireApproval,
    });
    return;
  }

  // 访客：注册
  if (method === "POST" && path === "/api/guest/register") {
    const body = await readJson(req);
    if (rateHit("register", String(body.code ?? ""), clientIp(req), REGISTER_LIMIT)) {
      error(res, 429, "rate_limited", "注册过频");
      return;
    }
    if (typeof body.code !== "string" || typeof body.username !== "string" || typeof body.email !== "string") {
      error(res, 400, "invalid_request", "code/username/email 必填");
      return;
    }
    if (!USERNAME_RE.test(body.username.trim()) || !EMAIL_RE.test(body.email.trim())) {
      error(res, 400, "invalid_request", "用户名或邮箱格式非法");
      return;
    }
    const invite = state.invites.get(state.codes.get(body.code));
    const reason = inviteInvalidReason(invite);
    if (reason) {
      error(res, 401, "invite_invalid", `邀请码无效（${reason}）`);
      return;
    }
    if (invite.maxUses !== null && invite.uses >= invite.maxUses) {
      error(res, 401, "invite_invalid", "邀请码已用尽");
      return;
    }
    const usernameNorm = norm(body.username);
    const emailNorm = norm(body.email);
    if (state.usernames.has(`${invite.id}|${usernameNorm}`) || state.emails.has(`${invite.id}|${emailNorm}`)) {
      error(res, 409, "user_exists", "用户名或邮箱已存在");
      return;
    }
    const user = {
      id: `user_${state.users.size + 1}`,
      inviteId: invite.id,
      username: body.username.trim(),
      usernameNorm,
      email: body.email.trim(),
      emailNorm,
      status: invite.requireApproval ? "pending" : "active",
      createdAt: isoNow(),
      lastSeenAt: isoNow(),
      disabledAt: null,
    };
    state.users.set(user.id, user);
    state.usernames.set(`${invite.id}|${usernameNorm}`, user.id);
    state.emails.set(`${invite.id}|${emailNorm}`, user.id);
    invite.uses += 1;
    const token = genToken();
    const tokenExpiresAt = Math.min(Date.parse(invite.expiresAt), Date.now() + TOKEN_TTL_MS);
    state.tokens.set(sha256(token), {
      userId: user.id,
      createdAt: isoNow(),
      expiresAt: new Date(tokenExpiresAt).toISOString(),
      revokedAt: null,
    });
    audit(user.id, invite.id, "register");
    json(res, 200, { user: publicUser(user) }, { "set-cookie": cookieHeader(token, Math.floor((tokenExpiresAt - Date.now()) / 1000)) });
    return;
  }

  // 访客：登录（用户名 + 邮箱 + 一次性码）
  if (method === "POST" && path === "/api/guest/login") {
    const body = await readJson(req);
    if (rateHit("login", String(body.code ?? ""), clientIp(req), LOGIN_LIMIT)) {
      error(res, 429, "rate_limited", "登录过频");
      return;
    }
    if (
      typeof body.code !== "string" ||
      typeof body.username !== "string" ||
      typeof body.email !== "string" ||
      typeof body.oneTimeCode !== "string"
    ) {
      error(res, 400, "invalid_request", "code/username/email/oneTimeCode 必填");
      return;
    }
    const invite = state.invites.get(state.codes.get(body.code));
    const reason = inviteInvalidReason(invite);
    if (reason) {
      error(res, 401, "invite_invalid", `邀请码无效（${reason}）`);
      return;
    }
    const user = userOfInvite(invite.id, norm(body.username));
    if (!user || user.emailNorm !== norm(body.email)) {
      error(res, 401, "invalid_credentials", "用户名或邮箱不匹配");
      return;
    }
    const record = state.loginCodes.get(user.id);
    if (!record) {
      error(res, 401, "invalid_credentials", "没有可用登录码");
      return;
    }
    if (record.lockedUntil && Date.now() < Date.parse(record.lockedUntil)) {
      error(res, 429, "rate_limited", "登录码尝试过多，已锁定");
      return;
    }
    if (record.usedAt) {
      error(res, 401, "invalid_credentials", "登录码已使用");
      return;
    }
    if (Date.now() >= Date.parse(record.expiresAt)) {
      error(res, 401, "invalid_credentials", "登录码已过期");
      return;
    }
    if (sha256(body.oneTimeCode) !== record.hash) {
      record.attempts += 1;
      if (record.attempts >= LOGIN_CODE_MAX_ATTEMPTS) {
        record.lockedUntil = new Date(Date.now() + LOGIN_CODE_LOCK_MS).toISOString();
      }
      error(res, 401, "invalid_credentials", "登录码错误");
      return;
    }
    record.usedAt = isoNow();
    const token = genToken();
    const tokenExpiresAt = Math.min(Date.parse(invite.expiresAt), Date.now() + TOKEN_TTL_MS);
    state.tokens.set(sha256(token), {
      userId: user.id,
      createdAt: isoNow(),
      expiresAt: new Date(tokenExpiresAt).toISOString(),
      revokedAt: null,
    });
    audit(user.id, invite.id, "login");
    json(res, 200, { user: publicUser(user) }, { "set-cookie": cookieHeader(token, Math.floor((tokenExpiresAt - Date.now()) / 1000)) });
    return;
  }

  // 访客：登出
  if (method === "POST" && path === "/api/guest/logout") {
    const cookies = parseCookies(req.headers.cookie ?? "");
    const raw = cookies.lifeos_guest;
    if (raw) {
      const record = state.tokens.get(sha256(raw));
      if (record) record.revokedAt = isoNow();
      audit(record?.userId, undefined, "logout");
    }
    json(res, 200, { ok: true }, { "set-cookie": "lifeos_guest=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" });
    return;
  }

  // 访客：me（GET/PATCH）
  if (path === "/api/guest/me" && (method === "GET" || method === "PATCH")) {
    const auth = authOf(req);
    if (auth.status) {
      error(res, auth.status, auth.code, auth.message);
      return;
    }
    if (method === "GET") {
      json(res, 200, {
        user: publicUser(auth.user),
        invite: { id: auth.invite.id, note: auth.invite.note, expiresAt: auth.invite.expiresAt, readOnly: auth.invite.readOnly, autoReply: auth.invite.autoReply },
      });
      return;
    }
    const body = await readJson(req);
    if (typeof body.email !== "string" || !EMAIL_RE.test(body.email.trim())) {
      error(res, 400, "invalid_request", "邮箱格式非法");
      return;
    }
    const emailNorm = norm(body.email);
    const current = state.emails.get(`${auth.invite.id}|${emailNorm}`);
    if (current !== undefined && current !== auth.user.id) {
      error(res, 409, "user_exists", "邮箱已存在");
      return;
    }
    state.emails.delete(`${auth.invite.id}|${auth.user.emailNorm}`);
    auth.user.email = body.email.trim();
    auth.user.emailNorm = emailNorm;
    state.emails.set(`${auth.invite.id}|${emailNorm}`, auth.user.id);
    audit(auth.user.id, auth.invite.id, "update_email");
    json(res, 200, { user: publicUser(auth.user) });
    return;
  }

  // 访客：scopes
  if (method === "GET" && path === "/api/guest/scopes") {
    const auth = authOf(req);
    if (auth.status) {
      error(res, auth.status, auth.code, auth.message);
      return;
    }
    json(res, 200, { scopes: auth.invite.allowed });
    return;
  }

  // 管理：邀请码列表/创建
  if (path === "/api/guest/invites") {
    if (method === "GET") {
      json(res, 200, { items: [...state.invites.values()].map(inviteView) });
      return;
    }
    if (method === "POST") {
      const body = await readJson(req);
      const allowed = body.allowed;
      if (!Array.isArray(allowed) || allowed.length === 0) {
        error(res, 400, "invalid_request", "allowed 必须是非空数组");
        return;
      }
      for (const entry of allowed) {
        if (!entry || typeof entry.agentId !== "string" || typeof entry.projectId !== "string") {
          error(res, 400, "invalid_request", "allowed 项必须是 {agentId, projectId}");
          return;
        }
        const agent = state.agents.get(entry.agentId);
        if (!agent) {
          error(res, 400, "invalid_request", `未知 agent：${entry.agentId}`);
          return;
        }
        if (agent.external !== true) {
          error(res, 403, "scope_forbidden", `agent 未开放：${entry.agentId}`);
          return;
        }
        if (!agent.projects.has(entry.projectId)) {
          error(res, 400, "invalid_request", `agent ${entry.agentId} 没有 project ${entry.projectId}`);
          return;
        }
        if (entry.featureId !== undefined && entry.taskId === undefined) {
          error(res, 400, "invalid_request", "feature 有则 task 必填");
          return;
        }
      }
      let expiresAt = new Date(Date.now() + 30 * DAY_MS).toISOString();
      if (body.expiresAt !== undefined) {
        const parsed = Date.parse(body.expiresAt);
        if (Number.isNaN(parsed)) {
          error(res, 400, "invalid_request", "expiresAt 非法");
          return;
        }
        expiresAt = new Date(parsed).toISOString();
      }
      let maxUses = null;
      if (body.maxUses !== undefined && body.maxUses !== null) {
        if (!Number.isInteger(body.maxUses) || body.maxUses <= 0) {
          error(res, 400, "invalid_request", "maxUses 必须是正整数");
          return;
        }
        maxUses = body.maxUses;
      }
      const invite = {
        id: `inv_${state.invites.size + 1}`,
        code: genInviteCode(),
        note: typeof body.note === "string" ? body.note : "",
        allowed,
        readOnly: true,
        autoReply: body.autoReply === true,
        requireApproval: body.requireApproval === true,
        expiresAt,
        maxUses,
        uses: 0,
        rotatedAt: null,
        revokedAt: null,
        createdAt: isoNow(),
      };
      state.invites.set(invite.id, invite);
      state.codes.set(invite.code, invite.id);
      audit(undefined, invite.id, "invite_create");
      json(res, 200, { invite: inviteView(invite) });
      return;
    }
  }

  // 管理：单个邀请码
  const inviteRoute = path.match(/^\/api\/guest\/invites\/([^/]+)$/);
  if (inviteRoute) {
    const invite = state.invites.get(decodeURIComponent(inviteRoute[1]));
    if (!invite) {
      error(res, 404, "invite_invalid", "邀请码不存在");
      return;
    }
    if (method === "PATCH") {
      const body = await readJson(req);
      if (typeof body.note === "string") invite.note = body.note;
      if (typeof body.autoReply === "boolean") invite.autoReply = body.autoReply;
      if (typeof body.requireApproval === "boolean") invite.requireApproval = body.requireApproval;
      if (body.expiresAt !== undefined) {
        const parsed = Date.parse(body.expiresAt);
        if (Number.isNaN(parsed)) {
          error(res, 400, "invalid_request", "expiresAt 非法");
          return;
        }
        invite.expiresAt = new Date(parsed).toISOString();
      }
      if (body.maxUses !== undefined) {
        invite.maxUses = body.maxUses === null ? null : Number(body.maxUses);
      }
      audit(undefined, invite.id, "invite_update");
      json(res, 200, { invite: inviteView(invite) });
      return;
    }
    if (method === "DELETE") {
      invite.revokedAt = isoNow();
      state.codes.delete(invite.code);
      audit(undefined, invite.id, "invite_revoke");
      json(res, 200, { invite: inviteView(invite) });
      return;
    }
    if (method === "GET") {
      json(res, 200, { invite: inviteView(invite) });
      return;
    }
  }

  // 管理：轮换 / 撤销
  const inviteAction = path.match(/^\/api\/guest\/invites\/([^/]+)\/(rotate|revoke)$/);
  if (inviteAction && method === "POST") {
    const invite = state.invites.get(decodeURIComponent(inviteAction[1]));
    if (!invite) {
      error(res, 404, "invite_invalid", "邀请码不存在");
      return;
    }
    if (inviteAction[2] === "rotate") {
      state.codes.delete(invite.code);
      invite.code = genInviteCode();
      state.codes.set(invite.code, invite.id);
      invite.rotatedAt = isoNow();
      audit(undefined, invite.id, "invite_rotate");
      json(res, 200, { invite: inviteView(invite) });
      return;
    }
    invite.revokedAt = isoNow();
    state.codes.delete(invite.code);
    audit(undefined, invite.id, "invite_revoke");
    json(res, 200, { invite: inviteView(invite) });
    return;
  }

  // 管理：邀请码下的用户列表
  const inviteUsers = path.match(/^\/api\/guest\/invites\/([^/]+)\/users$/);
  if (inviteUsers && method === "GET") {
    const invite = state.invites.get(decodeURIComponent(inviteUsers[1]));
    if (!invite) {
      error(res, 404, "invite_invalid", "邀请码不存在");
      return;
    }
    json(res, 200, { items: [...state.users.values()].filter((user) => user.inviteId === invite.id).map(publicUser) });
    return;
  }

  // 管理：用户禁用 / 恢复 / 登录码
  const userAction = path.match(/^\/api\/guest\/users\/([^/]+)\/(disable|enable|login-code)$/);
  if (userAction && method === "POST") {
    const user = state.users.get(decodeURIComponent(userAction[1]));
    if (!user) {
      error(res, 404, "not_found", "用户不存在");
      return;
    }
    if (userAction[2] === "disable") {
      user.status = "disabled";
      user.disabledAt = isoNow();
      audit(user.id, user.inviteId, "user_disable");
      json(res, 200, { user: publicUser(user) });
      return;
    }
    if (userAction[2] === "enable") {
      user.status = "active";
      user.disabledAt = null;
      audit(user.id, user.inviteId, "user_enable");
      json(res, 200, { user: publicUser(user) });
      return;
    }
    const code = genLoginCode();
    const record = {
      hash: sha256(code),
      createdAt: isoNow(),
      expiresAt: new Date(Date.now() + LOGIN_CODE_TTL_MS).toISOString(),
      usedAt: null,
      attempts: 0,
      lockedUntil: null,
    };
    state.loginCodes.set(user.id, record);
    audit(user.id, user.inviteId, "login_code_create");
    json(res, 200, { code, expiresAt: record.expiresAt, attempts: record.attempts });
    return;
  }

  // 管理：审计
  if (method === "GET" && path === "/api/guest/audit") {
    json(res, 200, { items: state.audits });
    return;
  }

  error(res, 404, "not_found", `${method} ${path} 未实现`);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

const server = createServer((req, res) => {
  route(req, res).catch((errorValue) => {
    if (errorValue?.invalidRequest) {
      error(res, 400, "invalid_request", "body 不是合法 JSON");
      return;
    }
    error(res, 500, "server_error", String(errorValue?.message ?? errorValue));
  });
});

server.listen(PORT, "127.0.0.1", () => {
  const address = server.address();
  console.log(`guest-m1-mock ${LABEL} listening on http://127.0.0.1:${address.port}`);
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
