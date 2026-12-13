// 房间 R1·B4：带 `lifeos_room` 标记的 agent_session 从「普通会话」列表隐藏（按标记隐藏，不删数据）。
//
// 断言原则（specs/code/testing 2.5）：断言调用方可验证的行为与字段——列表含/不含、按 id 可取、
// 日历归不归日；不断言内部实现。fixture 与 session-rows.test.mjs 同构（临时家目录 + Pi 形状 jsonl）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import {
  clearSessionScanCache, ordinarySessionsOf, sessionRowsOf, sessionRowsWithChildren, sessionsByTask,
} from "../src/session-rows.ts";
import { dayIndex } from "../src/workbench.ts";
import { createSession, deleteSession, getSession } from "../src/agent-host.ts";
import { ROOM_SESSION_ENTRY } from "../src/rooms/scheduler.ts";

/** Pi 真实形状：lifeos_room custom entry（scheduler.defaultSessionCreator 写入的那一条）。 */
const roomEntry = (roomId, at = "2026-12-13T08:00:00.000Z") => ({
  type: "custom", id: `room-${roomId}`, timestamp: at, customType: ROOM_SESSION_ENTRY, data: { roomId },
});
const scopeEntry = (taskId, featureId = "f-default") => ({
  type: "custom", id: "scope-1", timestamp: "2026-12-13T08:00:00.000Z",
  customType: "lifeos_active_scope", data: { projectId: "workspace", featureId, taskId },
});
const userEntry = (at, text = "你好") => ({
  type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] },
});
const sessionLines = (input) => {
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: input.id, timestamp: input.createdAt ?? "2026-12-13T08:00:00.000Z", cwd: "/tmp" }),
  ];
  if (input.name !== undefined) {
    lines.push(JSON.stringify({ type: "session_info", id: "si-1", timestamp: "2026-12-13T08:00:00.000Z", name: input.name }));
  }
  for (const entry of input.entries ?? []) lines.push(JSON.stringify(entry));
  return lines.join("\n") + "\n";
};

const ROOM_SESSION = "sess-room-1";
const PLAIN_SESSION = "sess-plain-1";

/** 建临时家目录 + workspace 项目 + 普通会话与房间会话各一。 */
async function fixture(extraPlainEntries = [], extraRoomEntries = []) {
  clearSessionScanCache();
  const home = await mkdtemp(join(tmpdir(), "lifeos-room-hide-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  const projectId = "workspace";
  const dir = join(home, "agents", "lifeosagent", "projects", projectId, "sessions");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `2026-12-13T08-00-00-000Z_${PLAIN_SESSION}.jsonl`), sessionLines({
    id: PLAIN_SESSION, name: "普通会话",
    entries: [userEntry("2026-12-13T09:00:00.000Z"), ...extraPlainEntries],
  }), "utf8");
  // 房间会话：首条 user 消息就是注入的批量文本（role=user，所以日历/标题都会看到它——除非按标记滤）
  await writeFile(join(dir, `2026-12-13T08-05-00-000Z_${ROOM_SESSION}.jsonl`), sessionLines({
    id: ROOM_SESSION, name: "以下是房间「验收房」自你上次阅读（seq=0）后的 4 条新消息",
    entries: [roomEntry("room-abc"), ...extraRoomEntries, userEntry("2026-12-13T09:05:00.000Z", "以下是房间「验收房」…")],
  }), "utf8");
  return { home, projectId, dir };
}

async function cleanup(home) {
  clearSessionScanCache();
  await rm(home, { recursive: true, force: true });
}

