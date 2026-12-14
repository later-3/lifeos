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
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "sess-arch-1", callId: "" });
});

test("R-2 多条 agent origin → 取最后一条（回执回最近一次派活）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "sess-arch-1"),
    agentOrigin("reviewer", "sess-rev-1"),
    agentOrigin("arch", "sess-arch-2"),
  ]);
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "sess-arch-2", callId: "" });
});

test("R-3 中间的 user origin 不打断查找（调度者插话不改变派活地址）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "sess-arch-1"),
    userOrigin,                      // 调度者（用户）中途插话
    agentOrigin("arch", "sess-arch-1"), // 又一次派活
    userOrigin,
  ]);
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "sess-arch-1", callId: "" });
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

test("R-6 最新一条 agent origin 无地址、但更早有一条带地址的派活 → 取那条（Task 0031 · P1-3 补）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  // 旧语义（修前）：这里报 no_initiator_session。
  // 新语义：无地址的 agent origin 不是派活（HTTP 直投的身份标注就是这种形状），
  // 它不能遮住前面的派活地址——否则 [派活, HTTP agent origin] 就把回执弄丢了（reviewer 实测）。
  // 完整场景与活性见 R-16。
  const route = receiptRouteOf([agentOrigin("arch", "sess-arch-1"), { kind: "agent", agentId: "arch" }]);
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "sess-arch-1", callId: "" });
});

test("R-6b 全部 agent origin 都没有地址（无任何带地址的派活）→ no_initiator_session（不猜）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  // 真·老数据：登记了 agentId 但全流没有发起方会话 id。
  // 这个出口必须保留：它与 no_agent_origin（压根没被派活过）是两种病，文案不同。
  const route = receiptRouteOf([{ kind: "agent", agentId: "arch" }, { kind: "agent", agentId: "coder" }]);
  assert.deepEqual(route, { ok: false, reason: "no_initiator_session" });
});

test("R-7 空串 initiatorSessionId 同样不是派活（跳过，直到找到有地址的）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  // 空串与缺失同义（parseOrigin 已 trim）。修前这里报 no_initiator_session；
  // 现在它是“无地址 → 继续往前找”，而本流里没有更早的派活，所以仍然是 no_initiator_session。
  const alone = receiptRouteOf([{ kind: "agent", agentId: "arch", initiatorSessionId: "" }]);
  assert.deepEqual(alone, { ok: false, reason: "no_initiator_session" }, "空串不算地址，全流也没别的派活");
  // 正向对照：空串那条之后/之前有一条真派活时，取真派活。
  const withReal = receiptRouteOf([
    agentOrigin("arch", "sess-arch-1"),
    { kind: "agent", agentId: "coder", initiatorSessionId: "" },
  ]);
  assert.deepEqual(withReal, { ok: true, agentId: "arch", sessionId: "sess-arch-1", callId: "" });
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
  assert.deepEqual(receiptRouteOf(origins), { ok: true, agentId: "reviewer", sessionId: "s2", callId: "" });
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
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "sess-arch", callId: "" },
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
  assert.deepEqual(route, { ok: true, agentId: "frontend-developer", sessionId: "s-fd-1", callId: "" },
    "最近一次派活是 fd：别人的回执到达不改变『最近一次派活是谁』");
});

test("R-12b 正向对照：回执之后的派活仍然优先（回执只跳过自己，不重置指针）", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "s-arch-1"),         // ① arch 派活
    receiptOrigin("reviewer", "s-rev-1"),    // ② reviewer 回执到达
    agentOrigin("frontend-developer", "s-fd-1"), // ③ fd 派活（回执之后的最近派活）
  ]);
  assert.deepEqual(route, { ok: true, agentId: "frontend-developer", sessionId: "s-fd-1", callId: "" },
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
  assert.deepEqual(route, { ok: true, agentId: "reviewer", sessionId: "s-rev", callId: "" });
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

// ---- Task 0031 · P1-3：HTTP agent origin（无回执地址）不得遮住派活地址 ----

const httpAgentOrigin = (agentId) => ({ kind: "agent", agentId, via: "http" });

test("R-16 [派活origin, HTTP agent origin] → 回执发得出去（跳过无地址的那条，reviewer 实测的现场）", async () => {
  // 现场（reviewer）：调度方用 HTTP 直投并标了 origin:{kind:"agent"}（Task 0031 新增的能力），
  // 于是会话里最后一条 agent origin 是"HTTP 身份"，没有 initiatorSessionId。
  // 旧实现找到它就立刻 no_initiator_session，不再往前找 → 回执发不出去。
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "s-arch"),   // ① 派活（带地址）
    httpAgentOrigin("reviewer"),      // ② HTTP 直投的 agent 身份（无地址，不是派活）
  ]);
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "s-arch", callId: "" },
    "无回执地址的 agent origin 不是派活，必须继续往前找");
});

