// 会话行"我"参与者判定的穷举（Task 0002 · 补充缺陷，frontend 2.13 纯函数）。
// 活性：把 rowMeParticipantOf 的 peer 分支删掉（恒返回用户 profile），
// SRP-1/SRP-2 必红——那正是用户实测到的缺陷形态。
import { test } from "node:test";
import assert from "node:assert/strict";
import { rowMeParticipantOf } from "../frontend/src/api/session-row-participants.ts";

test("SRP-1 Agent↔Agent 会话：me = 当前侧栏 Agent（不是用户）——用户实测缺陷的回归锁", () => {
  const verdict = rowMeParticipantOf({
    hasPeer: true,
    sidebarAgent: { id: "frontend-developer", name: "Frontend Developer" },
    profile: { id: "xu", name: "xu" },
  });
  assert.deepEqual(verdict, { id: "frontend-developer", name: "Frontend Developer", kind: "agent" },
    "fd 名下的 peer 会话（对端 coder）叠头像的 me 一侧应是 fd，不是用户 xu");
});

test("SRP-2 用户会话：me = 用户 profile（现状不变）", () => {
  const verdict = rowMeParticipantOf({
    hasPeer: false,
    sidebarAgent: { id: "frontend-developer", name: "Frontend Developer" },
    profile: { id: "xu", name: "xu" },
  });
  assert.deepEqual(verdict, { id: "xu", name: "xu", kind: "user" });
});

test("SRP-3 反例锁定：有对端但侧栏 Agent 未就绪 → 回落用户 profile（不空）", () => {
  const verdict = rowMeParticipantOf({ hasPeer: true, profile: { id: "xu", name: "xu" } });
  assert.deepEqual(verdict, { id: "xu", name: "xu", kind: "user" }, "Agent 缺时回落，不产生 undefined 头像");
});

test("SRP-4 侧栏 Agent 名字为空串 = 未就绪（同 SRP-3 回落）", () => {
  const verdict = rowMeParticipantOf({
    hasPeer: true,
    sidebarAgent: { id: "fd", name: "  " },
    profile: { id: "xu", name: "xu" },
  });
  assert.deepEqual(verdict, { id: "xu", name: "xu", kind: "user" });
});

test("SRP-5 profile 也缺（启动极早期）→ 兜底「我」，与原 meParticipant 常量同形", () => {
  const verdict = rowMeParticipantOf({ hasPeer: false });
  assert.deepEqual(verdict, { id: "user", name: "我", kind: "user" });
});
