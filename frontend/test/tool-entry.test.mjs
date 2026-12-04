/**
 * 工具块取正文的 entryId 判据（0049-follow · 2026-12-04）。
 *
 * 缺陷现场：折叠模式下 blocks 是整轮合并块，第 2/N 条 assistant 里的工具块渲染在
 * 宿主消息（第一条 entry）下，旧实现用宿主 messageId 当 entryId → 后端
 * `tool_call_not_found` → 用户看到「这条记录里没有这个工具调用」。
 * 修法与思考块（0028 · R4）同族：原点（块自己的宿主 entry）优先。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { toolEntryIdOf } from "../src/api/tool-entry.ts";

test("有 origin → 用 origin.entryId（块自己的宿主 entry）", () => {
  assert.equal(
    toolEntryIdOf({ entryId: "entry-bbbb", blockIndex: 0 }, "entry-aaaa"),
    "entry-bbbb",
    "折叠模式下第二个 entry 的块，绝不能用渲染宿主的 id",
  );
});

test("无 origin（未折叠）→ 退回 messageId（两者本就同源）", () => {
  assert.equal(toolEntryIdOf(undefined, "entry-aaaa"), "entry-aaaa");
});

test("两者都没有 → undefined（不发请求）", () => {
  assert.equal(toolEntryIdOf(undefined, undefined), undefined);
});

test("origin.entryId 为空串 → 视为没有，退回 messageId", () => {
  assert.equal(toolEntryIdOf({ entryId: "", blockIndex: 0 }, "entry-aaaa"), "entry-aaaa");
});

test("messageId 为空串 → 视为没有（发出去必然 404）", () => {
  assert.equal(toolEntryIdOf(undefined, ""), undefined);
});

/* 活性：把判据退回"永远用 messageId"必须变红 */
test("活性：旧实现（无视 origin）在本缺陷场景下会取错", () => {
  const origin = { entryId: "entry-bbbb", blockIndex: 0 };
  const messageId = "entry-aaaa";
  const legacy = messageId; // 旧实现的取值
  assert.notEqual(legacy, toolEntryIdOf(origin, messageId), "新旧取值必须不同——否则本测试没锁住缺陷");
});
