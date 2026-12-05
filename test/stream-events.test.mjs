import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_RESULT_CHARS, toStreamEvent, toolResultText, MAX_TOOL_IMAGES, toolResultImages } from "../src/stream-events.ts";

/**
 * 流事件映射的判据：只映射"会话区要实时画的东西"，未知类型一律 undefined（不猜、不造）。
 * 事实源仍是会话 JSONL（run 结束后前端全量刷新），所以这里允许工具结果截断（有 truncated 标记）。
 */

const update = (assistantMessageEvent) => ({ type: "message_update", assistantMessageEvent });

test("思考/文本增量 → thinking / delta（带 contentIndex 槽位）", () => {
  assert.deepEqual(toStreamEvent(update({ type: "thinking_start", contentIndex: 0 })), { type: "thinking", index: 0, text: "" });
  assert.deepEqual(toStreamEvent(update({ type: "thinking_delta", contentIndex: 0, delta: "先看目录" })), { type: "thinking", index: 0, text: "先看目录" });
  assert.deepEqual(toStreamEvent(update({ type: "thinking_end", contentIndex: 0 })), { type: "thinking_end", index: 0 });
  assert.deepEqual(toStreamEvent(update({ type: "text_delta", contentIndex: 1, delta: "好了" })), { type: "delta", index: 1, text: "好了" });
});

test("工具调用在 toolcall_end 才发布（缺 id/name 就不发，避免画半个壳）", () => {
  assert.deepEqual(
    toStreamEvent(update({ type: "toolcall_end", contentIndex: 2, toolCall: { id: "call_1", name: "read", arguments: { path: "a.md" } } })),
    { type: "tool_call", index: 2, id: "call_1", name: "read", arguments: { path: "a.md" } },
  );
  assert.equal(toStreamEvent(update({ type: "toolcall_end", contentIndex: 2, toolCall: { name: "read" } })), undefined);
  assert.equal(toStreamEvent(update({ type: "toolcall_delta", contentIndex: 2, delta: "{" })), undefined);
});

test("工具结果：取 text 块、带 isError/durationMs；超长截断并标记", () => {
  const result = { content: [{ type: "text", text: "第一行" }, { type: "image", data: "…" }, { type: "text", text: "第二行" }] };
  assert.deepEqual(
    toStreamEvent({ type: "tool_execution_end", toolCallId: "call_1", result, isError: false, durationMs: 1234 }),
    { type: "tool_result", id: "call_1", isError: false, text: "第一行\n第二行", truncated: false, durationMs: 1234 },
  );
  assert.equal(toolResultText("裸字符串").text, "裸字符串");
  const long = toolResultText({ content: [{ type: "text", text: "x".repeat(MAX_RESULT_CHARS + 10) }] });
  assert.equal(long.truncated, true);
  assert.equal(long.text.length, MAX_RESULT_CHARS);
});

