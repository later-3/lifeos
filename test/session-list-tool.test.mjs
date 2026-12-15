// 会话复用判据（Task 0048 · f-bhbk56tf7gmx）：新工具 lifeos_session_list（先红后绿）。
//
// 背景：lifeos_send 的 guideline 叫 agent 先调 lifeos_session_list 挑空闲会话复用，
// 但这个工具不存在（grep 全 src 只有那一行命中）⇒ 规则静默失效 ⇒ 每次默认新建。
//
// 场景：
//   T1 契约：工具存在、注册进 LIFEOS_TOOL_NAMES；description 说明用途（挑会话复用 / running 别选 / 只列自己的）
//   T2 只列自己：A 调工具看不到 B 的会话；B 只看到自己的（活性：agent 过滤写错 → 这条红）
//   T3 字段齐 + 四态：sessionId/state/taskId/featureId/title/messageCount/lastMessageAt/project；
//      running 会话报 running（state 必须来自 row.activity.state，不得自己判——活性：绕开 → 红）
//   T4 访客会话不出现（与 HTTP 列表同判据：guestOwnedSessionIds，R2.2-136 起默认自动取）
//   T5 与 HTTP 同一实现：工具输出与直接调 sessionRowsOf 的 sessionId 集合一致（没有第二份扫描）
//
// 夹具：临时家 + Pi 形状 jsonl 直写（guest-sessions-ordinary-list 同构）+ guest_sessions 直插 + markRunning 造运行态。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { LIFEOS_TOOL_NAMES, createAgentTools } from "../src/agent-tools.ts";
import { sessionRowsOf, clearSessionScanCache } from "../src/session-rows.ts";
import { markRunning } from "../src/session-runtime.ts";
import { openGuestDb, closeGuestDb } from "../src/guest/db.ts";

const A1 = "sess-a1";
const A2 = "sess-a2";
const B1 = "sess-b1";
const GUEST = "sess-guest";

const userEntry = (at, text = "你好") => ({
  type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] },
});

async function writeSessionFile(home, agentId, id, name, at, taskId) {
  const dir = join(home, "agents", agentId, "projects", "workspace", "sessions");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `2026-12-14T08-00-00-000Z_${id}.jsonl`);
  const scopeEntry = taskId === undefined ? [] : [JSON.stringify({
    type: "custom", customType: "lifeos_active_scope", timestamp: at,
    data: { projectId: "workspace", featureId: "f-default", taskId, at },
  })];
  const lines = [
    JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-14T08:00:00.000Z", cwd: "/tmp" }),
    JSON.stringify({ type: "session_info", id: "si-1", timestamp: "2026-12-14T08:00:00.000Z", name }),
    ...scopeEntry,
    JSON.stringify(userEntry(at)),
  ];
  await writeFile(file, lines.join("\n") + "\n", "utf8");
}

