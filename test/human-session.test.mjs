// 0061 · T2 透传会话：人（先只做 owner）能建会话、发消息落盘、**不触发模型**；AI 会话行为零变化。
//
// 真服务器 + 真家目录（LIFEOS_HOME=mkdtemp，testing 2.1）；AI 回归用 `session.prompt` 打桩（testing 2.25），
// 不调模型。
//
// 活性（A5，testing 2.4）：删掉 `src/server.ts` 里的人分支 → A2 的 `transport:"human"`（201）必红
// （消息会走 dispatchToSession，变成 AI 回合）。已实测（见 log）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { createAgent, ensureOwnerEntity } from "../src/agents.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { getSession } from "../src/agent-host.ts";
import { checkHome } from "../src/home-check.ts";

const AI = "lifeosagent";

let home;
let server;
let base;
let ownerId;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-human-session-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  ownerId = ensureOwnerUser().id;
  await ensureOwnerEntity();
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
const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

/** 目录树（相对路径 + 目录以 `/` 结尾），用于"只有既有骨架"的逐文件对比。 */
async function treeOf(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .map((entry) => {
      const full = join(entry.parentPath ?? entry.path, entry.name);
      const rel = relative(dir, full).split(sep).join("/");
      return entry.isDirectory() ? `${rel}/` : rel;
    })
    .sort();
}

async function createSessionFor(agentId) {
  const created = await api(`/api/agents/${agentId}/projects/workspace/sessions`, { method: "POST", body: "{}" });
  assert.equal(created.status, 200, `建会话失败：${JSON.stringify(created.body)}`);
  assert.equal(typeof created.body.sessionId, "string");
  return created.body.sessionId;
}

const send = (agentId, sessionId, body) =>
  api(`/api/agents/${agentId}/sessions/${sessionId}/messages`, { method: "POST", body: JSON.stringify(body) });

const detail = async (agentId, sessionId) => await api(`/api/agents/${agentId}/sessions/${sessionId}`);

// ── A0（架构师补的断言）：建完只有既有骨架，home:check 仍是绿的 ─────────────

test("A0：人实体建会话只长出既有骨架（projects/workspace 与 AI 逐文件一致），home:check 对人不报错", async () => {
  const peer = await createAgent({ name: "skeleton-peer" });
  assert.ok("id" in peer && peer.created === true, `建对照 AI 失败：${JSON.stringify(peer)}`);

  await createSessionFor(ownerId);

  const humanDir = join(home, "agents", ownerId);
  // 0064：人实体骨架（identity/flywheel/specs/cases/memory）在 T1 的 agent.json 之外是既有事实；
  // 建会话只多出 projects/，不得再长出别的东西。
  assert.deepEqual(
    (await readdir(humanDir)).sort(),
    ["agent.json", "cases", "flywheel.md", "identity.md", "memory", "projects", "specs"],
    "顶层 = 人版骨架 + projects/（没有多出来的东西）",
  );
  assert.deepEqual(await readdir(join(humanDir, "projects")), ["workspace"], "只有 workspace 一个项目");

  const humanTree = await treeOf(join(humanDir, "projects", "workspace"));
  const aiTree = await treeOf(join(home, "agents", peer.id, "projects", "workspace"));
  /*
   * Task 0010（docs/06 §7.2 ②）：**人不建 daily Task** —— 人的会话只需要 scope 指针，
   * 不物化 `features/f-default/` 与 `tasks/0001-default/`。所以这里比较的是"人 = AI 减去默认 Task 的产物"，
   * 多出来的任何东西仍然算错。
   */
  const aiWithoutDefaultTask = aiTree.filter((path) => !path.startsWith("features/"));
  assert.deepEqual(humanTree, aiWithoutDefaultTask, "人的 workspace 骨架 = AI 骨架减去默认 Task 产物（不得有别的差异）");
  assert.ok(!humanTree.some((path) => path.startsWith("features/")), "人不得有 features/f-default（不建 daily Task）");
  assert.ok(humanTree.some((path) => path.startsWith("sessions/")), "夹具前提：sessions/ 存在（否则这条断言是空气）");

  const report = await checkHome(home);
  assert.ok(report.checked > 0, "结构检查真的跑了");
  const aboutHuman = report.errors.filter((line) => line.includes(`agents/${ownerId}`));
  assert.deepEqual(aboutHuman, [], `home:check 不得对人实体报错：\n${aboutHuman.join("\n")}`);
});

