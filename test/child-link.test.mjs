// 子边条目 `lifeos_child_link`（Task 0005 · 跨 Agent 子树）：解析、两代兼容、去重、配对判据。
//
// 活性（testing 2.4）：每条都对应一个会静默出错的地方 ——
// - 只读新条目 → 存量 22/26 条跨 Agent 边消失（C-2 必红）
// - 不去重 → 同一子会话被挂两次（C-3 必红）
// - 配对判据放宽成"空串匹配任意" → 回执写错边（C-5 必红）
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHILD_LINK_ENTRY, appendChildLink, childLinkMatchesToolCall, childLinkOf,
  childLinksFromBranch, childLinksOf,
} from "../src/child-link.ts";
import { PEER_CALL_ENTRY } from "../src/peer-call.ts";

const entry = (customType, data) => ({ type: "custom", customType, data });

test("C-1 新条目：完整字段解析；origin 缺省不猜（按 manual）", () => {
  const link = childLinkOf({ sessionId: "s-1", agentId: "coder", projectId: "lifeos", origin: "tool", toolCallId: "tc-1", at: "2026-12-08T00:00:00.000Z" });
  assert.deepEqual(link, { sessionId: "s-1", agentId: "coder", projectId: "lifeos", origin: "tool", toolCallId: "tc-1", at: "2026-12-08T00:00:00.000Z" });
  // 缺字段 → 不解析（不编 agentId）
  assert.equal(childLinkOf({ sessionId: "s-1" }), undefined);
  assert.equal(childLinkOf({ agentId: "coder" }), undefined);
  assert.equal(childLinkOf({ sessionId: "  ", agentId: "coder" }), undefined, "空白 id 等于没有");
  assert.equal(childLinkOf(null), undefined);
});

test("C-2 【活性·两代】旧的 lifeos_peer_call 也要认——只读新条目会让存量边静默消失", () => {
  const links = childLinksOf([
    entry(PEER_CALL_ENTRY, { toolCallId: "tc-old", sessionId: "s-old", peerAgentId: "coder" }),
  ]);
  assert.equal(links.length, 1, "旧条目必须能变成一条边（真实数据 22/26 条跨 Agent 边靠它）");
  assert.deepEqual(links[0], { sessionId: "s-old", agentId: "coder", origin: "tool", toolCallId: "tc-old" });
  // 活性的写法：把 childLinkFromEntry 里的 PEER_CALL_ENTRY 分支删掉 → 这条红（length 0）

  // 没有 peerAgentId 的老条目：不知道子会话在谁名下 → 跳过，不编 agentId
  assert.deepEqual(childLinksOf([entry(PEER_CALL_ENTRY, { toolCallId: "tc-x", sessionId: "s-x" })]), []);
});

test("C-3 【活性·去重】同一次派活写两代条目 → 只算一条边，且新条目优先（它有 projectId）", () => {
  const links = childLinksOf([
    entry(PEER_CALL_ENTRY, { toolCallId: "tc-1", sessionId: "s-1", peerAgentId: "coder" }),
    entry(CHILD_LINK_ENTRY, { sessionId: "s-1", agentId: "coder", projectId: "lifeos", origin: "tool", toolCallId: "tc-1" }),
  ]);
  assert.equal(links.length, 1, "同一个子会话只能有一条边（否则前端挂两次）");
  assert.equal(links[0].projectId, "lifeos", "新代优先：旧代没有 projectId，留着旧的那条会让组装多一次反查（甚至反查不到）");
});

test("C-3b 同一个子会话被两条边指向（不同父）→ 收边阶段按 (agentId, sessionId) 去重", () => {
  const links = childLinksOf([
    entry(CHILD_LINK_ENTRY, { sessionId: "s-1", agentId: "coder", origin: "manual" }),
    entry(CHILD_LINK_ENTRY, { sessionId: "s-1", agentId: "coder", origin: "tool", toolCallId: "tc-9" }),
  ]);
  assert.equal(links.length, 1);
});

test("C-4 不同 Agent 下的同名 sessionId 是两条边（id 可能撞，agent 是限定）", () => {
  const links = childLinksOf([
    entry(CHILD_LINK_ENTRY, { sessionId: "same", agentId: "coder" }),
    entry(CHILD_LINK_ENTRY, { sessionId: "same", agentId: "reviewer" }),
  ]);
  assert.equal(links.length, 2, "不同 Agent 的会话是两条边（去重键必须含 agentId）");
});

test("C-5 【活性·配对】toolCallId 配对必须精确；空 id 不匹配任何边", () => {
  const link = { sessionId: "s", agentId: "coder", origin: "tool", toolCallId: "tc-1" };
  assert.equal(childLinkMatchesToolCall(link, "tc-1"), true);
  assert.equal(childLinkMatchesToolCall(link, "tc-2"), false);
  assert.equal(childLinkMatchesToolCall(link, undefined), false);
  assert.equal(childLinkMatchesToolCall(link, "   "), false);
  assert.equal(childLinkMatchesToolCall({ ...link, toolCallId: undefined }, "tc-1"), false, "没有 id 的边不匹配任何调用");
  // 活性：把空 id 分支改成 return true → 上面两条红
});

test("C-6 appendChildLink：写进 writer 的条目形状正确；writer 缺席/坏数据/抛错都不炸", () => {
  const written = [];
  const writer = { appendCustomEntry: (type, data) => { written.push({ type, data }); } };
  appendChildLink(writer, { sessionId: "s-1", agentId: "coder", projectId: "lifeos", origin: "manual" });
  assert.equal(written.length, 1);
  assert.equal(written[0].type, CHILD_LINK_ENTRY);
  assert.equal(written[0].data.sessionId, "s-1");
  assert.equal(written[0].data.agentId, "coder");
  assert.equal(written[0].data.origin, "manual");
  assert.equal(typeof written[0].data.at, "string", "at 由写入口补（读侧不必猜）");

  // 空 id：不写垃圾
  appendChildLink(writer, { sessionId: "", agentId: "coder", origin: "manual" });
  assert.equal(written.length, 1, "配不上的条目没有意义");

  // writer 缺席：静默跳过（老调用/测试构造的 ctx）
  appendChildLink(undefined, { sessionId: "s-2", agentId: "coder", origin: "manual" });
  assert.equal(written.length, 1);

  // 写失败：不抛（元数据失败 ≠ 主操作失败）
  const throwing = { appendCustomEntry: () => { throw new Error("disk full"); } };
  assert.doesNotThrow(() => appendChildLink(throwing, { sessionId: "s-3", agentId: "coder", origin: "manual" }));
});

test("C-7 childLinksFromBranch：非 custom / 其它 customType 一律忽略", () => {
  const links = childLinksFromBranch([
    { type: "message", customType: CHILD_LINK_ENTRY, data: { sessionId: "s-1", agentId: "coder" } },   // 类型不对
    { type: "custom", customType: "lifeos_active_scope", data: { sessionId: "s-2", agentId: "coder" } },
    { type: "custom", customType: CHILD_LINK_ENTRY, data: { sessionId: "s-3", agentId: "coder" } },
  ]);
  assert.deepEqual(links.map((link) => link.sessionId), ["s-3"]);
});