test("消息边界：assistant message_start/end 带段键，非 assistant 不产生段", () => {
  assert.deepEqual(
    toStreamEvent({ type: "message_start", message: { role: "assistant", timestamp: 1000 } }),
    { type: "message_start", segment: "msg-1000" },
  );
  assert.deepEqual(
    toStreamEvent({ type: "message_end", message: { role: "assistant", timestamp: 1000 } }),
    { type: "message_end", segment: "msg-1000" },
  );
  /*
   * Task 0030 契约变更：user 的 message_start 不再丢弃，映射成 `user_message`（回执/排队下发
   * 的 user 消息要能实时画到接收方）。旧断言是「user → undefined」，已按新契约改写；
   * 其余非 assistant role（toolResult）照旧 undefined。
   */
  assert.deepEqual(
    toStreamEvent({ type: "message_start", message: { role: "user", timestamp: 1001, content: "回执文本" } }, { kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send" }),
    { type: "user_message", text: "回执文本", speaker: { kind: "agent", agentId: "coder", name: "Coder", via: "lifeos_send" } },
  );
  assert.equal(toStreamEvent({ type: "message_end", message: { role: "user", timestamp: 1001 } }), undefined);
  assert.equal(toStreamEvent({ type: "message_end", message: { role: "toolResult", timestamp: 1002 } }), undefined);
});

/*
 * Task 0030 · T1 系列：user_message 映射的边界。
 * 活性：把 `toStreamEvent` 里 user 分支改回 `return undefined`，本组用例必红。
 */
test("T1 user message_start → user_message（string content 直取，缺 speaker 回落 user）", () => {
  assert.deepEqual(
    toStreamEvent({ type: "message_start", message: { role: "user", content: "执行完成，已提交" } }),
    { type: "user_message", text: "执行完成，已提交", speaker: { kind: "user" } },
  );
});

test("T1b 块数组 content 只拼 text 块（图片不进事件，轮末 loadMessages 会带上）", () => {
  const message = { role: "user", content: [{ type: "text", text: "第一段" }, { type: "image", data: "…", mimeType: "image/png" }, { type: "text", text: "第二段" }] };
  assert.deepEqual(
    toStreamEvent({ type: "message_start", message }, { kind: "user" }),
    { type: "user_message", text: "第一段第二段", speaker: { kind: "user" } },
  );
});

test("T1c 非 user/assistant 的 message_start、无 message、非对象，照旧 undefined", () => {
  assert.equal(toStreamEvent({ type: "message_start", message: { role: "toolResult" } }), undefined);
  assert.equal(toStreamEvent({ type: "message_start", message: {} }), undefined);
  assert.equal(toStreamEvent({ type: "message_start" }), undefined);
  assert.equal(toStreamEvent("不是对象"), undefined);
});

test("message_update 的内容事件带段键；同一段内 contentIndex 不跨段", () => {
  assert.deepEqual(
    toStreamEvent({ type: "message_update", message: { role: "assistant", timestamp: 2000 }, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a" } }),
    { type: "delta", index: 0, text: "a", segment: "msg-2000" },
  );
  assert.deepEqual(
    toStreamEvent({ type: "message_update", message: { role: "assistant", timestamp: 3000 }, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "b" } }),
    { type: "thinking", index: 0, text: "b", segment: "msg-3000" },
  );
});

test("工具执行 start/update 映射 running；end 才映射结果", () => {
  assert.deepEqual(
    toStreamEvent({ type: "tool_execution_start", toolCallId: "x", toolName: "read", args: { path: "a" } }),
    { type: "tool_start", id: "x", name: "read", arguments: { path: "a" } },
  );
  assert.deepEqual(
    toStreamEvent({ type: "tool_execution_update", toolCallId: "x", toolName: "read", partialResult: { text: "…" } }),
    { type: "tool_update", id: "x" },
  );
});

/*
 * Task 0034 · P1 · T-A2 / T-A2b：工具执行中的进度要带上"对端会话 id"。
 *
 * 为什么需要（用户 2026-11-23 报"查看对话过程按钮又没了"）：`lifeos_ask` 在跑的
 * 那 10–30 分钟里，`tool_result` 还没落地 → 前端拿不到 `peerSessionId` → 按钮不存在。
 * 工具在拿到 sessionId 后会调 `onUpdate({ details: { sessionId } })`，
 * 这里把它从 `partialResult.details` 里搬出来（不解析内容文本、不猜）。
 */
test("T-A2 工具执行中的进度带对端会话 id（从 partialResult.details 搬，不猜）", () => {
  assert.deepEqual(
    toStreamEvent({
      type: "tool_execution_update", toolCallId: "c1", toolName: "lifeos_ask",
      partialResult: { content: [{ type: "text", text: "正在与 coder 对话" }], details: { agent: "coder", sessionId: "abc-123" } },
    }),
    { type: "tool_update", id: "c1", peerSessionId: "abc-123" },
  );
});

test("T-A2b 没有 details / details 里没有 sessionId → 只给 {type,id}，不带字段也不报错", () => {
  assert.deepEqual(
    toStreamEvent({ type: "tool_execution_update", toolCallId: "c2", toolName: "read", partialResult: { text: "…" } }),
    { type: "tool_update", id: "c2" },
  );
  assert.deepEqual(
    toStreamEvent({ type: "tool_execution_update", toolCallId: "c3", toolName: "lifeos_ask", partialResult: { details: { agent: "coder" } } }),
    { type: "tool_update", id: "c3" },
  );
  assert.deepEqual(
    toStreamEvent({ type: "tool_execution_update", toolCallId: "c4", toolName: "lifeos_ask", partialResult: { details: { sessionId: "" } } }),
    { type: "tool_update", id: "c4" },
  );
});

test("不关心的事件一律 undefined（生命周期/队列不该变成界面事件）", () => {
  /*
   * 注意：**`compaction_start/end` 在 Task 0041 · P2 之后不再是"不关心"** ——
   * 它们现在会映射成 `{ type: "compaction", phase, reason, ... }`，
   * 因为压缩必须对用户可见（实测代价见 Task 0041 `01-background.md` §2：
   * 一个会话因该压不压连续 6 轮被截断，而用户完全不知道是压缩问题）。
   * 它们自己的映射断言在 `test/compaction-events.test.mjs`。
   */
  for (const event of [
    { type: "agent_start" }, { type: "agent_end", messages: [] }, { type: "turn_start" },
    { type: "bash_execution_update", delta: "…" }, { type: "message_start", message: {} },
    { type: "message_update" }, { type: "message_update", assistantMessageEvent: { type: "done" } },
    {}, undefined, null,
  ]) {
    assert.equal(toStreamEvent(event), undefined, JSON.stringify(event));
  }
});


test("自动重试也映射（界面上要能显示失败原因与第几次）", () => {
  assert.deepEqual(
    toStreamEvent({ type: "auto_retry_start", attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage: "Request timed out." }),
    { type: "retrying", attempt: 2, maxAttempts: 3, delayMs: 4000, message: "Request timed out." },
  );
  assert.deepEqual(toStreamEvent({ type: "auto_retry_end", success: false }), { type: "retry_end", success: false });
  // Task 0007 · A1：attempt / finalError 必须透出 —— Pi CLI 用它们说
  // "Retry failed after N attempts: <原因>"（interactive-mode.ts:3768），我们此前把这两个字段丢了。
  assert.deepEqual(
    toStreamEvent({ type: "auto_retry_end", success: false, attempt: 3, finalError: "Connection error." }),
    { type: "retry_end", success: false, attempt: 3, finalError: "Connection error." },
  );
  // 成功时也不丢（调用方自己决定要不要用），但空串不落字段
  assert.deepEqual(
    toStreamEvent({ type: "auto_retry_end", success: true, attempt: 1, finalError: "" }),
    { type: "retry_end", success: true, attempt: 1 },
  );
  // 缺字段时给安全默认值（不崩、不造假）
  assert.deepEqual(toStreamEvent({ type: "auto_retry_start" }), { type: "retrying", attempt: 0, maxAttempts: 0, delayMs: 0, message: "" });
});

test("工具结果里的图片：按 image 块提取，非图片与超大图跳过，张数有上限", () => {
  const png = { type: "image", data: "A".repeat(400), mimeType: "image/png" };
  const got = toolResultImages({ content: [{ type: "text", text: "Read image file" }, png] });
  assert.deepEqual(got, [{ data: png.data, mimeType: "image/png" }]);
  // 非图片块 / 非法 mime / 缺字段都不算
  assert.deepEqual(toolResultImages({ content: [{ type: "text", text: "x" }, { type: "image", data: "A", mimeType: "text/plain" }, { type: "image" }] }), []);
  // 张数上限
  const many = toolResultImages({ content: Array.from({ length: MAX_TOOL_IMAGES + 3 }, () => png) });
  assert.equal(many.length, MAX_TOOL_IMAGES);
  // 非数组内容安全返回空
  assert.deepEqual(toolResultImages("plain string"), []);
});

test("tool_execution_end 把图片带进事件（否则界面永远看不到 read 的图）", () => {
  const png = { type: "image", data: "A".repeat(400), mimeType: "image/png" };
  const event = toStreamEvent({
    type: "tool_execution_end", toolCallId: "c1", isError: false,
    result: { content: [{ type: "text", text: "Read image file [image/png]" }, png] },
  });
  assert.equal(event.type, "tool_result");
  assert.match(event.text, /Read image file/);
  assert.deepEqual(event.images, [{ data: png.data, mimeType: "image/png" }]);
});
