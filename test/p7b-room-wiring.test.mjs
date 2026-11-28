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
  /*
   * ⚠️ 三个 Agent 字段的期望值**必须按语义写，不能照实现反推**（reviewer 0005 · P7-b 的 P0-1）。
   * 上一版这里写的是 `agentId: "peer-a"`（发起方）—— 那是照实现写的，于是把
   * **"agentId 记成了发起方"这个错误行为固化成了期望**。修好实现后这两条立刻红。
   *
   * | 字段 | 语义 | 期望 |
   * |---|---|---|
   * | `agentId` | 会话的 **owner**（会话建在谁名下，`peer.ts:281`） | `peer-b`（目标） |
   * | `peerAgentId` | 会话的**对端** | `peer-a`（发起方 = 我） |
   * | `addedBy` | 谁带进房间的 | `peer-a` |
   */
  assert.equal(hit.agentId, "peer-b", "agentId = 会话 owner = 目标 Agent（不是发起方）");
  assert.equal(hit.peerAgentId, "peer-a", "peerAgentId = 对端 = 发起方（P7-a 的 relation 判定靠它）");
  assert.equal(hit.addedBy, "peer-a", "addedBy = 谁带进来的 = 发起方");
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
  assert.equal(hit.agentId, "peer-b", "agentId = 会话 owner = 目标 Agent");
  assert.equal(hit.peerAgentId, "peer-a", "peerAgentId = 对端 = 发起方");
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

/*
 * ---------------------------------------------------------------------------
 * T-F2g【跨层一致性】room.sessions[].agentId 必须等于**会话真的在谁名下**
 * ---------------------------------------------------------------------------
 *
 * 为什么必须有这一层（reviewer 0005 · P7-b 的 P0-1，实测穿过了前两层）：
 * - **纯底层**（`p7b-room-autolink` 的 18 条）直接调 `attachSession`，**手传了正确的 agentId**
 *   → 底层对，测不到调用点；
 * - **纯接线**（T-F2/A2）真调了工具，但它的期望值是**照实现反推**的（`agentId: "peer-a"`）
 *   → 把错误行为固化成了期望，改实现才红。
 *
 * 只有"拿记录里的 agentId 去问底层：这条会话真的在它名下吗"这一层，能同时避开两个坑：
 * 它不关心实现怎么传参，只关心**写进 room.json 的那个值对不对**。
 *
 * 活性：把 `attachNewSessionToRoom` 的 `agentId` 改回 `ctx.agentId`（上一版的错法）→ 本条红。
 */
test("T-F2g【跨层】room.sessions[].agentId 必须等于会话的真实 owner（不是发起方）", async () => {
  const { sessionId, room } = await setup();
  const tools = createAgentTools(ctxOf(sessionId));

  const out = await toolNamed(tools, "lifeos_send").execute(
    "call-f2g", { agent: "peer-b", message: "跨层一致性", newSession: true }, undefined, undefined,
  );
  assert.equal(out.details.conversationCreated, true, "前置：这次是真新建");
  const newSessionId = out.details.sessionId;

  const onDisk = await readRoom("workspace", room.id);
  const hit = onDisk.sessions.find((s) => s.sessionId === newSessionId);
  assert.ok(hit !== undefined, "前置：新会话已经进房间（否则下面是在空集上判）");

  const { sessionExists } = await import("../src/agent-host.ts");
  const ownerIsRecorded = await sessionExists(hit.agentId, newSessionId);
  const ownerIsInitiator = await sessionExists("peer-a", newSessionId);
  const ownerIsTarget = await sessionExists("peer-b", newSessionId);

  // 先自证"这条会话确实只在一个 Agent 名下"（否则 ownerIsRecorded 可能因为两边都有而假绿）
  assert.equal(ownerIsTarget, true, "会话应当建在目标 Agent（peer-b）名下");
  assert.equal(ownerIsInitiator, false, "会话不该在发起方（peer-a）名下 —— 否则这条断言没有判别力");

  assert.equal(ownerIsRecorded, true,
    `room.json 记的 agentId="${hit.agentId}" 必须是真的持有这条会话的 Agent`
    + `（实测 peer-b=${ownerIsTarget} / peer-a=${ownerIsInitiator}）`);
  assert.equal(hit.agentId, "peer-b", "并且具体就是目标 Agent（不是碰巧为真）");
});

