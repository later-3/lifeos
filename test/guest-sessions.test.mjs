// 访客会话 M2a：创建 / 自己的列表 / 详情 / 主人全部列表 / 归属隔离 / 只读工具。
// 临时家目录起真实服务（testing 2.1）；归属越权必须 404（契约 §8：不泄露存在性）。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { resetRateLimits } from "../src/guest/rate-limit.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { getSession } from "../src/agent-host.ts";
import { GUEST_TOOL_NAMES } from "../src/guest/sessions.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-guest-m2a-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
}
const close = async () => {
  if (server === undefined) return;
  const current = server;
  server = undefined;
  await new Promise((resolve) => current.close(resolve));
};

beforeEach(async () => { resetRateLimits(); await boot(); });
afterEach(close);
after(() => { closeGuestDb(); });

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try { body = text === "" ? undefined : JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};
const cookieOf = (response) => (response.headers.get("set-cookie") ?? "").split(";")[0];

async function setupInvite() {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE], note: "M2a" }) });
  assert.equal(invite.status, 201, JSON.stringify(invite.body));
  return invite.body;
}

/**
 * 给"刚建、还没发过消息"的会话起个名。
 *
 * 为什么需要：项目既有规则是**草稿不进列表**（`session-rows.ts:482` 的 `pending.name` 判定），
 * 访客刚点"新建"时还没有标题，列表里就先不出现 —— M2a 不改这条规则，测试也按它来：
 * 先断言"草稿不出现"，起名后再断言"出现了"。
 */
async function nameSession(sessionId, name) {
  const response = await api(`/api/agents/${AGENT}/sessions/${sessionId}`, {
    method: "PUT", body: JSON.stringify({ name }),
  });
  assert.equal(response.status, 200, `改名失败：${JSON.stringify(response.body)}`);
}

async function registerUser(invite, username, email) {
  const response = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username, email }),
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { user: response.body.user, cookie: cookieOf(response) };
}

// —— 验收 1：自己的会话自己看得到，别人的看不到 ——

test("访客 A 建会话 → A 列表 1 条；B 列表 0 条；B 直接看 A 的 → 404 session_not_found", async () => {
  const invite = await setupInvite();
  const a = await registerUser(invite, "甲", "a@example.com");
  const b = await registerUser(invite, "乙", "b@example.com");

  const created = await api("/api/guest/sessions", {
    method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: a.cookie },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const sessionId = created.body.sessionId;
  assert.equal(typeof sessionId, "string");

  /*
   * 刚建、还没发消息的会话**必须已经出现在访客自己的列表里**（M2a 验收 1）：
   * Pi 延迟到第一条用户消息才写文件（`session-manager.d.ts:257-260`），若不合并内存里的待落盘会话，
   * 访客点完"新建"会看到空列表、详情还 404。主人侧的"草稿不进列表"规则只作用于全项目列表
   * （`scanProject`），按 id 精确取（本接口）会放行草稿。
   */
  const listA = await api("/api/guest/sessions", { headers: { cookie: a.cookie } });
  assert.equal(listA.status, 200);
  assert.equal(listA.body.items.length, 1);
  assert.equal(listA.body.items[0].sessionId, sessionId);
  assert.equal("guest" in listA.body.items[0], false, "访客视角不带主人侧的归属关联");

  const listB = await api("/api/guest/sessions", { headers: { cookie: b.cookie } });
  assert.deepEqual(listB.body.items, []);

  const peek = await api(`/api/guest/sessions/${sessionId}`, { headers: { cookie: b.cookie } });
  assert.equal(peek.status, 404, "越权必须 404，不能 403（不泄露存在性）");
  assert.equal(peek.body.error.code, "session_not_found");

  const own = await api(`/api/guest/sessions/${sessionId}`, { headers: { cookie: a.cookie } });
  assert.equal(own.status, 200);
  assert.equal(own.body.sessionId, sessionId);
  assert.equal(own.body.agentId, AGENT, "行对象自带属主 Agent（跨 Agent 也行）");

  const unknown = await api("/api/guest/sessions/does-not-exist", { headers: { cookie: a.cookie } });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, "session_not_found");
});

test("D2：本机（回环）无 cookie = 主人视角；失效 cookie 在本机回落成本机主人，远程则 401", async () => {
  await setupInvite();
  const owner = await api("/api/guest/sessions");
  assert.equal(owner.status, 200, "本机主人无 cookie 可列全部");
  assert.deepEqual(owner.body.items, []);

  /*
   * 失效的 guest cookie **在本机**回落到 `anonymous-local`（= 本机主人）：
   * 这是 D1 定下的语义 —— 本机没有有效身份时就是本机主人（同一台机器上没有"外人"）。
   * 远程的过期 cookie 不会得到这个待遇：`pickPrincipal()` 里只有 `loopback && !requireLogin`
   * 才是 local，远程一律 `anonymous` → 身份闸门 401（用例见 test/identity.test.mjs 的矩阵）。
   */
  const forgedLocal = await api("/api/guest/sessions", { headers: { cookie: "lifeos_guest=not-a-token" } });
  assert.equal(forgedLocal.status, 200, "本机：失效 cookie 回落成 local-owner");
});

