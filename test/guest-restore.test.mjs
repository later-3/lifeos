// 访客会话恢复（Task 0080）——键身份隔离 + 越界安静回落。
//
// 锁三件事：
//   ① 键身份隔离：guest 键含 userId、与 owner 键空间不同——同浏览器主人/访客/多访客互不覆盖
//      （owner 键形状 lifeos.lastSession.<agentId> 是现行事实，guest 键不得撞上它）；
//   ② restoreTargetOf：上次会话仍在 /api/guest/sessions 可见行内才恢复；
//      越界（被撤权/被删/换账号）→ undefined → 安静回落草稿，不报错、不显示别人的会话；
//   ③ 活性（改坏必红）：把 restoreTargetOf 的范围判定删掉（remembered 有值就直接返回）→ ② 红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { guestLastSessionKeyOf, restoreTargetOf } from "../frontend/src/api/guest-restore.ts";

// ---------- ① 键身份隔离 ----------

test("guest 键含 userId 且与 owner 键空间不同（同浏览器互不覆盖的锚）", () => {
  assert.equal(guestLastSessionKeyOf("gu-abc"), "lifeos.guestLastSession.gu-abc");
  assert.notEqual(guestLastSessionKeyOf("gu-abc"), guestLastSessionKeyOf("gu-other"), "不同访客不同键");
  // owner 键形状（App.tsx lastSessionKey）：`lifeos.lastSession.<agentId>`。
  // 即使 userId 恰好与 agentId 同名，前缀不同也撞不上——这是「不与 owner 混用」的结构保证。
  assert.notEqual(guestLastSessionKeyOf("me"), "lifeos.lastSession.me");
});

// ---------- ② 越界安静回落 ----------

const ROWS = [
  { agentId: "lifeosagent", sessionId: "s-ai" },
  { agentId: "me", sessionId: "s-human" },
];

test("restoreTargetOf：上次会话仍在可见行内 → 恢复目标（agentId 一起给出，不猜）", () => {
  assert.deepEqual(restoreTargetOf({ rememberedId: "s-human", rows: ROWS }), { agentId: "me", sessionId: "s-human" });
  assert.deepEqual(restoreTargetOf({ rememberedId: "s-ai", rows: ROWS }), { agentId: "lifeosagent", sessionId: "s-ai" });
});

test("restoreTargetOf：越界/空行/无记忆 → undefined（安静回落草稿）", () => {
  assert.equal(restoreTargetOf({ rememberedId: "s-revoked", rows: ROWS }), undefined, "被撤权/被删 → 不恢复");
  assert.equal(restoreTargetOf({ rememberedId: "s-human", rows: [] }), undefined, "换账号（可见行为空）→ 不恢复");
  assert.equal(restoreTargetOf({ rememberedId: undefined, rows: ROWS }), undefined, "没有记忆 → 草稿");
});

// ---------- ③ 活性：删范围判定必红 ----------

test("活性锚：越界 id 一旦被返回，本文件立刻红（防「直接恢复不校验」回归）", () => {
  // 这条与「越界 → undefined」互为表里：任何让越界 id 通过的改动都先撞这里。
  const target = restoreTargetOf({ rememberedId: "s-not-mine", rows: ROWS });
  assert.ok(target === undefined || ROWS.some((r) => r.sessionId === target?.sessionId),
    "返回的 target 必须来自可见行");
});

test("0080 约束②：restoreTargetOf 只做成员判定——房间私聊的排除责任在行集合来源（0070 后端过滤）", () => {
  // 行集合的来源 = loadGuestWorkspace ← 后端 listGuestSessions（0070 roomRegisteredSessionIds
  // 已排除房间私聊）。本函数若自己再判一次（比如按 agentId/标记排除某类行），判据就有两处，
  // 两处必漂——所以这里钉「成员判定纯度」：行在即恢复，本函数不认任何"房间"概念。
  const rows = [{ agentId: "me", sessionId: "s-room-dm-private" }];
  assert.deepEqual(restoreTargetOf({ rememberedId: "s-room-dm-private", rows }),
    { agentId: "me", sessionId: "s-room-dm-private" },
    "不自判：来源给什么行就认什么行（来源过滤由 0070 后端负责）");
});
