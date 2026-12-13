/**
 * 房间未读（R1 · F4）：行未读 = 末条 seq − 用户已读游标；已读推进后**就地**更新该行。
 *
 * 为什么钉纯函数：这三条规则同时被「列表装载」「POST /read 回包」「别的房间来消息」三条链路使用，
 * 任一处的口径漂移都会变成“徽标多 1 / 清零后复活”，而界面上一眼看不出来。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyReadCursor, applyRoomMessage, unreadOf } from "../frontend/src/api/room-unread.ts";

const room = (id, lastSeq, readSeq, unreadKnown = true) => ({
  room: { id, title: id, ownerUserId: "u1", speakMode: "all", createdAt: "2026-12-13T00:00:00.000Z", members: [] },
  ...(lastSeq > 0 ? { lastMessage: { id: `${id}-${lastSeq}`, roomId: id, seq: lastSeq, authorType: "user", authorId: "u1", text: "x", createdAt: "2026-12-13T00:00:00.000Z", state: "logged" } } : {}),
  lastReadFailed: false,
  readSeq,
  unread: unreadOf(lastSeq, readSeq),
  unreadKnown,
});

const message = (roomId, seq) => ({
  id: `${roomId}-${seq}`, roomId, seq, authorType: "user", authorId: "u1", text: `#${seq}`,
  createdAt: `2026-12-13T00:00:0${seq}.000Z`, state: "logged",
});

test("未读 = 末条 seq − 游标；游标缺失按 0（首访 = 全未读）", () => {
  assert.equal(unreadOf(0, 0), 0);
  assert.equal(unreadOf(12, 0), 12);   // 从没读过：整段都是未读（真话），不是 0
  assert.equal(unreadOf(12, 5), 7);
  assert.equal(unreadOf(5, 9), 0);     // 游标（服务端夹值后）可能大于本地已知末条：不出现负数
});

test("已读推进：只动目标行，只前进不回退（乱序回包不会让未读复活）", () => {
  const before = [room("r1", 12, 0), room("r2", 8, 3)];
  const after = applyReadCursor(before, "r1", 7);
  assert.notEqual(after, before);
  assert.deepEqual(after.map((item) => item.readSeq), [7, 3]);
  assert.deepEqual(after.map((item) => item.unread), [5, 5]);
  assert.equal(after[1], before[1]);   // 别的行引用不变（一行更新不重建全列）

  // 迟到的旧回包（seq 4）：不回退游标、未读不重新变多，且不产生新数组
  const late = applyReadCursor(after, "r1", 4);
  assert.equal(late, after);
  assert.equal(applyReadCursor(before, "nope", 9), before);
});

test("别的房间来新消息：未读 +1（末条前移 − 游标）；当前房间不走这里；重复事件不叠加", () => {
  const before = [room("r1", 4, 2), room("r2", 4, 4)];
  const after = applyRoomMessage(before, "r1", message("r1", 5));
  assert.equal(after[0].lastMessage.seq, 5);
  assert.equal(after[0].unread, 3);
  assert.equal(after[1], before[1]);   // 别的房间不受影响
  assert.equal(applyRoomMessage(after, "r1", message("r1", 5)), after); // 同一事件重放：不叠加

  // 读失败的行（unreadKnown=false）不因为一条事件就变成「已知」——游标仍没读到
  const unknown = applyRoomMessage([room("r1", 4, 0, false)], "r1", message("r1", 5));
  assert.equal(unknown[0].unreadKnown, false);
});