test("R-16b 多条 HTTP agent origin 夹在中间也不打断", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "s-arch"),
    httpAgentOrigin("coder"),
    httpAgentOrigin("reviewer"),
  ]);
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "s-arch", callId: "" });
});

test("R-16c 最近的派活优先：HTTP 身份在派活之后，仍取最近那条有地址的派活", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "s-arch"),
    agentOrigin("frontend-developer", "s-fd"),
    httpAgentOrigin("coder"),
  ]);
  assert.deepEqual(route, { ok: true, agentId: "frontend-developer", sessionId: "s-fd", callId: "" });
});

test("R-16d 全部 agent origin 都没有地址 → no_initiator_session（真的没有地址时才报错）", async () => {
  // 必须保留这个出口：否则调用方会收到 no_agent_origin（"你不是被派活的会话"），
  // 而事实是"你被派活过，但记录里没有地址"——两种病要分开说（api 2.3 的同一条道理）。
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([httpAgentOrigin("arch"), { kind: "agent", agentId: "coder" }]);
  assert.deepEqual(route, { ok: false, reason: "no_initiator_session" });
});

test("R-16e 回执 origin（receipt:true）与无地址 origin 同时存在时，仍然跳过两者", async () => {
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    agentOrigin("arch", "s-arch"),
    httpAgentOrigin("coder"),
    { kind: "agent", agentId: "reviewer", initiatorSessionId: "s-rev", receipt: true },
  ]);
  assert.deepEqual(route, { ok: true, agentId: "arch", sessionId: "s-arch", callId: "" });
});

// ---- Task 0031 · P1-3 delegate：无 callId 的 agent origin 不得遮住 delegate 锚点 ----

test("R-17 delegateAnchorOf：跳过 HTTP 身份标注，取真 delegate 派活（reviewer 现场）", async () => {
  const { delegateAnchorOf } = await fresh("receipt-route");
  const anchor = delegateAnchorOf([
    { kind: "agent", agentId: "arch", initiatorSessionId: "s-arch", callId: "dc-1#1" },
    httpAgentOrigin("reviewer"),   // HTTP 直投的身份（无 callId）——旧实现取到它就当非 delegate
  ]);
  assert.deepEqual(anchor, { parentAgentId: "arch", parentSessionId: "s-arch", callId: "dc-1#1" },
    "无 callId 的 origin 不是 delegate 派发，跳过它继续往前找");
});

test("R-17b delegateAnchorOf：最近一条带 callId 的优先（多次派活）", async () => {
  const { delegateAnchorOf } = await fresh("receipt-route");
  const anchor = delegateAnchorOf([
    { kind: "agent", agentId: "arch", initiatorSessionId: "s-arch", callId: "dc-1#1" },
    httpAgentOrigin("coder"),
    { kind: "agent", agentId: "frontend-developer", initiatorSessionId: "s-fd", callId: "dc-2#3" },
  ]);
  assert.deepEqual(anchor, { parentAgentId: "frontend-developer", parentSessionId: "s-fd", callId: "dc-2#3" });
});

test("R-17c delegateAnchorOf：没有 callId 的 origin → undefined（普通 send 的 back，零行为变化）", async () => {
  const { delegateAnchorOf } = await fresh("receipt-route");
  assert.equal(delegateAnchorOf([agentOrigin("arch", "s-arch"), httpAgentOrigin("coder")]), undefined);
  assert.equal(delegateAnchorOf([]), undefined);
});

test("R-17d delegateAnchorOf：回执到达的 origin 同样跳过（receipt:true 不是派发）", async () => {
  const { delegateAnchorOf } = await fresh("receipt-route");
  const anchor = delegateAnchorOf([
    { kind: "agent", agentId: "arch", initiatorSessionId: "s-arch", callId: "dc-1#1" },
    { kind: "agent", agentId: "reviewer", initiatorSessionId: "s-rev", callId: "dc-9#1", receipt: true },
  ]);
  assert.deepEqual(anchor, { parentAgentId: "arch", parentSessionId: "s-arch", callId: "dc-1#1" });
});

// ---- Task 0031 · P2-②：多跳场景下"对汇合通知 back"的完整语义 ----