test("T-F2h【跨层】反查按真实 owner 命中；按发起方查不到（同一条会话不能两个视角都说有）", async () => {
  /*
   * P0-1 的另外两个可见后果（reviewer 实测的第 ②、③ 项）：
   * - `roomOfSession(owner)` **未命中** —— 反查是 P7-b 自动带 roomId 的基础；
   * - 发起方视角把自己那条别人的会话标成 `owner` —— P7-a 刚修好的 relation 判定被镜像着错回来。
   *
   * 这条用**反查**（而不是读 room.json）验，因为反查是真正被 ask/send 消费的那条路径。
   */
  const { sessionId, room } = await setup();
  const tools = createAgentTools(ctxOf(sessionId));
  const out = await toolNamed(tools, "lifeos_send").execute(
    "call-f2h", { agent: "peer-b", message: "反查", newSession: true }, undefined, undefined,
  );
  const newSessionId = out.details.sessionId;
  assert.equal(out.details.conversationCreated, true);

  const { roomOfSession, roomsOfSession, sessionsRelatedTo } = await import("../src/room.ts");
  const asOwner = await roomOfSession("peer-b", newSessionId);
  assert.equal(asOwner?.id, room.id, "按 owner（peer-b）反查必须命中这个房间");

  const asInitiator = await roomsOfSession("peer-a", newSessionId);
  assert.equal(asInitiator.length, 0,
    `按发起方（peer-a）反查不该命中 —— 那条会话不在它名下（实测 ${asInitiator.length} 条）`);

  // 发起方视角用**它自己**的会话查 relation：应当看到 root(owner) + 目标那条(peer)
  const onDisk = await readRoom("workspace", room.id);
  const fromInitiator = sessionsRelatedTo(onDisk, "peer-a");
  const rootRow = fromInitiator.find((s) => s.sessionId === sessionId);
  const peerRow = fromInitiator.find((s) => s.sessionId === newSessionId);
  assert.equal(rootRow?.relation, "owner", "发起方自己的 root 是 owner");
  assert.equal(peerRow?.relation, "peer", "目标会话在发起方视角是 peer（不是 owner —— 那是别人的会话）");
});

/*
 * ---------------------------------------------------------------------------
 * T-F2i【P2-2】"目标正在跑 → 消息没发出去" 时，不许把会话记进房间
 * ---------------------------------------------------------------------------
 *
 * 为什么（reviewer 0005 · P7-b 的 P2-2 的延伸）：自动关联原来在 `skipped: target_running`
 * 早退分支**之前**。那条分支的意思是"这条消息**没有**发出去"，但会话已经先被记进房间了 ——
 * 房间是"我们之间发生过什么"的记录，不该出现没发生的事。
 *
 * 这一步同时也回答了 P2-2 的性能问题：关联挪到 `runTurn` 之后，它不再挡在起跑线前。
 *
 * 活性：把 `attachNewSessionToRoom` 挪回早退分支之前 → 本条红。
 */
