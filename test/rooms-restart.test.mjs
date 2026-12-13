// 房间 R1·B5 · Fix 1（重启后回合失效 · Critical）：defaultExecutor 必须先装载会话再 runTurn。
//
// 根因（architect 判定，demo 43136 实证）：runTurn 的前置是「会话已装载进内存」，否则返回
// not_found（agent-host.ts「装载的责任在调用方」）；B2 的 defaultExecutor 直接 runTurn，
// 进程重启后磁盘上的房间会话不在内存 → 必 not_found → 房间静默失效。
//
// 用例走真实链路（testing 2.25 打桩三杆，不调真模型）：默认四依赖全真（sessionCreator /
// executor / replyReader / notifier），prompt 用原型桩（delegate-flow 同款：回复固定文本 +
// model getter 置 undefined 跳过凭据预检）。首跑建立 room_turns.session_id 与磁盘会话，
// 然后 forgetSessionForRestartTest 摘掉内存态（= 模拟重启）再 @ 一次。
//
// 活性：摘掉 defaultExecutor 的 getSession 装载（回到 B2 的直接 runTurn）→ not_found →
// turn error → 投影永不落 → 两条 test 都红。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { createAgent } from "../src/agents.ts";
import { forgetSessionForRestartTest } from "../src/agent-host.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { subscribeBus } from "../src/events.ts";
import {
  appendRoomMessage,
  createRoom,
  finishRoomTurn,
  listRoomMessages,
  readAgentCursor,
  readAgentRoomSession,
  resetStaleRunningTurns,
  setRoomMessageListener,
  tryClaimNextTurn,
  upsertQueuedTurn,
} from "../src/rooms/store.ts";
import { onRoomMessage } from "../src/rooms/scheduler.ts";
import { nowIso } from "../src/guest/db.ts";

const REPLY = "重启后也回复";

let home;
let agentId;
let agentId2;
let roomId;
let ownerId;
let restorePrompt;
let closeBus;