test("R-18 多跳：汇合通知那一轮的 back 能解析到更早的派活方（这是改进，旧语义下中层无法向上回执）", async () => {
  // 现场（reviewer probe-0031r2-convergence-back2.mjs 的 ②）：architect 派活给 arch，
  // arch 又派给 coder；coder 回执后 arch 收到**汇合通知**（无地址无 callId）。
  // arch 对汇合通知 back：
  //   修前 → no_initiator_session（architect 的 call 永远 open，上层盲等）
  //   修后 → 投给 architect（多跳链能收口）
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([
    { kind: "agent", agentId: "architect", initiatorSessionId: "s-architect", callId: "dc-1" }, // ① architect 派活给 arch（带地址 + callId）
    { kind: "agent", agentId: "coder", via: "lifeos_delegate" }, // ② 汇合通知到达（无地址无 callId）
  ]);
  assert.deepEqual(route, { ok: true, agentId: "architect", sessionId: "s-architect", callId: "dc-1" },
    "多跳：中层收到汇合通知后能向上回执（旧语义下报错，architect 永远等不到）；callId 随 route 走（R1-126 清标识用）");
});

test("R-18b 单跳：没有更早的派活 → 仍然是 no_initiator_session（与上一条不矛盾）", async () => {
  // 单跳会话里只有"汇合通知"这一条 agent origin（它自己没被任何人派活过）→ 真没有地址。
  const { receiptRouteOf } = await fresh("receipt-route");
  const route = receiptRouteOf([{ kind: "agent", agentId: "coder", via: "lifeos_delegate" }]);
  assert.deepEqual(route, { ok: false, reason: "no_initiator_session" });
});

test("R-18c 多跳时核销锚点指向『别人派本会话』那条，但核销要求 child 属于本会话（P2-② 的分界）", async () => {
  // 这条把"锚点找得到"与"能不能核销"分开：
  // 锚点确实找到 architect 的 callId（R-18 的路线），但那条 child 的会话是 s-arch，
  // 若这一轮跑在别的会话里 → applyChildVerdict 的 ownSessionId 校验会挡住（见 S-2/S-3）。
  const { delegateAnchorOf } = await fresh("receipt-route");
  const anchor = delegateAnchorOf([
    { kind: "agent", agentId: "architect", initiatorSessionId: "s-architect", callId: "dc-0#1" },
    { kind: "agent", agentId: "coder", via: "lifeos_delegate" },
  ]);
  assert.deepEqual(anchor, { parentAgentId: "architect", parentSessionId: "s-architect", callId: "dc-0#1" },
    "锚点自己看不出归属 —— 归属由 applyChildVerdict(ownSessionId) 判（两条断言合起来才是完整语义）");
});

test("R-18d 活性（接线）：settleDelegateReceiptIfMatched 必须用「本轮 origin」判据（不是往后扫）", async () => {
  // 纯函数层（S-1…S-4）守的是 applyChildVerdict 的判据；这条守**调用方有没有用上它**。
  // 没有这条，把 `}, ctx.sessionId)` 改回 `})` 之后纯函数测试全绿而生产路径已经没有归属校验
  // （本轮第一次活性验证就是这样失败的 —— 见 log 2026-12-07 第三轮）。
  /*
   * 判据在 reviewer 第三轮改过一次（P1）：ownSessionId 在真实链路里恒真，换成本轮 origin 的 receipt 形状。
   * 这条接线断言跟着改，但**守的东西没变**：核销入口必须真的调用那个判据，
   * 不能"函数写好了、生产路径没用上"（C006 的教训）。
   */
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/agent-tools.ts", import.meta.url), "utf8");
  const fn = source.slice(source.indexOf("async function settleDelegateReceiptIfMatched"),
    source.indexOf("async function ", source.indexOf("async function settleDelegateReceiptIfMatched") + 10));
  assert.match(fn, /isDeliveryTurnOf\(/, "核销必须调用 isDeliveryTurnOf（本轮 origin 判据）");
  assert.match(fn, /origins\.at\(-1\)/, "判据必须读**本轮** origin（最后一条），不能往后扫");
  // B9：核销抽成 settleDelegateChild（back 与批路径共用一处实现）——接线断言跟着换锚点，
  // 守的东西没变：本轮 origin 的 callId 必须真的传进核销入口，不能“函数写好了、生产路径没用上”。
  const callSite = fn.slice(fn.indexOf("await settleDelegateChild({"));
  const call = callSite.slice(0, callSite.indexOf("})") + 2);
  assert.match(call, /callId: childCallId/, `核销必须用本轮 origin 的 callId：实际 ${call.replace(/\s+/g, " ")}`);
  assert.equal(call.includes("ownSessionId"), false, "back 路径不传 ownSessionId（判据已废弃，真实链路里恒真）");
  // 接线换了入口，还要验底层没断：settleDelegateChild 内部必须真的走 applyChildVerdict（账本串行落盘）。
  const settleFn = source.slice(source.indexOf("export async function settleDelegateChild"),
    source.indexOf("export async function ", source.indexOf("export async function settleDelegateChild") + 10));
  assert.match(settleFn, /await applyChildVerdict\(/, "settleDelegateChild 必须调 applyChildVerdict（核销落账本）");
});