test("T-F2i 早退分支（目标正在跑）不许留下房间条目 —— **不是** P2-2 的门禁", async () => {
  /*
   * 为什么（reviewer 0005 · P7-b 的 P2-2 的延伸）：自动关联原来写在 `skipped: target_running`
   * **早退分支之前**。那条分支的意思是"这条消息**没有**发出去"，而会话已经先被记进房间了 ——
   * 房间是"我们之间发生过什么"的记录，不该出现没发生的事。
   *
   * ## 这条用例的能力边界（必须写清，否则会以为它覆盖了更多）
   *
   * `attachNewSessionToRoom` 的第一行是 `if (!input.created) return`。而"`created=true` 且
   * 目标正在跑"在实践中不可达：新建的会话刚建出来，不可能已经在跑。所以本用例走的是
   * `created=false` 那一支 —— 它锁的是**回执与房间都不该出现"我记了"这件事**。
   *
   * 真正锁"关联必须在投递之后"的，是 T-F2g/F2h（它们要求投递成功后房间里有正确的一条）。
   * 两者合起来才完整：一个管"没投递不许记"，一个管"投递了必须记对"。
   *
   * ⚠️ 措辞更正（reviewer 0005 · P7-b r2 的 P2-N2）：**本条不是 P2-2 的门禁**。
   * 他把关联挪回早退分支之前，本文件 **8/8 仍全绿** —— 因为 `created=false` 时
   * `attachNewSessionToRoom` 第一行就 return，这条用例考的是"复用"分支。
   * 它锁的是另一件独立的事：**没投递时 `details.room` 必须是 undefined**（回执不撒谎）。
   * 正面校验（关联必须在 race 之前发起）见 **T-F2k**。
   */
  const { sessionId, peerSessionId, room } = await setup();
  const tools = createAgentTools(ctxOf(sessionId));

  /*
   * 造"目标正在跑"：用 session-runtime 的内存登记（与 `peerSnapshot` 读的是同一处）。
   * 不走 prompt 打桩 —— `skipped` 分支在 `runTurn` 之前就返回，打桩根本不会被调用。
   */
  const { markRunning, clearRunning } = await import("../src/session-runtime.ts");
  markRunning("peer-b", { sessionId: peerSessionId, startedAt: new Date().toISOString() });
  try {
    const out = await toolNamed(tools, "lifeos_ask").execute(
      "call-f2i",
      { agent: "peer-b", message: "这条发不出去", sessionId: peerSessionId },
      undefined,
      undefined,
    );
    // 前置：确实走了"没投递"这条分支（否则下面的断言没有判别力）
    assert.equal(out.details.skipped, "target_running", "前置：应当命中 target_running 早退");
    assert.equal(out.details.conversationCreated, false, "前置：这次不是新建（复用已有会话）");

    const onDisk = await readRoom("workspace", room.id);
    assert.equal(onDisk.sessions.some((s) => s.sessionId === peerSessionId), false,
      `没投递的会话不该出现在房间里（实测 sessions=${onDisk.sessions.map((s) => s.sessionId).join(",")}）`);
    assert.equal(out.details.room, undefined, "回执里也不该说记进了房间");
  } finally {
    clearRunning("peer-b", peerSessionId);
  }
});

/*
 * ---------------------------------------------------------------------------
 * T-F2j 复用已有会话（created=false）时，ask 运行期间也不写房间
 * ---------------------------------------------------------------------------
 *
 * ⚠️ **本条不覆盖 P1-N1（`ask` 运行期间房间可见），别按名字误读。**
 *
 * 它原名叫「T-F2j【P1-N1】ask 运行期间房间就能查到这条会话」，但**断言的是另一件事**
 * （`created=false` 不加条目），跟"何时可见"无关。名字与内容不符比没写更糟：
 * 后来的人会以为 P1-N1 有行为断言覆盖，而实际上只有 T-F2k 的源码结构断言。
 *
 * ## P1-N1 的正面覆盖见 T-F2m（行为）+ T-F2k（结构）
 *
 * **这里原先写的是"已知覆盖缺口：造不出行为断言"，那句在 r3 被推翻了 —— 我错了。**
 *
 * 我当时试了四个方案都失败，共同前提都是**实例打桩**：新建发生在 `createPeerConversation()`
 * 内部（`src/peer.ts:269`）、`runTurn` 紧接着 `prompt`，同一个 await 链拿不到"创建后、prompt 前"。
 *
 * reviewer 指出 **`prompt` 是 `AgentSession` 的原型方法** —— 打在原型上，对之后新建的会话同样生效；
 * 同一个动作还能把 `model` 定义成 undefined 解掉 auth 守卫（新建会话的 model 是真值，
 * `runTurn` 会在 prompt 之前就 error）。T-F2m 就是这么写的，行为实测两版本 1 条 / 0 条。
 *
 * **教训**：*"我试过 N 种都不行"不等于"不可行"，只等于"我没找到"*；
 * 写 N 种时要说清这 N 种**共同的前提**（这里 = 实例打桩），否则会把一条探索性结论写成上限。
 */
