// 会话标题以 Task 名为准（Task 0068）。纯逻辑：假的 sessionManager，不碰磁盘。
import { test } from "node:test";
import assert from "node:assert/strict";
import { namePeerSession } from "../src/peer.ts";

function fakeState(existing) {
  const captured = { name: undefined };
  const state = {
    session: {
      sessionManager: {
        getSessionName: () => existing,
        appendSessionInfo: (name) => { captured.name = name; },
      },
    },
  };
  return { state, captured };
}

test("T1 有任务名 → 标题就是任务名（不是「与 X 的对话」）", () => {
  const { state, captured } = fakeState(undefined);
  namePeerSession(state, "coder", 1, "工具权限统一管理");
  assert.equal(captured.name, "工具权限统一管理");
});

test("T2 同一个 Task 派第二条 → 带 #2", () => {
  const { state, captured } = fakeState(undefined);
  namePeerSession(state, "coder", 2, "工具权限统一管理");
  assert.equal(captured.name, "工具权限统一管理 #2");
});

test("T3 【回落】没有任务名 → 与 X 的对话（不编名字）", () => {
  const a = fakeState(undefined);
  namePeerSession(a.state, "coder", 1, undefined);
  assert.equal(a.captured.name, "与 coder 的对话");

  const b = fakeState(undefined);
  namePeerSession(b.state, "coder", 1, "   ");   // 空白也算没有
  assert.equal(b.captured.name, "与 coder 的对话");
});

test("T4 【活性】已有标题时一个字不改（标题只设一次）", () => {
  const { state, captured } = fakeState("用户自己改过的名字");
  namePeerSession(state, "coder", 2, "工具权限统一管理");
  assert.equal(captured.name, undefined, "已有标题时必须直接返回，不得覆盖");
});
