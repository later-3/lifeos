/**
 * 「查看对话过程」的**读路径**句柄（Task 0034 · P1 · P0-1；reviewer 0005 P1 检视）。
 *
 * ## 缺陷（reviewer 0005 · P0-1，2026-11-24）
 *
 * 运行期唯一的句柄来源是 `tool_execution_update`，而 Pi **只 emit、不落盘**
 *（`pi/packages/agent/src/agent-loop.ts:779-789`、`:930-949`）。读路径只能从
 * `toolResult.details` 取，而 `lifeos_ask` 实测阻塞 10–30 分钟 —— 于是刷新 / 切走再切回 /
 * 断线重连之后，运行中的那条 ask **没有句柄**，入口不存在。
 *
 * ## 修法
 *
 * ask/send 拿到对端 sessionId 时，除了 `onUpdate`（事件路径）再落一条
 * `lifeos_peer_call` plain custom 条目（读路径）。`messagesOf` 按 **toolCallId** 配对补位，
 * `toolResult.details` 仍是权威。
 *
 * ## 本文件锁什么
 *
 * 1. **读路径（无 toolResult）** 必须拿得到 `peerSessionId` —— 这条在修复前**必红**（P0-1 的门禁）；
 * 2. 有 toolResult 时以 **result 为准**（补位不许覆盖、不许重复）；
 * 3. `toolCallId` 不匹配的不许乱配（宁可没有）；
 * 4. 纯函数口径：空串 / 缺字段 / 坏行一律当作"没有"；
 * 5. 工具真的会写这条条目（`appendPeerCall` 在 ask/send 的 onUpdate 同一处）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { getSession, createSession } from "../src/agent-host.ts";
import { peerConversation } from "../src/peer.ts";
import { appendPeerCall, peerCallOf, peerCallsOf, PEER_CALL_ENTRY } from "../src/peer-call.ts";
import { startOn } from "./server-harness.mjs";

const SESSION_ID = "01a204ba-3c1e-7c4a-9d2f-2b6a1f5e8c31";
const OTHER_SESSION = "01a2ffff-1111-2222-3333-444455556666";

/**
 * 全新家目录：**先装、后设 `LIFEOS_HOME`**。
 *
 * 顺序不能反（实测踩过）：先设 env 再装，两个动作之间（以及更早那些用例留下的异步尾巴）
 * 任何一次 `resolveHome()` 都会把 stray 目录写进这个**新**家目录 —— `installHome` 于是返回
 * `exists`（一个字节都不装），后面拿骨架模板时就报"家目录安装完整吗"，看起来像环境问题。
 * 先装完再设 env，窗口内没人能往这里写。
 */
const freshHome = async (prefix, expectFresh = false) => {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const installed = await installHome(process.cwd(), home);
  if (expectFresh) assert.equal(installed.status, "installed", "夹具要求一个全新的家目录（其它用例的异步尾巴不许落进来）");
  process.env.LIFEOS_HOME = home;
  return home;
};

/** 写一份会话文件（消息/条目按给定顺序），返回临时家目录。 */
const writeSession = async (lines) => {
  const home = await freshHome("lifeos-peer-call-");
  const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
  await mkdir(dir, { recursive: true });
  const body = [
    { type: "session", version: 3, id: "s1", timestamp: "2026-11-19T00:00:00.000Z", cwd: "" },
    { type: "message", id: "u1", parentId: "s1", timestamp: "2026-11-19T00:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: "问一下 coder" }], timestamp: 1 } },
    ...lines,
  ];
  await (await import("node:fs/promises")).writeFile(
    join(dir, "2026-11-19T00-00-00-000Z_s1.jsonl"),
    body.map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
  return home;
};

/** 运行中的现场：assistant 里有 toolCall，toolResult **还没有**。 */
const RUNNING_ASSISTANT = {
  type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-19T00:00:02.000Z",
  message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "lifeos_ask", arguments: { agent: "coder" } }], timestamp: 2 },
};

const PEER_CALL_ENTRY_LINE = (sessionId, toolCallId = "c1") => ({
  type: "custom", customType: PEER_CALL_ENTRY, id: `pc-${toolCallId}`, parentId: "a1",
  timestamp: "2026-11-19T00:00:02.500Z",
  data: { toolCallId, sessionId, peerAgentId: "coder", at: "2026-11-19T00:00:02.500Z" },
});

