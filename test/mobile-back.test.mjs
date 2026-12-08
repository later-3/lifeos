/**
 * 手机聊天页「返回」落点（Task 0002 · feature f-ak1atrehekpe）。
 *
 * ## 锁什么
 *
 * 1. **有站内来源就退一步**：从手机导航的会话列表进来 → `sessions`（不是 projects）；
 * 2. **没有历史就回根**：深链 / 通知 / 冷启动恢复 → `agents`；
 * 3. **不退两层**：从导航进来但当前没有项目（异常态）→ `projects`，不是 `agents`。
 *
 * 活性：把 `mobileChatBackTargetOf` 改回旧行为（恒 `"projects"`）→ T1/T2 必红；
 * 把 `!fromNav` 分支删掉（深链也去 sessions）→ T3/T4 必红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mobileChatBackTargetOf } from "../frontend/src/api/mobile-back.ts";

test("T1 从导航的会话列表进来 + 有项目 → 退到会话列表（sessions）", () => {
  assert.equal(mobileChatBackTargetOf({ fromNav: true, projectId: "lifeos" }), "sessions");
});

test("T2 从导航进来但没有项目（异常态）→ 只退一层到项目列表（projects）", () => {
  assert.equal(mobileChatBackTargetOf({ fromNav: true, projectId: undefined }), "projects");
});

test("T3 深链/通知直接进入（无站内历史）+ 有项目 → 回根（agents），不是 sessions", () => {
  assert.equal(mobileChatBackTargetOf({ fromNav: false, projectId: "lifeos" }), "agents");
});

test("T4 深链/冷启动直接进入 + 无项目 → 仍回根（agents）", () => {
  assert.equal(mobileChatBackTargetOf({ fromNav: false, projectId: undefined }), "agents");
});
