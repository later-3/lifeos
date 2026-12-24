// 0060 · 身份地基：kind（ai / human）+ owner 的人实体 + GET /api/entities
//
// 验收：A1（kind 读侧缺省）· A2（ensureOwnerEntity 幂等、只建目录+agent.json）·
//       A3（名册 ai+human、访客 403）· A4（GET /api/agents 前后一致、无 kind）· A5（人进不了外部 scope）。
// 影响面（引入 human 后必须跟着收窄的三处）：createAgent 同名幂等 / archiveAgent 存活计数 / human 实体不可归档。
//
// 隔离：临时家目录（testing 2.1）。A1/A2 直接调模块；A3/A4/A5 起真服务（server-harness）。
//
// 活性（A6，testing 2.4）：去掉 `listAgents` 的 `agentKindOf(...) === "ai"` 过滤 → A5（邀请码 400 invalid_request）必红；
// A4（agents 不含 human / 无 kind）也会跟着红。已实测（见 log）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import {
  agentKindOf, archiveAgent, createAgent, ensureOwnerEntity, listAgents, listEntities, readAgent,
} from "../src/agents.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { defaultProfileName } from "../src/profile.ts";
import { checkHome } from "../src/home-check.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-entities-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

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
const bearer = (token) => ({ headers: { authorization: `Bearer ${token}` } });
const agentJson = async (id) => JSON.parse(await readFile(join(home, "agents", id, "agent.json"), "utf8"));
const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

/** 当前家目录里所有 agent.json 的快照（用例改盘后必须恢复；testing 2.1）。 */
async function snapshotAgents() {
  const entries = await readdir(join(home, "agents"), { withFileTypes: true });
  const out = new Map();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const text = await readFile(join(home, "agents", entry.name, "agent.json"), "utf8").catch(() => undefined);
    if (text !== undefined) out.set(entry.name, text);
  }
  return out;
}

async function restoreAgents(snap) {
  for (const [id, text] of snap) await writeFile(join(home, "agents", id, "agent.json"), text);
}

async function registerGuest(username) {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const registered = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username, email: `${username}@example.com` }),
  });
  assert.equal(registered.status, 200, `注册失败：${JSON.stringify(registered.body)}`);
  return registered.body.token;
}

// ── A1：kind 是读侧缺省（老数据零影响）────────────────────────────────

test("A1：无 kind 的 agent.json → 读作 ai，且读取不改写文件（不补写 kind）", async () => {
  const before = await readFile(join(home, "agents", AGENT, "agent.json"), "utf8");
  assert.ok(!("kind" in JSON.parse(before)), "夹具前提：出厂 agent.json 没有 kind");

  const record = await readAgent(AGENT);
  assert.ok(record !== undefined, "被测对象存在（testing 2.26）");
  assert.equal(agentKindOf(record), "ai", "缺省按 ai");
  assert.equal("kind" in record, false, "读出来的对象不凭空多一个 kind 字段");

  const after = await readFile(join(home, "agents", AGENT, "agent.json"), "utf8");
  assert.equal(after, before, "读取不得改写文件（不往老文件补写 kind）");
});

test("A1：写 \"kind\":\"human\" 能读回 human；未知值按 ai", async () => {
  const id = "u-kind-probe";
  await mkdir(join(home, "agents", id), { recursive: true });
  await writeFile(join(home, "agents", id, "agent.json"), JSON.stringify({ schemaVersion: 1, id, name: "某人", kind: "human" }));

  const human = await readAgent(id);
  assert.ok(human !== undefined);
  assert.equal(agentKindOf(human), "human");

  const odd = { id: "x", name: "奇怪" , kind: "robot" };
  assert.equal(agentKindOf(odd), "ai", "只认字面 human，其余按 ai");
});

// ── A2：owner 人实体 ──────────────────────────────────────────────────

test("A2：ensureOwnerEntity 幂等（连调两次一份目录），只建目录 + agent.json", async () => {
  const owner = ensureOwnerUser();
  const first = await ensureOwnerEntity();
  assert.equal(first.created, true, "全新家目录第一次是 create");
  assert.equal(first.id, owner.id, "id = owner 用户 id");
  assert.equal(first.name, await defaultProfileName(), "T3：新装默认名取系统名（不是占位 owner）");

  const dir = join(home, "agents", owner.id);
  // 0064：人实体有**自己的**骨架（identity/flywheel/specs/cases/memory），不再只有 agent.json；
  // 但仍不建 AI 的 projects 骨架（那是会话/web 那一侧的事）。
  assert.deepEqual(
    (await readdir(dir)).sort(),
    ["agent.json", "cases", "flywheel.md", "identity.md", "memory", "specs"],
    "人实体 = agent.json + 与人版骨架（无 projects/）",
  );
  assert.equal(await exists(join(dir, "projects")), false, "不生成 projects/ 骨架（T2 的事）");

  const record = await agentJson(owner.id);
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.id, owner.id);
  assert.equal(record.name, await defaultProfileName());
  assert.equal(record.kind, "human");
  assert.equal(typeof record.createdAt, "string", "T3：新建 human 实体带 createdAt");

  const second = await ensureOwnerEntity();
  assert.equal(second.created, false, "第二次不是 create");
  const entries = (await readdir(join(home, "agents"))).filter((name) => name === owner.id);
  assert.equal(entries.length, 1, "只有一份目录");
});

