// P7-b · T-F2d：`ask` / `send` 的**调用点**真的把新会话记进房间（不是只有底层函数能用）。
//
// 为什么必须有这一条（`testing.md` 2.4 / 2.26 的家法）：
// `p7b-room-autolink.test.mjs` 里的 18 条全部直接调 `attachSession` / `addMember` / `roomOfSession`，
// **一次都没走 ask/send**。把 `agent-tools.ts` 里那两行 `await attachNewSessionToRoom(...)` 删掉，
// 那 18 条**全都还是绿的** —— 它们测的是"函数能用"，不是"功能接上了"。
// 这跟 P7-a 的 P1-2（19 条旧测试一条都没调工具）是同一族：**实现对了，接线对了没有没人知道**。
//
// 打桩手法（`testing.md` 2.25）：
//  - 对端会话先手工建好（这样它在内存里，可以给 `prompt` 打桩）；
//  - `prompt` 换成"记一条 user 消息后立刻返回" —— 不调模型，但复刻 Pi 的真实副作用
//    （真实的 `prompt` 会把 user 消息写进会话，不模拟就等于"测了打桩、没测配对"）；
//  - `model` 定义成 undefined 跳过鉴权守卫。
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
import { clearRoomOfSessionCache, createRoom, readRoom } from "../src/room.ts";

/** 起一个家目录 + 两个 Agent；并建房把 `peer-a` 的当前会话设为 root。 */
const setup = async (options = {}) => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-p7b-wire-"));
  // **先安装、再设 env**（cases/2026-11-24 C004）
  const installed = await installHome(process.cwd(), home);
  if (installed.status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  clearRoomOfSessionCache();

  await createAgent({ id: "peer-a", name: "Peer A" });
  await createAgent({ id: "peer-b", name: "Peer B" });
  const sessionId = await createSession("peer-a", process.cwd(), "workspace");

  // 对端会话先建出来（要在内存里才能打桩）
  const peer = await peerConversation("peer-a", "peer-b", "workspace", home, { newSession: true });
  assert.equal(peer.ok, true, "对端会话要能建出来");
  const peerSessionId = peer.conversation.sessionId;
  const peerState = await getSession("peer-b", peerSessionId, home);
  assert.ok(peerState !== undefined, "对端会话要能拿到");
  Object.defineProperty(peerState.session, "model", { value: undefined, configurable: true });

  // 打桩：记一条 user 消息（复刻 Pi 的真实副作用）后立刻返回
  peerState.session.prompt = async (text) => {
    peerState.session.sessionManager.appendMessage({
      role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
    });
  };

  let room;
  if (options.room !== false) {
    const created = await createRoom({
      title: "接线测试房间", projectId: "workspace", members: ["peer-b"],
      caller: { agentId: "peer-a", sessionId },
    });
    assert.equal(created.ok, true, created.ok ? "" : `${created.code}: ${created.message}`);
    room = created.room;
  }
  return { home, sessionId, peerSessionId, peerState, room };
};

const toolNamed = (tools, name) => {
  const hit = tools.find((tool) => tool.name === name);
  assert.ok(hit !== undefined, `工具 ${name} 必须存在`);
  return hit;
};

const ctxOf = (sessionId) => ({
  agentId: "peer-a", projectId: "workspace", sessionId,
  get taskId() { return undefined; },
  onEnterTask: async () => {},
});

test("T-F2 【接线】房间里 send → 新会话自动进 room.sessions（via=send，peerAgentId 有值）", async () => {
  /*
   * 这条锁的是**调用点**：把 `agent-tools.ts` 里 send 的 `attachNewSessionToRoom` 调用删掉，
   * 本条必须红（而 `p7b-room-autolink.test.mjs` 的 18 条仍全绿）。
   *
   * 用 `newSession: true` 让 `created` 为真 —— 这是"新建"的唯一判据。
   */
  const { sessionId, room } = await setup();
  const tools = createAgentTools(ctxOf(sessionId));

  const out = await toolNamed(tools, "lifeos_send").execute(
    "call-send-1",
    { agent: "peer-b", message: "去做点事", newSession: true },
    undefined,
    undefined,
  );

  assert.equal(out.details.conversationCreated, true, "前置：这次是真新建（不是复用），否则后面的断言没有意义");
  const newSessionId = out.details.sessionId;
  assert.ok(typeof newSessionId === "string" && newSessionId !== "", "send 要回报对端会话 id");

  const onDisk = await readRoom("workspace", room.id);
  const hit = onDisk.sessions.find((s) => s.sessionId === newSessionId);
  assert.ok(hit !== undefined, `新会话必须自动进房间（实测 sessions=${onDisk.sessions.map((s) => s.sessionId).join(",")}）`);
  assert.equal(hit.via, "send", "via 要说清它是 send 产生的");
  assert.equal(hit.agentId, "peer-a", "发起方是 peer-a");
  assert.equal(hit.peerAgentId, "peer-b", "对端要记下来（P7-a 的 relation 判定靠它）");
  assert.equal(hit.addedBy, "peer-a");
  assert.deepEqual(out.details.room?.roomId, room.id, "工具回执要告诉模型记进了哪个房间");
});

