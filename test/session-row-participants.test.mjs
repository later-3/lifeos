// 会话行"我"参与者判定的穷举（Task 0002 · 补充缺陷，frontend 2.13 纯函数）。
// 活性：把 rowMeParticipantOf 的 peer 分支删掉（恒返回用户 profile），
// SRP-1/SRP-2 必红——那正是用户实测到的缺陷形态。
import { test } from "node:test";
import assert from "node:assert/strict";
import { rowMeParticipantOf, userAvatarOf } from "../frontend/src/api/session-row-participants.ts";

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

// ==== Task 0009（2026-12-10 用户拍板）：头像只有唯一的来源 ====
// 头像属于实体（agent.json / user.json），不属于"位置"；me 一侧必须把实体头像带出去，
// 否则渲染侧只能自己画字母块（实测：会话行 A 字母 / 聊天区图像，用户报"头像对不上"）。
test("SRP-6 peer 会话：me 带着实体头像出来（活代码：agent.avatar → me.avatar）", () => {
  const verdict = rowMeParticipantOf({
    hasPeer: true,
    sidebarAgent: { id: "architect", name: "Architect", avatar: { kind: "image", file: "avatar.webp", revision: 1794454902994 } },
    profile: { id: "xu", name: "xu" },
  });
  assert.deepEqual(verdict, {
    id: "architect", name: "Architect", kind: "agent",
    avatar: { kind: "image", file: "avatar.webp", revision: 1794454902994 },
  }, "缺了这一条，渲染侧拿不到图，就会退回字母块（缺陷形态）");
});

test("SRP-7 用户会话：带用户实体头像；avatar=null（没设头像）不塞字段、不伪造", () => {
  const withAvatar = rowMeParticipantOf({
    hasPeer: false,
    profile: { id: "xu", name: "xu", avatar: { kind: "image", file: "avatar-1.webp", revision: 5 } },
  });
  assert.deepEqual(withAvatar, { id: "xu", name: "xu", kind: "user", avatar: { kind: "image", file: "avatar-1.webp", revision: 5 } });
  const without = rowMeParticipantOf({ hasPeer: false, profile: { id: "xu", name: "xu", avatar: null } });
  assert.deepEqual(without, { id: "xu", name: "xu", kind: "user" }, "没有头像时字段缺省（渲染回落首字母，仍走同一套组件）");
});

test("SRP-8 实体头像 → UserAvatar 档案形状：缺字段给默认值，没头像给 null（走同一组件的回落）", () => {
  assert.equal(userAvatarOf(undefined), null, "没有头像 → null（UserAvatar 回落到首字母，不另写实现）");
  assert.deepEqual(userAvatarOf({ kind: "image", file: "", revision: 1796911993257 }),
    { file: "", revision: 1796911993257 }, "前端拿到的用户档案只有 revision（头像 src 不看 file）");
  assert.deepEqual(userAvatarOf({}), { file: "", revision: 0 }, "字段缺失不抛、给默认值");
});