// —— 验收 2：scope ——

test("scope 越界 403；形状不合法 400；f-default 豁免（可建）", async () => {
  const invite = await setupInvite();
  const a = await registerUser(invite, "甲", "a@example.com");

  const otherProject = await api("/api/guest/sessions", {
    method: "POST", body: JSON.stringify({ agentId: AGENT, projectId: "not-allowed" }), headers: { cookie: a.cookie },
  });
  assert.equal(otherProject.status, 403);
  assert.equal(otherProject.body.error.code, "scope_forbidden");

  const otherAgent = await api("/api/guest/sessions", {
    method: "POST", body: JSON.stringify({ agentId: "someone-else", projectId: "workspace" }), headers: { cookie: a.cookie },
  });
  assert.equal(otherAgent.status, 403);
  assert.equal(otherAgent.body.error.code, "scope_forbidden");

  const badShape = await api("/api/guest/sessions", {
    method: "POST", body: JSON.stringify({ agentId: AGENT }), headers: { cookie: a.cookie },
  });
  assert.equal(badShape.status, 400);
  assert.equal(badShape.body.error.code, "invalid_request");

  const featureNoTask = await api("/api/guest/sessions", {
    method: "POST", body: JSON.stringify({ ...SCOPE, featureId: "f-default" }), headers: { cookie: a.cookie },
  });
  assert.equal(featureNoTask.status, 400, "有 feature 必须给 taskId（契约 §1）");

  const defaultTask = await api("/api/guest/sessions", {
    method: "POST", body: JSON.stringify({ ...SCOPE, featureId: "f-default", taskId: "0001" }), headers: { cookie: a.cookie },
  });
  assert.equal(defaultTask.status, 201, `f-default 豁免应放行：${JSON.stringify(defaultTask.body)}`);
});

test("邀请码只开默认 task 时，显式指定 feature 的会话被拒（收窄方向）", async () => {
  const invite = await setupInvite();
  const a = await registerUser(invite, "甲", "a@example.com");
  const wrongFeature = await api("/api/guest/sessions", {
    method: "POST", body: JSON.stringify({ ...SCOPE, featureId: "f-k8m2vx4qa9bd", taskId: "0001" }), headers: { cookie: a.cookie },
  });
  assert.equal(wrongFeature.status, 403);
  assert.equal(wrongFeature.body.error.code, "scope_forbidden");
});

test("Agent 对外开关关掉后，已有邀请码也不能再建会话（即时生效）", async () => {
  const invite = await setupInvite();
  const a = await registerUser(invite, "甲", "a@example.com");
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: false }) });
  const blocked = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: a.cookie } });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, "scope_forbidden");
});

// —— 验收 3：主人侧全部 + 过滤 ——

test("主人列表看到 A/B 全部；?user= / ?invite= / ?agent= 过滤生效", async () => {
  const invite1 = await setupInvite();
  const a = await registerUser(invite1, "甲", "a@example.com");
  const b = await registerUser(invite1, "乙", "b@example.com");
  const invite2 = await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) });
  const c = await registerUser(invite2.body, "丙", "c@example.com");

  for (const [who, name] of [[a, "会话A"], [b, "会话B"], [c, "会话C"]]) {
    const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: who.cookie } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    await nameSession(created.body.sessionId, name);
  }

  const all = await api("/api/guest/sessions");
  assert.equal(all.body.items.length, 3);
  assert.ok(all.body.items.every((row) => typeof row.guest?.userId === "string"), "主人视角带 guest 关联");
  // 主人侧「访客」组要显示用户名；只给 userId 的话那一行是空白（演示实例实测）。
  const guestRow = all.body.items.find((row) => row.guest.userId === a.user.id);
  assert.equal(guestRow.guest.username, "甲", "guest.username 来自 guest_users（夹具用户「甲」）");
  assert.equal(all.body.items.every((row) => typeof row.guest.username === "string"), true, "每条都带 username");

  const byUser = await api(`/api/guest/sessions?user=${a.user.id}`);
  assert.equal(byUser.body.items.length, 1);
  assert.equal(byUser.body.items[0].guest.userId, a.user.id);

  const byInvite = await api(`/api/guest/sessions?invite=${invite1.id}`);
  assert.equal(byInvite.body.items.length, 2, "邀请码 1 下有 A/B 两条");

  const byAgent = await api(`/api/guest/sessions?agent=${AGENT}`);
  assert.equal(byAgent.body.items.length, 3);

  const none = await api("/api/guest/sessions?agent=nobody");
  assert.deepEqual(none.body.items, []);
});

// —— 验收 4：普通 Life OS 会话 + 索引 + 只读工具 ——

