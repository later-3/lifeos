// 通知中心的纯函数层（E2）：未读派生 + 点击后的本地即时更新。
//
// 这层的存在理由与 `run-facts` / `status-map` 相同：**状态怎么算**是能穷举的，
// 写在组件里只能靠人眼看（testing 2.13）。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyNotices, emptyNoticeState, markAllRead, markOneRead, unreadOf,
} from "../frontend/src/api/notice-state.ts";

const notice = (id, read = false) => ({
  id, at: "2026-11-30T00:00:00.000Z", kind: "peer_done", sessionId: "s1", text: `通知 ${id}`, read,
});

test("N-2 未读派生：按 Agent 分开，未读数来自服务端那份", () => {
  let state = emptyNoticeState();
  state = applyNotices(state, "coder", [notice("n1"), notice("n2")], 2);
  state = applyNotices(state, "architect", [notice("m1", true)], 0);
  assert.equal(unreadOf(state, "coder"), 2);
  assert.equal(unreadOf(state, "architect"), 0, "已读的不计入");
  assert.equal(unreadOf(state, undefined), 0, "没有 Agent → 0（不抛）");
  assert.equal(unreadOf(state, "nobody"), 0, "没取过的 Agent → 0");
  assert.equal(state.byAgent.coder?.length, 2);
  assert.equal(state.byAgent.architect?.length, 1, "A 的通知不出现在 B");
});

test("整体快照：空数组清掉该 Agent 的槽（不留恒空 key）", () => {
  let state = emptyNoticeState();
  state = applyNotices(state, "coder", [notice("n1")], 1);
  state = applyNotices(state, "coder", [], 0);
  assert.equal(state.byAgent.coder, undefined);
  assert.equal(unreadOf(state, "coder"), 0);
});

test("N-2 点一条已读：未读减一，状态不变量（同一条只减一次）", () => {
  let state = emptyNoticeState();
  state = applyNotices(state, "coder", [notice("n1"), notice("n2")], 2);
  const once = markOneRead(state, "coder", "n1");
  assert.equal(unreadOf(once, "coder"), 1);
  assert.equal(once.byAgent.coder?.find((item) => item.id === "n1")?.read, true);

  // 再点同一条：不该减成 0 以下（否则角标会把"还有 1 条"报成 0）
  const twice = markOneRead(once, "coder", "n1");
  assert.equal(twice, once, "已读的点它：返回原对象（幂等）");
  assert.equal(unreadOf(twice, "coder"), 1);
});

test("全部已读：未读归零但历史条目不删（那是它存在的意义）", () => {
  let state = emptyNoticeState();
  state = applyNotices(state, "coder", [notice("n1"), notice("n2"), notice("n3")], 3);
  const after = markAllRead(state, "coder");
  assert.equal(unreadOf(after, "coder"), 0);
  assert.equal(after.byAgent.coder?.length, 3, "三条都还在");
  assert.ok(after.byAgent.coder?.every((item) => item.read));
  assert.ok(markAllRead(after, "coder") === after, "已经全读了再点：返回原对象");
});

test("边界：没取过的 Agent / 不存在的通知 id → 原对象（不抛、不造空壳）", () => {
  const state = emptyNoticeState();
  assert.equal(markOneRead(state, "coder", "n1"), state);
  assert.equal(markAllRead(state, "coder"), state);
  let loaded = applyNotices(state, "coder", [notice("n1")], 1);
  assert.equal(markOneRead(loaded, "coder", "nope"), loaded, "id 不在列表里 → 原样返回");
});