const TOOL_RESULT = (sessionId, parentId = "a1") => ({
  type: "message", id: "r1", parentId, timestamp: "2026-11-19T00:00:03.000Z",
  message: {
    role: "toolResult", toolCallId: "c1", toolName: "lifeos_ask", isError: false, timestamp: 3,
    content: [{ type: "text", text: `coder · state=idle\nsession: ${sessionId}\n` }],
    details: { agent: "coder", sessionId },
  },
});

/**
 * 关服务并**等它真的关完**。
 *
 * 为什么要 await：`server.close(cb)` 只保证"不再接新连接"，进行中的请求处理可能还在跑
 * （比如 `getSession` → `ensureDefaultTask` 会写家目录）。下一个用例立刻切 `LIFEOS_HOME`
 * 时，这些后台写入会落进**新**家目录，于是新家目录不再为空、
 * `installHome` 返回 `exists`（实测：本文件 T-A20 曾因此拿不到骨架模板而假红）。
 */
const closeServer = (server) => new Promise((resolve) => { server.close(() => resolve()); });

/** 起服务 → GET /sessions/s1 → 返回那个 toolCall 块。 */
const readToolCallBlock = async (home) => {
  const { server, base } = await startOn(home);
  try {
    const response = await fetch(`${base}/api/agents/lifeosagent/sessions/s1`);
    assert.equal(response.status, 200);
    const body = await response.json();
    const call = body.messages.flatMap((message) => message.blocks ?? []).find((block) => block.type === "toolCall");
    assert.ok(call !== undefined, "工具块必须在（否则下面的断言是在空集上跑的）");
    return call;
  } finally { await closeServer(server); }
};

test("T-A16 读路径（无 toolResult）：运行中的 ask 也能拿到 peerSessionId（修复前必红）", async () => {
  /*
   * 这就是用户会做的动作：ask 跑着，他刷新 / 切走再切回 / 断线重连。
   * 修法之前，这里的块只有 `type,id,name,arguments`（reviewer 探针 A 的实测输出）。
   */
  const home = await writeSession([RUNNING_ASSISTANT, PEER_CALL_ENTRY_LINE(SESSION_ID)]);
  const call = await readToolCallBlock(home);
  assert.equal(call.peerSessionId, SESSION_ID,
    "运行中（toolResult 还没有）时，读路径必须能从 lifeos_peer_call 拿到句柄");
  assert.equal(call.result, undefined, "这一轮确实还没结束（否则测的不是 P0-1 那条路径）");
});

test("T-A17 补位不许覆盖 result：有 toolResult 时以它为准", async () => {
  /*
   * 权威始终是 `toolResult.details`（工具返回时决定的事实）。
   *
   * **父链必须是真的**（reviewer 0005 · P1-N1）：`buildSessionPath` 从叶子回溯，
   * 兄弟节点不在路径上。所以条目要写成 `assistant → peer_call → toolResult` 一条链 ——
   * 两者同挂 `a1` 时 peer_call 会被挤出投影，于是"补位 vs result"的冲突**根本不存在**，
   * 那条守卫有没有都照样绿（实测删掉守卫全绿 = 假绿）。
   * 活性：删掉 `agent-host.ts` 的 `block.peerSessionId !== undefined` 守卫 → 本条必须变红。
   */
  const home = await writeSession([
    RUNNING_ASSISTANT,
    PEER_CALL_ENTRY_LINE(OTHER_SESSION, "c1"),
    TOOL_RESULT(SESSION_ID, "pc-c1"),
  ]);
  const call = await readToolCallBlock(home);
  assert.equal(call.peerSessionId, SESSION_ID, "result 与补位冲突时，以 result 为准");
});

test("T-A17c 条目与 result 一致时：值就是那条会话（幂等，不额外改写）", async () => {
  /*
   * 对称场景（reviewer 0005 · r2 建议；r3 · P2-s1 修正）。
   *
   * ⚠️ 先说清它**不能**锁什么：两者一致时，"补位改写"与"补位跳过"产出的结果**逐字节相同**，
   * 所以这个场景在原理上无法区分"守卫在不在"。我原来写的 `occurrences === 1` 是不可证伪的断言
   * （JS 对象连写两次同名键，序列化后仍然只有一个；reviewer 实测：把补位改成连写两次 → 本用例仍绿）。
   * 已删掉那半句。
   *
   * 现在它只保留**值断言**（弱）：一致的时候拿到的就是那条会话。
   * "result 优先"这条契约由 **T-A17**（冲突场景 + 真实父链）独家守住 —— 那一条删掉守卫会变红。
   */
  const home = await writeSession([
    RUNNING_ASSISTANT,
    PEER_CALL_ENTRY_LINE(SESSION_ID, "c1"),
    TOOL_RESULT(SESSION_ID, "pc-c1"),
  ]);
  const call = await readToolCallBlock(home);
  assert.equal(call.peerSessionId, SESSION_ID, "两者一致 → 值就是那条会话");
});