test("T-F2j 复用已有会话（created=false）时，ask 运行期间也不写房间", async () => {
  const { sessionId, room, peerSessionId, peerState } = await setup();

  // 挂起这一轮（setup() 已把这条会话的 model 设为 undefined 并打了 prompt 桩）
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  peerState.session.prompt = async (text) => {
    peerState.session.sessionManager.appendMessage({
      role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
    });
    await gate;
  };

  const tools = createAgentTools(ctxOf(sessionId));
  const before = (await readRoom("workspace", room.id)).sessions.length;
  const running = toolNamed(tools, "lifeos_ask").execute(
    "call-f2j",
    { agent: "peer-b", message: "复用已有会话", sessionId: peerSessionId, timeoutMs: 60000 },
    undefined,
    undefined,
  ).catch((error) => ({ error }));

  await new Promise((resolve) => setTimeout(resolve, 300));
  const during = await readRoom("workspace", room.id);
  assert.equal(during.sessions.length, before,
    "复用已有会话（created=false）不该往房间里加条目 —— 这一轮还在跑（gate 未放行）时也不许加"
      + `（实测 ${before} → ${during.sessions.length}）`);

  release();
  await running;
});

test("T-F2k【P1-N1】ask 的自动关联在 race 之前发起（不等整轮结束）", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/agent-tools.ts", import.meta.url), "utf8");
  // 只看 ask 那一段（send 的结构不同：它不 race）
  const askStart = source.indexOf('name: "lifeos_ask"');
  const sendStart = source.indexOf('name: "lifeos_send"');
  assert.ok(askStart > 0 && sendStart > askStart, "前置：两个工具都在源码里，且 ask 在前");
  const ask = source.slice(askStart, sendStart);

  /*
   * ## 为什么按"第一次出现的位置"判，而不是按某个变量名（reviewer 0005 · P7-b r3）
   *
   * 第一版写的是 `ask.indexOf("const hintsPromise = attachNewSessionToRoom(")` ——
   * 于是 `Promise.resolve(attachNewSessionToRoom(...))`（**位置没变、只包了一层**）会让它**误红**
   * （实测：T-F2k 红、T-F2m 绿）。结构断言的固有代价是"锁写法"，所以这里只锁**位置**这一个事实：
   * 关联调用的**首次出现**在 race 之前，`await` 的收口在 race 之后。
   *
   * 名字与写法都不参与判定 —— 只要"调用发起于 race 前、收口于 race 后"，怎么包都行。
   */
  const raceAt = ask.indexOf("await Promise.race(");
  const attachAt = ask.indexOf("attachNewSessionToRoom(");
  assert.ok(raceAt > 0, "前置：找到了 Promise.race");
  assert.ok(attachAt > 0, "前置：找到了关联调用");

  assert.ok(attachAt < raceAt,
    `自动关联必须在 Promise.race **之前**发起（实测 attachAt=${attachAt} / raceAt=${raceAt}）`
    + " —— 放在它之后就等于等整轮结束，ask 跑 9 分钟时房间 9 分钟都看不到这条会话");

  /*
   * 收口必须在 race 之后（否则 36ms 的扫盘会挡在起跑线上）。
   * 判据同样只认"位置"：race 之后必须还有一处 `await` 到同一个 promise —— 但拿不到变量名，
   * 所以退一步锁"race 之后存在 await ...hints/hintsPromise 之类的收口"这种写法会再次锁死写法。
   * **改为不管**：这一半由 T-F2m 的行为断言覆盖（关联发生在运行期间 = 没等整轮）。
   */
});

