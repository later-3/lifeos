// peer 会话标题方向（Task 0002 · 补充缺陷，2026-12-06 用户实测）。
//
// 现象：coder 派活给 fd → 会话建在 fd 名下，标题却是「与 Frontend Developer 的对话」
// ——owner 自己的名字。fd 的列表里看，这条会话的对端是 coder，应该说「与 Coder 的对话」。
//
// 根因（file:line）：agent-tools.ts 的 send/delegate 调 `namePeerSession(state, resolved.name)`
// —— `resolvePeer` 返回的是**目标 Agent**（= 会话 owner 自己）的名字，不是对端。
// `namePeerSession` 的注释写的是「与 <对端Agent> 的对话」，实现传错了一侧。
//
// 修法：调用点改传**发起方**（sourceAgent）的名字。
// 活性：把调用点改回 resolved.name，本文件两条必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, getSession } from "../src/agent-host.ts";
import { peerConversation } from "../src/peer.ts";
import { createAgentTools } from "../src/agent-tools.ts";

const freshHome = async (prefix) => {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home;
  return home;
};

/** 发起方 peer-a + 对端 peer-b 的最小现场（peer-call.test.mjs 的 peerTools 同款，不复制口径）。 */
const peerTools = async (home) => {
  await createAgent({ id: "peer-a", name: "Peer A" });
  await createAgent({ id: "peer-b", name: "Peer B" });
  const initiatorSessionId = await createSession("peer-a", process.cwd(), "workspace");
  const peer = await peerConversation("peer-a", "peer-b", "workspace", home, { newSession: true });
  assert.equal(peer.ok, true, JSON.stringify(peer));
  const peerState = await getSession("peer-b", peer.conversation.sessionId, home);
  assert.ok(peerState !== undefined);
  Object.defineProperty(peerState.session, "model", { value: undefined, configurable: true });
  peerState.session.prompt = async () => {};   // 不跑真模型（testing 2.25 打桩三杆）
  const initiatorState = await getSession("peer-a", initiatorSessionId, home);
  assert.ok(initiatorState !== undefined);
  const tools = createAgentTools({
    agentId: "peer-a", projectId: "workspace", sessionId: initiatorSessionId,
    get taskId() { return undefined; },
    onEnterTask: async () => {},
    sessionEntries: initiatorState.session.sessionManager,
  });
  return { tools, firstConversation: peer.conversation };
};

const sessionTitleOf = async (agentId, sessionId, home) => {
  const state = await getSession(agentId, sessionId, home);
  assert.ok(state !== undefined, "会话应可装载");
  return state.session.sessionManager.getSessionName();
};

test("PT-1 复用会话：peer-b 名下标题 = 发起方名字（与 Peer A 的对话）", async () => {
  const home = await freshHome("lifeos-peer-title-reuse-");
  const { tools, firstConversation } = await peerTools(home);
  const send = tools.find((tool) => tool.name === "lifeos_send");
  assert.ok(send !== undefined);
  // 会话已存在但还没有标题（peerConversation 不起名）→ send 的 namePeerSession 补名
  const result = await send.execute("call-t1", {
    agent: "peer-b", message: "派个活",
    session: { kind: "id", sessionId: firstConversation.sessionId },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
  }).catch((error) => { throw new Error(`send 失败：${error.message}`); });
  const sid = result?.details?.sessionId;
  assert.ok(typeof sid === "string" && sid !== "", "send 的 details 必须带 sessionId");
  const title = await sessionTitleOf("peer-b", sid, home);
  assert.equal(title, "与 Peer A 的对话",
    `peer-b 名下的会话对端是 peer-a，标题应为发起方名字；实际：${title}`);
});

test("PT-2 新建会话（kind=new）同方向；同 lane 第二条带序号", async () => {
  const home = await freshHome("lifeos-peer-title-new-");
  const { tools, firstConversation } = await peerTools(home);
  const send = tools.find((tool) => tool.name === "lifeos_send");
  assert.ok(send !== undefined);
  // 先给第一条起名（复用路径），再 kind=new 建第二条 → 序号 #2
  await send.execute("call-t2a", {
    agent: "peer-b", message: "第一件",
    session: { kind: "id", sessionId: firstConversation.sessionId },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
  }).catch(() => {});
  const result = await send.execute("call-t2b", {
    agent: "peer-b", message: "第二件",
    session: { kind: "new" },
    projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" },
  }).catch((error) => { throw new Error(`send 失败：${error.message}`); });
  const sid = result?.details?.sessionId;
  assert.ok(typeof sid === "string" && sid !== "" && sid !== firstConversation.sessionId, "kind=new 应新建会话");
  const title = await sessionTitleOf("peer-b", sid, home);
  assert.equal(title, "与 Peer A 的对话 #2", `实际：${title}`);
});
