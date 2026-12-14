/**
 * 访客实时通道的 room 帧放行（R2·W3.5 · Task 0020）。
 *
 * 钉什么（双重保护的客户端第二重的一部分——store 层只放行、不解释）：
 * 1. `isRoomFrame` 只认带字符串 `roomId` 的 `room_message` / `room_turn`；
 * 2. apply 收下 room 帧：广播给订阅者（GuestRoom 判"当前打开的房"后才上屏），
 *    **不进** 1:1 的正文/时间状态（`textOf` 不受污染）；
 * 3. 1:1 白名单过滤**照旧**：放行 room 帧不扩大访客 1:1 帧的可见面。
 *
 * 帧形状出处：`src/events.ts`（room_message/room_turn，后端按 canSeeRoom 过滤后才投）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGuestLiveStore, isRoomFrame } from "../frontend/src/api/guest-live.ts";

const roomFrame = { type: "room_message", roomId: "room_1", message: { seq: 1 } };
const turnFrame = { type: "room_turn", roomId: "room_1", state: "running" };

test("isRoomFrame 只认带字符串 roomId 的 room_message/room_turn", () => {
  assert.equal(isRoomFrame(roomFrame), true);
  assert.equal(isRoomFrame(turnFrame), true);
  assert.equal(isRoomFrame({ sessionId: "s1", type: "delta", delta: "x" }), false);
  assert.equal(isRoomFrame({ type: "room_message" }), false);
  assert.equal(isRoomFrame({ roomId: 42, type: "room_message" }), false);
  assert.equal(isRoomFrame({}), false);
});

test("apply 放行 room 帧：广播给订阅者，不进 1:1 正文", () => {
  const store = createGuestLiveStore();
  const seen = [];
  store.subscribe((frame) => seen.push(frame));
  const own = new Set(["gs_mine"]);
  assert.equal(store.apply(roomFrame, own), true);
  assert.equal(store.apply(turnFrame, own), true);
  assert.deepEqual(seen, [roomFrame, turnFrame]);
  assert.equal(store.textOf("room_1"), "");
});

test("1:1 白名单过滤照旧（放行 room 帧不扩大 1:1 可见面）", () => {
  const store = createGuestLiveStore();
  const seen = [];
  store.subscribe((frame) => seen.push(frame));
  const own = new Set(["gs_mine"]);
  store.apply({ sessionId: "gs_other", type: "delta", delta: "别人的" }, own);
  assert.equal(seen.length, 0);
  store.apply({ sessionId: "gs_mine", type: "delta", delta: "你好" }, own);
  assert.equal(store.textOf("gs_mine"), "你好");
});