/*
 * ---------------------------------------------------------------------------
 * T-F2l【P2-N1】send：排队/占位失败时不许留下房间条目（与 ask 对称）
 * ---------------------------------------------------------------------------
 *
 * 为什么（reviewer 0005 · P7-b r2 的 P2-N1）：send 的关联原来在排队/占位判定**之前**，
 * 而 `queueSessionInput` 失败会 `throw` —— 那一刻**房间已记、消息没发**，
 * 正是 ask 那轮 P2-2 要避免的情形。两条路径的语义必须对称。
 *
 * 怎么造"投递失败"：目标会话在跑 → 走 `queueSessionInput(followUp)`；
 * 把它的返回值打成 `{code:"error"}` 不容易（函数是导入的），所以这里走**另一条**：
 * 让目标会话"已在跑且占位失败"，`reserveTurn` 返回 undefined → 也走 queueSessionInput。
 * 更简单可控的做法：**把房间删掉**，让 `attachSession` 报 room_not_found ——
 * 不，那测的是关联失败，不是"没投递"。
 *
 * 最终做法：直接断言**顺序**（结构断言，与 T-F2k 同族）—— send 里
 * `attachNewSessionToRoom` 必须在 `queueSessionInput` / `reserveTurn` **之后**。
 * 这是 P2-N1 的根因（位置），且不受夹具造不造得出失败影响。
 *
 * 活性：把 send 的关联挪回排队判定之前 → 本条红。
 */
test("T-F2l【P2-N1】send 的自动关联在排队/占位判定之后（失败时不留下房间条目）", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/agent-tools.ts", import.meta.url), "utf8");
  const sendStart = source.indexOf('name: "lifeos_send"');
  const mediaStart = source.indexOf('name: "lifeos_media_catalog"');
  assert.ok(sendStart > 0 && mediaStart > sendStart, "前置：找到 send 那一段");
  const send = source.slice(sendStart, mediaStart);

  const firstQueueOrReserve = Math.min(
    ...["await queueSessionInput(", "const slot = reserveTurn("]
      .map((needle) => send.indexOf(needle))
      .filter((at) => at >= 0),
  );
  /*
   * 找**第一处** attachNewSessionToRoom 调用，不找某个具体变量名 ——
   * 第一版写成 `const hints = await attachNewSessionToRoom(`，而活性探针用的是 `const h = …`，
   * 于是探针插在判定点之前、这条仍然绿（**断言认名字，就会漏掉改了名字的那一处**）。
   */
  const attachAt = send.indexOf("attachNewSessionToRoom(");
  assert.ok(firstQueueOrReserve > 0, "前置：找到了排队/占位判定");
  assert.ok(attachAt > 0, "前置：找到了关联调用");
  assert.ok(attachAt > firstQueueOrReserve,
    `send 的关联必须在排队/占位之后（实测 attachAt=${attachAt} / 判定点=${firstQueueOrReserve}）`
    + " —— 放在之前，`queueSessionInput` 一 throw 就是「房间已记、消息没发」");
});

/*
 * ---------------------------------------------------------------------------
 * T-F2m【P1-N1 的行为断言】ask 还在跑的时候，房间就该看得到这条会话
 * ---------------------------------------------------------------------------
 *
 * ## 这条为什么上一轮没写成（reviewer 0005 · P7-b r3 的 P2-N3）
 *
 * 我上一轮写的是"行为夹具造不出来，只能结构断言"，并给了一个"已知覆盖缺口"。
 * **那个结论是错的** —— reviewer 造出来了。错在我的四个方案**共同前提都是"实例打桩"**：
 *
 * - 要 `created=true` → 必须让 `peerConversation` **新建**一条会话；
 * - 要"长时间运行" → 必须给那条会话的 `prompt` 打桩；
 * - 但新建发生在 `peerConversation` 内部、`prompt` 紧接着调用 —— 同一个 await 链，
 *   实例打桩永远拿不到"创建后、prompt 前"那个窗口。
 *
 * **`prompt` 是 `AgentSession` 的原型方法**：打在原型上，对**之后新建出来的**会话同样生效。
 * 同一个动作还顺带解掉另一个坑 —— 新建会话的 `model` 是真值，`runTurn` 会在 auth 守卫处
 * 立刻 error；原型上同时把 `model` 定义成 undefined 就行。
 *
 * ## 它的价值（相对 T-F2k 结构断言）
 *
 * | | T-F2m（本条） | T-F2k（结构） |
 * |---|---|---|
 * | 锁什么 | "运行期间房间里有这一条"这个**事实** | 关联调用与 `Promise.race` 的**先后** |
 * | 换实现写法 | 不误红 | **会误红**（reviewer 实测：`Promise.resolve(attach…())` 位置没变但 T-F2k 红） |
 * | 被"跑得快"掩盖 | 不会（这一轮被 gate 挂住） | 不会（不看时序） |
 *
 * 两条并存：行为断言是主证据，结构断言锁根因。
 *
 * 活性：把 `hintsPromise` 挪回 `Promise.race` 之后 → 本条红（房间里 0 条），T-F2k 也红。
 */