test("访客会话是普通 session（主人用现有 /api 能打开）+ guest_sessions 有索引", async () => {
  const invite = await setupInvite();
  const a = await registerUser(invite, "甲", "a@example.com");
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: a.cookie } });
  const sessionId = created.body.sessionId;
  await nameSession(sessionId, "访客的会话");

  const master = await api(`/api/agents/${AGENT}/sessions/${sessionId}`);
  assert.equal(master.status, 200, "主人侧用同一条普通会话接口就能打开");
  /*
   * D10（Task 0027）起：普通列表排除访客会话（「访客」组才是它的位置）。
   * "不是第二套模型"仍然成立——详情/按 id 精确取走的就是普通会话行组装（ids 点名可达，
   * 见 guest-sessions-ordinary-list.test.mjs T2），只是不再进全量列表。
   */
  const row = await api(`/api/agents/${AGENT}/projects/workspace/rows`);
  assert.equal(row.body.items.some((item) => item.sessionId === sessionId), false, "D10：不在全量列表（访客组才是它的位置）");

  const link = openGuestDb().prepare("SELECT * FROM guest_sessions WHERE session_id = ?").get(sessionId);
  assert.equal(link.user_id, a.user.id);
  assert.equal(link.invite_id, invite.id);
  assert.equal(link.agent_id, AGENT);
});

test("GUEST_TOOL_NAMES 常量仍在（收回白名单时要靠它，别被误删）", () => {
  // 2026-12-10 用户拍板临时全开：常量**保留**、只是不再传给 createSession。
  assert.deepEqual([...GUEST_TOOL_NAMES].sort(), ["find", "grep", "ls", "read"], "契约 §5 的只读白名单（收回时用）");
});

test("D2：访客会话 registry = 超集；**本轮**按 viewer 收窄到只读四件", async () => {
  const invite = await setupInvite();
  const a = await registerUser(invite, "甲", "a@example.com");
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: a.cookie } });
  const state = await getSession(AGENT, created.body.sessionId);
  assert.ok(state !== undefined);
  // 0065：会话建超集（能力上限），收窄在每轮钩子；这里用同一个算法（turnToolSet）断言本轮结论。
  const registry = [...state.session.getActiveToolNames()];
  assert.ok(registry.includes("bash") && registry.some((name) => name.startsWith("lifeos_")),
    `registry 应为超集：${registry.join(",")}`);
  const { turnToolSet } = await import("../src/tool-loadout.ts");
  const { active } = turnToolSet({
    origin: { kind: "guest", userId: a.user.id, inviteId: invite.id }, roomContext: false,
    agentTools: registry, registered: new Set(registry), roleOf: () => "viewer",
  });
  assert.deepEqual([...active].sort(), ["find", "grep", "ls", "read"], `viewer 轮应恰好只读四件，实际：${active.join(",")}`);
});

test("D2：editor 码的会话多两个写工具（write/edit），仍不给 bash", async () => {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [SCOPE], role: "editor" }),
  })).body;
  assert.equal(invite.role, "editor");
  const registered = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "乙", email: "editor@example.com" }),
  });
  const cookie = (registered.headers.get("set-cookie") ?? "").split(";")[0];
  const created = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie } });
  const state = await getSession(AGENT, created.body.sessionId);
  const registry = [...state.session.getActiveToolNames()];
  const { turnToolSet } = await import("../src/tool-loadout.ts");
  const { active } = turnToolSet({
    origin: { kind: "guest", userId: registered.body.user.id, inviteId: invite.id }, roomContext: false,
    agentTools: registry, registered: new Set(registry), roleOf: () => "editor",
  });
  assert.deepEqual([...active].sort(), ["edit", "find", "grep", "ls", "read", "write"], `editor 轮实际：${active.join(",")}`);
  assert.ok(!active.includes("bash"), "editor 仍不给 bash（那是 runner 档）");
});

test("主人会话的工具不受影响（收窄只在会话级）", async () => {
  const invite = await setupInvite();
  await registerUser(invite, "甲", "a@example.com");
  const master = await api(`/api/agents/${AGENT}/projects/workspace/sessions`, { method: "POST" });
  assert.equal(master.status, 200, JSON.stringify(master.body));
  const state = await getSession(AGENT, master.body.sessionId);
  const tools = state.session.getActiveToolNames();
  assert.ok(tools.includes("bash"), `普通会话应保留 bash（实际：${tools.join(",")}）`);
  assert.ok(tools.some((name) => name.startsWith("lifeos_")), "普通会话应保留 lifeos_* 工具");
});

test("未登录不能建会话；建会话会进审计", async () => {
  const anonymous = await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE) });
  assert.equal(anonymous.status, 401);

  const invite = await setupInvite();
  const a = await registerUser(invite, "甲", "a@example.com");
  await api("/api/guest/sessions", { method: "POST", body: JSON.stringify(SCOPE), headers: { cookie: a.cookie } });
  const audit = await api(`/api/guest/audit?action=session_created`);
  assert.equal(audit.body.items.length, 1);
  // D3 起审计的形状是六列 {id,action,userId,inviteId,sessionId,createdAt} + total
  assert.equal(audit.body.items[0].inviteId, invite.id);
  assert.equal(audit.body.items[0].userId, a.user.id);
  assert.equal(typeof audit.body.total, "number");
});
