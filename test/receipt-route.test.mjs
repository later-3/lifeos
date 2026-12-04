// receipt-route：back 回执地址解析的穷举（Task 0051 · 04-P1-2）。
//
// "回执发给谁"是一个可穷举的判定（backend 2.7 / architecture 2.5）：
// 五种形态 + 混合顺序，每种一个具体输入一个结论。
// 活性（testing 2.4）：改解析规则（取第一条 / 忽略空 sessionId）必红。
import { test } from "node:test";
import assert from "node:assert/strict";

const fresh = async (mod) => await import(`../src/${mod}.ts?c=${Date.now()}`);

const agentOrigin = (agentId, sessionId) => ({ kind: "agent", agentId, initiatorSessionId: sessionId });
const userOrigin = { kind: "user" };

test("R-1 有 agent origin → 路由到它", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([agentOrigin("arch", "sess-arch-1")]);
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "sess-arch-1" });
});

test("R-2 多条 agent origin → 取最后一条（回执回最近一次派活）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "sess-arch-1"),
    agentOrigin("reviewer", "sess-rev-1"),
    agentOrigin("arch", "sess-arch-2"),
  ]);
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "sess-arch-2" });
});

test("R-3 中间的 user origin 不打断查找（调度者插话不改变派活地址）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "sess-arch-1"),
    userOrigin,                      // 调度者（用户）中途插话
    agentOrigin("arch", "sess-arch-1"), // 又一次派活
    userOrigin,
  ]);
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "sess-arch-1" });
});

test("R-4 只有 user origin → no_agent_origin（不是被派活的会话）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([userOrigin, userOrigin]);
  assert.deepEqual(route, { ok: false, reason: "no_agent_origin" });
});

test("R-5 无 origin（空流）→ no_agent_origin", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  assert.deepEqual(receiptRouteOf([]), { ok: false, reason: "no_agent_origin" });
});

test("R-6 最后一条 agent origin 的 initiatorSessionId 为空 → no_initiator_session（不猜）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  // 老数据：登记了 agentId 但没写发起方会话 id
  const route = receiptRouteOf([agentOrigin("arch", "sess-arch-1"), { kind: "agent", agentId: "arch" }]);
  assert.deepEqual(route, { ok: false, reason: "no_initiator_session" });
});

test("R-7 空串 initiatorSessionId 同样按缺失处理（parseOrigin 已 trim，这里锁行为）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([{ kind: "agent", agentId: "arch", initiatorSessionId: "" }]);
  assert.deepEqual(route, { ok: false, reason: "no_initiator_session" });
});

test("R-8 originsOf：从分支条目按顺序收集，坏行跳过（turn-origin 的入口）", async () => {
  const { originsOf, TURN_ORIGIN_ENTRY } = await fresh("turn-origin");
  const entry = (data) => ({ type: "custom", customType: TURN_ORIGIN_ENTRY, data });
  const branch = [
    entry({ kind: "user" }),
    { type: "custom", customType: "lifeos_other", data: { kind: "agent", agentId: "x" } }, // 别的 custom 不收
    entry({ kind: "agent", agentId: "arch", initiatorSessionId: "s1", at: "2026-12-04T00:00:00Z" }),
    entry({ kind: "nonsense" }),                       // 坏行：跳过
    entry(undefined),                                  // 无 data：跳过
    entry({ kind: "agent", agentId: "reviewer", initiatorSessionId: "s2" }),
  ];
  const origins = originsOf(branch);
  assert.equal(origins.length, 3, "user + 两条 agent 都收；坏行/别的 custom 不收");
  assert.deepEqual(origins[0], { kind: "user" });
  assert.deepEqual(origins[1], { kind: "agent", agentId: "arch", initiatorSessionId: "s1" });
  assert.deepEqual(origins[2], { kind: "agent", agentId: "reviewer", initiatorSessionId: "s2" });

  // 与 receiptRouteOf 串联：解析出最后一条的地址
  const { receiptRouteOf } = await fresh("receipt-route");
  assert.deepEqual(receiptRouteOf(origins), { ok: true, agentId: "reviewer", sessionId: "s2" });
});

test("R-9 文案：两种失败都有可行动的出口", async () => {
  const { receiptRouteErrorText } = await fresh("receipt-route");
  assert.match(receiptRouteErrorText("no_agent_origin"), /不是被派活的会话/);
  assert.match(receiptRouteErrorText("no_agent_origin"), /invalid_request/);
  assert.match(receiptRouteErrorText("no_initiator_session"), /发起方会话地址/);
});

test("R-10 活性：解析规则退回『取第一条』必红", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const origins = [agentOrigin("arch", "first"), agentOrigin("reviewer", "second")];
  const route = receiptRouteOf(origins);
  assert.equal(route.ok ? route.agentId : "", "reviewer", "取最后一条——改成取第一条这条必红");
});
