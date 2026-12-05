// Task 0056 · 房间时间线纯函数穷举（backend 2.7 / architecture 2.5）。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lastAssistantSummaryOf, markTurnTimelineWritten, timelineDoneLine, timelineErrorLine,
} from "../src/room-timeline.ts";

const managerOf = (branch) => ({ getBranch: () => branch });

const assistantEntry = (text, extra = {}) => ({
  type: "message",
  ...extra,
  message: { role: "assistant", content: [{ type: "text", text }] },
});

test("lastAssistantSummaryOf：末条 assistant 文本、压空白单行", () => {
  const branch = [
    { type: "message", message: { role: "user", content: [{ type: "text", text: "问题" }] } },
    assistantEntry("第一行\n\n第二行   带多  空格"),
  ];
  assert.equal(lastAssistantSummaryOf(managerOf(branch)), "第一行 第二行 带多 空格");
});

test("lastAssistantSummaryOf：多 text 块拼接后压空白", () => {
  const branch = [assistantEntry("甲"), {
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "前半" }, { type: "text", text: "后半" }] },
  }];
  assert.equal(lastAssistantSummaryOf(managerOf(branch)), "前半 后半");
});

test("lastAssistantSummaryOf：末条 assistant 无 text（纯工具轮）→ 往前找上一条", () => {
  const branch = [
    assistantEntry("有文本的那条"),
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "t1" }] } },
  ];
  assert.equal(lastAssistantSummaryOf(managerOf(branch)), "有文本的那条");
});

test("lastAssistantSummaryOf：没有 assistant → 空串（宁可少一句，不编一句）", () => {
  assert.equal(lastAssistantSummaryOf(managerOf([{ type: "message", message: { role: "user", content: [{ type: "text", text: "x" }] } }])), "");
  assert.equal(lastAssistantSummaryOf(managerOf([])), "");
});

test("lastAssistantSummaryOf：超宽截断到 60 字 + 省略号（与 0052 注入摘要同宽）", () => {
  const long = "字".repeat(80);
  const out = lastAssistantSummaryOf(managerOf([assistantEntry(long)]));
  assert.equal(out.length, 61, "60 字 + 省略号");
  assert.ok(out.endsWith("…"));
});

test("timelineDoneLine 四态：带/不带 taskId、带/不带摘要", () => {
  assert.equal(timelineDoneLine("coder", "0054", "接口全绿"), "[coder 完成了 task 0054：接口全绿]");
  assert.equal(timelineDoneLine("coder", "", "接口全绿"), "[coder 完成了：接口全绿]");
  assert.equal(timelineDoneLine("coder", "0054", ""), "[coder 完成了 task 0054]");
  assert.equal(timelineDoneLine("coder", "", ""), "[coder 完成了]");
});

test("timelineErrorLine：带 kind；空 kind 回退 unknown（不猜不出空括号）", () => {
  assert.equal(timelineErrorLine("coder", "timeout"), "[coder 失败了：timeout]");
  assert.equal(timelineErrorLine("coder", ""), "[coder 失败了：unknown]");
});

test("markTurnTimelineWritten：首次 true、重复 false（幂等去重）", () => {
  assert.equal(markTurnTimelineWritten("a", "s1", "turn-1"), true, "首次该写");
  assert.equal(markTurnTimelineWritten("a", "s1", "turn-1"), false, "同 turnId 重复不该写");
  assert.equal(markTurnTimelineWritten("a", "s1", "turn-2"), true, "不同 turnId 各自首次");
  assert.equal(markTurnTimelineWritten("a", "s2", "turn-1"), true, "不同会话各自首次");
  assert.equal(markTurnTimelineWritten("b", "s1", "turn-1"), true, "不同 agent 各自首次");
});
