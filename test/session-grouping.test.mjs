// session-grouping：会话列表混排 + 日期分组的穷举（Task 0001 · P1-c，拍板 D1/D2）。
//
// 活性（testing 2.4）：把 bucketKeyOf 的周界从 `<= 7` 改成 `<= 6`（或分组去掉等时保序），
// 对应断言必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bucketKeyOf, bucketLabelOf, groupedEntriesOf, sessionEntryOf, roomEntryOf,
} from "../frontend/src/api/session-grouping.ts";

/** 固定 now：2026-12-05 12:00 本地时间（测试不依赖真实时钟）。 */
const NOW = new Date("2026-12-05T12:00:00");
const at = (iso) => iso;
const entry = (id, lastActivityAt, kind = "session", createdAt = "2026-01-01T00:00:00") =>
  ({ kind, id, lastActivityAt: at(lastActivityAt), createdAt });

test("G-1 桶键判定：今天/昨天/近7天/近30天/更早按月 各一档", () => {
  assert.equal(bucketKeyOf("2026-12-05T08:00:00", NOW), "today");
  assert.equal(bucketKeyOf("2026-12-05T23:59:00", NOW), "today", "今天的 23:59 仍是今天（日历日口径，不是 24h）");
  assert.equal(bucketKeyOf("2026-12-04T23:00:00", NOW), "yesterday", "昨天的 23:00 已是前一个日历日");
  assert.equal(bucketKeyOf("2026-12-04T08:00:00", NOW), "yesterday");
  assert.equal(bucketKeyOf("2026-11-29T08:00:00", NOW), "week", "6 天前");
  assert.equal(bucketKeyOf("2026-11-28T08:00:00", NOW), "week", "7 天前（diff=7 是近 7 天的边界）");
  assert.equal(bucketKeyOf("2026-11-27T08:00:00", NOW), "month", "8 天前进近 30 天");
  assert.equal(bucketKeyOf("2026-11-06T08:00:00", NOW), "month", "29 天前");
  assert.equal(bucketKeyOf("2026-11-05T08:00:00", NOW), "older-2026-11", "30 天前沉到按月");
  assert.equal(bucketKeyOf("2026-06-01T08:00:00", NOW), "older-2026-06");
});

test("G-2 跨天动态迁移：同一行今天在「今天」、明天在「昨天」、再过三天沉组（拍板 D2 核心）", () => {
  const line = entry("s-fixed", "2026-12-05T09:00:00");
  assert.equal(bucketKeyOf(line.lastActivityAt, new Date("2026-12-05T12:00:00")), "today");
  assert.equal(bucketKeyOf(line.lastActivityAt, new Date("2026-12-06T12:00:00")), "yesterday");
  assert.equal(bucketKeyOf(line.lastActivityAt, new Date("2026-12-08T12:00:00")), "week");
  assert.equal(bucketKeyOf(line.lastActivityAt, new Date("2026-12-12T12:00:00")), "week");
  assert.equal(bucketKeyOf(line.lastActivityAt, new Date("2026-12-13T12:00:00")), "month");
  // 连续使用永远在「今天」组：最后活动时间随使用刷新，而今天的活动永远 diff=0
  assert.equal(bucketKeyOf("2026-12-05T23:59:00", new Date("2026-12-05T00:00:00")), "today");
});

test("G-3 非法/空时间 → undefined（不编时间，进兜底组）", () => {
  assert.equal(bucketKeyOf("", NOW), undefined);
  assert.equal(bucketKeyOf("not-a-time", NOW), undefined);
});

test("G-4 混排：房间 + 会话同级，组内按最后活动倒序、等时保持输入序（ds-bot 同构）", () => {
  const groups = groupedEntriesOf([
    entry("s-old", "2026-12-04T08:00:00"),
    entry("r-new", "2026-12-05T10:00:00", "room"),
    entry("s-new", "2026-12-05T10:00:00"),   // 与房间等时：输入里在房间后 → 排房间后
    entry("r-mid", "2026-12-05T09:00:00", "room"),
  ], NOW);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].key, "today");
  assert.deepEqual(groups[0].entries.map((item) => `${item.kind}:${item.id}`),
    ["room:r-new", "session:s-new", "room:r-mid"], "等时保序：先到先排");
  assert.equal(groups[1].key, "yesterday");
  assert.deepEqual(groups[1].entries.map((item) => item.id), ["s-old"]);
});

