// 排队区的前端契约（E-6 事件分流）：纯函数层的穷举 + 活跃性验证。
//
// 为什么单独测 routeEvent：`queue_changed` 带 sessionId，很容易被"细节级只属于焦点会话"
// 那条规则吃掉（丢给别的标签就看不见队列了）；分流规则写成纯函数才能穷举。
import { test } from "node:test";
import assert from "node:assert/strict";
import { routeEvent } from "../frontend/src/api/event-router.ts";
import { applyQueueSnapshot, emptyRunFacts, applyRunEvent } from "../frontend/src/api/run-facts.ts";

const QUEUE_CHANGED = {
  seq: 10,
  type: "queue_changed",
  agentId: "coder",
  sessionId: "s1",
  items: [{ id: "q-1", text: "排队一条", from: { kind: "user" }, createdAt: "2026-11-30T00:00:00.000Z" }],
};

test("E-6 queue_changed 分流成 queue-changed 动作（不进消息管道、不触发列表重取）", () => {
  const actions = routeEvent(QUEUE_CHANGED, { agentId: "coder", sessionId: "s1", visible: true }, 0);
  assert.equal(actions.length, 1, "只产生一个动作（不能顺带 refresh-groups）");
  const action = actions[0];
  assert.equal(action.kind, "queue-changed");
  if (action.kind !== "queue-changed") return;
  assert.equal(action.agentId, "coder");
  assert.equal(action.sessionId, "s1");
  assert.equal(action.items.length, 1);
});

test("E-2 别的会话的队列也收（不做焦点过滤）——但只作用在自己的 sessionId 上", () => {
  /*
   * 为什么不做焦点过滤：用户可能在另一个标签里看着这条会话；
   * 而 `row` 补丁同样不做焦点过滤（同一个理由：列表里每一行都要更新）。
   * 关键保证是"只替换它自己的那个 sessionId"，不会串到当前会话。
   */
  const actions = routeEvent(QUEUE_CHANGED, { agentId: "coder", sessionId: "OTHER", visible: true }, 0);
  assert.equal(actions[0]?.kind, "queue-changed");
  if (actions[0]?.kind !== "queue-changed") return;
  assert.equal(actions[0].sessionId, "s1", "带的是事件自己的 sessionId，不是焦点那个");
  assert.notEqual(actions[0].sessionId, "OTHER");
});

test("活性：把 queue_changed 从分流里删掉 → 它会被当成细节级丢掉（本用例必须失败）", () => {
  /*
   * 这条用"缺少 items 时怎么走"来反向验证分支确实存在：
   * 没有 items 的 queue_changed 必须是 drop，而不是落进下面的细节级分支
   * （落进去的话，非焦点会话会被 `other-session` 丢掉，焦点会话会被塞进消息管道）。
   */
  const malformed = { seq: 11, type: "queue_changed", agentId: "coder", sessionId: "s1" };
  const actions = routeEvent(malformed, { agentId: "coder", sessionId: "s1", visible: true }, 0);
  assert.equal(actions[0]?.kind, "drop", "缺 items → 丢弃，绝不进消息管道");
});

test("基线之前（快照之前重放）的 queue_changed 被丢弃", () => {
  const actions = routeEvent(QUEUE_CHANGED, { agentId: "coder", sessionId: "s1", visible: true }, 99);
  assert.equal(actions[0]?.kind, "drop");
  if (actions[0]?.kind === "drop") assert.equal(actions[0].reason, "stale");
});

test("E-1/E-5 队列快照落到 run-facts：按会话分开、整体替换", () => {
  let facts = emptyRunFacts();
  facts = applyQueueSnapshot(facts, "s1", [
    { id: "q-1", text: "第一条", from: { kind: "user" }, createdAt: "2026-11-30T00:00:00.000Z" },
  ]);
  facts = applyQueueSnapshot(facts, "s2", [
    { id: "q-2", text: "另一个会话", from: { kind: "agent", agentId: "architect" }, createdAt: "2026-11-30T00:00:01.000Z" },
  ]);
  assert.equal(facts.queue.s1?.length, 1);
  assert.equal(facts.queue.s2?.length, 1, "两个会话各自一份（E-2 的实际生效处）");
  assert.equal(facts.queue.s1?.[0]?.text, "第一条");

  facts = applyQueueSnapshot(facts, "s1", []);
  assert.equal(facts.queue.s1, undefined, "s1 清掉");
  assert.equal(facts.queue.s2?.length, 1, "清 s1 不影响 s2");
});

test("turn 事件不再影响队列（旧实现会顺手清空）", () => {
  let facts = emptyRunFacts();
  facts = applyQueueSnapshot(facts, "s1", [
    { id: "q-1", text: "第一条", from: { kind: "user" }, createdAt: "2026-11-30T00:00:00.000Z" },
  ]);
  facts = applyRunEvent(facts, { sessionId: "s1", type: "turn", turnId: "t2", state: "done" }, 5);
  assert.equal(facts.queue.s1?.length, 1, "回合结束后队列不由前端擅自清空");
});