test("T-F2m【P1-N1】ask 运行期间房间里就有这条会话（行为断言）", async () => {
  const { home, sessionId } = await setup({ room: false });
  const { getSession } = await import("../src/agent-host.ts");
  const { peerConversation } = await import("../src/peer.ts");

  /*
   * 先建一条会话并拿到 `AgentSession` 的**原型** —— 之后 `peerConversation` 新建的会话共享它。
   * 这条 seed 会话本身不参与断言（它只是原型的来源）。
   */
  const seed = await peerConversation("peer-a", "peer-b", "workspace", home, { newSession: true });
  assert.equal(seed.ok, true);
  const seedState = await getSession("peer-b", seed.conversation.sessionId, home);
  assert.ok(seedState !== undefined, "前置：能拿到会话实例（原型从它取）");
  const proto = Object.getPrototypeOf(seedState.session);
  const realPrompt = proto.prompt;
  const realModel = Object.getOwnPropertyDescriptor(proto, "model");

  let promptCalls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  proto.prompt = async function patched(text) {
    promptCalls += 1;
    // 复刻 Pi 的真实副作用（`testing.md` 2.25：不模拟就等于"测了打桩、没测配对"）
    this.sessionManager.appendMessage({
      role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
    });
    await gate;   // 挂住这一轮，直到测试放行
  };
  Object.defineProperty(proto, "model", { get() { return undefined; }, configurable: true });

  try {
    const created = await createRoom({
      title: "p1n1 行为", projectId: "workspace", members: ["peer-b"],
      caller: { agentId: "peer-a", sessionId },
    });
    assert.equal(created.ok, true, created.ok ? "" : `${created.code}: ${created.message}`);
    const roomId = created.room.id;

    const tools = createAgentTools(ctxOf(sessionId));
    let askReturned = false;
    const running = toolNamed(tools, "lifeos_ask").execute(
      "call-f2m",
      { agent: "peer-b", message: "慢慢做", newSession: true, timeoutMs: 90000 },
      undefined,
      undefined,
    ).then((out) => { askReturned = true; return out; }, (error) => { askReturned = true; return { error }; });

    /*
     * 轮询到"房间里有这条对端会话"（不固定 sleep：慢机器上会假红）。
     * 同时断言 ask 此刻**还没返回** —— 否则这条测的是"跑完就记"，正是 P1-N1 要否掉的那件事。
     */
    const startedAt = Date.now();
    let seen;
    let askedWhileRunning = true;
    while (Date.now() - startedAt < 5000) {
      const onDisk = await readRoom("workspace", roomId);
      seen = onDisk.sessions.find((s) => s.agentId === "peer-b" && s.via === "ask");
      if (seen !== undefined) break;
      if (askReturned) { askedWhileRunning = false; break; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    // 前置（testing 2.26）：这一轮真的被挂住了（prompt 被调用过、ask 还没返回）
    assert.equal(promptCalls, 1, "前置：对端的 prompt 真的被调用了一次（这一轮确实起了）");
    assert.equal(askReturned, false, "前置：此刻 ask 还没返回（否则测的不是「运行期间」）");

    assert.ok(seen !== undefined,
      "ask 还挂在跑的时候，房间就该已经有这条会话"
      + "（等到 5s 都没有 = 关联被推迟到整轮结束，就是 P1-N1）");
    assert.equal(seen.agentId, "peer-b", "记进去的是真实 owner（P0-1 不能因这次改动回退）");
    assert.equal(askedWhileRunning, true, "发现它时 ask 必须仍在跑");

    release();
    await running;
  } finally {
    // 恢复原型（同一个进程里还有别的用例）
    proto.prompt = realPrompt;
    if (realModel === undefined) delete proto.model;
    else Object.defineProperty(proto, "model", realModel);
    release();
  }
});
