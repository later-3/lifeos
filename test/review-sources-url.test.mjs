// 「检视当前 Task 的改动」的 URL（Task 0001 · 2026-12-09）。
//
// 锁住的是**一个真实故障**：这条请求原来只发四位编号，后端同号不猜 → 404，
// 而 architect 有 5 个 `0001`、coder 有 14 组同号 —— 按钮对几乎所有人都是坏的。
// 所以这里不只测"字符串拼得对"，还要测"两处调用的那个形状能带上 featureId"。
import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewSourcesPath } from "../frontend/src/api/review-sources-url.ts";

test("U1 给了 featureId 就带上（同号消歧的唯一手段）", () => {
  assert.equal(
    reviewSourcesPath({ agentId: "architect", projectId: "lifeos", taskId: "0001", featureId: "f-97foptuixy5f" }),
    "/api/agents/architect/projects/lifeos/tasks/0001/review-sources?featureId=f-97foptuixy5f",
  );
});

test("U2 没给 featureId → 不带该参数（后端唯一命中照旧 200，不许凭空造一个默认 feature）", () => {
  const path = reviewSourcesPath({ agentId: "architect", projectId: "lifeos", taskId: "0001" });
  assert.equal(path, "/api/agents/architect/projects/lifeos/tasks/0001/review-sources");
  assert.equal(path.includes("?"), false);
  // 空串与空白也算"没给"：否则会发出 `?featureId=`，后端把它当成显式指定而找不到
  assert.equal(reviewSourcesPath({ agentId: "a", projectId: "p", taskId: "0001", featureId: "" }).includes("?"), false);
  assert.equal(reviewSourcesPath({ agentId: "a", projectId: "p", taskId: "0001", featureId: "  " }).includes("?"), false);
});

test("U3 完整目录名（中文/冒号/加号）编码后仍是同一段，不能被 URL 结构吃掉", () => {
  const path = reviewSourcesPath({
    agentId: "architect", projectId: "lifeos",
    taskId: "0001-定时任务：设计与实施计划", featureId: "f-97foptuixy5f",
  });
  assert.equal(path, `/api/agents/architect/projects/lifeos/tasks/${encodeURIComponent("0001-定时任务：设计与实施计划")}/review-sources?featureId=f-97foptuixy5f`);
  // 解回来必须等于原文（验收口径：编码是可逆的，不是"看起来像"）
  const segment = path.split("/tasks/")[1].split("/review-sources")[0];
  assert.equal(decodeURIComponent(segment), "0001-定时任务：设计与实施计划");
  assert.equal(path.includes("?featureId="), true);
});

test("U4 历史脏目录名（本身是 URL 编码的）编一次解回来仍是它自己", () => {
  // 真实数据：coder/f-default 下有 `0034-Agent-%E4%BA%A4%E4%BA%92...`（被编码过两次的产物）。
  // 不编码直接拼也不会坏，但编一次必须能原样解回，否则这个 Task 从此打不开。
  const dirty = "0034-Agent-%E4%BA%A4%E4%BA%92%E4%BE%A7%E8%BE%B9%E6%A0%8F%E4%BF%AE%E5%A4%8D-+-%E7%BE%A4%E8%81%8A";
  const path = reviewSourcesPath({ agentId: "coder", projectId: "lifeos", taskId: dirty });
  const segment = path.split("/tasks/")[1].split("/review-sources")[0];
  assert.equal(decodeURIComponent(segment), dirty);
});

test("U5 含 ? / & / # 的目录名不被当成 URL 结构", () => {
  const path = reviewSourcesPath({ agentId: "a", projectId: "p", taskId: "0007-a?b&c#d", featureId: "f-x" });
  assert.equal(path.split("?").length - 1, 1, "只允许出现一个问号（featureId 那个）");
  assert.equal(path.split("&").length - 1, 0, "目录名里的 & 必须被编码");
  assert.equal(path.split("#").length - 1, 0, "目录名里的 # 必须被编码");
});
