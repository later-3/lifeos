// 定时唤醒的署名（Task T3 · f-97foptuixy5f）——纯函数穷举。
//
// 锁的五件事：
//  1. schedule 消息的署名是「定时任务 S1」，不是查看者（旧实现会静默回落成「我」）；
//  2. 未知 kind 不冒充「我」（本仓禁止静默回落；宁可没有名字）；
//  2b. **batch（TurnOrigin 第四型）显式不带署名**——同为“不冒充”，但不是“未知”
//      （后端 message-author.ts:45 同口径；旧前端会显示成「我」，刻意的行为变更）；
//  3. 引用前缀按真实来源写（定时任务 S1 说：），复制链不带前缀（原样复制）；
//  4. 队列项的来源标签与「可编辑/可立即发送」判定：定时项两条动作收起，其余来源不变。
import { test } from "node:test";
import assert from "node:assert/strict";
import { authorOfMessage } from "../src/api/user-message.ts";
import { quoteDraftOf } from "../src/api/selection-quote.ts";
import { queueOriginLabel, queueItemEditable } from "../src/api/run-facts.ts";

const VIEWER = { id: "u1", name: "Xu Later" };
const SCHEDULE_SPEAKER = { kind: "schedule", scheduleId: "sch-1", itemId: "S1" };

test("speaker=schedule → 署名「定时任务 S1」；不再是当前查看者", () => {
  assert.deepEqual(
    authorOfMessage(undefined, SCHEDULE_SPEAKER, VIEWER, true),
    { kind: "schedule", id: "sch-1", name: "定时任务 S1" },
  );
});

test("后端 author=schedule（新契约）优先于 speaker，原样透出", () => {
  const author = { kind: "schedule", id: "sch-1", name: "定时任务 S1" };
  assert.deepEqual(authorOfMessage(author, SCHEDULE_SPEAKER, VIEWER, true), author);
});

test("未知 speaker kind 不回落成「我」：没有名字也不冒充查看者", () => {
  // 运行时的老/未来数据：类型外，但读侧必须扛住（这正是旧实现出错的地方）
  assert.equal(authorOfMessage(undefined, { kind: "pipeline" }, VIEWER, true), undefined);
});

test("batch（合并轮，TurnOrigin 第四型）显式不带署名：与后端 message-author 同口径", () => {
  // 一批消息来自多个发起方，用一个 author 代表 = 把集合说成一个人（后端注释的原话）
  const batch = { kind: "batch", origins: [{ kind: "user" }, { kind: "agent", agentId: "architect" }] };
  assert.equal(authorOfMessage(undefined, batch, VIEWER, true), undefined);
  // 旧前端会把它回落成「我」｜这是**刻意的行为变更**：不是“未知 kind”碰巧挡住的
  assert.equal(authorOfMessage(undefined, { kind: "batch", origins: [] }, VIEWER, true), undefined);
});

test("guest speaker 不变（访客仍显示访客的名字）", () => {
  assert.deepEqual(
    authorOfMessage(undefined, { kind: "guest", userId: "g-1", username: "小明" }, VIEWER, true),
    { kind: "guest", id: "g-1", name: "小明" },
  );
  // 没名字时回落 userId（不空着）
  assert.deepEqual(
    authorOfMessage(undefined, { kind: "guest", userId: "g-1" }, VIEWER, true),
    { kind: "guest", id: "g-1", name: "g-1" },
  );
});

test("agent speaker 不变", () => {
  assert.deepEqual(
    authorOfMessage(undefined, { kind: "agent", agentId: "coder", name: "coder" }, VIEWER, true),
    { kind: "agent", id: "coder", name: "coder" },
  );
});

test("普通用户消息（无 author / 无 speaker）仍回落当前查看者", () => {
  assert.deepEqual(authorOfMessage(undefined, undefined, VIEWER, true), { kind: "user", id: "u1", name: "Xu Later" });
  // 显式 kind:user 的 speaker 也走回落（"我"的那一轮）
  assert.deepEqual(authorOfMessage(undefined, { kind: "user" }, VIEWER, true), { kind: "user", id: "u1", name: "Xu Later" });
  // assistant 消息的查看者身份是当前 Agent（不变）
  assert.deepEqual(authorOfMessage(undefined, undefined, { id: "architect", name: "Architect" }, false), { kind: "agent", id: "architect", name: "Architect" });
});

test("引用定时消息：前缀「定时任务 S1 说：」，不是「我说：」", () => {
  assert.equal(
    quoteDraftOf("该喝水了", { kind: "schedule", name: "定时任务 S1" }),
    "定时任务 S1 说：“该喝水了”\n→ ",
  );
});

test("引用两侧消息的前缀不变（回归）", () => {
  assert.equal(quoteDraftOf("用户的话", "user"), "我说：“用户的话”\n→ ");
  assert.equal(quoteDraftOf("Agent 的话", "assistant"), "你说：“Agent 的话”\n→ ");
});

test("队列来源标签：user/agent/guest/schedule 各说各的，未知不叫「我」", () => {
  assert.equal(queueOriginLabel({ kind: "user" }), "我");
  assert.equal(queueOriginLabel({ kind: "agent", agentId: "architect", name: "Architect" }), "Architect");
  assert.equal(queueOriginLabel({ kind: "agent", agentId: "architect" }), "architect");
  assert.equal(queueOriginLabel({ kind: "guest", userId: "g-1", username: "小明" }), "小明");
  assert.equal(queueOriginLabel({ kind: "schedule", scheduleId: "sch-1", itemId: "S1" }), "定时任务 S1");
  assert.equal(queueOriginLabel({ kind: "pipeline" }), "未知来源");
});

test("队列动作：定时项不可编辑 / 不可立即发送；用户与 Agent 项不变", () => {
  const schedule = { kind: "schedule", scheduleId: "sch-1", itemId: "S1" };
  assert.equal(queueItemEditable(schedule), false);
  for (const from of [{ kind: "user" }, { kind: "agent", agentId: "architect" }]) {
    assert.equal(queueItemEditable(from), true, `${from.kind} 项仍可编辑/立即发送（现有行为不变）`);
  }
});
