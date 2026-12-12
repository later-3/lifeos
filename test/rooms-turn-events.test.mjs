// 房间 R1·B5 · Fix 3：房间会话的 turn/done 事件带 roomId；普通会话不带；重启恢复的会话也带。
//
// 为什么：前端要据此抑制「会话已完成」toast —— 房间会话是被隐藏的会话（R1-B4），点开只会让人误解。
// 打桩：prompt 原型桩（delegate-flow 同款，回复固定文本 + model getter 置 undefined），
// 事件观察走 subscribeBus（不经过 HTTP；turn/done 是回合级，所有订阅者可见）。
// 活性：摘掉 runTurn 里的事件 roomId 字段 → 前两条 test 红（roomId === undefined）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { closeGuestDb } from "../src/guest/db.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, forgetSessionForRestartTest, runTurn } from "../src/agent-host.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { subscribeBus } from "../src/events.ts";
import {
  appendRoomMessage,
  createRoom,
  listRoomMessages,
  readAgentRoomSession,
  setRoomMessageListener,
} from "../src/rooms/store.ts";
import { onRoomMessage } from "../src/rooms/scheduler.ts";

const REPLY = "事件房的回复";

let home;
let agentId;
let ownerId;
let roomId;
let restorePrompt;
let closeBus;
let events = [];

const waitFor = async (fn, label, tries = 400) => {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等不到：${label}`);
};

const agentReplies = () => listRoomMessages(roomId).filter((m) => m.authorType === "agent");

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-rooms-events-"));
  process.env.LIFEOS_HOME = home; // testing 2.1：写只入临时家目录
  await installHome(process.cwd(), home);
  const createdAgent = await createAgent({ name: "rooms-evt" }); // id 从 name 派生：rooms-evt
  assert.ok("id" in createdAgent, `createAgent 失败：${JSON.stringify(createdAgent)}`);
  agentId = createdAgent.id;
  ownerId = ensureOwnerUser().id;
  setRoomMessageListener(onRoomMessage); // 真实触发链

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
    id: "rooms-events-observer",
    offer: (event) => {
      events.push(event);
      return true;
    },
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

test("房间会话：turn(running/done) 与 done 事件带 roomId", async () => {
  const created = await createRoom({ title: "事件房", agentIds: [agentId], ownerUserId: ownerId });
  assert.ok(created.ok, `建房失败：${JSON.stringify(created)}`);
  roomId = created.room.id;

  await appendRoomMessage({ roomId, authorType: "user", authorId: ownerId, text: "@rooms-evt 报数" });
  await waitFor(() => agentReplies().length === 1, "房间投影落地");
  const sessionId = readAgentRoomSession(roomId, agentId);
  assert.ok(sessionId !== undefined, "前置：房间会话已建");

  const mine = events.filter((event) => event.sessionId === sessionId);
  const running = mine.find((event) => event.type === "turn" && event.state === "running");
  const settled = mine.find((event) => event.type === "turn" && event.state === "done");
  const finale = mine.find((event) => event.type === "done");
  assert.ok(running !== undefined && settled !== undefined && finale !== undefined,
    `三类事件齐，实际 ${JSON.stringify(mine.map((event) => event.type))}`);
  assert.equal(running?.roomId, roomId, "turn(running) 带 roomId");
  assert.equal(settled?.roomId, roomId, "turn(done) 带 roomId");
  assert.equal(finale?.roomId, roomId, "done 带 roomId");
});

test("模拟重启后恢复的房间会话：事件仍带 roomId（从恢复进内存的标记读）", async () => {
  const sessionId = readAgentRoomSession(roomId, agentId);
  assert.ok(sessionId !== undefined);
  forgetSessionForRestartTest(agentId, sessionId); // = 重启后内存为空，只剩磁盘
  const repliesBefore = agentReplies().length;
  const seqBefore = events.at(-1)?.seq ?? 0;

  await appendRoomMessage({ roomId, authorType: "user", authorId: ownerId, text: "@rooms-evt 再报一次" });
  await waitFor(() => agentReplies().length === repliesBefore + 1, "重启后投影落地");

  const after = events.filter((event) =>
    event.seq > seqBefore && event.sessionId === sessionId && (event.type === "turn" || event.type === "done"));
  assert.ok(after.length >= 2, `重启后的回合事件存在，实际 ${after.length}`);
  assert.ok(after.every((event) => event.roomId === roomId), `恢复会话的事件带 roomId，实际 ${JSON.stringify(after)}`);
});

test("普通会话：turn/done 事件不带 roomId（前端据此区分房间）", async () => {
  const sessionId = await createSession(agentId, process.cwd(), "workspace");
  const seqBefore = events.at(-1)?.seq ?? 0;

  const result = await runTurn(agentId, sessionId, "普通一问");
  assert.deepEqual(result, { ok: true, turnId: result.turnId }, "回合受理");

  const mine = events.filter((event) =>
    event.seq > seqBefore && event.sessionId === sessionId && (event.type === "turn" || event.type === "done"));
  assert.ok(mine.length >= 2, `普通会话回合事件存在，实际 ${mine.length}`);
  assert.ok(mine.every((event) => event.roomId === undefined), `不带 roomId，实际 ${JSON.stringify(mine)}`);
});
