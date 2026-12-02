/**
 * 死代码不复活（Task 0048，2026-12-02）。
 *
 * ## 锁什么
 *
 * `pendingAnchor` / `captureReadingAnchor` 在 Task 0046 改实现后已经**只写不读**，
 * Task 0048 把它们删了。这里防止它们（或等价物）被"顺手加回来"：
 *
 *  - 它们每次滚到顶都会**遍历所有已渲染消息**读 `getBoundingClientRect`，
 *    而结果没人用（实测滚动期间该类调用共 47650 次里的相当一部分）；
 *  - 更坏的是会误导：后来的人看到 `pendingAnchor` 会以为锚点方案还在用，
 *    从而按错误的模型理解滚动代码。
 *
 * ## 为什么用源码断言
 *
 * "一个 ref 只写不读"在运行时没有任何可观测差异 —— 它不报错、不慢到能量出来、
 * 行为完全正常。只有读代码或做静态检查才能发现。所以这里锁源码。
 *
 * ## 活性
 *
 * 把 `pendingAnchor` 的声明加回去 → 第 1 条立刻红。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const APP = readFileSync(new URL("../frontend/src/App.tsx", import.meta.url), "utf8");

/** 去掉注释行，只留代码（注释里引用历史是允许的）。 */
function codeOnly(src) {
  return src.split("\n")
    .filter((line) => {
      const t = line.trimStart();
      return !t.startsWith("*") && !t.startsWith("//") && !t.startsWith("/*");
    })
    .join("\n");
}

const CODE = codeOnly(APP);

test("阅读锚点的死代码没有复活（pendingAnchor / captureReadingAnchor）", () => {
  assert.equal(CODE.includes("pendingAnchor"), false,
    "pendingAnchor 回来了 —— 它在 Task 0046 之后只写不读，每次滚到顶白遍历所有消息读 getBoundingClientRect");
  assert.equal(CODE.includes("captureReadingAnchor"), false,
    "captureReadingAnchor 回来了 —— 同上");
});

test("App 不再 import reading-anchor（当前无生产调用点）", () => {
  assert.equal(/from "\.\/api\/reading-anchor"/.test(CODE), false,
    "App 又 import reading-anchor 了 —— 要么真的用起来（那就得有读取它的地方），要么别引");
});

test("恢复阅读位置仍用 scrollHeight 增量（0046 的修复没被回退）", () => {
  assert.ok(CODE.includes("lastScrollHeight"), "lastScrollHeight 不见了 —— 滚动补偿会退回锚点方案");
  assert.ok(CODE.includes("container.scrollTop += grew"), "增量补偿不见了");
  assert.ok(CODE.includes("compensated"), "compensated 不见了 —— 贴顶判据会被自身补偿污染，分页卡死");
});

test("reading-anchor.ts 的头注写明「无生产调用点」（避免误以为在用）", () => {
  const path = new URL("../frontend/src/api/reading-anchor.ts", import.meta.url);
  assert.ok(existsSync(path), "reading-anchor.ts 被删了 —— 它的单测与知识仍要保留");
  const src = readFileSync(path, "utf8");
  assert.ok(src.includes("无生产调用点"), "头注没写清现状；下一个人会以为锚点还在生产路径上");
});
