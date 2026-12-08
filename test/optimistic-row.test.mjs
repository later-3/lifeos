import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OPTIMISTIC_TTL_MS,
  TITLE_DISPLAY_MAX,
  TITLE_RAW_MAX,
  insertRow,
  mergeServerRows,
  optimisticRowOf,
  optimisticTitleOf,
  removeRow,
} from "../frontend/src/api/optimistic-row.ts";

/**
 * 新会话行乐观插入（T2 · P5 的离线部分）。
 *
 * 这些用例锁住"行是事实、不是结论"：counts 全 0、activity idle；服务端到达即覆盖；
 * 30 s 未确认就退场；回滚要干净。
 */

const project = { id: "lifeos", name: "lifeos" };
const at = "2026-12-08T10:00:00.000Z";

function group(id, sessions) {
  return { project: { id, name: id, isDefault: id === "workspace" }, sessions };
}

function row(sessionId, overrides = {}) {
  return optimisticRowOf({ sessionId, agentId: "coder", project, text: "tegami", at, ...overrides });
}

test("T1 行形状：counts 全 0、activity idle、project/agent 归属正确", () => {
  const created = row("s-1");
  assert.equal(created.sessionId, "s-1");
  assert.equal(created.agentId, "coder");
  assert.equal(created.project.id, "lifeos");
  assert.deepEqual(created.counts, { user: 0, assistant: 0, toolResult: 0, system: 0, total: 0 });
  assert.equal(created.activity.state, "idle");
  assert.equal(created.time.lastActivityAt, at);
  assert.equal(created.task, null);
  assert.equal(created.peer, null);
});

test("T2 标题：压成一行，raw ≤60、display ≤50（与服务端同口径）", () => {
  const long = "第一行\n\n第二行 " + "长".repeat(80);
  const title = optimisticTitleOf(long);
  assert.equal(title.raw.includes("\n"), false);
  assert.equal(title.raw.length, TITLE_RAW_MAX);
  assert.equal(title.display.length, TITLE_DISPLAY_MAX);
  assert.equal(optimisticTitleOf("  你好  ").raw, "你好");
});

test("T3 插入：进所属项目组队首；同 session 不重复插", () => {
  const existing = { sessionId: "old", time: { lastActivityAt: "2026-12-01T00:00:00.000Z" } };
  const groups = [group("workspace", []), group("lifeos", [existing])];
  const created = row("s-1");
  const next = insertRow(groups, created);
  assert.equal(next[1].sessions[0].sessionId, "s-1");
  assert.equal(next[1].sessions[1].sessionId, "old");
  // 幂等
  const twice = insertRow(next, created);
  assert.equal(twice[1].sessions.filter((item) => item.sessionId === "s-1").length, 1);
});

test("T4 插入：项目组不存在时新建一个（isDefault 不猜）", () => {
  const next = insertRow([group("workspace", [])], row("s-1", { project: { id: "new-proj", name: "new" } }));
  assert.equal(next[0].project.id, "new-proj");
  assert.equal(next[0].project.isDefault, false);
  assert.equal(next.length, 2);
});

test("T5 回滚：removeRow 只移除那一条", () => {
  const groups = [group("lifeos", [row("s-1"), row("s-2")])];
  const next = removeRow(groups, "s-1");
  assert.deepEqual(next[0].sessions.map((item) => item.sessionId), ["s-2"]);
  // 不存在时保持原样
  assert.equal(removeRow(next, "nope")[0].sessions.length, 1);
});

test("T6 合并：服务端确认后以服务端为准，乐观条目退场", () => {
  const started = 1_000;
  const optimistic = new Map([["s-1", { row: row("s-1"), expiresAt: started + OPTIMISTIC_TTL_MS }]]);
  const serverRow = { ...row("s-1"), counts: { user: 1, assistant: 1, toolResult: 0, system: 0, total: 2 }, title: { raw: "服务端", display: "服务端" } };
  const merged = mergeServerRows({ agentId: "coder", server: [group("lifeos", [serverRow])], optimistic, now: started + 10 });
  assert.equal(merged.groups[0].sessions[0].title.display, "服务端");
  assert.equal(merged.optimistic.size, 0);
});

test("T7 合并：服务端还没包含它（列表先回来）→ 乐观行保留到过期", () => {
  const started = 1_000;
  const optimistic = new Map([["s-1", { row: row("s-1"), expiresAt: started + OPTIMISTIC_TTL_MS }]]);
  const merged = mergeServerRows({ agentId: "coder", server: [group("lifeos", [])], optimistic, now: started + 10 });
  assert.equal(merged.groups[0].sessions[0].sessionId, "s-1");
  assert.equal(merged.optimistic.size, 1);
  // 过期后不再保留
  const expired = mergeServerRows({ agentId: "coder", server: [group("lifeos", [])], optimistic, now: started + OPTIMISTIC_TTL_MS + 1 });
  assert.equal(expired.groups[0].sessions.length, 0);
  assert.equal(expired.optimistic.size, 0);
});

test("T8 合并：项目已从服务端消失 → 乐观行不复活那个项目", () => {
  const started = 1_000;
  const optimistic = new Map([["s-1", { row: row("s-1"), expiresAt: started + OPTIMISTIC_TTL_MS }]]);
  const merged = mergeServerRows({ agentId: "coder", server: [group("workspace", [])], optimistic, now: started + 10 });
  assert.equal(merged.groups.length, 1);
  assert.equal(merged.groups[0].project.id, "workspace");
  assert.equal(merged.optimistic.size, 0);
});

test("T9 合并：服务端行先到但标题与计数都空（还没命名）→ 乐观行继续显示，标题不闪白", () => {
  const started = 1_000;
  const optimistic = new Map([["s-1", { row: row("s-1"), expiresAt: started + OPTIMISTIC_TTL_MS }]]);
  const emptyServer = { ...row("s-1"), title: { raw: "", display: "" } };
  const merged = mergeServerRows({ agentId: "coder", server: [group("lifeos", [emptyServer])], optimistic, now: started + 10 });
  assert.equal(merged.groups[0].sessions.length, 1);
  assert.equal(merged.groups[0].sessions[0].title.display, "tegami");
  assert.equal(merged.optimistic.size, 1);
});

test("T10 合并：切 Agent —— A 的乐观行不画到 B 的列表上（条目随之丢弃）", () => {
  const started = 1_000;
  const optimistic = new Map([["s-1", { row: row("s-1"), expiresAt: started + OPTIMISTIC_TTL_MS }]]);
  const merged = mergeServerRows({ agentId: "reviewer", server: [group("lifeos", [])], optimistic, now: started + 10 });
  assert.equal(merged.groups[0].sessions.length, 0);
  assert.equal(merged.optimistic.size, 0);
});
