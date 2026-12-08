// session-grouping：会话列表混排 + 日期分组的穷举（Task 0001 · P1-c，拍板 D1/D2）。
//
// 活性（testing 2.4）：把 bucketKeyOf 的周界从 `<= 7` 改成 `<= 6`（或分组去掉等时保序），
// 对应断言必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bucketKeyOf, bucketLabelOf, groupedEntriesOf, sessionEntryOf,
} from "../frontend/src/api/session-grouping.ts";

/** 固定 now：2026-12-05 12:00 本地时间（测试不依赖真实时钟）。 */
const NOW = new Date("2026-12-05T12:00:00");
const at = (iso) => iso;
const entry = (id, lastActivityAt, createdAt = "2026-01-01T00:00:00") =>
  ({ kind: "session", id, lastActivityAt: at(lastActivityAt), createdAt });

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

test("G-4 组内按最后活动倒序、等时保持输入序（ds-bot 同构；Task 0006：room 已删，只剩会话）", () => {
  const groups = groupedEntriesOf([
    entry("s-old", "2026-12-04T08:00:00"),
    entry("s-new", "2026-12-05T10:00:00"),
    entry("s-mid", "2026-12-05T09:00:00"),
    entry("s-tie", "2026-12-05T10:00:00"),   // 与 s-new 等时：输入在后 → 排在后
  ], NOW);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].key, "today");
  assert.deepEqual(groups[0].entries.map((item) => item.id),
    ["s-new", "s-tie", "s-mid"], "等时保序：先到先排");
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

test("G-9 投影：会话行归一到 ListEntry；`overrides.lastActivityAt` 改排序键但不改其它字段", () => {
  const fromSession = sessionEntryOf({ sessionId: "s-1", time: { lastActivityAt: "2026-12-05T08:00:00", createdAt: "2026-12-01T00:00:00" } });
  assert.deepEqual(fromSession, { kind: "session", id: "s-1", lastActivityAt: "2026-12-05T08:00:00", createdAt: "2026-12-01T00:00:00" });

  // Task 0006 · D1：子行用**所属根**的活动时间分桶（子树跟着根走），其余字段仍是自己的
  const fromChild = sessionEntryOf(
    { sessionId: "s-child", time: { lastActivityAt: "2026-12-01T08:00:00", createdAt: "2026-12-01T00:00:00" } },
    { lastActivityAt: "2026-12-05T08:00:00" },
  );
  assert.deepEqual(fromChild, { kind: "session", id: "s-child", lastActivityAt: "2026-12-05T08:00:00", createdAt: "2026-12-01T00:00:00" },
    "排序键变成根的；id / createdAt 不变");
});

test("G-10 D1 端到端：根与子用同一个排序键 → 落进同一个桶（这正是拍板的理由）", () => {
  const rootTime = "2026-12-05T08:00:00";
  const groups = groupedEntriesOf([
    sessionEntryOf({ sessionId: "root", time: { lastActivityAt: rootTime, createdAt: "2026-12-01T00:00:00" } }),
    // 子自己更早（12-01）——不 override 的话它会掉进更早的桶，树就被拆散了
    sessionEntryOf({ sessionId: "kid", time: { lastActivityAt: "2026-12-01T08:00:00", createdAt: "2026-12-01T00:00:00" } },
      { lastActivityAt: rootTime }),
  ], NOW);
  assert.equal(groups.length, 1, "一棵树只能占一个桶");
  assert.deepEqual(groups[0].entries.map((item) => item.id), ["root", "kid"]);
});