test("T-A17b toolCallId 对不上就不配（宁可没有，也不串到别的调用上）", async () => {
  /*
   * 条目是按 toolCallId 精确配对的。配不上的条目绝不能顺手套到最近的那个工具调用上 ——
   * 那会让用户点开一条**别的**会话（同族教训：C310 / toolCallId 兜底配错）。
   */
  const home = await writeSession([
    RUNNING_ASSISTANT,
    PEER_CALL_ENTRY_LINE(SESSION_ID, "c-other"),
  ]);
  const call = await readToolCallBlock(home);
  assert.equal(call.peerSessionId, undefined, "toolCallId 不匹配 → 不配、不猜");
});

test("T-A18 纯函数：peerCallOf 的口径（空串/缺字段/坏行一律当作没有）", () => {
  assert.deepEqual(peerCallOf({ toolCallId: "c1", sessionId: SESSION_ID }), { toolCallId: "c1", sessionId: SESSION_ID });
  assert.deepEqual(
    peerCallOf({ toolCallId: "c1", sessionId: SESSION_ID, peerAgentId: "coder" }),
    { toolCallId: "c1", sessionId: SESSION_ID, peerAgentId: "coder" },
  );
  assert.equal(peerCallOf(undefined), undefined, "没有 data");
  assert.equal(peerCallOf(null), undefined, "null");
  assert.equal(peerCallOf("garbage"), undefined, "不是对象");
  assert.equal(peerCallOf({ sessionId: SESSION_ID }), undefined, "缺 toolCallId 配不上");
  assert.equal(peerCallOf({ toolCallId: "" , sessionId: SESSION_ID }), undefined, "空 toolCallId");
  assert.equal(peerCallOf({ toolCallId: "c1", sessionId: "" }), undefined, "空串会话 = 没有（与 peerSessionIdOf 同口径）");
  assert.equal(peerCallOf({ toolCallId: "c1", sessionId: 12345 }), undefined, "类型不对不认");
});

test("T-A18b 纯函数：peerCallsOf 只收 custom 条目，忽略别的条目类型", () => {
  const entries = [
    { sourceEntry: { type: "message", message: { role: "assistant" } } },
    { sourceEntry: { type: "custom", customType: "lifeos_turn_origin", data: { kind: "user" } } },
    { sourceEntry: { type: "custom", customType: PEER_CALL_ENTRY, data: { toolCallId: "c1", sessionId: SESSION_ID } } },
    { sourceEntry: { type: "custom", customType: PEER_CALL_ENTRY, data: { toolCallId: "c2", sessionId: OTHER_SESSION } } },
  ];
  const map = peerCallsOf(entries);
  assert.equal(map.get("c1"), SESSION_ID);
  assert.equal(map.get("c2"), OTHER_SESSION);
  assert.equal(map.size, 2, "只认对的两条（别的条目类型不许混进来）");
});

test("T-A19 appendPeerCall：只写能配对的条目，写失败不抛", () => {
  const written = [];
  const writer = { appendCustomEntry: (customType, data) => { written.push({ customType, data }); return "id-1"; } };
  appendPeerCall(writer, { toolCallId: "c1", peerSessionId: SESSION_ID, peerAgentId: "coder" });
  assert.equal(written.length, 1);
  assert.equal(written[0].customType, PEER_CALL_ENTRY);
  assert.equal(written[0].data.toolCallId, "c1");
  assert.equal(written[0].data.sessionId, SESSION_ID);
  assert.equal(written[0].data.peerAgentId, "coder");

  appendPeerCall(writer, { toolCallId: "  ", peerSessionId: SESSION_ID });
  appendPeerCall(writer, { toolCallId: "c2", peerSessionId: "" });
  assert.equal(written.length, 1, "空 toolCallId / 空会话不写垃圾数据");

  const thrower = { appendCustomEntry: () => { throw new Error("disk full"); } };
  assert.doesNotThrow(() => appendPeerCall(thrower, { toolCallId: "c3", peerSessionId: SESSION_ID }),
    "写会话失败不能把一次 ask/send 打断");
  assert.doesNotThrow(() => appendPeerCall(undefined, { toolCallId: "c4", peerSessionId: SESSION_ID }),
    "缺 writer（老调用/测试 ctx）时跳过，不报错");
});

