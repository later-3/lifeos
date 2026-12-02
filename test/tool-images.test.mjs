/**
 * 工具图展示计划（Task 0043）的穷举契约。
 *
 * 四条分支各一条：0 张 / 不足上限 / 正好上限 / 超过上限，外加去重与"两种形态都缺"。
 * 边界用例直接引用常量，改常量时这里会自动跟着走（不会出现"测试写死 4、实现改成 3"的假绿）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { planToolImages, TOOL_IMAGE_VISIBLE } = await import("../frontend/src/api/tool-images.ts");

const img = (n) => ({ url: `/api/attachment?path=%2Ftmp%2F${n}.png`, mimeType: "image/png" });
const tool = (images) => ({ type: "toolCall", images });

test("没有工具图 → visible 空、hidden 0", () => {
  assert.deepEqual(planToolImages([tool(undefined), { type: "text" }]), { visible: [], rest: [], hidden: 0 });
  assert.deepEqual(planToolImages([]), { visible: [], rest: [], hidden: 0 });
});

test("不足上限 → 全部显示，不出现「还有 N 张」", () => {
  const plan = planToolImages([tool([img(1), img(2)])]);
  assert.equal(plan.visible.length, 2);
  assert.equal(plan.hidden, 0);
});

test("正好等于上限 → 全部显示，hidden 0（边界不能多出一个「还有 0 张」）", () => {
  const images = Array.from({ length: TOOL_IMAGE_VISIBLE }, (_, i) => img(i));
  const plan = planToolImages([tool(images)]);
  assert.equal(plan.visible.length, TOOL_IMAGE_VISIBLE);
  assert.equal(plan.hidden, 0);
});

test("超过上限 → 前 N 张显示，其余计入 hidden", () => {
  const images = Array.from({ length: TOOL_IMAGE_VISIBLE + 3 }, (_, i) => img(i));
  const plan = planToolImages([tool(images)]);
  assert.equal(plan.visible.length, TOOL_IMAGE_VISIBLE);
  assert.equal(plan.hidden, 3);
});

test("跨多个工具块按**这一轮**聚合（不是每块各显示 N 张）", () => {
  const plan = planToolImages([tool([img(1)]), tool([img(2)]), tool([img(3)])]);
  assert.equal(plan.visible.length, 3);
  assert.equal(plan.hidden, 0);
});

test("同一个 src 只显示一次（两个工具读到同一个文件）", () => {
  const plan = planToolImages([tool([img(1), img(1)]), tool([img(1)])]);
  assert.equal(plan.visible.length, 1);
  assert.equal(plan.hidden, 0);
});

test("url 与 data 指向同一张图时算两张（形态不同就可能是不同字节，不猜）", () => {
  const plan = planToolImages([tool([img(1), { data: "AAAA", mimeType: "image/png" }])]);
  assert.equal(plan.visible.length, 2);
});

test("data URI 形态也算（老会话没有 url）", () => {
  const plan = planToolImages([tool([{ data: "AAAA", mimeType: "image/png" }])]);
  assert.equal(plan.visible.length, 1);
});

test("两种形态都缺的图不占位（取不回就没得显示，不能算进 N 张）", () => {
  const plan = planToolImages([tool([{ mimeType: "image/png" }, img(1)])]);
  assert.equal(plan.visible.length, 1);
  assert.equal(plan.hidden, 0);
});

test("只认 toolCall.images —— 用户自己发的 image 块不进这里", () => {
  const plan = planToolImages([{ type: "image", url: "/a.png", mimeType: "image/png" }]);
  assert.deepEqual(plan, { visible: [], rest: [], hidden: 0 });
});

test("hidden 恒为非负（永远不出现「还有 -1 张」）", () => {
  for (const n of [0, 1, TOOL_IMAGE_VISIBLE, TOOL_IMAGE_VISIBLE + 1]) {
    const images = Array.from({ length: n }, (_, i) => img(i));
    assert.ok(planToolImages([tool(images)]).hidden >= 0);
  }
});
