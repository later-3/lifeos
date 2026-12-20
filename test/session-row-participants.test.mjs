// 会话行参与者：**渲染派生**的穷举（Task 0082；frontend 2.13 纯函数）。
//
// ─── 旧假设是什么、为什么被推翻（写给下一个人，别改回去）────────────────────────
//
// 本文件原来的 SRP-1…SRP-8 锁的是同一条错误假设：「行头的 me 一侧 = 当前侧栏 Agent
// （按位置推断：有对端 → me = 侧栏 Agent；否则 = 用户 profile）」（Task 0002 / 0015 时代）。
// 推翻的实测事实（2026-12-20）：Task 0005 引入跨 Agent 子树后，architect 列表里
// 133/164 条子行属于**别的 Agent**，其中 127 条被旧规则拼成「侧栏 architect + peer architect」
// ——同一个人的两个头像（用户报「root 下面的 sub session 全是你的头像」）。
// 位置不再是身份的可靠代理；夹具 seed-peer-demo 造的「侧栏 = 属主 = 一方」形态恰好绕过缺陷，
// 所以测试与实现共享同一个错误前提、恒绿。
//
// 现在：participants 由后端 `src/session-rows.ts participantsOf()` 从会话自身事实唯一产出；
// 前端 `rowMeParticipantOf` 已整条删除——**不许**在前端按 sidebarAgent 补任何一侧。
// 本文件只锁渲染派生（溢出 / 全名 / 头像形状 / 实体→参与者）。
// 后端组装的事实断言在 test/session-rows.test.mjs（PT 系列）与
// frontend/test/session-row-avatar.mjs（界面契约）。
//
// 活性：把 groups-panel ParticipantToken 改回按位置拼 me/them → 界面契约 SRA 必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentParticipantOf, overflowOf, participantNamesOf, userAvatarOf, userParticipantOf }
  from "../frontend/src/api/session-row-participants.ts";

// ==== 溢出（>2：前 2 叠放 + +N，title 仍列全名）====
test("PTF-1 overflowOf：0/1/2 个不溢出；3 个溢 1；上限与负数不产生 NaN", () => {
  assert.equal(overflowOf([]), 0);
  assert.equal(overflowOf([{ kind: "agent", id: "a", name: "A" }]), 0);
  assert.equal(overflowOf([{ kind: "agent", id: "a", name: "A" }, { kind: "user", id: "u", name: "U" }]), 0);
  assert.equal(overflowOf([
    { kind: "agent", id: "a", name: "A" },
    { kind: "user", id: "u", name: "U" },
    { kind: "agent", id: "b", name: "B" },
  ]), 1, "三个参与者 → 溢出 1（渲染 +1，全名进 title）");
});

// ==== 全名（不静默丢信息）====
test("PTF-2 participantNamesOf：全部名字按序 join；恒给（单人也写）", () => {
  assert.equal(participantNamesOf([{ kind: "agent", id: "coder", name: "Coder" }]), "Coder");
  assert.equal(
    participantNamesOf([{ kind: "user", id: "xu", name: "xu" }, { kind: "agent", id: "coder", name: "Coder" }]),
    "xu、Coder",
  );
});

// ==== 头像形状（Task 0009 唯一来源纪律延续）====
test("PTF-3 userAvatarOf：没头像 → null（UserAvatar 回落首字母，同一组件）；缺字段给默认值", () => {
  assert.equal(userAvatarOf(undefined), null);
  assert.deepEqual(userAvatarOf({ kind: "image", file: "", revision: 1796911993257 }),
    { file: "", revision: 1796911993257 }, "前端拿到的用户档案只有 revision（头像 src 不看 file）");
  assert.deepEqual(userAvatarOf({}), { file: "", revision: 0 }, "字段缺失不抛、给默认值");
});

// ==== 实体 → 参与者（乐观行用；与后端同判据）====
test("PTF-4 userParticipantOf：avatar=null 不塞字段、不伪造；缺 profile → undefined（调用点省略该字段）", () => {
  assert.equal(userParticipantOf(undefined), undefined);
  assert.deepEqual(userParticipantOf({ id: "xu", name: "xu", avatar: null }),
    { kind: "user", id: "xu", name: "xu" }, "没有头像时字段缺省（渲染回落首字母，仍走同一套组件）");
  assert.deepEqual(userParticipantOf({ id: "xu", name: "xu", avatar: { kind: "image", file: "a.webp", revision: 5 } }),
    { kind: "user", id: "xu", name: "xu", avatar: { kind: "image", file: "a.webp", revision: 5 } });
});

test("PTF-5 agentParticipantOf：kind 恒 agent（渲染通道）；avatar=null（前端档案形状）不塞字段", () => {
  assert.deepEqual(agentParticipantOf({ id: "coder", name: "Coder" }), { kind: "agent", id: "coder", name: "Coder" });
  assert.deepEqual(agentParticipantOf({ id: "coder", name: "Coder", avatar: { kind: "image", file: "a.webp", revision: 1 } }),
    { kind: "agent", id: "coder", name: "Coder", avatar: { kind: "image", file: "a.webp", revision: 1 } });
});
