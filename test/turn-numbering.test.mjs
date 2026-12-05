// Task 0030 · 事二：轮次序号纯函数穷举。
//
// 覆盖 phases/P2 步骤 1 的 T4 系列：
//   T4  首轮：单轮 assistant = 1；
//   T4b 多轮：各轮 assistant = 1/2/3；同轮多段同序号；
//   T4c 翻页拼接：拆两页前置后各序号不变、接缝两侧连续（"别从 0 重数"）；
//   T4d 回执占轮次：receipt user 插入后其 assistant = 旧序号 + 1；
//   T4e 孤儿 assistant（无 user 在前）= 1；空数组 → []；未知 id → undefined；
//   T4f prefixUsers 生效：窗口 + 偏移 = 全量计数（活性：删偏移必红）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { turnIndexOf, turnNumbersOf } from "../frontend/src/api/turn-numbering.ts";

/** 造一轮：一条 user + n 条 assistant（id 形如 u1/a1-0）。 */
const turn = (n, tag) => [
  { role: "user", id: `u${tag}` },
  ...Array.from({ length: n }, (_, i) => ({ role: "assistant", id: `a${tag}-${i}` })),
];

test("T4 首轮：单轮 assistant = 1", () => {
  const messages = [...turn(1, 1)];
  assert.deepEqual(turnNumbersOf(messages), [1, 1]);
  assert.equal(turnIndexOf(messages, "a1-0"), 1);
});

test("T4b 多轮：各轮 assistant = 1/2/3；同轮多段同序号", () => {
  const messages = [...turn(2, 1), ...turn(1, 2), ...turn(3, 3)];
  // u1 a1-0 a1-1 | u2 a2-0 | u3 a3-0 a3-1 a3-2
  assert.deepEqual(turnNumbersOf(messages), [1, 1, 1, 2, 2, 3, 3, 3, 3]);
  assert.equal(turnIndexOf(messages, "a3-2"), 3);
  assert.equal(turnIndexOf(messages, "u3"), 3);   // user 自身也是第 3 轮（它开启这一轮）
});

test("T4c 翻页拼接：拆两页前置后各序号不变、接缝两侧连续（别从 0 重数）", () => {
  const full = [...turn(1, 1), ...turn(1, 2), ...turn(2, 3), ...turn(1, 4)];
  const expected = turnNumbersOf(full);   // [1,1, 2,2, 3,3,3, 4,4]
  // 模拟分页：首屏 = 最后 5 条（u3, a3-0, a3-1, u4, a4-0）；更早的两页随后前置
  const page2 = full.slice(2, 4);         // u2, a2-0
  const page1 = full.slice(0, 2);         // u1, a1-0
  const window1 = full.slice(-5);
  const expectedWindow = expected.slice(-5);
  // 窗口期：窗口内计数 + 窗口外偏移（rail 算出 = 2 条 user 在窗口外）
  const offset = full.filter((m) => m.role === "user").length - window1.filter((m) => m.role === "user").length;
  assert.equal(offset, 2);
  assert.deepEqual(turnNumbersOf(window1, offset), expectedWindow);   // 序号 3,3,3,4,4 —— 不是 1,1,2,2,2
  assert.equal(turnIndexOf(window1, "a3-1", offset), 3);
  // 前置一页：接缝两侧连续（a2-0=2 紧跟 a3-0=3），已显示的序号不变
  const window2 = [...page2, ...window1];
  const offset2 = 1;
  assert.deepEqual(turnNumbersOf(window2, offset2), expected.slice(2));
  assert.equal(turnIndexOf(window2, "a2-0", offset2), 2);
  assert.equal(turnIndexOf(window2, "a3-1", offset2), 3);   // 接缝后侧不重数
  // 再前置一页：全量加载，偏移归零，序号仍与全量一致
  const window3 = [...page1, ...window2];
  assert.deepEqual(turnNumbersOf(window3, 0), expected);
  assert.equal(turnIndexOf(window3, "a4-0", 0), 4);
});

test("T4c-活性 只数窗口（不带偏移）的实现序号会从 0 重数", () => {
  const full = [...turn(1, 1), ...turn(1, 2), ...turn(1, 3)];
  const window1 = full.slice(-2);   // u3, a3-0
  assert.deepEqual(turnNumbersOf(window1), [1, 1]);           // 缺陷形态：读成"第 1 轮"
  assert.equal(turnIndexOf(window1, "a3-0", 2), 3);           // 正确形态：偏移后 = 第 3 轮
});

test("T4d 回执占轮次：receipt user 插入后其 assistant = 旧序号 + 1", () => {
  const before = [...turn(1, 1)];
  assert.equal(turnIndexOf(before, "a1-0"), 1);
  // 回执到达：插入一条 user（回执），随后 assistant 回复
  const after = [...before, { role: "user", id: "u-receipt" }, { role: "assistant", id: "a-receipt-0" }];
  assert.equal(turnIndexOf(after, "a-receipt-0"), 2);
  assert.equal(turnIndexOf(after, "u-receipt"), 2);           // 回执自己开第二轮
});

test("T4e 边界：孤儿 assistant = 1；空数组 → []；未知/缺 id → undefined", () => {
  assert.deepEqual(turnNumbersOf([{ role: "assistant", id: "a-orphan" }]), [1]);
  assert.deepEqual(turnNumbersOf([]), []);
  assert.equal(turnIndexOf([{ role: "assistant", id: "a-0" }], "missing"), undefined);
  assert.equal(turnIndexOf([{ role: "assistant", id: "a-0" }], undefined), undefined);
  assert.equal(turnIndexOf([{ role: "assistant", id: "a-0" }], ""), undefined);
  // id 缺失的消息不参与匹配，但占位
  assert.equal(turnIndexOf([{ role: "user" }, { role: "assistant", id: "a-0" }], "a-0"), 1);
});

test("T4f prefixUsers 生效：窗口 + 偏移 = 全量计数（删偏移必红）", () => {
  const full = Array.from({ length: 250 }, (_, i) =>
    i % 2 === 0 ? { role: "user", id: `u${i}` } : { role: "assistant", id: `a${i}` });
  const window1 = full.slice(-200);
  const offset = full.filter((m) => m.role === "user").length - window1.filter((m) => m.role === "user").length;
  const expected = turnNumbersOf(full).slice(-200);
  assert.deepEqual(turnNumbersOf(window1, offset), expected);
});
