import test from "node:test";
import assert from "node:assert/strict";
import { toolBlockLive, toolState } from "../frontend/src/api/tool-state.ts";

test("有结果：成功=完成、isError=出错", () => {
  assert.equal(toolState({ hasResult: true, live: false }), "done");
  assert.equal(toolState({ hasResult: true, isError: true, live: false }), "error");
});

test("没有结果：这一轮还在跑=执行中；这一轮已结束=未完成（不能继续转圈）", () => {
  assert.equal(toolState({ hasResult: false, live: true }), "running");
  assert.equal(toolState({ hasResult: false, live: false }), "missing", "历史里没配到结果的调用不能显示执行中");
});

/*
 * Task 0034 · P2 · T-A8/T-A9：`toolBlockLive` 的三取值穷举。
 *
 * 为什么要有这个函数：M1 真机实测——刷新后 `meta.running: true`，
 * 界面却把正在跑的工具行写成「未完成」+「正在生成中（上一轮曾被中断）」。
 * 根因是 `live` 只认 `block.running`，而历史路径（`messagesOf`）此前从不给这个字段。
 */
test("T-A8 toolBlockLive：后端明确说在跑 → 无论 busy 都算在跑", () => {
  assert.equal(toolBlockLive({ running: true }, false), true, "历史路径后端已标记");
  assert.equal(toolBlockLive({ running: true }, true), true);
});

test("T-A9 toolBlockLive：后端没这个字段（老数据 / 直播路径）→ 回落 busy", () => {
  assert.equal(toolBlockLive({}, true), true, "老数据 + 这一轮在跑 → 执行中");
  assert.equal(toolBlockLive({ running: undefined }, true), true);
  assert.equal(toolBlockLive({}, false), false, "老数据 + 这一轮已结束 → 未完成（不是执行中）");
});

test("T-A9b toolBlockLive：后端明确说不在跑 → 压过 busy", () => {
  /*
   * 防御性：将来若后端给 `running: false`（例如"这一轮在跑但这块早就结束了"），
   * 不能被段级 busy 盖成"执行中"——那正是 P2 要修掉的另一种误判。
   */
  assert.equal(toolBlockLive({ running: false }, true), false);
});

test("T-A10b 同屏对比：前面已完成 + 后面在跑（用 toolState 组合出两种文案）", () => {
  // 前一个有结果 → done（不管 busy）
  assert.equal(toolState({ hasResult: true, live: toolBlockLive({ running: true }, true) }), "done");
  // 后一个没结果 + 在跑 → running
  assert.equal(toolState({ hasResult: false, live: toolBlockLive({}, true) }), "running");
  // 后一个没结果 + 已结束 → missing（被中断）
  assert.equal(toolState({ hasResult: false, live: toolBlockLive({}, false) }), "missing");
});