/**
 * 造一套"发起方 + 对端"的最小现场，返回可用的工具集与对端会话。
 *
 * 两个工具要各测一次（reviewer 0005 · r2 的 P2-r2）：`ask` 与 `send` 是**两段独立的代码**
 * （`agent-tools.ts` 里两份 `appendPeerCall`），只测其中一个时删掉另一处**全量仍然全绿**。
 */
const peerTools = async (home) => {
  await createAgent({ id: "peer-a", name: "Peer A" });
  await createAgent({ id: "peer-b", name: "Peer B" });
  const initiatorSessionId = await createSession("peer-a", process.cwd(), "workspace");
  const peer = await peerConversation("peer-a", "peer-b", "workspace", home, { newSession: true });
  assert.equal(peer.ok, true);
  const peerSessionId = peer.conversation.sessionId;

  const peerState = await getSession("peer-b", peerSessionId, home);
  assert.ok(peerState !== undefined);
  Object.defineProperty(peerState.session, "model", { value: undefined, configurable: true });
  peerState.session.prompt = async () => {};   // 默认不跑真模型；需要造"在跑"的用例自己再换掉

  const initiatorState = await getSession("peer-a", initiatorSessionId, home);
  assert.ok(initiatorState !== undefined);
  const tools = createAgentTools({
    agentId: "peer-a", projectId: "workspace", sessionId: initiatorSessionId,
    get taskId() { return undefined; },
    onEnterTask: async () => {},
    sessionEntries: initiatorState.session.sessionManager,
  });
  return { tools, peerSessionId, initiatorState, peerState };
};

/** 会话里落了几条 `lifeos_peer_call`（读路径的句柄来源）。 */
const peerCallEntries = (initiatorState) =>
  initiatorState.session.sessionManager.getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === PEER_CALL_ENTRY);

test("T-A20a ask 真的会落 lifeos_peer_call（与 send 是两段代码，要各测一次）", async () => {
  /*
   * reviewer 0005 · r2 · P2-r2：原 T-A20 名字写 "ask / send" 但只驱动了 send；
   * 实测删掉 ask 那处 `appendPeerCall`（`src/agent-tools.ts:512`）后全量 1751/1751 仍全绿 —— ask 零覆盖。
   *
   * 打桩：对端 prompt 永不 resolve（= ask 正在跑），用 `timeoutMs: 200` 让它及时返回；
   * 断言只看**副作用**（条目落没落），不看返回值。
   *
   * ⚠️ 注意这条走的是 **ask 的 timeout 分支**（r3 · P2-s3）：它证明的是"超时返回时条目也已经在了"，
   * **不**代表"ask 跑到底"那条路径 —— 后者由下一条 T-A20a2 覆盖（两条都跑，才说明条目在
   * `runTurn` 之前就写、与 ask 怎么结束无关）。
   */
  const home = await freshHome("lifeos-peer-call-ask-", true);
  const { tools, peerSessionId, initiatorState, peerState } = await peerTools(home);
  peerState.session.prompt = async (text) => {
    peerState.session.sessionManager.appendMessage({
      role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
    });
    await new Promise(() => {});   // 永不 resolve：模拟 ask 在跑
  };
  const ask = tools.find((tool) => tool.name === "lifeos_ask");
  assert.ok(ask !== undefined);
  await ask.execute(
    "call-ask",
    { agent: "peer-b", message: "在吗", sessionId: peerSessionId, timeoutMs: 200 },
  ).catch(() => {});

  const calls = peerCallEntries(initiatorState);
  assert.equal(calls.length, 1, "ask 也要落一条 lifeos_peer_call（读路径的句柄来源）");
  assert.equal(calls[0].data.toolCallId, "call-ask", "必须带上 toolCallId，否则读侧配不上");
  assert.equal(calls[0].data.sessionId, peerSessionId);
});

