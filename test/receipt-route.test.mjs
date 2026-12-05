// receipt-route：back 回执地址解析的穷举（Task 0051 · 04-P1-2；Task 0057 补回执链形）。
//
// "回执发给谁"是一个可穷举的判定（backend 2.7 / architecture 2.5）：
// 基本形态 + 回执到达链形 + 混合顺序，每种一个具体输入一个结论。
// 活性（testing 2.4）：改解析规则（取第一条 / 忽略空 sessionId / 把回执当派活）必红。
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

// ---- Task 0057：回执到达 ≠ 派活指令（reviewer probe-receipt-route.mjs 实锤的多跳缺陷） ----

const receiptOrigin = (agentId, sessionId) => ({ kind: "agent", agentId, initiatorSessionId: sessionId, receipt: true });

test("R-11 活性：回执到达后 back 回原派活方——回执 origin 被跳过（probe 场景，删跳过逻辑必红）", async () => {
  // 链形：arch 派活给 coder → coder 子派活给 reviewer → reviewer back（回执到达 coder，
  // 落盘带 receipt:true）→ coder 完成总工作后 back。必须回 arch，不能被 reviewer 的回执带偏。
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "sess-arch"),  // ① arch 的派活（真正的派活方）
    receiptOrigin("reviewer", "sess-rev"), // ② reviewer 的**回执到达**（不是派活）
  ]);
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "sess-arch" },
    "回执是路过会话的消息不是新派活——删掉 receiptRouteOf 里的跳过逻辑这条必红（Task 0057）");
});

test("R-12 多跳混合：回执不打断查找，取最近一条派活指令", async () => {
  // 链形（coder 会话视角）：被 arch 派活 → 又被 fd 派活 → coder 派的子活（reviewer）
  // 完成后回执到达。最近派活 = fd；reviewer 的回执不能把地址改成 reviewer。
  // （回执 origin 的地址与它对应的派活相同，所以链形必须让最后的回执属于**别人**，
  // 否则旧实现『取最后一条』会假绿。）
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "s-arch-1"),        // ① arch 派活
    agentOrigin("frontend-developer", "s-fd-1"), // ② fd 派活（最近的派活指令）
    receiptOrigin("reviewer", "s-rev-1"),   // ③ reviewer 的子活回执到达
  ]);
  assert.deepEqual(route, { ok: true, agentId: "frontend-developer", sessionId: "s-fd-1" },
    "最近一次派活是 fd：别人的回执到达不改变『最近一次派活是谁』");
});

test("R-12b 正向对照：回执之后的派活仍然优先（回执只跳过自己，不重置指针）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "s-arch-1"),         // ① arch 派活
    receiptOrigin("reviewer", "s-rev-1"),    // ② reviewer 回执到达
    agentOrigin("frontend-developer", "s-fd-1"), // ③ fd 派活（回执之后的最近派活）
  ]);
  assert.deepEqual(route, { ok: true, agentId: "frontend-developer", sessionId: "s-fd-1" },
    "回执只被跳过本身，不改变之后派活的优先级");
});

test("R-13 只有回执 origin（无派活指令）→ no_agent_origin，宁可报错不猜", async () => {
  // 正常链路到不了这个形态（回执的前提是被派活过）；这是防御性锁定：
  // 回执不构成派活地址，全流只有回执时按"不是被派活的会话"报错。
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    receiptOrigin("arch", "s-arch"),
    receiptOrigin("frontend-developer", "s-fd"),
  ]);
  assert.deepEqual(route, { ok: false, reason: "no_agent_origin" });
});

test("R-14 老数据的回执轮（无 receipt 标记）不跳过——不猜、不迁移", async () => {
  // 老数据里回执轮落的 origin 没有 receipt 字段，读侧分不出派活与回执 → 按旧语义处理。
  // 这是明确的兼容折衷（Task 0057 拍板：老数据不猜），不是遗漏。
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "s-arch"),
    agentOrigin("reviewer", "s-rev"),   // 老回执轮（无标记），无法与新派活区分
  ]);
  assert.deepEqual(route, { ok: true, agentId: "reviewer", sessionId: "s-rev" });
});

test("R-15 parseOrigin：receipt 标记只在显式 true 时出现（老数据不猜）", async () => {
  const { parseOrigin } = await fresh("turn-origin");
  assert.deepEqual(
    parseOrigin({ kind: "agent", agentId: "coder", initiatorSessionId: "s1", receipt: true }),
    { kind: "agent", agentId: "coder", initiatorSessionId: "s1", receipt: true },
  );
  // 老数据：没有 receipt 字段 → 对象上不出现
  assert.deepEqual(
    parseOrigin({ kind: "agent", agentId: "coder", initiatorSessionId: "s1" }),
    { kind: "agent", agentId: "coder", initiatorSessionId: "s1" },
  );
  // 值不是 true（坏行/脏数据）→ 不猜，同样不出现
  assert.deepEqual(
    parseOrigin({ kind: "agent", agentId: "coder", initiatorSessionId: "s1", receipt: "yes" }),
    { kind: "agent", agentId: "coder", initiatorSessionId: "s1" },
  );
});
