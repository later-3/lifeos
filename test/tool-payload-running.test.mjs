/**
 * 「跑着的不裁」的**可控**契约（Task 0044 · P1）。
 *
 * ## 为什么单开一个文件（这一条是踩出来的）
 *
 * 第一版把这条断言写在 `tool-payload-api.test.mjs` 里，拿真实会话跑 —— 结果**恒绿**。
 * 原因是那个会话里 `running` 的块是 **0 个**（会话已结束），于是循环体一次都没进，
 * "跑着的块没被裁"这个断言等于没测（`specs/code/testing/testing.md` 2.15 说的假断言）。
 * 实测发现：把 `isSlimmable` 的 `running` 判断删掉，那一套测试**照样全绿**。
 *
 * 所以这里用**构造的夹具**直接调纯函数：`running: true` + 有 result + 有 id 这个组合
 * 在真实数据里罕见（跑着的时候通常还没 result），但**必须**保证不被裁。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { isSlimmable } = await import("../src/tool-payload.ts");

test("running=true 且**同时**有 result 与 id → 仍然不裁（这条最容易漏）", () => {
  /*
   * 真实数据里罕见，但它是这句判断的全部意义：
   * "跑着的工具"通常没有 result（所以 hasResult 已经挡住了）；
   * 真正需要 `running` 这条判断的是**有 result 但仍在跑**的情况 ——
   * 例如工具分批返回结果、或 stream 尾部还没收到结束事件。
   */
  assert.equal(isSlimmable({ running: true, hasResult: true, callId: "c1" }), false,
    "跑着且有结果时如果被裁了，结果到了就没有正文可显示");
});

test("running=false 且同样条件 → 可以裁（对照组，证明上一条不是恒真）", () => {
  assert.equal(isSlimmable({ running: false, hasResult: true, callId: "c1" }), true);
});

test("running 未定义（老数据没有这个字段）→ 按不在跑处理", () => {
  assert.equal(isSlimmable({ hasResult: true, callId: "c1" }), true);
});

test("running 只有 true 才算跑（false / undefined 都不算）", () => {
  for (const running of [false, undefined]) {
    assert.equal(isSlimmable({ ...(running !== undefined ? { running } : {}), hasResult: true, callId: "c1" }), true,
      `running=${String(running)} 应该可裁`);
  }
});