// ── A1：建会话 + 列表可区分 ───────────────────────────────────────────

test("A1：owner 建人的会话 → 发第一条后列表可见，行的 entityKind 为 human", async () => {
  const sessionId = await createSessionFor(ownerId);
  // 草稿不进列表（既有规则，与 AI 会话一致）：先发一条让会话被命名/落盘，再断言列表行。
  const seeded = await send(ownerId, sessionId, { text: "第一条" });
  assert.equal(seeded.status, 201, JSON.stringify(seeded.body));

  const listed = await api(`/api/agents/${ownerId}/sessions`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const row = listed.body.items.find((item) => item.sessionId === sessionId);
  assert.ok(row !== undefined, "新建的会话应在它自己的列表里（按 id 精确取放行草稿）");
  assert.equal(row.entityKind, "human", "行的属主实体种类 = human（T4 的可区分标识）");
  assert.equal(row.agentId, ownerId);
});

test("A1：同一端点对 AI 会话照旧 —— 行带 entityKind:ai（形状新增字段对 AI 无行为影响）", async () => {
  const sessionId = await createSessionFor(AI);
  // 草稿不进列表：AI 会话这里不等一轮模型，改用既有改名端点给它命名（与访客用例同一手法）。
  const named = await api(`/api/agents/${AI}/sessions/${sessionId}`, { method: "PUT", body: JSON.stringify({ name: "ai-row" }) });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  const listed = await api(`/api/agents/${AI}/sessions`);
  const row = listed.body.items.find((item) => item.sessionId === sessionId);
  assert.ok(row !== undefined);
  assert.equal(row.entityKind, "ai");
});

// ── A2：发消息 = 只追加，不跑模型 ─────────────────────────────────────

test("A2：发一条 → 201 transport:human；落盘可读；无 assistant / 不 running / 无 turn", async () => {
  const sessionId = await createSessionFor(ownerId);
  const sent = await send(ownerId, sessionId, { text: "你好，我是本人" });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.accepted, true);
  assert.equal(sent.body.transport, "human", "响应必须与 AI 的 202 区分（活性就靠它）");
  assert.equal(typeof sent.body.messageId, "string");

  const sessionDir = join(home, "agents", ownerId, "projects", "workspace", "sessions");
  const files = await readdir(sessionDir);
  // Pi 的文件名是 `<时间戳>_<sessionId>.jsonl`（时间戳含冒号替换），不是裸 sessionId。
  const file = files.find((name) => name.endsWith(`_${sessionId}.jsonl`) || name === `${sessionId}.jsonl`);
  assert.ok(file !== undefined, `消息已落盘（会话文件出现：${JSON.stringify(files)}）`);

  const page = await detail(ownerId, sessionId);
  assert.equal(page.status, 200, JSON.stringify(page.body));
  assert.deepEqual(page.body.messages.map((item) => item.role), ["user"], "只有那一条 user，没有 assistant");
  assert.equal(page.body.messages[0].text, "你好，我是本人");
  assert.equal(page.body.messages[0].id, sent.body.messageId, "回包的 messageId = 读侧那条消息的 id");
  assert.ok(page.body.messages[0].speaker !== undefined, "作者投影在（与 AI 会话同一套 origin/speaker）");
  assert.equal(page.body.messages[0].speaker.kind, "user");

  const row = (await api(`/api/agents/${ownerId}/sessions`)).body.items.find((item) => item.sessionId === sessionId);
  assert.equal(row.activity.state, "idle", "不 running");
  assert.deepEqual(row.counts, { user: 1, assistant: 0, toolResult: 0, system: 0, total: 1 }, "无 assistant 计数");

  const turns = await api(`/api/agents/${ownerId}/sessions/${sessionId}/turns/last`);
  assert.equal(turns.status, 200);
  assert.equal(turns.body.turn, null, "没有回合账本（不是 turn）");

  // 第二条：仍只追加（不是"只有第一条特殊"）。
  const second = await send(ownerId, sessionId, { text: "第二条" });
  assert.equal(second.status, 201);
  assert.equal(second.body.transport, "human");
  const after = await detail(ownerId, sessionId);
  assert.deepEqual(after.body.messages.map((item) => item.role), ["user", "user"]);
  assert.deepEqual(after.body.messages.map((item) => item.text), ["你好，我是本人", "第二条"]);
});

