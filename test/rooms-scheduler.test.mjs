// 房间 R1 · B2 九条验收（任务书 45 §验收 + D1–D4 追加决策）：每条验收一个 test，断言带断言名。
// 不起服务器、不跑真模型 —— 执行面四依赖（executor / replyReader / notifier / sessionCreator）
// 全部打桩（testing.md 打桩三杆：挂起/失败/观察），走真实链路 appendRoomMessage → emit →
// onRoomMessage → scheduleRoomTurns → 抢占 → 注入 → 投影。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { createAgent, listAgents } from "../src/agents.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { readAgent, writeAgent, ensureOwnerEntity } from "../src/agents.ts";
import { parseOriginInput } from "../src/turn-origin.ts";
import {
  appendRoomMessage,
  createRoom,
  listRoomMessages,
  readAgentCursor,
  readRoomState,
  setRoomMessageListener,
  setRoomTurnSession,
  tryClaimNextTurn,
  upsertQueuedTurn,
} from "../src/rooms/store.ts";
import { onRoomMessage, setRoomTurnDependencies } from "../src/rooms/scheduler.ts";
import { eventVisibleTo } from "../src/event-socket.ts";
import { subscribeBus } from "../src/events.ts";

let home;
let roomId;
let ownerId;
let ownerName;
let agentA;   // 被 @ 的 agent（名字动态取，不硬编码）
let agentB;
let agentNameA;
let agentNameB;

// ---- 打桩（观察 + 挂起）----
let calls = [];        // executor 收到的每轮 {agentId, sessionId, text, origin}
let notes = [];        // notifier 收到的每条完成通知
let sessionSeq = 0;
const fakeSessions = new Set();
let active = 0;
let maxActive = 0;
let replyTexts = new Map();  // agentId → 回复文本（默认 `回复-<agentId>`）
let holdAgentId = null;      // 置位后：该 agent 的执行挂起，直到 holdRelease() 被调
let holdPromise = null;
let holdRelease = null;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-rooms-b2-"));
  // 测试隔离（testing 2.1）：**必须**写临时家目录。此前漏设 LIFEOS_HOME，本文件一直在写真库
  // ~/.lifeos/state/guest.db（B5 实测：真库躺着几十个“B2 测试房”），agent 清单也偷读了真家的。
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  // 模板只有 1 个 agent（lifeosagent）：在临时家目录里造第二个，不再读真家清单。
  // createAgent 的 id 从 name 派生（input.id 不参与）：ASCII name → 可预期的 slug id。
  const peer = await createAgent({ name: "rooms-peer" });
  assert.ok("id" in peer, `createAgent 失败：${JSON.stringify(peer)}`);
  const agents = await listAgents();
  const usable = agents.slice(0, 2);
  assert.ok(usable.length >= 2, `临时家目录里 agent 不足两个（实际 ${agents.length}）`);
  [agentA, agentB] = usable.map((agent) => agent.id);
  agentNameA = usable[0].name;
  agentNameB = usable[1].name;

  // owner 显示名显式设 profile（B5：owner 的 @ 名 = profile 名）：
  // 不设的话回落 defaultProfileName()（id -F 全名，机器相关），断言不可复现。
  // 0001 载体唯一：owner 显示名的唯一写入口 = human 实体（与 rooms/store 同源）
  await ensureOwnerEntity();
  {
    const record = await readAgent(ensureOwnerUser().id);
    await writeAgent({ ...record, name: "Test Owner" });
  }

  setRoomTurnDependencies({
    executor: async (input) => {
      calls.push(input);
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (holdAgentId === input.agentId && holdPromise !== null) {
        await holdPromise;
      }
      active -= 1;
      return { ok: true };
    },
    replyReader: async (agentId) => replyTexts.has(agentId) ? replyTexts.get(agentId) : `回复-${agentId}`,
    notifier: async (input) => {
      notes.push(input);
      return { ok: true };
    },
    sessionCreator: async (_room, turn) => {
      const sessionId = `fake-session-${++sessionSeq}`;
      fakeSessions.add(sessionId);
      setRoomTurnSession(turn.id, sessionId); // 与生产默认实现一致：关系登记在 room_turns（D3）
      return sessionId;
    },
  });
  // 真实触发链：appendRoomMessage → emit → onRoomMessage（与 server.ts 注入的同一函数）
  setRoomMessageListener(onRoomMessage);

  ownerId = ensureOwnerUser().id;
  ownerName = "Test Owner"; // = memberDisplayNames 的 owner 显示名（@ 解析与注入署名同一来源）
  const created = await createRoom({
    title: "B2 测试房", agentIds: [agentA, agentB], ownerUserId: ownerId,
  });
  assert.ok(created.ok, `建房失败：${JSON.stringify(created)}`);
  roomId = created.room.id;
});