test("T-F2 【接线】房间里 ask → 新会话自动进 room.sessions（via=ask）", async () => {
  const { sessionId, room } = await setup();
  const tools = createAgentTools(ctxOf(sessionId));

  const out = await toolNamed(tools, "lifeos_ask").execute(
    "call-ask-1",
    { agent: "peer-b", message: "在吗", newSession: true, timeoutMs: 2000 },
    undefined,
    undefined,
  );

  assert.equal(out.details.conversationCreated, true, "前置：这次是真新建");
  const newSessionId = out.details.sessionId;
  const onDisk = await readRoom("workspace", room.id);
  const hit = onDisk.sessions.find((s) => s.sessionId === newSessionId);
  assert.ok(hit !== undefined, "ask 产生的会话也要自动进房间");
  assert.equal(hit.via, "ask");
  assert.equal(hit.peerAgentId, "peer-b");
});

test("T-F2b 【接线】复用房间**外**的已有会话 → 不把它搬进房间（复用 ≠ 新建）", async () => {
  /*
   * 这条锁的是 `created` 判据真的生效。第一版写错了，值得记：
   *
   * 第一版复用的是“刚在房间里建出来的那条”，断言“sessions 条数不变” —— **把 `created` 判据整段删掉，
   * 五条全绿**。因为 `attachSession` 自己是幂等的，重复关联本来就写不进去。
   * 它测的是幂等性，不是 created 判据（`testing.md` 2.4：活性要按“缺陷当时的现场”改坏）。
   *
   * 真正的差别在**房间外的已有会话**：
   *   有 created 判据 → 不写（这次只是复用了别处的一条对话）；
   *   没有            → `attachSession` 会真的把它加进 sessions[]（条数 +1，用户看得见）。
   *
   * 夹具里的 `peerSessionId` 是 `setup()` 直接调 `peerConversation()` 建的，**从未经过房间**。
   */
  const { sessionId, peerSessionId, room } = await setup();
  const before = await readRoom("workspace", room.id);
  assert.equal(before.sessions.length, 1, "前置：房间里只有 root 那一条");
  assert.equal(
    before.sessions.some((s) => s.sessionId === peerSessionId), false,
    "前置：这条对端会话确实不在房间里（否则本用例测不到 created 判据）",
  );

  const tools = createAgentTools(ctxOf(sessionId));
  const out = await toolNamed(tools, "lifeos_send").execute(
    "call-1", { agent: "peer-b", message: "接着聊", sessionId: peerSessionId }, undefined, undefined,
  );
  assert.equal(out.details.conversationCreated, false, "前置：这次是复用，不是新建");
  assert.equal(out.details.room, undefined, "复用 → 不做房间记账（回执不带 room）");

  const after = await readRoom("workspace", room.id);
  assert.equal(after.sessions.length, before.sessions.length, "复用不许把房间外的会话搬进来");
  assert.equal(
    after.sessions.some((s) => s.sessionId === peerSessionId), false,
    "那条会话仍然不在房间里（历史不因一次复用而改写）",
  );
});

test("T-F2c 【接线】不在任何房间 → 与现在完全一样（不建房间、不记任何 room 字段）", async () => {
  const { sessionId } = await setup({ room: false });
  const tools = createAgentTools(ctxOf(sessionId));

  const out = await toolNamed(tools, "lifeos_send").execute(
    "call-1", { agent: "peer-b", message: "私聊", newSession: true }, undefined, undefined,
  );
  assert.equal(out.details.conversationCreated, true, "前置：确实建了新会话");
  assert.equal(out.details.room, undefined, "不在房间里 → 回执不带 room 字段（私聊行为零变化）");
});

test("T-F2d 【接线】非 host 的成员发起 → 同样自动关联（任何成员都能发起）", async () => {
  /*
   * `08-房间模型.md` §4 用户原话：「不是说只有 room 里面的主 Agent 才能创建 session，
   * 其他 Agent 也可以创建呀」。所以"我在不在房间里"看的是**我这条会话**被谁关联过，与角色无关。
   */
  const { home, sessionId } = await setup({ room: false });
  // 手工造一个 room：peer-b 是 host，peer-a 的 session 被关联成成员会话
  const made = await createRoom({
    title: "别人建的房", projectId: "workspace", members: ["peer-a"],
    caller: { agentId: "peer-b", sessionId: (await createSession("peer-b", process.cwd(), "workspace")) },
  });
  assert.equal(made.ok, true, made.ok ? "" : `${made.code}: ${made.message}`);
  const room = made.room;

  // 把 peer-a 的当前会话 join 进房间（模拟"它已经在群里了"）
  const { attachSession } = await import("../src/room.ts");
  const joined = await attachSession(room.projectId, room.id, {
    agentId: "peer-a", sessionId, via: "manual", addedBy: "peer-b",
  });
  assert.equal(joined.ok, true);
  clearRoomOfSessionCache();

  const tools = createAgentTools(ctxOf(sessionId));
  const out = await toolNamed(tools, "lifeos_send").execute(
    "call-1", { agent: "peer-b", message: "我也来一条", newSession: true }, undefined, undefined,
  );
  assert.equal(out.details.conversationCreated, true);
  assert.equal(out.details.room?.roomId, room.id, `非 host 发起也要带 roomId（home=${home}）`);

  const onDisk = await readRoom("workspace", room.id);
  assert.ok(onDisk.sessions.some((s) => s.sessionId === out.details.sessionId), "新会话要进房间");
});
