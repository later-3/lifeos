// parseMentions 纯函数穷举（R1 · B1 验收 3；backend 2.7：参数解析抽纯函数可穷举）。
// 无 IO、不起服务器 —— 语法规则在这里一次说清：
//   `@` + 显示名最长匹配优先；`@all` 置 all；命中必须词边界（`@allx` 不是 `@all`）；
//   匹配不到进 unknown（不报错）；重复 mention 去重。
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMentions } from "../src/rooms/mentions.ts";

const MEMBERS = [
  { principalType: "agent", principalId: "lifeosagent", name: "Life Agent" },
  { principalType: "agent", principalId: "coder", name: "Coder" },
  { principalType: "user", principalId: "u-owner", name: "owner" },
];

test("@成员显示名（含空格）→ 进 agents，id 解析正确", () => {
  const result = parseMentions("@Life Agent 你好", MEMBERS);
  assert.deepEqual(result.agents, ["lifeosagent"]);
  assert.deepEqual(result.users, []);
  assert.equal(result.all, false);
  assert.deepEqual(result.unknown, []);
});

test("最长匹配优先：两个成员名互为前缀时命中更长的那个", () => {
  const members = [
    { principalType: "agent", principalId: "a-short", name: "Bot" },
    { principalType: "agent", principalId: "a-long", name: "Bot Two" },
  ];
  assert.deepEqual(parseMentions("@Bot Two 动手", members).agents, ["a-long"]);
  assert.deepEqual(parseMentions("@Bot 动手", members).agents, ["a-short"]);
});

test("@all → all=true，不算成员", () => {
  const result = parseMentions("@all 开始", MEMBERS);
  assert.equal(result.all, true);
  assert.deepEqual(result.agents, []);
  assert.deepEqual(result.unknown, []);
});

test("@allx 不是 @all（词边界）→ unknown", () => {
  const result = parseMentions("@allx 开始", MEMBERS);
  assert.equal(result.all, false);
  assert.deepEqual(result.unknown, ["allx"]);
});

test("名字后紧跟非空白不是命中（词边界）：@Life AgentX 不命中 Life Agent", () => {
  const result = parseMentions("@Life AgentX 你好", MEMBERS);
  assert.deepEqual(result.agents, []);
  assert.deepEqual(result.unknown, ["Life"]);
});

test("@非成员 → unknown 且不报错（验收 3 的 @张三）", () => {
  const result = parseMentions("@张三 你在吗", MEMBERS);
  assert.deepEqual(result.unknown, ["张三"]);
  assert.deepEqual(result.agents, []);
  assert.deepEqual(result.users, []);
});

test("user 成员 @username → 进 users", () => {
  const result = parseMentions("@owner 看一下", MEMBERS);
  assert.deepEqual(result.users, ["u-owner"]);
  assert.deepEqual(result.agents, []);
});

test("重复 mention 去重；多个 mention 各归各的桶", () => {
  const result = parseMentions("@Coder @Coder @owner @Coder 看", MEMBERS);
  assert.deepEqual(result.agents, ["coder"]);
  assert.deepEqual(result.users, ["u-owner"]);
});

test("裸 @（行尾/空白后）与无 @ 文本都安全", () => {
  assert.deepEqual(parseMentions("好 @", MEMBERS), { agents: [], users: [], all: false, unknown: [] });
  assert.deepEqual(parseMentions("没有任何提及", MEMBERS), { agents: [], users: [], all: false, unknown: [] });
  assert.deepEqual(parseMentions("", MEMBERS), { agents: [], users: [], all: false, unknown: [] });
});

test("邮箱式文本不误报：a@b.com 只留 unknown 的 b.com？——@ 后词进 unknown，可接受（现状明示）", () => {
  // 现状（设计未定义邮箱转义）：`@b.com` 不是成员 → unknown 里有 "b.com"。
  // 这是"匹配不到进 unknown 不报错"的推论；若将来要吞邮箱，是设计变更，不是本函数的 bug。
  const result = parseMentions("联系 a@b.com", MEMBERS);
  assert.deepEqual(result.unknown, ["b.com"]);
  assert.deepEqual(result.agents, []);
});