// —— T1 列表取数处隐藏：全量列表 / 聚合端点同一条链路，都不含房间会话；普通会话照常 ——
test("B4-T1 全量列表不含房间会话；普通会话照常；按 id 仍可取到（数据保留）", async () => {
  const { home, projectId } = await fixture();
  try {
    const rows = await sessionRowsOf("lifeosagent", projectId);
    const ids = rows.map((row) => row.sessionId);
    assert.equal(ids.includes(ROOM_SESSION), false, "列表不含房间会话");
    assert.equal(ids.includes(PLAIN_SESSION), true, "普通会话照常");
    const withChildren = await sessionRowsWithChildren("lifeosagent", projectId);
    assert.equal(withChildren.some((row) => row.sessionId === ROOM_SESSION), false, "聚合端点同一条链路，同样不含");
    // 数据保留：按 id 精确取（ids 分支不滤——R4 房间视图与降级机制走这里）
    const byId = await sessionRowsOf("lifeosagent", projectId, { ids: [ROOM_SESSION, PLAIN_SESSION] });
    assert.deepEqual(byId.map((row) => row.sessionId).sort(), [PLAIN_SESSION, ROOM_SESSION].sort(), "按 id 点名要就给");
  } finally { await cleanup(home); }
});

// —— T2 /tasks 面板与列表同一批：房间会话（有 scope 指针）不进任何 task 组 ——
test("B4-T2 sessionsByTask 不含房间会话；同 task 的普通会话在", async () => {
  const { home, projectId } = await fixture(
    [scopeEntry("0001")],
    [scopeEntry("0001")],
  );
  try {
    const grouped = await sessionsByTask("lifeosagent", projectId);
    const task0001 = grouped.get("0001") ?? [];
    assert.equal(task0001.some((item) => item.sessionId === ROOM_SESSION), false, "task 0001 不含房间会话");
    assert.equal(task0001.some((item) => item.sessionId === PLAIN_SESSION), true, "task 0001 的普通会话在");
  } finally { await cleanup(home); }
});

// —— T3 活动日历：房间注入文本是 role=user，不滤就会当成「那天有对话」 ——
test("B4-T3 dayIndex 不把房间会话的注入归日；普通会话照常归日", async () => {
  const { home } = await fixture();
  try {
    const days = await dayIndex("2026-12-13", "2026-12-13");
    const refs = days.flatMap((day) => day.activity);
    assert.equal(refs.some((ref) => ref.sessionId === ROOM_SESSION), false, "房间会话不进日历");
    assert.equal(refs.some((ref) => ref.sessionId === PLAIN_SESSION), true, "普通会话照常进日历");
  } finally { await cleanup(home); }
});

// —— T4 过滤函数唯一实现：旧扫描结果（无 roomId 字段）必须照常保留 ——
test("B4-T4 ordinarySessionsOf：带 roomId 的滤掉；无该字段的一律保留（旧数据/缓存形状兼容）", () => {
  const scanned = [
    { sessionId: "a", counts: {}, fileModifiedAt: "", userDays: [] },
    { sessionId: "b", roomId: "room-abc", counts: {}, fileModifiedAt: "", userDays: [] },
    { sessionId: "c", roomId: undefined, counts: {}, fileModifiedAt: "", userDays: [] },
  ];
  assert.deepEqual(ordinarySessionsOf(scanned).map((item) => item.sessionId), ["a", "c"]);
});

// —— T5 内存未落盘窗口：pending 会话（已起名）带标记也不进列表 ——
// 放最后：state.pending 按 agentId 存模块内存，用例内建完即清，不污染其它用例。
test("B4-T5 未落盘的房间会话（pending，有名字）不进列表；落盘后同样不进", async () => {
  clearSessionScanCache();
  const home = await mkdtemp(join(tmpdir(), "lifeos-room-pending-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  try {
    const sessionId = await createSession("lifeosagent", home, "workspace");
    const state = await getSession("lifeosagent", sessionId, home);
    assert.ok(state !== undefined);
    state.session.sessionManager.appendCustomEntry(ROOM_SESSION_ENTRY, { roomId: "room-abc" });
    state.session.sessionManager.appendSessionInfo("以下是房间「验收房」…");   // 模拟 runTurn 起名后（非草稿）
    const rows = await sessionRowsOf("lifeosagent", "workspace");
    assert.equal(rows.some((row) => row.sessionId === sessionId), false, "pending 的房间会话不进列表");
    assert.equal(await deleteSession("lifeosagent", sessionId), "deleted");
    clearSessionScanCache();
  } finally { await cleanup(home); }
});