test("A2：人的会话只收文本 —— behavior / images / 非本人 origin 一律 400 invalid_request", async () => {
  const sessionId = await createSessionFor(ownerId);
  const cases = [
    { text: "x", behavior: "followUp" },
    { text: "x", images: [{ type: "image", mimeType: "image/png", data: "AAAA" }] },
    { text: "x", origin: { kind: "agent", agentId: AI } },
  ];
  for (const body of cases) {
    const rejected = await send(ownerId, sessionId, body);
    assert.equal(rejected.status, 400, `${JSON.stringify(body)} 应 400：${JSON.stringify(rejected.body)}`);
    assert.equal(rejected.body.error.code, "invalid_request");
  }
  // 拒绝的都没落盘：详情仍是空的（会话未发过消息）。
  const page = await detail(ownerId, sessionId);
  assert.deepEqual(page.body.messages, [], "被拒的消息一条都不能落盘");
});

// ── A3：AI 会话回归（同一批端点）──────────────────────────────────────

test("A3：AI 会话仍走 dispatchToSession —— prompt 打桩后 202 accepted，回复可见", async () => {
  const sessionId = await createSessionFor(AI);
  const state = await getSession(AI, sessionId);
  assert.ok(state !== undefined, "夹具前提：会话已装载");
  const prompts = [];
  state.session.prompt = async (text) => {
    prompts.push(text);
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    state.session.sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "AI 的回复" }],
      timestamp: Date.now(),
      stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
      api: "stub", provider: "stub", model: "stub",
    });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });

  const sent = await send(AI, sessionId, { text: "问一句" });
  assert.equal(sent.status, 202, `AI 路径仍是 202：${JSON.stringify(sent.body)}`);
  assert.equal(sent.body.accepted, true);
  assert.equal(sent.body.transport, undefined, "AI 路径没有 human 标记");

  // 等桩跑完（异步：dispatch 返回 202 时 runTurn 还没走到 prompt——有两处 await）
  for (let i = 0; i < 300; i += 1) {
    const page = await detail(AI, sessionId);
    if (prompts.length === 1 && page.body.messages.some((item) => item.role === "assistant")) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(prompts.length, 1, "AI 路径真的跑了 prompt（人路径不会）");
  const page = await detail(AI, sessionId);
  assert.deepEqual(page.body.messages.map((item) => item.role), ["user", "assistant"], "AI 会话行为不变");
});

// ── A4：判据单一（结构断言）──────────────────────────────────────────

test("A4：人/ai 的分支只认 agentKindOf —— src/ 里 `kind === \"human\"` 只允许在 agents.ts", async () => {
  const files = await readdir(join(process.cwd(), "src"), { recursive: true, withFileTypes: true });
  const hits = [];
  for (const entry of files) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    const full = join(entry.parentPath ?? entry.path, entry.name);
    const text = await readFile(full, "utf8");
    if (/\.kind\s*===\s*"human"/.test(text)) hits.push(relative(join(process.cwd(), "src"), full).split(sep).join("/"));
  }
  assert.deepEqual(hits, ["agents.ts"], `判据必须只有 agentKindOf（agents.ts）：实际 ${JSON.stringify(hits)}`);

  // 新模块与路由此刻必须调 agentKindOf（没有第二份判定）。
  const server = await readFile(join(process.cwd(), "src", "server.ts"), "utf8");
  assert.ok(/agentKindOf\(/.test(server), "server.ts 必须调 agentKindOf");
  const rows = await readFile(join(process.cwd(), "src", "session-rows.ts"), "utf8");
  assert.ok(/agentKindOf\(/.test(rows), "session-rows.ts 的 entityKind 也必须走 agentKindOf");
});