test("A2：已存在时原样返回，不覆盖用户改过的 name/avatar", async () => {
  const owner = ensureOwnerUser();
  const path = join(home, "agents", owner.id, "agent.json");
  const edited = { ...JSON.parse(await readFile(path, "utf8")), name: "我改过的名字", avatar: { kind: "image", file: "avatar.png", revision: 3 } };
  await writeFile(path, JSON.stringify(edited));

  const again = await ensureOwnerEntity();
  assert.equal(again.created, false);
  assert.equal(again.name, "我改过的名字", "返回现有 name");
  assert.deepEqual(await agentJson(owner.id), edited, "文件一个字段都不动");
});

test("结构门禁：人实体不触发 home:check 的 AI 模板缺失错误（identity.md/AGENTS.md/tools/projects）", async () => {
  const owner = ensureOwnerUser();
  await ensureOwnerEntity();
  const report = await checkHome(home);
  assert.ok(report.checked > 0, "检查真的跑了（否则这条断言是空气）");
  const aboutHuman = report.errors.filter((line) => line.includes(`agents/${owner.id}`));
  assert.deepEqual(aboutHuman, [], `人实体不应报 AI 模板缺失：\n${aboutHuman.join("\n")}`);
});

// ── 影响面：人实体不被当成 AI ─────────────────────────────────────────

test("影响面①createAgent：与 human 同名时仍然建出 AI（同名幂等只比 ai）", async () => {
  const owner = ensureOwnerUser();
  // 给人实体一个**合法的 ASCII 名**，才能撞上 createAgent 的同名判据（否则先被 slug 规则拒掉，测不到幂等分支）。
  const path = join(home, "agents", owner.id, "agent.json");
  const human = { ...(await agentJson(owner.id)), name: "owner-human-name" };
  await writeFile(path, JSON.stringify(human));

  const created = await createAgent({ name: human.name });
  assert.ok("id" in created, `createAgent 失败：${JSON.stringify(created)}`);
  assert.equal(created.created, true, "不能把 human 当成同名 AI 返回");
  assert.notEqual(created.id, owner.id, "新 AI 的 id 不是 owner 的用户 id");
  assert.equal(agentKindOf(await agentJson(created.id)), "ai");
});

test("影响面②archiveAgent：人实体不能按 Agent 归档（400 human_entity，不写盘）", async () => {
  const owner = ensureOwnerUser();
  const before = await agentJson(owner.id);
  const refused = await archiveAgent(owner.id);
  assert.ok("code" in refused, "归档 human 必须被拒");
  assert.equal(refused.code, "human_entity");
  assert.equal(refused.status, 400);
  assert.equal("archivedAt" in (await agentJson(owner.id)), false, "拒绝时不写 archivedAt");
  assert.deepEqual(await agentJson(owner.id), before);
});

test("影响面③archiveAgent：存活计数只数 ai——只剩一个 AI（人实体在）时拒绝 last_agent", async () => {
  const snap = await snapshotAgents();
  try {
    const solo = await createAgent({ name: "solo-ai" });
    assert.ok("id" in solo && solo.created === true, `建 solo AI 失败：${JSON.stringify(solo)}`);
    // 造现场：除 solo 外的 AI 全归档（旧版本误归档的家目录形状）；人实体存在但不算数。
    for (const record of await listAgents()) {
      if (record.id === solo.id) continue;
      await writeFile(
        join(home, "agents", record.id, "agent.json"),
        JSON.stringify({ ...record, archivedAt: "2026-01-01T00:00:00.000Z" }),
      );
    }
    await ensureOwnerEntity();
    assert.equal((await listAgents()).length, 1, "夹具前提：只剩一个 AI");

    const refused = await archiveAgent(solo.id);
    assert.ok("code" in refused, "只剩一个 AI 时必须拒绝");
    assert.equal(refused.code, "last_agent", "human 实体不能被算进存活数（否则这里会归档成功）");
    assert.equal((await agentJson(solo.id)).archivedAt, undefined);
  } finally {
    // 测试自清洁：后续用例以健康安装为前提（testing 2.1 同一纪律）。
    await restoreAgents(snap);
  }
});

// ── A3：GET /api/entities ────────────────────────────────────────────