const waitFor = async (fn, label, tries = 400) => {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等不到：${label}`);
};

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-rooms-restart-"));
  process.env.LIFEOS_HOME = home; // testing 2.1：写只入临时家目录
  await installHome(process.cwd(), home);
  // createAgent 的 id 从 name 派生（input.id 不参与）：ASCII name → 可预期的 slug id。
  const createdAgent = await createAgent({ name: "rooms-runner" });
  assert.ok("id" in createdAgent, `createAgent 失败：${JSON.stringify(createdAgent)}`);
  agentId = createdAgent.id;
  const createdAgent2 = await createAgent({ name: "rooms-runner-two" });
  assert.ok("id" in createdAgent2, `createAgent2 失败：${JSON.stringify(createdAgent2)}`);
  agentId2 = createdAgent2.id;
  ownerId = ensureOwnerUser().id;
  const created = await createRoom({ title: "重启房", agentIds: [agentId, agentId2], ownerUserId: ownerId });
  assert.ok(created.ok, `建房失败：${JSON.stringify(created)}`);
  roomId = created.room.id;

  // 真实触发链（server.ts 注入的同一函数）
  setRoomMessageListener(onRoomMessage);

  // prompt 原型桩：覆盖本进程内所有会话对象（含重启后从磁盘恢复的新实例）
  const { AgentSession } = await import("@earendil-works/pi-coding-agent");
  const originalPrompt = AgentSession.prototype.prompt;
  const originalModel = Object.getOwnPropertyDescriptor(AgentSession.prototype, "model");
  AgentSession.prototype.prompt = async function (text) {
    this.sessionManager?.appendMessage?.({
      role: "user", content: [{ type: "text", text: typeof text === "string" ? text : "(payload)" }], timestamp: Date.now(),
    });
    this.sessionManager?.appendMessage?.({
      role: "assistant", content: [{ type: "text", text: REPLY }], timestamp: Date.now(), stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
      api: "stub", provider: "stub", model: "stub",
    });
  };
  Object.defineProperty(AgentSession.prototype, "model", { get() { return undefined; }, configurable: true });
  restorePrompt = () => {
    AgentSession.prototype.prompt = originalPrompt;
    Object.defineProperty(AgentSession.prototype, "model", originalModel);
  };

  const handle = subscribeBus({
    id: "rooms-restart-observer",
    offer: () => true,
    overflowed() {},
  });
  handle.ready();
  closeBus = handle.close;
});

after(() => {
  setRoomMessageListener(undefined);
  closeBus?.();
  restorePrompt?.();
  closeGuestDb();
});

const agentMessagesOf = () =>
  listRoomMessages(roomId).filter((message) => message.authorType === "agent" && message.authorId === agentId);

const turnStates = () =>
  openGuestDb().prepare("SELECT state FROM room_turns WHERE room_id = ?").all(roomId).map((row) => row.state);

test("首跑：默认全真依赖链产出回复投影（重启前的正常基线）", async () => {
  await appendRoomMessage({ roomId, authorType: "user", authorId: ownerId, text: "@rooms-runner 第一问" });
  await waitFor(() => agentMessagesOf().length === 1, "首跑投影落地");
  assert.equal(agentMessagesOf()[0]?.text, REPLY, "投影 = 桩回复");
  const sessionId = readAgentRoomSession(roomId, "rooms-runner");
  assert.ok(sessionId !== undefined, "room_turns 登记了会话（D3）");
  assert.deepEqual(turnStates(), ["done"], `回合终态 done，实际 ${JSON.stringify(turnStates())}`);
});

test("模拟重启（清内存会话）后再 @：仍能跑出回复，而不是 not_found", async () => {
  const sessionId = readAgentRoomSession(roomId, agentId);
  assert.ok(sessionId !== undefined, "前置：首跑留下的会话登记");
  forgetSessionForRestartTest(agentId, sessionId); // = 进程重启后内存为空，只剩磁盘
  const cursorBefore = readAgentCursor(roomId, agentId);

  await appendRoomMessage({ roomId, authorType: "user", authorId: ownerId, text: "@rooms-runner 第二问" });
  // 修好前：executor 直接 runTurn → not_found → turn error → 投影永不落 → 这里超时红
  await waitFor(() => agentMessagesOf().length === 2, "重启后投影落地");
  assert.equal(agentMessagesOf()[1]?.text, REPLY, "重启后的投影 = 桩回复");
  assert.ok(readAgentCursor(roomId, agentId) > cursorBefore, "游标前进");
  assert.ok(turnStates().every((state) => state === "done"), `无 error 回合，实际 ${JSON.stringify(turnStates())}`);
});

// ---- B7 · Fix 1（重启残留 running 复位 · Critical）----
// 根因：tryClaimNextTurn 见 state='running' 就让路（store.ts），而启动路径没有任何复位 ——
// running 中途 kill/崩溃 → 该房间永久留一条 running → 之后所有 @ 只入队不执行、零报错。
// 进程刚起时内存里不可能有真跑的回合 → 残留 running 全部翻 error。
test("重启残留 running：复位前 claim 取不到 queued（bug 行为），复位后取得到且残留行翻 error", () => {
  // 造现场（= 进程在回合跑到一半被 kill 后的样子）：一条残留 running + 一条还在排队的 queued
  const stale = upsertQueuedTurn({ roomId, agentId, triggerSeq: 999 });
  const queued = upsertQueuedTurn({ roomId, agentId: "rooms-runner-b", triggerSeq: 1000 });
  const db = openGuestDb();
  db.prepare("UPDATE room_turns SET state='running', updated_at=? WHERE id=?").run(nowIso(), stale.id);

  // 先红：不复位时 queued 取不到 —— 这正是要修的「静默死」
  assert.equal(tryClaimNextTurn(roomId), undefined, "不复位时 queued 取不到（残留 running 挡死房间）");

  const first = resetStaleRunningTurns();
  assert.ok(first.changed >= 1, `复位应命中 ≥1 行，实际 ${first.changed}`);
  assert.ok(first.roomIds.includes(roomId), `复位应报出房间 id，实际 ${JSON.stringify(first.roomIds)}`);
  const staleRow = openGuestDb().prepare("SELECT state FROM room_turns WHERE id = ?").get(stale.id);
  assert.equal(staleRow?.state, "error", "残留 running 复位成 error");

  const claimed = tryClaimNextTurn(roomId);
  assert.ok(claimed !== undefined, "复位后 queued 能被抢占（房间复活）");
  assert.equal(claimed?.id, queued.id, "抢到的是排队那条，不是被复位的残留");
  // 收尾：别把 running/queued 残留给下一个用例
  if (claimed !== undefined) finishRoomTurn(claimed.id, "done");
});

test("复位幂等：再跑一次 changed=0、状态不变", () => {
  const read = () => openGuestDb().prepare("SELECT id, state FROM room_turns WHERE room_id = ? ORDER BY id").all(roomId);
  const before = read();
  const second = resetStaleRunningTurns();
  assert.equal(second.changed, 0, `第二次复位应 0 行，实际 ${second.changed}`);
  assert.deepEqual(read(), before, "重复复位不改变任何行");
});

// ---- B9 · #112（复位后拉起 queued）----
// 根因：resetStaleRunningTurns 只把残留 running 翻 error，不拉起排队中的 queued ——
// 复位后房间仍要等下一条消息才动，排队的活明明在却白等。
// 拉起复用既有调度入口 runNext（不新写调度）：tryClaimNextTurn 抢到 queued → executeTurn 全链跑完。
// 现场是真实重启形状：A 在跑（残留 running）、B 排队（queued）——upsertQueuedTurn 对同一 agent
// 的第二条是 merge（不产生第二行），所以用两个真实 agent 造两行。
test("B9 复位后拉起 queued：queued 那条自动开跑（不等下一条消息）", async () => {
  // 造现场：两条真消息（临时摘 listener，不触发调度）+ A 残留 running + B 排队
  setRoomMessageListener(undefined);
  const sent1 = await appendRoomMessage({ roomId, authorType: "user", authorId: ownerId, text: "@rooms-runner 复位拉起一" });
  const sent2 = await appendRoomMessage({ roomId, authorType: "user", authorId: ownerId, text: "@rooms-runner-two 复位拉起二" });
  setRoomMessageListener(onRoomMessage);
  assert.ok(sent1.ok && sent2.ok, "造现场消息落盘");
  const m1 = sent1.message;
  const m2 = sent2.message;
  const stale = upsertQueuedTurn({ roomId, agentId, triggerSeq: m1.seq });
  const queued = upsertQueuedTurn({ roomId, agentId: agentId2, triggerSeq: m2.seq });
  assert.notEqual(stale.id, queued.id, "现场是两行（A running + B queued）");
  openGuestDb().prepare("UPDATE room_turns SET state='running', updated_at=? WHERE id=?").run(nowIso(), stale.id);

  const { resumeStaleRoomTurns } = await import("../src/rooms/scheduler.ts");
  const resumed = resumeStaleRoomTurns();
  assert.ok(resumed.roomIds.includes(roomId), `复位报出本房，实际 ${JSON.stringify(resumed.roomIds)}`);
  assert.equal(openGuestDb().prepare("SELECT state FROM room_turns WHERE id = ?").get(stale.id)?.state, "error", "残留 running 翻 error");

  // queued 那条自动开跑并跑完全链（不投任何新消息）——这就是「拉起」的证明
  await waitFor(() => openGuestDb().prepare("SELECT state FROM room_turns WHERE id = ?").get(queued.id)?.state === "done", "queued 回合自动跑完", 600);
  const replies = listRoomMessages(roomId).filter((message) => message.authorType === "agent" && message.authorId === agentId2);
  assert.ok(replies.length >= 1, `拉起那轮的投影落地（B 共 ${replies.length} 条）`);
  assert.equal(replies.at(-1)?.text, REPLY, "投影 = 桩回复");
  assert.ok(readAgentCursor(roomId, agentId2) >= m2.seq, "B 的游标推进到拉起那轮的 triggerSeq");
});