test("T-A20a2 ask 未超时（对端立即答完）也落同一条条目 —— 与结束方式无关", async () => {
  /*
   * r3 · P2-s3 的补充：T-A20a 只覆盖了 **timeout 分支**。这条让对端的 prompt 立刻返回，
   * ask 走到"跑完"那条路 —— 条目仍然要在，因为它在 `runTurn` **之前**就写了。
   * 只测一支的话，"条目依赖 ask 怎么结束"这类回归不会被发现。
   */
  const home = await freshHome("lifeos-peer-call-ask-done-", true);
  const { tools, peerSessionId, initiatorState, peerState } = await peerTools(home);
  peerState.session.prompt = async (text) => {
    peerState.session.sessionManager.appendMessage({
      role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
    });
    peerState.session.sessionManager.appendMessage({
      role: "assistant", content: [{ type: "text", text: "在的" }], stopReason: "stop", timestamp: Date.now(),
    });
  };
  const ask = tools.find((tool) => tool.name === "lifeos_ask");
  assert.ok(ask !== undefined);
  const result = await ask.execute(
    "call-ask-2",
    { agent: "peer-b", message: "在吗", sessionId: peerSessionId, timeoutMs: 5000 },
  );
  // 先确认打的桩真的生效了（否则这条会在"没人跑"的空集上判，testing 2.26）
  assert.equal(result.details.timedOut, false, "对端立即答完 → 这一轮不能是超时返回");
  assert.equal(result.details.state, "idle", "答完之后快照应当是 idle（说明 ask 真的跑完了）");

  const calls = peerCallEntries(initiatorState);
  assert.equal(calls.length, 1, "未超时那条路径也要有那条条目");
  assert.equal(calls[0].data.toolCallId, "call-ask-2");
  assert.equal(calls[0].data.sessionId, peerSessionId);
});

test("T-A20c send 真的会落 lifeos_peer_call（ask 那条见 T-A20a）", async () => {
  /*
   * 与 T-A20a 对称（reviewer 0005 · r2 · P2-r2 要求"两条各测一次"）。
   * send 不阻塞：对端 prompt 立即返回即可，断言只看副作用。
   */
  const home = await freshHome("lifeos-peer-call-tool-", true);
  const { tools, peerSessionId, initiatorState } = await peerTools(home);
  const send = tools.find((tool) => tool.name === "lifeos_send");
  assert.ok(send !== undefined);
  await send.execute("call-2", { agent: "peer-b", message: "派个活", sessionId: peerSessionId }).catch(() => {});

  const calls = peerCallEntries(initiatorState);
  assert.equal(calls.length, 1, "send 要落一条 lifeos_peer_call（读路径的句柄来源）");
  assert.equal(calls[0].data.toolCallId, "call-2", "必须带上 toolCallId，否则读侧配不上");
  assert.equal(calls[0].data.sessionId, peerSessionId);
});

test("T-A20b 落盘之后，读路径从文件里也能取回（跨进程重启的等价验）", async () => {
  /*
   * 上一条验的是内存里的 branch。这一条走**文件**：把会话写出落盘，再用一个新的
   * SessionManager 打开（等价于进程重启 / 刷新），确认条目还在、还能配对。
   */
  const home = await freshHome("lifeos-peer-call-disk-");
  await createAgent({ id: "peer-a", name: "Peer A" });
  await createAgent({ id: "peer-b", name: "Peer B" });
  const sessionId = await createSession("peer-a", process.cwd(), "workspace");
  const state = await getSession("peer-a", sessionId, home);
  assert.ok(state !== undefined);
  // Pi 对"没有对话的会话"不落盘：先补一条 user + 一条 assistant(toolCall)，再造"运行中"的现场
  state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "问" }], timestamp: 1 });
  state.session.sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "call-9", name: "lifeos_ask", arguments: { agent: "peer-b" } }],
    timestamp: 2,
  });
  appendPeerCall(state.session.sessionManager, { toolCallId: "call-9", peerSessionId: SESSION_ID, peerAgentId: "peer-b" });

  // 从磁盘找文件，确认条目真的写进去了（不是只在内存里）
  const { readdir } = await import("node:fs/promises");
  const dir = join(home, "agents", "peer-a", "projects", "workspace", "sessions");
  const file = (await readdir(dir)).find((name) => name.endsWith(`_${sessionId}.jsonl`));
  assert.ok(file !== undefined, "会话必须已经落盘（Pi 在首条 user/assistant 消息后才建文件）");
  const text = await readFile(join(dir, file), "utf8");
  assert.match(text, new RegExp(PEER_CALL_ENTRY), "条目必须落进会话文件（否则进程重启后读路径仍然没有句柄）");

  // 再从读路径取一次（等价于刷新/重启后重新打开这个会话）
  const { server, base } = await startOn(home);
  try {
    const response = await fetch(`${base}/api/agents/peer-a/sessions/${sessionId}`);
    assert.equal(response.status, 200);
    const body = await response.json();
    const call = body.messages.flatMap((message) => message.blocks ?? []).find((block) => block.type === "toolCall");
    assert.ok(call !== undefined, "工具块必须在");
    assert.equal(call.peerSessionId, SESSION_ID, "从磁盘重建的会话里，运行中的 ask 仍然能拿到句柄");
  } finally { await closeServer(server); }
});
