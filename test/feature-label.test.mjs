// 行上 feature 标签的显示规则（Task 0009 · 用户拍板）。
//
// 四个分支必须穷举（brief §2.2 的表）：
// `f-default` → 「默认」；有 title → title；有 id 无 title → 回落 id；没有 task → 不显示。
// 悬停文案保留完整信息（title + id），`featureId` 留给 `data-feature-id`。
import { test } from "node:test";
import assert from "node:assert/strict";
import { featureLabelOf } from "../frontend/src/api/feature-label.ts";

const task = (overrides = {}) => ({
  id: "0001", title: "切夹具任务", status: "进行中", type: "development",
  featureId: "f-5x5c34tk4m3g", ...overrides,
});

test("TL1 f-default → 「默认」（不是隐藏，也不是裸 id）", () => {
  const label = featureLabelOf(task({ featureId: "f-default" }));
  assert.ok(label);
  assert.equal(label.text, "默认");
  assert.equal(label.isDefault, true, "默认走弱化样式");
  assert.equal(label.featureId, "f-default", "data-feature-id 保留 id");
  assert.equal(label.title, "所属需求：默认（f-default）", "悬停保留完整信息（名字 + id）");
});

test("TL2 有 featureTitle → 显示名字，**不是**裸 id", () => {
  const label = featureLabelOf(task({ featureTitle: "多Agent群聊协作" }));
  assert.ok(label);
  assert.equal(label.text, "多Agent群聊协作");
  assert.notEqual(label.text, "f-5x5c34tk4m3g");
  assert.equal(label.isDefault, false);
  assert.equal(label.title, "所属需求：多Agent群聊协作（f-5x5c34tk4m3g）");
});

test("TL3 有 id 无 title → 回落 id（不编名字、不出空标签）", () => {
  const label = featureLabelOf(task());
  assert.ok(label);
  assert.equal(label.text, "f-5x5c34tk4m3g");
  assert.equal(label.title, "所属需求：f-5x5c34tk4m3g");
});

test("TL4 没有 task / featureId 为空 → 不显示（undefined）", () => {
  assert.equal(featureLabelOf(null), undefined);
  assert.equal(featureLabelOf(undefined), undefined);
  assert.equal(featureLabelOf(task({ featureId: "" })), undefined, "空 id 不冒充一个需求");
});

test("TL5 空白 featureTitle 视同读不到 → 回落 id（不显示空白）", () => {
  const label = featureLabelOf(task({ featureTitle: "   " }));
  assert.ok(label);
  assert.equal(label.text, "f-5x5c34tk4m3g");
});
