// evidence 落点的拒绝提示（Task 0069）。纯函数：只判路径，不读盘。
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { denyHintOf } from "../src/write-guard.ts";

const hint = { taskDir: "/h/tasks/0001-x", docRoot: "/wt/tasks/0001-x" };

test("E1 evidence 路径 → 指向主区，并说清“合并后会丢”", () => {
  const text = denyHintOf(hint, join(hint.taskDir, "evidence", "shot.png"));
  assert.match(text, /证据不要写工作区/);
  assert.match(text, /合并后会丢/);
  assert.match(text, new RegExp(join(hint.taskDir, "evidence")));
  assert.doesNotMatch(text, /请写在工作区/, "不能同时给出两个相反的落点");
});

test("E2 【活性】普通文档仍指向工作区（不把 evidence 特例泛化）", () => {
  const text = denyHintOf(hint, join(hint.taskDir, "log.md"));
  assert.match(text, /请写在工作区/);
  assert.match(text, new RegExp(hint.docRoot));
  assert.doesNotMatch(text, /证据不要写工作区/);
});

test("E3 evidence 的**父目录**不误判（只有真在 evidence/ 里面才算）", () => {
  const text = denyHintOf(hint, hint.taskDir);
  assert.match(text, /请写在工作区/, "taskDir 本身不是 evidence，走普通分支");
});
