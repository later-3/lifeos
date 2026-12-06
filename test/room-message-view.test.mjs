// 房间消息投影的穷举（Task 0002 返工：呈现层复用 MessageView，这里锁数据转换）。
// 活性：把 roomMessageViewOf 的 agent 分支改回 system（旧 RoomTimelineLine 形态），RMV-2 必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { roomMessageViewOf, roomProcessOf } from "../frontend/src/api/room-message-view.ts";

test("RMV-1 user 发言 → speech role=user（右气泡），blocks 缺席时 body 转单个 text 块", () => {
  const view = roomMessageViewOf({ id: "m1", at: "2026-12-06T10:00:00.000Z", authorKind: "user", authorId: "xu", body: "大家看一下" });
  assert.deepEqual(view, {
    kind: "speech", id: "m1", role: "user",
    blocks: [{ type: "text", text: "大家看一下" }],
    at: Date.parse("2026-12-06T10:00:00.000Z"), authorId: "xu",
  });
});

test("RMV-2 agent 发言 → speech role=assistant（左卡片），不是 system（返工的回归锁）", () => {
  const view = roomMessageViewOf({ id: "m2", at: "2026-12-06T10:01:00.000Z", authorKind: "agent", authorId: "coder", body: "收到" });
  assert.equal(view.kind, "speech");
  assert.equal(view.role, "assistant", "agent 发言必须是 assistant 卡片（MessageView），不是纯文本行");
  assert.equal(view.authorId, "coder");
});

test("RMV-3 system → system 行（完成/回执/delegate 事实），body 原样", () => {
  const view = roomMessageViewOf({ id: "m3", at: "2026-12-06T10:02:00.000Z", authorKind: "system", authorId: "coder", body: "[Coder 完成了 task 0001：x]" });
  assert.deepEqual(view, { kind: "system", id: "m3", body: "[Coder 完成了 task 0001：x]", at: Date.parse("2026-12-06T10:02:00.000Z") });
});

test("RMV-4 blocks 带了就用（不与 body 重复转换）；mention 透传", () => {
  const blocks = [
    { type: "thinking", text: "想一下" },
    { type: "text", text: "结论" },
  ];
  const view = roomMessageViewOf({
    id: "m4", at: "2026-12-06T10:03:00.000Z", authorKind: "agent", authorId: "coder",
    body: "结论", blocks,
    mention: { agentId: "reviewer", sessionId: "s9", via: "new" },
  });
  assert.equal(view.kind, "speech");
  if (view.kind !== "speech") return;
  assert.equal(view.blocks, blocks, "带 blocks 时原样透传（同一引用）");
  assert.equal(view.mentionAgentId, "reviewer");
});

test("RMV-5 非法时间 → at 缺席（不编时间）", () => {
  const view = roomMessageViewOf({ id: "m5", at: "不是时间", authorKind: "user", authorId: "xu", body: "hi" });
  assert.equal(view.kind, "speech");
  if (view.kind !== "speech") return;
  assert.equal(view.at, undefined);
});

test("RMV-6 roomProcessOf：有过程才返回；textIndexes = 最后一个非空 text 块", () => {
  const blocks = [
    { type: "thinking", text: "想一下" },
    { type: "toolCall", name: "read", arguments: {}, result: "ok" },
    { type: "text", text: "" },            // 空 text 不算最终回复
    { type: "text", text: "最终结论" },
  ];
  const process = roomProcessOf(blocks);
  assert.deepEqual(process, { stats: { tools: 1, thinking: 1 }, textIndexes: [3] });
});

test("RMV-7 roomProcessOf：纯文本（无工具无思考）→ undefined（不折叠）", () => {
  assert.equal(roomProcessOf([{ type: "text", text: "只有一句话" }]), undefined);
});

test("RMV-8 roomProcessOf：有过程但没有任何非空 text → textIndexes 空（正文区空，不编）", () => {
  const process = roomProcessOf([
    { type: "toolCall", name: "bash", arguments: {}, result: "done" },
  ]);
  assert.deepEqual(process, { stats: { tools: 1, thinking: 0 }, textIndexes: [] });
});