after(() => {
  setRoomMessageListener(undefined);
  closeGuestDb();
});

const say = (text, authorType = "user", authorId = ownerId) =>
  appendRoomMessage({ roomId, authorType, authorId, text });

/** 轮询直到 predicate 为真（异步收尾 —— 如完成通知在 turn 翻 done 之后才落）。 */
async function waitFor(predicate, what, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等待超时：${what}`);
}

/** 等队列清空（running/pending 都空），超时即失败 —— 不猜"应该跑完了"。 */
async function waitForIdle(timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = readRoomState(roomId);
    if (state.running.length === 0 && state.pending.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`队列未在 ${timeoutMs}ms 内清空：${JSON.stringify(readRoomState(roomId))}`);
}

test("验收1 no mention → no turn：3 条无 @ 消息，0 次执行、0 个会话、room_turns 空", async () => {
  const before0 = calls.length;
  await say("今天天气不错");
  await say("中午吃什么");
  await say("下午开会");
  await waitForIdle();
  assert.equal(calls.length, before0, "无 @ 不允许触发任何执行");
  assert.equal(fakeSessions.size, 0, "无 @ 不允许建 agent_session");
  const turns = openGuestDb().prepare("SELECT COUNT(*) AS n FROM room_turns WHERE room_id = ?").get(roomId);
  assert.equal(turns.n, 0, "room_turns 不应有任何行");
});

test("验收2 mention → inject reply project：@Life Agent 收到增量（含 seq 与作者）、投影一条 agent 消息、游标前进", async () => {
  await say(`@${agentNameA} 你怎么看`);
  await waitForIdle();
  assert.equal(calls.length, 1, "恰好执行一轮");
  const first = calls[0];
  assert.equal(first.agentId, agentA);
  assert.equal(first.origin.kind, "batch", "origin 必须是 batch（42 §2-B2）");
  assert.match(first.text, new RegExp(`#${first.origin.triggerSeq}`), "注入文本带编号");
  assert.ok(first.text.includes(`@${agentNameA} 你怎么看`), "注入文本含触发消息正文");
  assert.ok(first.text.includes(`用户 ${ownerName}`), "作者必写（用户标注）");
  const messages = listRoomMessages(roomId);
  const projection = messages.filter((m) => m.authorType === "agent" && m.authorId === agentA);
  assert.equal(projection.length, 1, "房间恰好多 1 条 agent 投影");
  assert.equal(projection[0].text, `回复-${agentA}`, "投影的是回复文本");
  assert.equal(readAgentCursor(roomId, agentA), projection[0].seq - 1, "游标 = 本轮 trigger_seq（投影 seq 比 trigger 大 1）");
});

test("验收3 second mention reuses session：第二次 @ 不新建会话、read_seq 前进", async () => {
  const sessionsBefore = fakeSessions.size;
  const cursorBefore = readAgentCursor(roomId, agentA);
  await say(`@${agentNameA} 再说说`);
  await waitForIdle();
  assert.equal(fakeSessions.size, sessionsBefore, "child 数不变（复用 agent_session）");
  assert.ok(readAgentCursor(roomId, agentA) > cursorBefore, "read_seq 前进");
});

test("验收4 chatter included：两次 @ 之间的闲聊出现在第二次注入文本里", async () => {
  await say("闲聊第一条：今晚吃火锅");
  await say("闲聊第二条：明早爬山");
  await say(`@${agentNameA} 总结一下`);
  await waitForIdle();
  const last = calls[calls.length - 1];
  assert.ok(last.text.includes("今晚吃火锅"), "闲聊 1 在注入里");
  assert.ok(last.text.includes("明早爬山"), "闲聊 2 在注入里");
  assert.ok(last.text.includes(`@${agentNameA} 总结一下`), "触发消息也在注入里");
});

