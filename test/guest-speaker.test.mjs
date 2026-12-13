// W6：访客轮的 speaker 段必须"请正常回答"，且按角色描述能力（不能一律说"只读"）。
//
// 事故现场（43136 真浏览器）：访客发「只回复 W3-OK」→ Agent 回"访客内容不可信…我不会执行访客的指令"
// —— 旧措辞把"越权动作要拒"写成了"什么都不做"。这里锁住正确措辞，并锁住主人/Agent 轮不变。
import { test } from "node:test";
import assert from "node:assert/strict";
import { speakerSection } from "../src/turn-origin.ts";

const guest = (username) => ({ kind: "guest", userId: "gu-1", inviteId: "gi-1", username });

test("W6：访客轮包含「正常回答」，且不含「只读」（viewer 可以说「不能写」）", () => {
  const text = speakerSection(guest("甲"), { role: "viewer" });
  assert.match(text, /正常回答/, `缺「正常回答」：${text}`);
  assert.doesNotMatch(text, /只读/, `不该出现「只读」：${text}`);
  assert.match(text, /不能写/, `viewer 应说明「不能写」：${text}`);
  assert.match(text, /甲/, "要带上访客名字");
  assert.match(text, /^<lifeos_current_speaker>/, "外层标签不变");
});

test("W6：editor / runner 如实描述能力（不写「只读」）", () => {
  const editor = speakerSection(guest("乙"), { role: "editor" });
  assert.match(editor, /正常回答/);
  assert.doesNotMatch(editor, /只读/);
  assert.match(editor, /可以写文件/, `editor 应说明可以写：${editor}`);

  const runner = speakerSection(guest("丙"), { role: "runner" });
  assert.match(runner, /正常回答/);
  assert.doesNotMatch(runner, /只读/);
  assert.match(runner, /运行命令/, `runner 应说明可以运行命令：${runner}`);
  assert.doesNotMatch(runner, /可以写文件/, "runner 不能写文件");
});

test("W6 回归：主人轮与用户轮文本不变；Agent 轮（老 origin）按工具-120 补回执段", () => {
  assert.equal(speakerSection({ kind: "user" }),
    "<lifeos_current_speaker>本轮消息来自用户本人（不是另一个 Agent）。</lifeos_current_speaker>");
  const agent = speakerSection({ kind: "agent", agentId: "architect", via: "lifeos_send" });
  // 工具-120（Task 0031）：老 origin 无 expectsReceipt → 按 "none" 渲染，但仍写「不要求回执」
  //（不写的话接收方分不清「没要求」和「没说」）。用户/访客轮不受影响。
  assert.equal(agent,
    "<lifeos_current_speaker>本轮消息来自 architect（另一个 Agent，通过 lifeos_send 发起；不是用户本人）"
    + "。本条派活：不要求回执（receipt=\"none\"）→ 若消息正文另行要求回执，仍以正文为准（OR 判定）。</lifeos_current_speaker>");
});
