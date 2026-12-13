// 消息作者解析（Task 0012 · D12b）的穷举测试。
//
// 锁什么：主人看访客会话时，访客那条必须显示**访客**；主人自己的消息仍是自己；
// 老数据（没有 author）不能回归成"全都显示成我"——老 speaker 的 agent / guest 两支继续生效。
import { test } from "node:test";
import assert from "node:assert/strict";
import { authorOfMessage } from "../frontend/src/api/user-message.ts";

const owner = { id: "xu-later", name: "xu" };
const currentAgent = { id: "lifeosagent", name: "Life Agent" };

test("author.guest 优先于 speaker 与当前查看者（主人看访客会话）", () => {
  const got = authorOfMessage(
    { kind: "guest", id: "gu1", name: "laterzxhp@gmail.com" },
    { kind: "user" },
    owner,
    true,
  );
  assert.deepEqual(got, { kind: "guest", id: "gu1", name: "laterzxhp@gmail.com" });
});

test("author.user 用后端给的名字（主人自己的普通会话）", () => {
  const got = authorOfMessage({ kind: "user", id: "xu-later", name: "xu" }, undefined, owner, true);
  assert.deepEqual(got, { kind: "user", id: "xu-later", name: "xu" });
});

test("author.agent 优先于当前查看者", () => {
  const got = authorOfMessage({ kind: "agent", id: "coder", name: "Coder" }, undefined, owner, true);
  assert.deepEqual(got, { kind: "agent", id: "coder", name: "Coder" });
});

test("没有 author：老 speaker.agent 仍然生效（Task 0014 的回归线）", () => {
  const got = authorOfMessage(undefined, { kind: "agent", agentId: "coder", name: "Coder" }, owner, true);
  assert.deepEqual(got, { kind: "agent", id: "coder", name: "Coder" });
});

test("没有 author：老 speaker.guest 用 username（D12a 落地前的真实数据）", () => {
  const got = authorOfMessage(undefined, { kind: "guest", userId: "gu1", username: "laterzxhp@gmail.com" }, owner, true);
  assert.deepEqual(got, { kind: "guest", id: "gu1", name: "laterzxhp@gmail.com" });
});

test("老 speaker.guest 没有 username → 用 userId（不猜名字）", () => {
  const got = authorOfMessage(undefined, { kind: "guest", userId: "gu1" }, owner, true);
  assert.deepEqual(got, { kind: "guest", id: "gu1", name: "gu1" });
});

test("没有 author 也没有 speaker：回落当前查看者（老会话行为不变）", () => {
  assert.deepEqual(authorOfMessage(undefined, undefined, owner, true), { kind: "user", id: "xu-later", name: "xu" });
  assert.deepEqual(authorOfMessage(undefined, undefined, currentAgent, false), { kind: "agent", id: "lifeosagent", name: "Life Agent" });
});

test("没有查看者也没有消息身份 → undefined（不画空头像）", () => {
  assert.equal(authorOfMessage(undefined, undefined, undefined, false), undefined);
});

test("assistant 不消费 speaker（调用方传 undefined，说话人就是当前助手）", () => {
  const got = authorOfMessage(undefined, undefined, currentAgent, false);
  assert.deepEqual(got, { kind: "agent", id: "lifeosagent", name: "Life Agent" });
});

test("author 的 id/name 为空视为不可用 → 继续回落（不画没有名字的头像）", () => {
  const got = authorOfMessage(
    { kind: "guest", id: "", name: "" },
    { kind: "guest", userId: "gu1", username: "小明" },
    owner,
    true,
  );
  assert.deepEqual(got, { kind: "guest", id: "gu1", name: "小明" });
});