test("验收5 two agents run serially：连 @ 两个 Agent，全程并发 ≤1 且按 trigger_seq 顺序", async () => {
  const mark = calls.length;
  maxActive = 0;
  await say(`@${agentNameA} A 的事`);
  await say(`@${agentNameB} B 的事`);
  await waitForIdle();
  const order = calls.slice(mark).map((call) => call.agentId);
  assert.deepEqual(order, [agentA, agentB], "先 @ 先回（trigger_seq 升序）");
  assert.equal(maxActive, 1, "第二个 running 之前第一个必须 done（全程并发 ≤1）");
});

test("验收6 same agent merge：B 在跑时同 Agent 连 @ 两次（未开跑）→ 只跑一次、trigger_seq 取较大", async () => {
  // 让 B 挂起占住 running —— A 的两条 @ 落进 queued（这正是“未开跑”的真实窗口）。
  const mark = calls.length;
  holdAgentId = agentB;
  holdPromise = new Promise((resolve) => { holdRelease = resolve; });
  try {
    await say(`@${agentNameB} B 先跑（挂起）`);
    // B 已 running（挂起中）
    const m1 = await say(`@${agentNameA} A 第一次`);
    const m2 = await say(`@${agentNameA} A 第二次`);
    const queued = readRoomState(roomId).pending.filter((p) => p.agentId === agentA);
    assert.equal(queued.length, 1, "同 Agent 的 queued turn 只有一行（合并不新建）");
    assert.equal(queued[0].triggerSeq, m2.message.seq, "trigger_seq 取较大值");
    holdRelease();
    await holdPromise;
    await waitForIdle();
    const aCalls = calls.slice(mark).filter((call) => call.agentId === agentA);
    assert.equal(aCalls.length, 1, "只跑一次");
    assert.equal(aCalls[0].origin.triggerSeq, m2.message.seq, "执行的 trigger_seq = 合并后的较大值");
  } finally {
    // 断言失败也不能泄漏挂起状态（否则后续所有测试的 B 都永远挂起）。
    holdRelease?.();
    holdAgentId = null;
    holdPromise = null;
    holdRelease = null;
  }
});

test("验收7a agent trigger notifies：agent 投影 @ 另一个 agent → 完成时通知触发者（dispatchPeerTurn 桩收到）", async () => {
  replyTexts.set(agentA, `麻烦 @${agentNameB} 看看这个`);
  const markNotes = notes.length;
  await say(`@${agentNameA} 帮我叫 B`);   // A 跑 → 回复里 @B → 触发 B（触发者=A）
  await waitFor(() => notes.length >= markNotes + 1, "完成通知到达（通知在 turn 翻 done 之后落）");
  assert.equal(notes.length, markNotes + 1, "恰好一条完成通知");
  const note = notes[notes.length - 1];
  assert.equal(note.agentId, agentA, "通知发给触发者 A（它的房间会话）");
  assert.ok(note.text.includes(agentNameB), "通知文本含回答者名字");
  assert.ok(note.text.includes("已"), "通知文本为「<Agent> 已回答」形态");
  assert.equal(note.origin.kind, "agent", "通知 origin 标 agent（via room_notify）");
  assert.equal(note.origin.via, "room_notify");
  replyTexts.set(agentA, `回复-${agentA}`);
});

test("验收7b user reply wakes mentioner：agent @ 用户 → 用户答复 → 唤醒该 agent（裁判闭环，含未答窗口）", async () => {
  const mark = calls.length;
  replyTexts.set(agentA, `@${ownerName} 你想先做哪个`);
  await say(`@${agentNameA} 我们规划一下`);   // A 跑，回复里 @ 用户
  await waitForIdle();
  replyTexts.set(agentA, "好的，就做调度器"); // 唤醒轮的回复不带 @ —— 让循环到此为止，才能测“答完不再唤醒”
  await say("先做调度器");                     // 用户答复（无 @ 任何人）
  await waitForIdle();
  const wake = calls.slice(mark).filter((call) => call.agentId === agentA);
  assert.ok(wake.length >= 2, "用户答复后 A 被再次唤醒（规划轮 + 答复轮）");
  const lastCall = wake[wake.length - 1];
  assert.ok(lastCall.text.includes("先做调度器"), "唤醒轮的注入含用户答复正文");
  // 未答窗口（architect 2026-12-12 复核）：答完之后再发一条无关消息，管家不得再被唤醒 ——
  // 否则每次用户发言都白唤醒一次，且唤醒理由是假的（它以为自己刚问的被答了）。
  const aCallsBefore = calls.filter((call) => call.agentId === agentA).length;
  await say("（和规划无关的闲聊，不该唤醒任何人）");
  await waitForIdle();
  assert.equal(
    calls.filter((call) => call.agentId === agentA).length,
    aCallsBefore,
    "答完之后的无关发言不再唤醒管家（窗口 = 用户上一条发言之后）",
  );
  replyTexts.delete(agentA);
});

