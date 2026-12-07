// `parseMention()` 的穷举（Task 0005 · A-2，从 `room-mention` 迁出）。
//
// 活性（testing 2.4）：把 `.` 加回 token 字符集（`/@([A-Za-z0-9][A-Za-z0-9_.-]*)/g`）
// → M-3「@code. 要命中」必红。这条修复是 reviewer 0005 · P7-c 的 P2-1 实测出来的：
// `@code，` / `@code!` / `@code(` 都正常，只有 `.` 这一种被吃掉。
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMention } from "../src/mention.ts";

const MEMBERS = ["code", "arch", "code-reviewer"];

test("M-1 基本命中：`@code` → code", () => {
  assert.equal(parseMention("@code 你看一下", MEMBERS), "code");
});

test("M-2 句首之外的位置也能命中（@ 不是特殊字符）", () => {
  assert.equal(parseMention("麻烦 @arch 过一遍", MEMBERS), "arch");
});

test("M-3 【活性·标点】`@code.` / `@code，` / `@code!` / `@code(` 都要命中", () => {
  // 关键一条：句号收尾是用户在正常打字时的常见写法（"@code. 你看一下"）
  assert.equal(parseMention("@code. 你看一下", MEMBERS), "code", "句号不得吃掉 @");
  assert.equal(parseMention("@code，你看一下", MEMBERS), "code", "全角逗号");
  assert.equal(parseMention("@code! 你看一下", MEMBERS), "code");
  assert.equal(parseMention("@code) 你看一下", MEMBERS), "code");
  assert.equal(parseMention("@code\n换行了", MEMBERS), "code");
});

test("M-4 非成员 → undefined（当普通文本，不报错、不唤醒任何人）", () => {
  assert.equal(parseMention("@nobody 你好", MEMBERS), undefined);
});

test("M-5 没有 @ → undefined", () => {
  assert.equal(parseMention("就是一条普通消息", MEMBERS), undefined);
  assert.equal(parseMention("", MEMBERS), undefined);
});

test("M-6 多个 @ 时取**最后一个**命中的（离用户刚写完的名字最近）", () => {
  assert.equal(parseMention("@code 你说的 @arch 那条", MEMBERS), "arch");
  // 最后一个是非成员 → 退回前一个命中的
  assert.equal(parseMention("@code 和 @nobody", MEMBERS), "code");
});

test("M-7 连字符在 token 里（`@code-reviewer` 不被截成 `code`）", () => {
  // 截断的代价是"唤醒了一个别的 Agent"，比"少认"严重得多。
  // 注意：`@code-reviewer` 命中 code-reviewer（完整匹配），不是 code。
  assert.equal(parseMention("@code-reviewer 看一下", MEMBERS), "code-reviewer");
  // 成员集合里只有 code 时，`@code-reviewer` **不**被截成 code —— 那是另一个 Agent
  assert.equal(parseMention("@code-reviewer 看一下", ["code"]), undefined);
});

test("M-8 纯 `@` 与空 token 不命中", () => {
  assert.equal(parseMention("@ 你好", MEMBERS), undefined);
  assert.equal(parseMention("邮箱 a@b 不是 @", MEMBERS), undefined);
});

test("M-9 @ 后跟下划线：整段进 token（宁可少认，不可认错）", () => {
  // `code_x` 不是成员 → 不命中 code（截断就等于 @ 了一个用户没写的 Agent）
  assert.equal(parseMention("@code_x 你好", MEMBERS), undefined);
});
