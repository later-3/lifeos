// 场景一 · 端到端（打桩版，不调真模型）。
//
// ## 与既有测试的区别（为什么还要这个文件）
//
// 已有的都是**分段**证明：
// - scenario-one-chain.test.mjs：**工具直调** `send.execute()` —— 不经 HTTP 路由、不经工具执行器、不经事件通道；
// - queue-dispatch.test.mjs：走 HTTP，但只有「用户 → 单个会话」这一段；
// - send-contract.test.mjs：唤醒是手搓 `wakeInitiator` 直调。
//
// 这个文件把场景一的**每一跳**用真实 HTTP 串起来（等价于"用户在界面上发一句，
// agent 自己派活、自己被唤醒、自己读答复、自己回答"，只是模型被换成打桩）：
//
//   用户 --HTTP--> architect 第一轮（执行 lifeos_send 派活，本轮结束）
//   coder 挂起（正在干活）
//   用户 --HTTP--> coder 在跑时排队一条（队列 + E-10 来源 + queue_changed）
//   coder 完成 → 队列自动下发（真 resume 链）；**不再**自动叫醒 architect（Task 0051 拍板）
//   coder 执行 lifeos_send(kind:"back") 回执 → architect 会话收到新 turn（地址从 origin 解析）
//   architect 第二轮（由回执驱动）：执行 lifeos_session_read 读 coder 的答复 → 产出回答
//
// 每一跳都有断言：202+turnId、coder origin（三件套）、队列项来源、queue_changed 事件、
// architect 第二轮 origin（kind=agent）、session_read 结果、send 回执与真实会话 id 一致（F-1）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, label, tries = 500) {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return;
    await sleep(20);
  }
  throw new Error(`等不到：${label}`);
}

