// 失败横幅「当前态 vs 历史态」判据（Task 0026 · 2026-12-04）。
//
// 背景：旧判据 `index !== messages.length - 1` 只看"是不是最后一条消息"。
// 用户实测：一轮失败后重发，新一轮已跑起来（有工具/思考），旧失败横幅依然醒目红色，
// 直到切走再切回才降级——跨标签重发时本标签只有 turn(running) 事件置 busy，没有乐观追加。
//
// 用户拍板：提示的语义是"那一轮失败了"；Agent 顺着有新动作（工具/思考/流式），
// 横幅就自然退居历史，不等新一轮结束、不手动刷新。
//
// 活性（testing 2.4）：T2/T3 在旧判据（不看 busy/streaming）下必然变红——
// 那正是本次修复的行为差异所在；T4/T5/T8 在新旧判据下都应绿（锁住不回归）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { activeFailureIndexOf } from "../frontend/src/api/failure-historical.ts";

const user = (text) => ({ role: "user", text, blocks: [{ type: "text", text }] });
const okAsst = (text) => ({ role: "assistant", text, blocks: [{ type: "text", text }] });
const failAsst = () => ({ role: "assistant", text: "", blocks: [], failure: "timeout" });
const streamingAsst = () => ({ role: "assistant", text: "", blocks: [], streaming: true });

/** 消费侧同款换算：横幅是否历史化（App.tsx 每条消息的判据）。 */
const historical = (messages, index, busy) =>
  messages[index].failure !== undefined && index !== activeFailureIndexOf(messages, busy);

test("T1 末尾失败+空闲 → 当前态（不历史化，保持醒目红）", () => {
  const messages = [user("查一下"), failAsst()];
  assert.equal(activeFailureIndexOf(messages, false), 1);
  assert.equal(historical(messages, 1, false), false);
});

test("T2 末尾失败+在跑（busy）→ 立即历史化（本次修复的主现场；旧判据下此态恒绿=不判历史）", () => {
  const messages = [user("查一下"), failAsst()];
  assert.equal(activeFailureIndexOf(messages, true), undefined);
  assert.equal(historical(messages, 1, true), true);
});

test("T3 末尾失败+流式中（busy=false 的冗余防线）→ 历史化", () => {
  const messages = [user("查一下"), failAsst(), user("重试"), streamingAsst()];
  assert.equal(activeFailureIndexOf(messages, false), undefined);
  assert.equal(historical(messages, 1, false), true);
  // 新一轮已在流式：此刻两条失败（若有）都应是历史；流式那条本身不是失败块
  assert.equal(historical(messages, 3, false), false);
});

test("T4 中间失败（后面有更晚的成功回复，空闲）→ 历史化（新旧判据都不许判成当前态）", () => {
  const messages = [user("查一下"), failAsst(), user("再查"), okAsst("好了")];
  assert.equal(activeFailureIndexOf(messages, false), undefined);
  assert.equal(historical(messages, 1, false), true);
  assert.equal(historical(messages, 3, false), false);
});

test("T5 新失败+旧失败并存（空闲）→ 新当前、旧历史（拍板：判据天然满足，不用特判）", () => {
  const messages = [user("查一下"), failAsst(), user("重试"), failAsst()];
  assert.equal(activeFailureIndexOf(messages, false), 3);
  assert.equal(historical(messages, 3, false), false); // 新横幅当前态
  assert.equal(historical(messages, 1, false), true);  // 旧横幅历史
});

test("T6 新旧失败并存+在跑 → 双双历史化（新一轮的结局还没产生，谁也不代表'现在'）", () => {
  const messages = [user("查一下"), failAsst(), user("重试"), failAsst()];
  assert.equal(activeFailureIndexOf(messages, true), undefined);
  assert.equal(historical(messages, 3, true), true);
  assert.equal(historical(messages, 1, true), true);
});

test("T7 空列表 / 无失败块 → undefined，且不误伤普通消息", () => {
  assert.equal(activeFailureIndexOf([], false), undefined);
  const plain = [user("在吗"), okAsst("在")];
  assert.equal(activeFailureIndexOf(plain, false), undefined);
  assert.equal(historical(plain, 1, false), false);
});

test("T8 发送失败残留：旧失败 + 新 user 消息（fail() 只撤占位 assistant），空闲 → 旧失败保持历史", () => {
  const messages = [user("查一下"), failAsst(), user("再试一次")];
  assert.equal(activeFailureIndexOf(messages, false), undefined);
  assert.equal(historical(messages, 1, false), true);
});

test("T9 双信号齐发（busy + 流式末条）→ 历史化；单信号任一为真即历史化", () => {
  const messages = [user("查一下"), failAsst(), user("重试"), streamingAsst()];
  assert.equal(activeFailureIndexOf(messages, true), undefined);
  assert.equal(activeFailureIndexOf(messages, false), undefined);
});

test("T10 末条是 assistant 但无 failure（成功回复后旧失败在前）→ 历史化（等价 T4 的另一形状）", () => {
  const messages = [user("问"), failAsst(), okAsst("答")];
  assert.equal(activeFailureIndexOf(messages, false), undefined);
  assert.equal(historical(messages, 1, false), true);
});