test("验收7c user trigger silent：用户 @ 完成后零通知（只有投影）", async () => {
  // 用新房间：7b 留下的 @owner 投影会让 D1 的 b 场景（答复叫他人）在老房间里唤醒 A —— 那是设计内行为，
  // 不是零通知的例外；本验收只看“用户触发 → 零通知”，用干净房间隔离。
  const created = await createRoom({
    title: "7c 隔离房", agentIds: [agentA, agentB], ownerUserId: ownerId,
  });
  assert.ok(created.ok);
  const quietRoomId = created.room.id;
  const markNotes = notes.length;
  const appended = await appendRoomMessage({ roomId: quietRoomId, authorType: "user", authorId: ownerId, text: `@${agentNameB} 直接回答` });
  assert.ok(appended.ok);
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const st = readRoomState(quietRoomId);
    if (st.running.length === 0 && st.pending.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const messages = listRoomMessages(quietRoomId);
  assert.equal(notes.length, markNotes, "零通知（D2：用户触发不发回执）");
  assert.equal(messages.length, 2, "只有投影（触发消息 + 回复）");
  const projection = messages.filter((m) => m.authorType === "agent");
  assert.equal(projection.length, 1, "恰一条 agent 投影");
});

test("验收8 room events filtered by canSee：owner 可见、非 owner 连接不可见（eventVisibleTo 一处判）", () => {
  const ownerPrincipal = { kind: "user", userId: "owner", isOwner: true };
  const guestPrincipal = { kind: "guest", userId: "g1", isOwner: false };
  const event = { type: "room_message", roomId };
  assert.equal(eventVisibleTo(ownerPrincipal, event), true, "owner 收到 room_message");
  assert.equal(eventVisibleTo(guestPrincipal, event), false, "非 owner（访客）收不到 room_message");
  const turnEvent = { type: "room_turn", roomId };
  assert.equal(eventVisibleTo(ownerPrincipal, turnEvent), true);
  assert.equal(eventVisibleTo(guestPrincipal, turnEvent), false, "非 owner 收不到 room_turn");
  assert.equal(eventVisibleTo(guestPrincipal, { type: "room_message", roomId: "room-不存在" }), false, "房间不存在 = 不可见");
});

test("D4 no text → no_text：执行者只回工具不出文本时，投影 state=no_text 且不冒充回复", async () => {
  replyTexts.set(agentB, undefined);
  await say(`@${agentNameB} 只调工具别说话`);
  await waitForIdle();
  const projection = listRoomMessages(roomId).filter((m) => m.authorType === "agent" && m.authorId === agentB);
  const last = projection[projection.length - 1];
  assert.equal(last.state, "no_text", "投影行 state=no_text");
  assert.equal(last.text, "", "投影行文本为空（不把工具输出当回复）");
  replyTexts.delete(agentB);
});

test("batch origin 不能从 HTTP 造（白名单外）", () => {
  const verdict = parseOriginInput({ kind: "batch", roomId, triggerSeq: 1 });
  assert.equal(verdict.ok, false, "HTTP origin 白名单不含 batch");
});

test("D9 房间批 speaker：不含「用户本人」且列出作者（origins 基座 + roomId 附加）", async () => {
  // 真实链路跑两轮：先让 A 回合产生投影，再 @ B —— B 的增量含 **A 的投影**（作者 = owner 用户 + agent A）。
  // B8 修订：旧夹具靠「B 回读自己上一轮投影」制造 agent 作者，该行为已被 B8 消灭（自己投影不回读）；
  // D9 的测试意图（origins 列 agent 作者 + speakerSection 渲染）不变，夹具改用他人投影（产品真实场景）。
  replyTexts.set(agentB, `回复-${agentB}`);
  await say(`@${agentNameA} D9 前置：说一句`);
  await waitForIdle();
  await say(`@${agentNameB} D9 检查`);
  await waitForIdle();
  const last = calls[calls.length - 1];
  assert.equal(last.agentId, agentB);
  assert.equal(last.origin.kind, "batch");
  assert.ok(last.origin.roomId !== undefined, "房间批带 roomId");
  assert.ok(Array.isArray(last.origin.origins), "D9：origins 必填（基座）");
  const labels = last.origin.origins.map((inner) => inner.kind === "agent" ? inner.name ?? inner.agentId : "用户");
  assert.ok(labels.includes("用户"), "origins 含用户来源");
  assert.ok(labels.includes(agentNameA), "origins 含 agent 来源（他人投影的作者显示名）");
  const { speakerSection } = await import("../src/turn-origin.ts");
  const section = speakerSection(last.origin);
  assert.match(section, /房间增量/, "speaker 标「房间增量」（roomId 存在）");
  assert.match(section, new RegExp(agentNameA), "speaker 列出 agent 作者名");
  assert.doesNotMatch(section, /用户本人/, "speaker 不说「用户本人」（D9）");
  replyTexts.delete(agentB);
});

// ---- B7 · Fix 3（完成通知抛错不翻 done）----
// 事实：notifyTrigger 在 executeTurn 的 try 内被 await，notifier 抛错 → catch 里
// finishRoomTurn(turn.id, "error") 把**已落定的 done** 翻成 error、再发一条 error 事件。
// 通知是回合收尾后的附加动作，不属于回合成败 —— 与 store.ts 的 emit（监听方抛错不影响消息本身）同一手法。
test("B7 Fix3：完成通知抛错 → 终态仍 done、room_turn 事件无 error、投影在", async () => {
  // setRoomTurnDependencies 四依赖一起换（契约）：前三根沿用 before 的桩形状，notifier 换抛错桩。
  setRoomTurnDependencies({
    executor: async (input) => { calls.push(input); return { ok: true }; },
    replyReader: async (agentId) => (replyTexts.has(agentId) ? replyTexts.get(agentId) : `回复-${agentId}`),
    notifier: async () => { throw new Error("boom"); },
    sessionCreator: async (_room, turn) => {
      const sessionId = `fake-session-${++sessionSeq}`;
      fakeSessions.add(sessionId);
      setRoomTurnSession(turn.id, sessionId);
      return sessionId;
    },
  });
  const events = [];
  const handle = subscribeBus({
    id: "b7-fix3-observer",
    offer: (event) => { events.push(event); return true; },
    overflowed() {},
  });
  handle.ready();
  try {
    // B 的回复 @ A（agent 触发）→ A 的回合 notifyAgentId=B → A 跑完 notifyTrigger → notifier 抛错。
    replyTexts.set(agentB, `@${agentNameA} 收到`);
    await say(`@${agentNameB} 一号`);
    await waitForIdle();

    const turnRow = openGuestDb()
      .prepare("SELECT state FROM room_turns WHERE room_id = ? AND agent_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(roomId, agentA);
    // 修好前：notifier 抛错 → catch → done 被翻成 error → 这里红
    assert.equal(turnRow?.state, "done", `A 的回合终态应 done，实际 ${JSON.stringify(turnRow)}`);
    const projected = listRoomMessages(roomId).some(
      (message) => message.authorType === "agent" && message.authorId === agentA,
    );
    assert.ok(projected, "A 的投影仍在");
    const turnEvents = events
      .filter((event) => event.type === "room_turn" && event.roomId === roomId && event.turn?.agentId === agentA)
      .map((event) => event.turn?.state);
    assert.deepEqual(turnEvents, ["running", "done"], `事件序列应 running→done，实际 ${JSON.stringify(turnEvents)}`);
  } finally {
    handle.close();
    replyTexts.delete(agentB);
  }
});

// ---- B7 · Fix 4（claim 的 UPDATE 结果检查）----
// 事实：tryClaimNextTurn 的 UPDATE … WHERE state='queued' 不检查 changes，0 行时仍返回 state:"running"。
// BEGIN IMMEDIATE 下 SELECT 与 UPDATE 同事务，外部无法注入 changes=0 —— 该分支是防御纵深；
// 用例验证调用方可观察的行为：串行化的双 claim 恰好一个成功、另一个 undefined（不返回假 running）。
test("B7 Fix4：双 claim 恰好一个成功，另一个 undefined（不返回假 running）", () => {
  const a = upsertQueuedTurn({ roomId, agentId: "claim-agent-a", triggerSeq: 9001 });
  const b = upsertQueuedTurn({ roomId, agentId: "claim-agent-b", triggerSeq: 9002 });
  assert.notEqual(a.id, b.id, "前置：两条独立 queued");
  const first = tryClaimNextTurn(roomId);
  const second = tryClaimNextTurn(roomId); // 同连接同步 API 顺序执行 = 串行化后的第二个
  const successes = [first, second].filter((turn) => turn !== undefined);
  assert.equal(successes.length, 1, `恰好一个 claim 成功，实际 ${successes.length}`);
  assert.equal(successes[0]?.id, a.id, "成功的是 trigger_seq 最小的那条");
  assert.equal(successes[0]?.state, "running", "成功的那条返回 running（不是假 running）");
  // 收尾：翻回 done，不给后续用例留 running
  openGuestDb()
    .prepare("UPDATE room_turns SET state='done', finished_at=? WHERE id IN (?, ?)")
    .run(new Date().toISOString(), a.id, b.id);
});

// ---- B8：增量排除本 Agent 自己的投影（architect 2026-12-13 真跑抓到）----
// 机理：投影写在游标推进之前（appendRoomMessage 先于 setAgentCursor），seq = 全局 MAX+1 ≥ trigger_seq+1 > cursor
// → 下一轮增量窗口 (T, T'] 必含自己上一轮的投影：Agent 每次被 @ 都把自己的旧回复当「新消息」读一遍。
// 修法：readRoomMessagesBetween 查询侧排除 author_type='agent' AND author_id=turn.agentId（一处实现，存储不动）。
// 只排自己：别人的投影（A 的回复）对 B 仍是新消息，照读——两条用例分别锁这两面。
test("B8 排除只排自己：A 再被 @，注入不含 A 自己上一轮的投影", async () => {
  const mark = calls.length;
  await say(`@${agentNameA} 第一问`);
  await waitForIdle();
  const projections = listRoomMessages(roomId)
    .filter((m) => m.authorType === "agent" && m.authorId === agentA);
  const selfProjectSeq = projections[projections.length - 1]?.seq;
  assert.ok(selfProjectSeq !== undefined, "前置：A 第一问已产生投影");
  await say(`@${agentNameA} 第二问`);
  await waitForIdle();
  const rounds = calls.slice(mark);
  assert.equal(rounds.length, 2, "两轮各执行一次");
  const second = rounds[1];
  assert.equal(second.agentId, agentA);
  const selfLines = second.text.split("\n").filter((line) =>
    line.startsWith(`#${selfProjectSeq} `) || line.includes(`回复-${agentA}`));
  assert.deepEqual(selfLines, [], `A 第二轮注入不得含自己上轮投影，实际 ${JSON.stringify(selfLines)}`);
  assert.ok(second.text.includes(`@${agentNameA} 第二问`), "触发消息仍在注入里");
  assert.ok(
    !second.origin.origins.some((o) => o.kind === "agent" && o.agentId === agentA),
    "origins 不得含自己（排除落在数据源，下游自动对）",
  );
});

test("B8 排除不误伤：B 被 @，注入含 A 的回复投影", async () => {
  const mark = calls.length;
  await say(`@${agentNameA} 给大家留个话`);
  await waitForIdle();
  await say(`@${agentNameB} 看看 A 说了什么`);
  await waitForIdle();
  const rounds = calls.slice(mark);
  assert.equal(rounds.length, 2, "两轮各执行一次");
  const bRound = rounds[1];
  assert.equal(bRound.agentId, agentB);
  const aLine = bRound.text.split("\n").find((line) => line.includes(`回复-${agentA}`));
  assert.ok(aLine !== undefined, "B 的注入必须含 A 的回复投影行");
  assert.ok(aLine.includes(`Agent ${agentNameA}`), `该行署名是 Agent <A 显示名>，实际 ${aLine}`);
});
