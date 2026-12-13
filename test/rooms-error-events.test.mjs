// 房间 R1·B6：房间会话的 type:"error" 事件也带 roomId；普通会话的 error 不带（对照）。
//
// 为什么：前端抑制逻辑对 turn/done/error 三类都判 hiddenRoom（event-router），但 B6 之前
// error 事件没带 roomId → 恒 falsy → 房间回合失败仍弹「失败 · 查看」。
// 两条失败路径都要覆盖（与 agent-host.ts 的两处 error publish 一一对应）：
//   ① prompt 正常返回但回复本身失败（文件里 stopReason="error"，failedKind 路径）；
//   ② prompt 直接抛异常（catch 路径）。
// 打桩：prompt 原型桩（rooms-turn-events 同款；失败杆抄 queue-dispatch 的两条），
// 事件观察走 subscribeBus（不经过 HTTP）。
// 活性：摘掉 error publish 里的 roomId 字段 → 四条 test 全红（roomId === undefined）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { closeGuestDb } from "../src/guest/db.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, runTurn } from "../src/agent-host.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { subscribeBus } from "../src/events.ts";
import {
  appendRoomMessage,
  createRoom,
  readAgentRoomSession,
  setRoomMessageListener,
} from "../src/rooms/store.ts";
import { onRoomMessage } from "../src/rooms/scheduler.ts";

const AGENT_NAME = "rooms-evt-err";

let home;
let agentId;
let ownerId;
let roomId;
let restorePrompt;
let closeBus;
let events = [];
/** 失败杆："throw" = prompt 抛异常；"error-result" = 正常返回但文件里 stopReason="error"；undefined = 正常回复。 */
let failMode;

const waitFor = async (fn, label, tries = 400) => {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等不到：${label}`);
};

const errorEventsSince = (seq) =>
  events.filter((event) => event.seq > seq && event.type === "error");

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-rooms-error-events-"));
  process.env.LIFEOS_HOME = home; // testing 2.1：写只入临时家目录
  await installHome(process.cwd(), home);
  const createdAgent = await createAgent({ name: AGENT_NAME });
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
    if (failMode === "throw") {
      failMode = undefined;
      throw new Error("model exploded");
    }
    if (failMode === "error-result") {
      failMode = undefined;
      // appendMessage 走 _persist 同步写盘（queue-dispatch 先例）：outcomeOfSessionFile 一定读得到
      this.sessionManager?.appendMessage?.({
        role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error",
        errorMessage: "401 Unauthorized", timestamp: Date.now(),
      });
      return;
    }
    this.sessionManager?.appendMessage?.({
      role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: Date.now(), stopReason: "stop",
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
    id: "rooms-error-events-observer",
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

test("房间会话 · 回复本身失败（stopReason=error）：error 事件带 roomId", async () => {
  const created = await createRoom({ title: "失败事件房", agentIds: [agentId], ownerUserId: ownerId });
  assert.ok(created.ok, `建房失败：${JSON.stringify(created)}`);
  roomId = created.room.id;

  const seqBefore = events.at(-1)?.seq ?? 0;
  failMode = "error-result";
  await appendRoomMessage({ roomId, authorType: "user", authorId: ownerId, text: `@${AGENT_NAME} 报错一次` });
  await waitFor(
    () => readAgentRoomSession(roomId, agentId) !== undefined && errorEventsSince(seqBefore).length > 0,
    "房间失败回合的 error 事件",
  );

  const sessionId = readAgentRoomSession(roomId, agentId);
  const mine = errorEventsSince(seqBefore).filter((event) => event.sessionId === sessionId);
  assert.ok(mine.length > 0, `失败回合的 error 事件存在，实际 ${JSON.stringify(errorEventsSince(seqBefore).map((event) => event.sessionId))}`);
  assert.ok(
    mine.every((event) => event.roomId === roomId),
    `error 事件带 roomId，实际 ${JSON.stringify(mine)}`,
  );
});

test("房间会话 · prompt 抛异常：error 事件带 roomId", async () => {
  const seqBefore = events.at(-1)?.seq ?? 0;
  failMode = "throw";
  await appendRoomMessage({ roomId, authorType: "user", authorId: ownerId, text: `@${AGENT_NAME} 再炸一次` });
  await waitFor(() => errorEventsSince(seqBefore).length > 0, "异常路径的 error 事件");

  const sessionId = readAgentRoomSession(roomId, agentId);
  const mine = errorEventsSince(seqBefore).filter((event) => event.sessionId === sessionId);
  assert.ok(mine.length > 0, `异常路径的 error 事件存在，实际 ${JSON.stringify(errorEventsSince(seqBefore))}`);
  assert.ok(
    mine.every((event) => event.roomId === roomId),
    `异常路径的 error 事件也带 roomId，实际 ${JSON.stringify(mine)}`,
  );
});

test("普通会话 · 回复本身失败：error 事件不带 roomId（对照）", async () => {
  const sessionId = await createSession(agentId, process.cwd(), "workspace");
  const seqBefore = events.at(-1)?.seq ?? 0;

  failMode = "error-result";
  const result = await runTurn(agentId, sessionId, "普通一问（失败）");
  assert.deepEqual(result, { ok: true, turnId: result.turnId }, "回合受理（失败不影响返回形状）");

  const mine = errorEventsSince(seqBefore).filter((event) => event.sessionId === sessionId);
  assert.ok(mine.length > 0, "普通会话失败回合的 error 事件存在");
  assert.ok(
    mine.every((event) => event.roomId === undefined),
    `普通会话 error 不带 roomId，实际 ${JSON.stringify(mine)}`,
  );
});

test("普通会话 · prompt 抛异常：error 事件不带 roomId（对照）", async () => {
  const sessionId = await createSession(agentId, process.cwd(), "workspace");
  const seqBefore = events.at(-1)?.seq ?? 0;

  failMode = "throw";
  const result = await runTurn(agentId, sessionId, "普通一问（异常）");
  assert.deepEqual(result, { ok: true, turnId: result.turnId }, "回合受理");

  const mine = errorEventsSince(seqBefore).filter((event) => event.sessionId === sessionId);
  assert.ok(mine.length > 0, "普通会话异常回合的 error 事件存在");
  assert.ok(
    mine.every((event) => event.roomId === undefined),
    `普通会话 error 不带 roomId，实际 ${JSON.stringify(mine)}`,
  );
});