/** 读会话 JSONL（落盘真相）。 */
async function entriesOf(home, agentId, sessionId) {
  const { findSessionFile } = await import("../src/agent-host.ts");
  const found = await findSessionFile(agentId, sessionId);
  assert.ok(found !== undefined, `会话文件应在：${agentId}/${sessionId}`);
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(found.path, "utf8");
  return raw.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

const originsOf = (entries) => entries
  .filter((entry) => entry?.type === "custom" && entry.customType === "lifeos_turn_origin")
  .map((entry) => entry.data);

test("场景一 E2E：用户问 architect → 派活 coder → 排队 → coder 完成 → 队列下发 + 唤醒 → read → 回答", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-sc1-e2e-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home);
  const events = [];
  const controller = new AbortController();

  try {
    // ── 前置：architect（默认 Agent）+ coder（新建）+ 两条会话 ──
    const agents = (await (await fetch(`${base}/api/agents`)).json()).items;
    const architect = agents.find((item) => item.id === "lifeosagent") ?? agents[0];
    const createdAgent = await (await fetch(`${base}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Coder" }),
    })).json();
    const coderId = createdAgent.agent.id;
    const archSid = (await (await fetch(`${base}/api/agents/${architect.id}/projects/workspace/sessions`, { method: "POST" })).json()).sessionId;
    /*
     * coder 的会话用 **peerConversation** 建（真实路径）：它是对端会话，
     * 带 `lifeos_peer` 标记 —— send 的第 ⑥ 步校验靠它认"这条会话是我们的"。
     * 裸 `POST /sessions` 建的会话没有标记，send 会报 not_found（实测）。
     */
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation(architect.id, coderId, "workspace", home, { newSession: true });
    assert.equal(peer.ok, true);
    const coderSid = peer.conversation.sessionId;

    // ── 打桩：coder 挂起（正在干活）；architect 两轮由脚本驱动（模拟 agent loop 用工具）──
    const { getSession } = await import("../src/agent-host.ts");
    const archState = await getSession(architect.id, archSid, home);
    const coderState = await getSession(coderId, coderSid, home);
    assert.ok(archState !== undefined && coderState !== undefined);
    // R3-P1（Task 0049）：真实会话每轮由 `runTurn` 先写 origin；本测的 architect 轮次是
    // 脚本驱动的（不经过 runTurn），而 `lifeos_session_read` 现在要鉴权（无 origin = 最严）。
    // 补一条**用户发起**的 origin（等价于用户点了发送）。
    const { TURN_ORIGIN_ENTRY } = await import("../src/turn-origin.ts");
    archState.session.sessionManager.appendCustomEntry(TURN_ORIGIN_ENTRY, { kind: "user", at: new Date().toISOString() });
    Object.defineProperty(archState.session, "model", { value: undefined, configurable: true });
    Object.defineProperty(coderState.session, "model", { value: undefined, configurable: true });

    const coderPrompts = [];
    let coderRelease = [];
    coderState.session.prompt = async (text) => {
      coderPrompts.push(text);
      coderState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
      await new Promise((resolve) => coderRelease.push(resolve));   // 挂起 = 正在干活
    };

    const archTurns = [];
    archState.session.prompt = async (text) => {
      archTurns.push({ text, sendReceipt: undefined, readResult: undefined });
      archState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
      const turn = archTurns[archTurns.length - 1];
      const { createAgentTools } = await import("../src/agent-tools.ts");
      const tools = createAgentTools({
        agentId: architect.id, projectId: "workspace", sessionId: archSid,
        get taskId() { return undefined; }, onEnterTask: async () => {},
      });

      if (archTurns.length === 1) {
        // 第 1 轮：architect 决定派活 → **真实工具执行器**走 send 的六步校验 + peerConversation + runTurn
        const send = tools.find((tool) => tool.name === "lifeos_send");
        assert.ok(send !== undefined, "send 在 architect 的工具集里");
        const result = await send.execute("call-send-e2e", {
          agent: coderId, message: "内容实体的接口现在能用了吗？帮我看一下",
          session: { kind: "id", sessionId: coderSid },
          projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" }, receipt: "required",
        });
        turn.sendReceipt = result.details;
      } else {
        // 第 2 轮（被唤醒）：读 coder 的答复
        const read = tools.find((tool) => tool.name === "lifeos_session_read");
        assert.ok(read !== undefined, "session_read 在 architect 的工具集里");
        // tail=5：回执驱动的第二轮来得比队列下发晚，coder 尾部已是排队消息；读多条才能覆盖答复正文
        turn.readResult = await read.execute(`call-read-${archTurns.length}`, { agent: coderId, sessionId: coderSid, tail: 5 });
        archState.session.sessionManager.appendMessage({
          role: "assistant",
          content: [{ type: "text", text: "coder 确认：接口能用，GET /api/feed 返回 200。" }],
          timestamp: Date.now(),
        });
      }
      archState.session.sessionManager.appendMessage({
        role: "assistant", content: [{ type: "toolCall", id: `call-t${archTurns.length}`, name: "x", arguments: {} }], timestamp: Date.now(),
      });
    };

    // ── 事件通道（SSE 兼容路径）：收事件名 ──
    const sse = await fetch(`${base}/api/events?transport=sse`, { signal: controller.signal });
    assert.equal(sse.status, 200);
    const reader = sse.body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const line of decoder.decode(value, { stream: true }).split("\n")) {
            const m = /^event: (.+)$/.exec(line);
            if (m !== null) events.push(m[1]);
          }
        }
      } catch { /* 关闭 */ }
    })();
    await sleep(300);

    // ════ 第 1 跳：用户问 architect（HTTP）════
    const askUser = await fetch(`${base}/api/agents/${architect.id}/sessions/${archSid}/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "内容实体的接口现在能用了吗？" }),
    });
    assert.equal(askUser.status, 202, "① 用户 → architect：202 受理");
    const { turnId } = await askUser.json();
    assert.ok(typeof turnId === "string" && turnId !== "", "① 202 带 turnId");

    // ② architect 派活 → coder 开跑
    await waitFor(async () => coderPrompts.length === 1, "② coder 开跑（architect 派活）");
    assert.equal(coderPrompts[0], "内容实体的接口现在能用了吗？帮我看一下");

    // ③ coder 的 origin 记录发起方三件套（地址随消息走，落盘）
    const coderOrigin = originsOf(await entriesOf(home, coderId, coderSid)).at(-1);
    assert.equal(coderOrigin?.kind, "agent", "③ origin kind=agent");
    assert.equal(coderOrigin?.agentId, architect.id, "③ 发起方是 architect");
    assert.equal(coderOrigin?.initiatorSessionId, archSid, "③ 带发起方会话 id");
    assert.equal(coderOrigin?.callId, "call-send-e2e", "③ 带 callId");

    // ① architect 第一轮结束（send 立即返回，它不等 coder）
    await waitFor(async () => archTurns.length === 1, "① architect 第一轮结束");

    // ════ 第 2 跳：用户在 coder 在跑时排队一条（队列 + 来源 + 事件）════
    const queuePost = await fetch(`${base}/api/agents/${coderId}/sessions/${coderSid}/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "顺便把 README 也改一下", behavior: "followUp" }),
    });
    assert.equal(queuePost.status, 202, "④ 在跑发消息 → 202 入队");
    const { readQueue } = await import("../src/session-queue.ts");
    const queued = (await readQueue(coderId, coderSid)).items;
    assert.equal(queued.length, 1, "④ 队列有一条");
    assert.deepEqual(queued[0]?.from, { kind: "user" }, "④ E-10 来源=用户");
    await waitFor(async () => events.includes("queue_changed"), "④ queue_changed 广播");

    // ════ coder 完成 → 队列自动下发；不再自动叫醒 architect（0051）════
    coderState.session.sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "确认：接口能用，GET /api/feed 返回 200。" }],
      timestamp: Date.now(),
    });
    for (const resolve of coderRelease) resolve();
    coderRelease = [];

    // ⑤ 队列自动下发（正常完成 → 自动发下一条）
    await waitFor(async () => coderPrompts.length === 2, "⑤ 队列自动下发");
    assert.equal(coderPrompts[1], "顺便把 README 也改一下");

    // ⑥ 反转更新（R1-126 新契约）：coder 第一轮完成（⑤ 的队列下发就发生在收尾之后，即完成事实）
    // → required 派活没 back → 系统代回执到达 architect（「完成不叫醒」不再成立）；
    // 通知中心仍有 coder 名下的用户提醒（owner 视角历史）
    await waitFor(async () => archTurns.length >= 2, "⑥ architect 收到系统代回执（新 turn）");
    assert.match(archTurns[1].text, /【系统代回执】/, "⑥ 兜底可辨（前缀；旧断言 archTurns==1 不再成立）");
    const noticesJson = await (await fetch(`${base}/api/agents/${coderId}/notices`)).json();
    const doneNotice = (noticesJson.items ?? []).find((n) => n.kind === "peer_done" && n.sessionId === coderSid);
    assert.ok(doneNotice !== undefined, "⑥ 通知中心有用户提醒（兜底）");

    // ⑥b coder 执行 back 回执 → architect 会话收到新 turn（地址从 coder 会话的 origin 解析）
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const coderTools = createAgentTools({
      agentId: coderId, projectId: "workspace", sessionId: coderSid,
      get taskId() { return undefined; }, onEnterTask: async () => {},
    });
    const coderSend = coderTools.find((tool) => tool.name === "lifeos_send");
    assert.ok(coderSend !== undefined);
    const backResult = await coderSend.execute("call-back-e2e", {
      message: "回执：接口能用，GET /api/feed 返回 200（详情用 lifeos_session_read 读我的会话）。",
      session: { kind: "back" },
    });
    assert.equal(backResult.details.agent, architect.id, "⑥b back 路由到派活方 architect");
    assert.equal(backResult.details.sessionId, archSid, "⑥b 回执进 architect 的原会话，不新建");
    assert.equal(backResult.details.queued, false, "⑥b architect 空闲 → 直投");

    await waitFor(async () => archTurns.length === 3, "⑥b architect 收到回执（兜底 + back 共两条新 turn）");
    assert.equal(archTurns[2].text, "回执：接口能用，GET /api/feed 返回 200（详情用 lifeos_session_read 读我的会话）。", "⑥b 回执文本原样到达（archTurns[1] 是兜底）");
    const archOrigin2 = originsOf(await entriesOf(home, architect.id, archSid)).at(-1);
    assert.equal(archOrigin2?.kind, "agent", "⑥b 回执轮 origin=agent");
    assert.equal(archOrigin2?.agentId, coderId, "⑥b 发起方是 coder（执行者）");
    assert.equal(archOrigin2?.initiatorSessionId, coderSid, "⑥b 地址对称：architect 再 back 解析到 coder 会话");

    // ⑦ architect 执行 session_read 且拿到 coder 答复正文
    const turn2 = archTurns[2];
    assert.ok(turn2.readResult !== undefined, "⑦ session_read 被执行");
    assert.match(JSON.stringify(turn2.readResult), /GET \/api\/feed 返回 200/, "⑦ 读到答复正文");

    // ⑧ architect 会话回到空闲
    await waitFor(async () => {
      const meta = await (await fetch(`${base}/api/agents/${architect.id}/sessions/${archSid}`)).json();
      return meta.meta?.running !== true;
    }, "⑧ architect 空闲");

    // ⑨ 事件：turn（回合级）至少一条广播
    assert.ok(events.includes("turn"), "⑨ turn 事件有广播");

    // F-1 的等价断言：send 回执里的 sessionId === coder 会话真实 id（工具行点开的就是那条）
    assert.equal(archTurns[0].sendReceipt.sessionId, coderSid, "F-1 send 回执 sessionId === coder 会话 id");
    assert.equal(archTurns[0].sendReceipt.projectId, "workspace");
    assert.equal(archTurns[0].sendReceipt.featureId, "f-default");
    assert.equal(archTurns[0].sendReceipt.taskId, "0001");
  } finally {
    controller.abort();
    server.close();
  }
});

test("场景一 E2E（异常路径）：coder 失败 → 系统代回执说清失败；通知中心有用户提醒；back 回执把失败说清", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-sc1-err-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home);

  try {
    const agents = (await (await fetch(`${base}/api/agents`)).json()).items;
    const architect = agents[0];
    const createdAgent = await (await fetch(`${base}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Coder" }),
    })).json();
    const coderId = createdAgent.agent.id;
    const archSid = (await (await fetch(`${base}/api/agents/${architect.id}/projects/workspace/sessions`, { method: "POST" })).json()).sessionId;
    const { peerConversation } = await import("../src/peer.ts");
    const peer = await peerConversation(architect.id, coderId, "workspace", home, { newSession: true });
    assert.equal(peer.ok, true);
    const coderSid = peer.conversation.sessionId;

    const { getSession } = await import("../src/agent-host.ts");
    const archState = await getSession(architect.id, archSid, home);
    const coderState = await getSession(coderId, coderSid, home);
    assert.ok(archState !== undefined && coderState !== undefined);
    Object.defineProperty(archState.session, "model", { value: undefined, configurable: true });
    Object.defineProperty(coderState.session, "model", { value: undefined, configurable: true });

    const archTurns = [];
    archState.session.prompt = async (text) => {
      archTurns.push(text);
      archState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
      if (archTurns.length >= 2) {
        archState.session.sessionManager.appendMessage({
          role: "assistant", content: [{ type: "text", text: "coder 那边失败了（超时），我先给你说结论。" }], timestamp: Date.now(),
        });
      }
    };

    let coderRelease = [];
    let failNext = false;
    coderState.session.prompt = async (text) => {
      coderState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
      await new Promise((resolve) => coderRelease.push(resolve));
      if (failNext) throw new Error("model timeout");
    };

    const { createAgentTools } = await import("../src/agent-tools.ts");
    const tools = createAgentTools({ agentId: architect.id, projectId: "workspace", sessionId: archSid, get taskId() { return undefined; }, onEnterTask: async () => {} });
    const send = tools.find((tool) => tool.name === "lifeos_send");
    await send.execute("call-err-1", {
      agent: coderId, message: "跑一个会失败的任务",
      session: { kind: "id", sessionId: coderSid },
      projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" }, receipt: "required",
    });
    await waitFor(async () => coderRelease.length === 1, "coder 开跑");

    failNext = true;
    for (const resolve of coderRelease) resolve();
    coderRelease = [];

    // 失败 → catch 分支 → R1-126 新契约：required 派活失败也发兜底给 architect（error 文案说清失败）；
    // 通知中心（coder 名下）有用户提醒兜底。
    const coderEntries = await entriesOf(home, coderId, coderSid);
    const coderOrigin = originsOf(coderEntries).at(-1);
    assert.equal(coderOrigin?.kind, "agent", "前置：coder 这一轮的 origin 是 agent（architect 发起）");
    assert.equal(coderOrigin?.agentId, architect.id);
    assert.equal(coderOrigin?.initiatorSessionId, archSid);
    await waitFor(async () => {
      const meta = await (await fetch(`${base}/api/agents/${coderId}/sessions/${coderSid}`)).json();
      return meta.meta?.running !== true;
    }, "coder 失败收尾（running 清理）");
    await waitFor(async () => archTurns.length >= 1, "失败兜底到达 architect（新契约：error 结局也补发）");
    assert.match(archTurns[0], /【系统代回执】.+失败.+未完成/, "兜底文案含失败与未完成（不含「已完成」）");
    const { readNotices } = await import("../src/notices.ts");
    const notices = await readNotices(coderId);
    const failNotice = notices.items.find((n) => (n.kind === "peer_error" || n.kind === "turn_error") && n.sessionId === coderSid);
    assert.ok(failNotice !== undefined, "通知中心有失败提醒（用户能看到「它失败了」）");

    // coder 执行 back 回执，把失败说清 → architect 收到（地址从 coder 会话的 origin 解析）
    const { createAgentTools: makeTools } = await import("../src/agent-tools.ts");
    const coderSend = makeTools({ agentId: coderId, projectId: "workspace", sessionId: coderSid, get taskId() { return undefined; }, onEnterTask: async () => {} })
      .find((tool) => tool.name === "lifeos_send");
    const backResult = await coderSend.execute("call-err-back", {
      message: "回执：任务失败了（超时）。我用 lifeos_session_read 也读不到新内容——建议重试或换路径。",
      session: { kind: "back" },
    });
    assert.equal(backResult.details.agent, architect.id);
    assert.equal(backResult.details.sessionId, archSid);
    await waitFor(async () => archTurns.length >= 2, "back 回执 → architect 收到（兜底 + back）");
    assert.match(archTurns[1], /任务失败了/, "回执文本原样到达（archTurns[0] 是兜底；失败信息由执行者自己组织）");
    const archBackOrigin = originsOf(await entriesOf(home, architect.id, archSid)).at(-1);
    assert.equal(archBackOrigin?.kind, "agent");
    assert.equal(archBackOrigin?.agentId, coderId);
    assert.equal(archBackOrigin?.initiatorSessionId, coderSid);
  } finally { server.close(); }
});
