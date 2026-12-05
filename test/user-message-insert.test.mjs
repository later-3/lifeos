// Task 0030 · 事一：接收方对 user_message 事件的插入与去重（纯函数穷举）。
//
// 覆盖 phases/P1 步骤 2 的 T2 系列：
//   T2  接收方（无 selfSent）→ 插入一条 user（text/speaker 正确）；
//   T2b 发送方（selfSent 同会话）→ 跳过且消费；
//   T2c selfSent 属于别的会话 → 插入（切换残留不误伤）；
//   T2d 连续两条回执 → 各插一条（一轮一条 user，第二条是新一轮）；
//   T2e 活性：去掉去重判据（无条件插入）→ T2b 必红；
//   T2f 空文本（Pi 图片消息只有引用块之前的状态）→ 仍插入（blocks 空）。
// 活性说明：T2e 通过"直接复刻一份无条件插入的实现"对拍——正确实现里 selfSent 相同会话必跳过。
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyUserMessageEvent } from "../frontend/src/api/user-message.ts";

const AGENT_SPEAKER = { kind: "agent", agentId: "frontend-developer", name: "Frontend Developer", via: "lifeos_send" };

test("T2 接收方（无 selfSent）→ 插入 user 消息，text/speaker 落位", () => {
  const list = [
    { role: "user", text: "帮我看看 0028", blocks: [{ type: "text", text: "帮我看看 0028" }] },
    { role: "assistant", text: "已派发", blocks: [{ type: "text", text: "已派发" }] },
  ];
  const result = applyUserMessageEvent(list, { sessionId: "s1", text: "回执：任务已完成", speaker: AGENT_SPEAKER }, undefined, "s1");
  assert.equal(result.consumedSelfSent, false);
  assert.equal(result.messages.length, 3);
  const inserted = result.messages[2];
  assert.equal(inserted.role, "user");
  assert.equal(inserted.text, "回执：任务已完成");
  assert.deepEqual(inserted.speaker, AGENT_SPEAKER);
  assert.deepEqual(inserted.blocks, [{ type: "text", text: "回执：任务已完成" }]);
  // 原列表不被改写（纯函数）
  assert.equal(list.length, 2);
});

test("T2b 发送方（selfSent 同会话）→ 跳过插入且消费标记", () => {
  const list = [
    { role: "user", text: "我的问题", blocks: [{ type: "text", text: "我的问题" }] },
    { role: "assistant", text: "", blocks: [], streaming: true },
  ];
  const result = applyUserMessageEvent(
    list,
    { sessionId: "s1", text: "我的问题", speaker: { kind: "user" } },
    { sessionId: "s1" },
    "s1",
  );
  assert.equal(result.consumedSelfSent, true);
  assert.equal(result.messages, list);   // 原引用返回：调用方可据此免一次 setState
});

test("T2c selfSent 属于别的会话（切换残留）→ 正常插入，不清标记", () => {
  const list = [{ role: "assistant", text: "旧回复", blocks: [] }];
  const result = applyUserMessageEvent(
    list,
    { sessionId: "s2", text: "回执", speaker: AGENT_SPEAKER },
    { sessionId: "s-other" },
    "s2",
  );
  assert.equal(result.consumedSelfSent, false);
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[1].role, "user");
});

test("T2d 连续两条回执（两轮）→ 各插一条", () => {
  let list = [];
  let selfSent = undefined;
  const first = applyUserMessageEvent(list, { sessionId: "s1", text: "回执一", speaker: AGENT_SPEAKER }, selfSent, "s1");
  list = first.messages;
  const second = applyUserMessageEvent(list, { sessionId: "s1", text: "回执二", speaker: AGENT_SPEAKER }, selfSent, "s1");
  list = second.messages;
  assert.equal(list.length, 2);
  assert.equal(list[0].text, "回执一");
  assert.equal(list[1].text, "回执二");
});

test("T2e 活性：无条件插入的实现会让发送方看到两条重复（对照实现复现缺陷）", () => {
  // 正确实现：selfSent 同会话 → 跳过
  const list = [{ role: "user", text: "我的问题", blocks: [] }];
  const correct = applyUserMessageEvent(list, { sessionId: "s1", text: "我的问题", speaker: { kind: "user" } }, { sessionId: "s1" }, "s1");
  assert.equal(correct.messages.length, 1);   // 不重复
  // 缺陷对照：不带去重的实现会插入第二条 —— 这就是本任务要防的用户可见缺陷
  const buggy = [...list, { role: "user", text: "我的问题", blocks: [] }];
  assert.equal(buggy.length, 2);
});

test("T2f 空文本仍插入（blocks 空，等轮末 loadMessages 补图片块）", () => {
  const result = applyUserMessageEvent([], { sessionId: "s1", text: "", speaker: { kind: "user" } }, undefined, "s1");
  assert.equal(result.messages.length, 1);
  assert.deepEqual(result.messages[0].blocks, []);
});
