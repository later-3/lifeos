import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GROUPS_TTL_MS,
  TAIL_MAX,
  TAIL_SCHEMA_VERSION,
  TAIL_TTL_MS,
  chooseTail,
  isGroupsUsable,
  isTailUsable,
  pruneKeysOf,
  tailKeyOf,
  tailRecordOf,
  worthPersisting,
} from "../frontend/src/api/session-store.ts";

/**
 * 会话尾窗持久化的纯逻辑（T2 · P2）。
 *
 * 每条断言都对应一个"缓存会不会把两个作用域搅在一起"的现场：
 * 跨 Agent、跨项目、过期、版本升级、超量。全部不依赖浏览器（规范 2.13：规则要能穷举）。
 */

const now = 1_700_000_000_000;

function tail(overrides = {}) {
  return tailRecordOf({
    agentId: "coder",
    projectId: "lifeos",
    sessionId: "s-1",
    at: now,
    messages: [{ role: "user", text: "hi", blocks: [] }],
    meta: { running: false },
    ...overrides,
  });
}

test("T1 键包含 agent + project + session，且 NUL 分隔不撞车", () => {
  assert.equal(tailKeyOf("a", "p", "s"), "a\u0000p\u0000s");
  // 缺项目时中间段为空，但仍唯一
  assert.equal(tailKeyOf("a", undefined, "s"), "a\u0000\u0000s");
  // 只是拼字符串会撞车的组合（"a/b" + "c" vs "a" + "b/c"）在 NUL 下不同
  assert.notEqual(tailKeyOf("a\u0000b", undefined, "c"), tailKeyOf("a", undefined, "b\u0000c"));
});

test("T2 跨 Agent 不串：同 sessionId、不同 agentId → 不可用", () => {
  const record = tail();
  assert.equal(isTailUsable(record, { agentId: "coder", sessionId: "s-1", now }), true);
  assert.equal(isTailUsable(record, { agentId: "reviewer", sessionId: "s-1", now }), false);
});

test("T3 跨项目不串：两边都知道且不同 → 不可用；记录不知道项目时不构成冲突", () => {
  const record = tail({ projectId: "lifeos" });
  assert.equal(isTailUsable(record, { agentId: "coder", sessionId: "s-1", projectId: "workspace", now }), false);
  assert.equal(isTailUsable(record, { agentId: "coder", sessionId: "s-1", projectId: "lifeos", now }), true);
  // 打开时还不知道项目（从通知/URL 直接进）→ 可以用
  assert.equal(isTailUsable(record, { agentId: "coder", sessionId: "s-1", now }), true);
  // 反过来：记录里没项目，调用方有项目 → 也接受（会话本身唯一）
  const unknownProject = tail({ projectId: undefined });
  assert.equal(isTailUsable(unknownProject, { agentId: "coder", sessionId: "s-1", projectId: "lifeos", now }), true);
});

test("T4 同一会话两条候选：精确项目优先，其次最新", () => {
  const exact = tail({ projectId: "lifeos", at: now - 10_000 });
  const unknown = tail({ projectId: undefined, at: now });
  assert.equal(chooseTail([unknown, exact], { agentId: "coder", sessionId: "s-1", projectId: "lifeos", now })?.key, exact.key);
  // 不知道项目时取最新
  assert.equal(chooseTail([unknown, exact], { agentId: "coder", sessionId: "s-1", now })?.key, unknown.key);
  // 没有可用候选
  assert.equal(chooseTail([], { agentId: "coder", sessionId: "s-1", now }), undefined);
});

test("T5 TTL：恰好到期仍可用，超过 1ms 不可用", () => {
  const record = tail();
  assert.equal(isTailUsable(record, { agentId: "coder", sessionId: "s-1", now: now + TAIL_TTL_MS }), true);
  assert.equal(isTailUsable(record, { agentId: "coder", sessionId: "s-1", now: now + TAIL_TTL_MS + 1 }), false);
});

test("T6 版本升级：旧 schemaVersion 一律不可用（缓存可重建，不做迁移）", () => {
  const record = { ...tail(), schemaVersion: TAIL_SCHEMA_VERSION - 1 };
  assert.equal(isTailUsable(record, { agentId: "coder", sessionId: "s-1", now }), false);
  // 提升常量后新记录仍然可用
  const newer = { ...tail(), schemaVersion: TAIL_SCHEMA_VERSION + 1 };
  assert.equal(isTailUsable(newer, { agentId: "coder", sessionId: "s-1", now, version: TAIL_SCHEMA_VERSION + 1 }), true);
});

test("T7 清理：过期 + 超出条数（按 at 保留最新 TAIL_MAX 条）", () => {
  const records = [];
  for (let index = 0; index < TAIL_MAX + 3; index += 1) {
    records.push(tail({ sessionId: `s-${index}`, at: now - index * 1000 }));
  }
  records.push(tail({ sessionId: "expired", at: now - TAIL_TTL_MS - 1 }));
  const keys = pruneKeysOf(records, { now });
  assert.equal(keys.includes(tailKeyOf("coder", "lifeos", "expired")), true);
  // 最旧的 3 条被淘汰
  for (const index of [TAIL_MAX, TAIL_MAX + 1, TAIL_MAX + 2]) {
    assert.equal(keys.includes(tailKeyOf("coder", "lifeos", `s-${index}`)), true, `s-${index} 应被淘汰`);
  }
  // 最新的那条永远不删
  assert.equal(keys.includes(tailKeyOf("coder", "lifeos", "s-0")), false);
});

test("T8 空数组不写缓存（写进去也只是一次空等）", () => {
  assert.equal(worthPersisting([]), false);
  assert.equal(worthPersisting(undefined), false);
  assert.equal(worthPersisting([{ role: "user" }]), true);
});

test("T9 groups 快照：版本 / agent / TTL 三条判据", () => {
  const record = { agentId: "coder", schemaVersion: TAIL_SCHEMA_VERSION, at: now, groups: [] };
  assert.equal(isGroupsUsable(record, { agentId: "coder", now }), true);
  assert.equal(isGroupsUsable(record, { agentId: "reviewer", now }), false);
  assert.equal(isGroupsUsable(record, { agentId: "coder", now: now + GROUPS_TTL_MS + 1 }), false);
  assert.equal(isGroupsUsable({ ...record, schemaVersion: 0 }, { agentId: "coder", now }), false);
  assert.equal(isGroupsUsable({ ...record, groups: undefined }, { agentId: "coder", now }), false);
});

test("T10 记录的 messages 必须是数组（损坏记录不采用）", () => {
  const record = { ...tail(), messages: undefined };
  assert.equal(isTailUsable(record, { agentId: "coder", sessionId: "s-1", now }), false);
});
