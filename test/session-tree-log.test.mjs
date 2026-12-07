// session-tree-log：树异常消费的分级与去重（Task 0006 · reviewer P1）。
//
// 活性（testing 2.4）：
// - 把 orphan 也做成"每次都记" → L1 必红（刷屏）；
// - 把 cycle 降成 info → L2 必红（数据异常不可见）；
// - 把 seen 改成模块级单例 → L3（两个 Set 互不影响）必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { anomalyLogEntriesOf } from "../frontend/src/api/session-tree-log.ts";

const orphan = (sessionId, parentSessionId) => ({ kind: "orphan", sessionId, parentSessionId });
const cycle = (sessionId, parentSessionId) => ({ kind: "cycle", sessionId, parentSessionId });
const unreachable = (sessionId) => ({ kind: "unreachable", sessionId });

test("L1 孤儿 → info，且**同一 sessionId 只记第一次**（列表重建不刷屏）", () => {
  const seen = new Set();
  const first = anomalyLogEntriesOf([orphan("A", "X"), orphan("B", "Y")], seen);
  assert.equal(first.length, 2);
  assert.deepEqual(first.map((e) => e.level), ["info", "info"]);
  assert.deepEqual(first[0].details, { kind: "orphan", sessionId: "A", parentSessionId: "X" });
  assert.equal(first[0].msg.includes("父不在当前列表"), true);

  // 同一批孤儿再算一次（列表重建）→ 一条都不再记
  const second = anomalyLogEntriesOf([orphan("A", "X"), orphan("B", "Y")], seen);
  assert.deepEqual(second, [], "重复算出的孤儿必须被 seen 吃掉");

  // 新出现的一个照常记
  const third = anomalyLogEntriesOf([orphan("A", "X"), orphan("C", "Z")], seen);
  assert.deepEqual(third.map((e) => e.details.sessionId), ["C"]);
});

test("L2 环 → warn（数据异常必须可见），每次出现都报", () => {
  const seen = new Set();
  const a = anomalyLogEntriesOf([cycle("A", "B")], seen);
  const b = anomalyLogEntriesOf([cycle("A", "B")], seen);
  assert.equal(a[0].level, "warn");
  assert.equal(b.length, 1, "环不会自愈，不设「只记一次」");
  assert.equal(a[0].msg.includes("成环"), true);
  assert.deepEqual(a[0].details, { kind: "cycle", sessionId: "A", parentSessionId: "B" });
});

test("L3 不可达 → warn；`seen` 由调用方持有（两个 Set 互不影响）", () => {
  const s1 = new Set();
  const s2 = new Set();
  assert.equal(anomalyLogEntriesOf([unreachable("A")], s1).length, 1);
  assert.equal(anomalyLogEntriesOf([unreachable("A")], s2).length, 1, "另一个 Set 里它仍是第一次");
  const e = anomalyLogEntriesOf([unreachable("A")], s1);
  assert.equal(e[0].level, "warn");
  assert.equal(e[0].details.kind, "unreachable");
});

test("混合：一次给全三种 → 顺序与输入一致、级别各自正确", () => {
  const seen = new Set();
  const out = anomalyLogEntriesOf([orphan("A", "X"), cycle("B", "C"), unreachable("D")], seen);
  assert.deepEqual(out.map((e) => e.level), ["info", "warn", "warn"]);
  assert.deepEqual(out.map((e) => e.details.sessionId), ["A", "B", "D"]);
});

test("空输入 → 空输出（没有异常就别记日志）", () => {
  assert.deepEqual(anomalyLogEntriesOf([], new Set()), []);
});

test("details 里不出现凭据/正文（只放 id 与 kind）", () => {
  const seen = new Set();
  const [entry] = anomalyLogEntriesOf([orphan("A", "X")], seen);
  assert.deepEqual(Object.keys(entry.details).sort(), ["kind", "parentSessionId", "sessionId"]);
});
