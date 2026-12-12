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
  listRoomMessages,
  readAgentCursor,
  readAgentRoomSession,
  setRoomMessageListener,
} from "../src/rooms/store.ts";
import { onRoomMessage } from "../src/rooms/scheduler.ts";

const REPLY = "重启后也回复";

let home;
let agentId;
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
  ownerId = ensureOwnerUser().id;
  const created = await createRoom({ title: "重启房", agentIds: [agentId], ownerUserId: ownerId });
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
