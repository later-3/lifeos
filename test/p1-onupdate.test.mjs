// P1 · T-A1：ask / send 一拿到对端 sessionId 就 onUpdate 上报（不等工具返回）。
//
// 为什么这条测试必须存在（用户 2026-11-23 报"查看对话过程按钮又没了"）：
// `lifeos_ask` 是阻塞的，一次可能跑 10–30 分钟（实测 `timeoutMs: 1800000`）。
// 在那段时间里 `tool_result` 还没落地 → 前端拿不到 `peerSessionId` → 按钮不存在。
// 修法：工具在 `runTurn` **之前**就调 `onUpdate({ details: { sessionId } })`。
//
// 打桩手法（`specs/code/testing/testing.md` 2.25）：
// 把**对端会话**的 `session.prompt` 换成不 resolve 的 Promise 造"正在跑"；
// 对端会话先手工建好（这样它已在内存里，可以打桩），再让 ask 用它。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { getSession, createSession } from "../src/agent-host.ts";
import { peerConversation } from "../src/peer.ts";

/** 起一个家目录 + 两个 Agent；返回发起方会话与"已经建好的对端会话"。 */
const setup = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-p1-onupdate-"));
  /*
   * **先安装、再设 env**（reviewer 0005 · P2-r1 / 本任务 cases/2026-11-24 C004）。
   *
   * 反过来写的话，`installHome` 之前那段窗口里，别的用例的异步尾巴会拿这个新家目录去写东西，
   * `installHome` 于是看到目录"已存在"→ 返回 `exists` → 骨架模板缺失 → 本文件的用例随机红
   * （reviewer 实测：10 个忙循环负载下 30 次里 2 次红）。
   */
  const installed = await installHome(process.cwd(), home);
  if (installed.status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "peer-a", name: "Peer A" });
  await createAgent({ id: "peer-b", name: "Peer B" });
  const sessionId = await createSession("peer-a", process.cwd(), "workspace");

  // 先把对端会话建出来（这样它在内存里，下面才能给它的 prompt 打桩）
  const peer = await peerConversation("peer-a", "peer-b", "workspace", home, { newSession: true });
  assert.equal(peer.ok, true, "对端会话要能建出来");
  const peerSessionId = peer.conversation.sessionId;

  const peerState = await getSession("peer-b", peerSessionId, home);
  assert.ok(peerState !== undefined, "对端会话要能拿到");

  // 跳过鉴权守卫：runTurn 里 model !== undefined 会走 checkAuth，桩环境没有真凭据
  Object.defineProperty(peerState.session, "model", { value: undefined, configurable: true });
  return { home, sessionId, peerSessionId, peerState };
};

/** 让对端的这一轮永远不结束（模拟"ask 还在跑"），同时记录被叫了几次。 */
const hangPeer = (peerState) => {
  const calls = [];
  peerState.session.prompt = async (text) => {
    calls.push(text);
    peerState.session.sessionManager.appendMessage({
      role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
    });
    await new Promise(() => {});   // 永不 resolve
  };
  return calls;
};

/** 让对端的这一轮立刻结束（send 用：它本来就不阻塞，但我们不想真跑模型）。 */
const finishPeer = (peerState) => {
  peerState.session.prompt = async (text) => {
    peerState.session.sessionManager.appendMessage({
      role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
    });
  };
};

const toolNamed = (tools, name) => {
  const hit = tools.find((tool) => tool.name === name);
  assert.ok(hit !== undefined, `工具 ${name} 必须存在`);
  return hit;
};

/** 轮询到截止时间（不用固定睡眠）。
 *
 * 为什么不用 `setTimeout(40)`（reviewer 0005 · P2-2）：裸等待在机器忙的时候会"还没发生就断言"，
 * 表现为偶发红。判据应该是"观察到了"，而不是"等了固定久"。
 */
const waitFor = async (predicate, deadlineMs = 1500) => {
  const started = Date.now();
  while (!predicate() && Date.now() - started < deadlineMs) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** 等到至少一个 onUpdate 回调到达。 */
const waitForUpdates = (updates) => waitFor(() => updates.length > 0);

/** 让对端的这一轮立刻失败（P4 会用到：对端prompt抛错时 onUpdate 已经发过了）。 */
const failPeer = (peerState) => {
  peerState.session.prompt = async (text) => {
    peerState.session.sessionManager.appendMessage({
      role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
    });
    throw new Error("对端模型不可用（桩）");
  };
};

test("T-A1b send：同样在返回前 onUpdate（一致性，两条路径一个形状）", async () => {
  const { sessionId, peerSessionId, peerState } = await setup();
  finishPeer(peerState);

  const tools = createAgentTools({
    agentId: "peer-a", projectId: "workspace", sessionId,
    get taskId() { return undefined; },
    onEnterTask: async () => {},
  });

  const updates = [];
  const send = toolNamed(tools, "lifeos_send");
  await send.execute(
    "call-2",
    { agent: "peer-b", message: "派个活", session: { kind: "id", sessionId: peerSessionId }, projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" } },
    undefined,
    (partial) => { updates.push(partial); },
  ).catch(() => {});

  const withSession = updates.find((u) => u?.details?.sessionId === peerSessionId);
  assert.ok(withSession !== undefined, "send 也要带 details.sessionId（两条路径同一个形状）");
});