test("G-5 组序固定 + 更早按月倒序；空组不产出（open-webui 同构）", () => {
  const groups = groupedEntriesOf([
    entry("a", "2026-06-01T08:00:00"),
    entry("b", "2026-11-01T08:00:00"),
    entry("c", "2026-11-20T08:00:00"),
    entry("d", "2026-12-05T08:00:00"),
    entry("e", "2026-12-04T08:00:00"),
  ], NOW);
  assert.deepEqual(groups.map((group) => group.key),
    ["today", "yesterday", "month", "older-2026-11", "older-2026-06"],
    "11-20 距今 15 天 → month；无 week 行 → week 组不出现；更早按月倒序");
  assert.equal(groups.every((group) => group.entries.length > 0), true, "空组不产出");
});

test("G-6 非法时间行进兜底组、排最末", () => {
  const groups = groupedEntriesOf([
    entry("bad", ""),
    entry("good", "2026-12-05T08:00:00"),
    entry("bad2", "oops"),
  ], NOW);
  assert.equal(groups.length, 2);
  assert.equal(groups[1].key, "unknown");
  assert.equal(groups[1].label, "更早");
  assert.deepEqual(groups[1].entries.map((item) => item.id), ["bad", "bad2"]);
});

test("G-7 空输入 → 空数组", () => {
  assert.deepEqual(groupedEntriesOf([], NOW), []);
});

test("G-8 桶显示名", () => {
  assert.equal(bucketLabelOf("today"), "今天");
  assert.equal(bucketLabelOf("yesterday"), "昨天");
  assert.equal(bucketLabelOf("week"), "近 7 天");
  assert.equal(bucketLabelOf("month"), "近 30 天");
  assert.equal(bucketLabelOf("older-2026-11"), "更早：2026-11");
});

test("G-9 投影：会话行与房间行都归一到 ListEntry；房间无活动退回 createdAt", () => {
  const fromSession = sessionEntryOf({ sessionId: "s-1", time: { lastActivityAt: "2026-12-05T08:00:00", createdAt: "2026-12-01T00:00:00" } });
  assert.deepEqual(fromSession, { kind: "session", id: "s-1", lastActivityAt: "2026-12-05T08:00:00", createdAt: "2026-12-01T00:00:00" });
  const fromRoom = roomEntryOf({ id: "r-1", createdAt: "2026-12-02T00:00:00", lastActivityAt: null });
  assert.equal(fromRoom.lastActivityAt, "2026-12-02T00:00:00", "null 活动时间退回创建时间（拍板 D2/D7 的降级语义）");
});

/* ── Task 0002 · 双高亮互斥（2026-12-06 用户拍板：房间行持有高亮，会话行不进选中态）── */
import { isRoomRootSession } from "../frontend/src/api/session-grouping.ts";

test("RS-1 是房间 root + 当前打开 → 判定 true（会话行退出选中态，房间行亮）", () => {
  const rooms = [{ id: "r-1", root: { sessionId: "s-root" } }];
  assert.equal(isRoomRootSession(rooms, "s-root"), true, "root 会话的行不进选中态（高亮由房间行持有）");
});

test("RS-2 普通会话（非任何房间 root）+ 当前打开 → 判定 false（会话行正常高亮）", () => {
  const rooms = [{ id: "r-1", root: { sessionId: "s-root" } }];
  assert.equal(isRoomRootSession(rooms, "s-other"), false);
});

test("RS-3 非当前打开 → 恒 false（undefined 或别的会话都不亮）", () => {
  const rooms = [{ id: "r-1", root: { sessionId: "s-root" } }, { id: "r-2", root: { sessionId: "s-root-2" } }];
  assert.equal(isRoomRootSession(rooms, undefined), false);
  assert.equal(isRoomRootSession(rooms, "s-root-2"), true, "第二个房间的 root 互不影响、各自判定");
  assert.equal(isRoomRootSession(undefined, "s-root"), false, "无房间数据 → 恒 false");
});