test("A3：名册含 ai（lifeosagent）与 owner 的 human，每项有 kind；访客 Bearer → 403", async () => {
  const listed = await api("/api/entities");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const ids = listed.body.items.map((item) => item.id);
  const owner = ensureOwnerUser();
  assert.ok(ids.includes(AGENT), "名册里有 AI");
  assert.ok(ids.includes(owner.id), "名册里有 owner（调前先 ensureOwnerEntity）");

  const byId = new Map(listed.body.items.map((item) => [item.id, item]));
  assert.equal(byId.get(AGENT).kind, "ai", "AI 项补上 kind:ai");
  assert.equal(byId.get(owner.id).kind, "human");
  for (const item of listed.body.items) {
    assert.ok(item.kind === "ai" || item.kind === "human", `每项都要有 kind：${JSON.stringify(item)}`);
    assert.equal(typeof item.name, "string", "同 /api/agents 形状（name 等在）");
  }

  const token = await registerGuest("名册访客");
  const denied = await api("/api/entities", bearer(token));
  assert.equal(denied.status, 403, `访客应 403：${JSON.stringify(denied.body)}`);
  assert.equal(denied.body.error.code, "forbidden");
});

// ── A4：GET /api/agents 一个字都不改 ─────────────────────────────────

test("A4：GET /api/agents 调 ensure 前后逐字段一致、不含 human、条目里没有 kind", async () => {
  // 先量一次基线（若 owner 实体已存在，它本就该被排除；基线因此同样是"只有 ai"）。
  const baseline = await api("/api/agents");
  assert.equal(baseline.status, 200);
  const owner = ensureOwnerUser();

  await ensureOwnerEntity(); // 幂等：本次调用不应改变 /api/agents
  const again = await api("/api/agents");
  assert.deepEqual(again.body, baseline.body, "ensureOwnerEntity 之后 /api/agents 逐字段不变");
  assert.ok(!again.body.items.some((item) => item.id === owner.id), "human 不在 /api/agents 里");
  for (const item of again.body.items) {
    assert.equal("kind" in item, false, `/api/agents 条目不得新增 kind 字段：${item.id}`);
  }

  // 与 listAgents() 同一份口径（一处实现）。
  const fromModule = (await listAgents()).map((record) => record.id).sort();
  assert.deepEqual(again.body.items.map((item) => item.id).sort(), fromModule);
});

// ── A5：人不能当 AI 用 ───────────────────────────────────────────────

const ownerToken = async () => {
  const { ensureOwnerUser, issueUserSession } = await import("../src/identity.ts");
  return issueUserSession(ensureOwnerUser().id).token;
};

// A5 由 T5a（0074）**反转**：human 进 allow-list。旧断言（human → invalid_request「Agent 不存在」）
// 已被新语义取代：实体存在时按 shareable 判（未开 → agent_not_external；开后 → 可分享）。
test("A5（0074 反转）：人的 id 进邀请码 allowed → 未开 external 时 agent_not_external；开后 201 可分享", async () => {
  await ensureOwnerEntity();
  const owner = ensureOwnerUser();
  const denied = await api("/api/guest/invites", {
    method: "POST",
    body: JSON.stringify({ allowed: [{ agentId: owner.id, projectId: "workspace" }] }),
  });
  assert.equal(denied.status, 400, JSON.stringify(denied.body));
  assert.equal(denied.body.error.code, "agent_not_external", "owner 的人实体未开 external：与 ai 同语义");

  const token = await ownerToken();
  const opened = await api(`/api/agents/${owner.id}/external`, {
    method: "PUT", headers: { cookie: `lifeos_session=${token}` }, body: JSON.stringify({ enabled: true }),
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const shared = await api("/api/guest/invites", {
    method: "POST",
    body: JSON.stringify({ allowed: [{ agentId: owner.id, projectId: "workspace" }] }),
  });
  assert.equal(shared.status, 201, `开 external 后 human 可分享：${JSON.stringify(shared.body)}`);
});

test("A5：/api/guest/scopes 里没有 human（listEntities 才有它）", async () => {
  const token = await registerGuest("scope访客");
  const scopes = await api("/api/guest/scopes", bearer(token));
  assert.equal(scopes.status, 200, JSON.stringify(scopes.body));
  const owner = ensureOwnerUser();
  assert.ok(scopes.body.items.length >= 1, "夹具前提：至少一条 scope（否则这条断言是空气）");
  assert.ok(!scopes.body.items.some((item) => item.agentId === owner.id), "访客 scope 里不得出现 owner 的人实体");
  // 名册与 scope 是两个口径：人实体只在名册里。
  const entities = await api("/api/entities");
  assert.ok(entities.body.items.some((item) => item.id === owner.id && item.kind === "human"));
});
