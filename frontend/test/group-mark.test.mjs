/**
 * 小组标记的判据（0006c2）：`api/group-mark.ts` 的穷举单测。
 *
 * 为什么先写这一份：三处 UI（会话头部 / Room / 会话树）都只调这里，
 * 「有没有组」「同不同组」如果各自在组件里判，就会漂出第三种说法
 * （空串算有组？未知算没组？）。把判据钉在纯函数上，组件改皮不影响语义。
 *
 * 文案断言是**逐字**的：任务书 §1 给了三句标签，自由发挥会让三处读起来不像同一件事。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ROOM_GROUP_LABEL, SAME_GROUP_LABEL, TASK_GROUP_LINE, groupIdOf, sameGroupOf,
} from "../src/api/group-mark.ts";

test("groupIdOf：非空字符串原样返回（trim 两侧空白）", () => {
  assert.equal(groupIdOf({ groupId: "grp-abc-1234" }), "grp-abc-1234");
  assert.equal(groupIdOf({ groupId: "  grp-abc-1234  " }), "grp-abc-1234");
});

test("groupIdOf：缺字段 / 空串 / 纯空白 / 非字符串 / 非对象 → undefined（整块不显示）", () => {
  for (const value of [
    undefined,
    null,
    {},
    { groupId: "" },
    { groupId: "   " },
    { groupId: 42 },
    { groupId: null },
    { groupId: {} },
    "grp-abc-1234", // 字符串本身不是 task/room 对象：不猜
    42,
  ]) {
    assert.equal(groupIdOf(value), undefined, `value=${JSON.stringify(value)}`);
  }
});

test("groupIdOf：嵌套对象不深挖（判据只认这一层的 groupId）", () => {
  assert.equal(groupIdOf({ task: { groupId: "grp-x-0001" } }), undefined);
});

test("sameGroupOf：两边都非空且相等 → true", () => {
  assert.equal(sameGroupOf({ current: { groupId: "grp-a-0001" }, row: { groupId: "grp-a-0001" }, self: false }), true);
});

test("sameGroupOf：任一缺组 / 不相等 / 自己是自己 → false", () => {
  assert.equal(sameGroupOf({ current: { groupId: "grp-a-0001" }, row: {}, self: false }), false);
  assert.equal(sameGroupOf({ current: {}, row: { groupId: "grp-a-0001" }, self: false }), false);
  assert.equal(sameGroupOf({ current: { groupId: "grp-a-0001" }, row: { groupId: "grp-b-0002" }, self: false }), false);
  assert.equal(sameGroupOf({ current: { groupId: "grp-a-0001" }, row: { groupId: "grp-a-0001" }, self: true }), false);
  assert.equal(sameGroupOf({ current: null, row: null, self: false }), false);
});

test("三句文案逐字等于任务书 §1（改了这里先红，再决定要不要改产品）", () => {
  assert.equal(TASK_GROUP_LINE, "以小组完成 · 查看 group.json");
  assert.equal(ROOM_GROUP_LABEL, "小组的讨论室");
  assert.equal(SAME_GROUP_LABEL, "同组");
});