async function fixture() {
  clearSessionScanCache();
  closeGuestDb(); // openGuestDb 是单例：前一个用例可能留着指向旧 home 的连接
  const home = await mkdtemp(join(tmpdir(), "lifeos-session-list-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "a", name: "A" });
  await createAgent({ id: "b", name: "B" });
  // 给 A 建一个真实 task（task 索引能查到），会话指针指向它——taskId/featureId 字段的真实来源
  const taskCreate = createAgentTools({ agentId: "a", projectId: "workspace" }).find((candidate) => candidate.name === "lifeos_task_create");
  const created = await taskCreate.execute("test-call", { title: "会话复用判据", category: "A", type: "development", featureId: "f-default" });
  const taskId = created.details.id;
  await writeSessionFile(home, "a", A1, "A 的旧会话", "2026-12-14T09:00:00.000Z", taskId);
  await writeSessionFile(home, "a", A2, "A 的新会话", "2026-12-14T10:00:00.000Z", taskId);
  await writeSessionFile(home, "b", B1, "B 的会话", "2026-12-14T09:30:00.000Z");
  // 访客会话：落在 a 名下的真实 Pi 会话，但归属登记在 guest_sessions（D10）
  await writeSessionFile(home, "a", GUEST, "访客对话", "2026-12-14T10:30:00.000Z");
  const at = "2026-12-14T10:30:00.000Z";
  openGuestDb().prepare(
    "INSERT INTO guest_sessions(session_id, user_id, invite_id, agent_id, project_id, created_at, last_active_at, owner_principal) VALUES(?,?,?,?,?,?,?,?)",
  ).run(GUEST, "guest-u1", "inv-1", "a", "workspace", at, at, "user:guest-u1");
  return { home, taskId };
}

async function cleanup(home) {
  clearSessionScanCache();
  closeGuestDb();
  await rm(home, { recursive: true, force: true });
}

function toolOf(agentId) {
  const tool = createAgentTools({ agentId, projectId: "workspace" }).find((candidate) => candidate.name === "lifeos_session_list");
  if (tool === undefined) throw new Error("工具不存在：lifeos_session_list");
  return tool;
}

const run = async (tool, params = {}) => await tool.execute("test-call", params);

test("T1 契约：工具存在、注册进清单；description 说明用途（复用 / running 别选 / 只列自己的）", () => {
  assert.ok(LIFEOS_TOOL_NAMES.includes("lifeos_session_list"), "注册进工具清单（策略层可裁剪）");
  const tool = toolOf("a");
  assert.ok(tool.description.includes("reuse"), "说明要写明用途：挑会话复用而不是每次新建");
  assert.ok(/running/i.test(tool.description), "说明要写明 running 的会话别选（在跑，会被排队）");
  assert.ok(/your own/i.test(tool.description), "说明要写明只列调用者自己的会话");
  assert.ok(tool.description.includes("messageCount"), "说明要提 messageCount（长会话接近压缩，别往里续）");
});

test("T2 只列自己：A 看不到 B 的会话；B 只看到自己的（活性：agent 过滤写错 → 红）", async () => {
  const { home } = await fixture();
  try {
    const a = await run(toolOf("a"));
    const idsA = a.details.sessions.map((row) => row.sessionId);
    assert.ok(idsA.includes(A1) && idsA.includes(A2), "A 能看到自己的两条");
    assert.ok(!idsA.includes(B1), "A 看不到 B 的会话");
    const b = await run(toolOf("b"));
    const idsB = b.details.sessions.map((row) => row.sessionId);
    assert.deepEqual(idsB, [B1], "B 只看到自己的会话");
  } finally { await cleanup(home); }
});

test("T3 字段齐 + 四态：running 报 running、idle 报 idle；taskId/featureId 有则给（活性：绕开 row.activity.state → 红）", async () => {
  const { home, taskId } = await fixture();
  try {
    markRunning("a", { sessionId: A2, startedAt: "2026-12-14T10:01:00.000Z" });
    const result = await run(toolOf("a"));
    const rows = result.details.sessions;
    const a1 = rows.find((row) => row.sessionId === A1);
    const a2 = rows.find((row) => row.sessionId === A2);
    assert.equal(a1.state, "idle", "空闲会话报 idle（四态之一）");
    assert.equal(a2.state, "running", "在跑的会话报 running（来自 row.activity.state，不自己判）");
    for (const row of rows) {
      for (const field of ["sessionId", "state", "taskId", "featureId", "title", "messageCount", "project"]) {
        assert.ok(row[field] !== undefined, `每条行带 ${field}（${row.sessionId}）`);
      }
      assert.equal(row.taskId, taskId, "taskId 来自会话指针（真实 task）");
      assert.equal(row.featureId, "f-default", "featureId 来自会话指针");
      assert.ok(typeof row.messageCount === "number" && row.messageCount >= 1, "messageCount = counts.total");
      assert.ok(row.lastMessageAt !== undefined, "写了 user 消息的会话有 lastMessageAt");
    }
    // 排序：最近活动在前（A2 > A1）
    assert.ok(rows.findIndex((row) => row.sessionId === A2) < rows.findIndex((row) => row.sessionId === A1), "最近活动在前");
  } finally { await cleanup(home); }
});

test("T4 访客会话不出现（与 HTTP 列表同判据）", async () => {
  const { home } = await fixture();
  try {
    const a = await run(toolOf("a"));
    const idsA = a.details.sessions.map((row) => row.sessionId);
    assert.ok(!idsA.includes(GUEST), "访客会话不在列表里（它们归访客组，D10）");
  } finally { await cleanup(home); }
});

test("T5 与 HTTP 同一实现：工具输出与 sessionRowsOf 的会话集合一致（没有第二份扫描）", async () => {
  const { home } = await fixture();
  try {
    const result = await run(toolOf("a"));
    const fromTool = result.details.sessions.map((row) => row.sessionId).sort();
    const fromRows = (await sessionRowsOf("a", "workspace")).map((row) => row.sessionId).sort();
    assert.deepEqual(fromTool, fromRows, "同一份 sessionRowsOf（一个形状一处实现）");
  } finally { await cleanup(home); }
});
