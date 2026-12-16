// 房间调度器的 origin 修真（R3-P1 · Task 0049 · 验收 7 + 6 的写侧）。
//
// 场景：
//   O1 同一批两个不同 guest → origins 有两条（去重键 = `(kind, id)`，旧实现只比 kind 只留第一个）
//   O2 访客 authored 的消息 → origin 是 `{kind:"guest", userId, inviteId}`（不再折叠成 user）
//   O3 guest_users 查不到邀请码、但仍是该房 user 成员 → guest + inviteId:"unknown" + batch 标
//      `hasUnresolvableGuest`（§13.3 两道保险；G7 已测落盘读回，这里测写侧）
//
// 为什么手动 `upsertQueuedTurn` + `runNext`（不用“首轮挂起+并发追加”造批）：
// 后者要靠"两条追加恰好落进同一条队列"——并行跑测试时实测会偶发拆成两轮（夹具 race，不是实现问题）。
// 直接排一条覆盖两条消息的 queued turn（triggerSeq = 后一条），批次边界就是确定的。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { createAgent } from "../src/agents.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { createInvite } from "../src/guest/invites.ts";
import { registerGuestUser } from "../src/guest/users.ts";
import {
  addRoomMember, appendRoomMessage, createRoom, setRoomMessageListener, setRoomTurnSession, upsertQueuedTurn,
} from "../src/rooms/store.ts";
import { onRoomMessage, runNext, setRoomTurnDependencies } from "../src/rooms/scheduler.ts";
import { parseOrigin } from "../src/turn-origin.ts";

let home;
let roomId;
let ownerId;
let agentId;
const calls = [];

before(async () => {
  closeGuestDb();
  home = await mkdtemp(join(tmpdir(), "lifeos-rooms-origin-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  const agent = await createAgent({ name: "origin-peer" });
  assert.ok("id" in agent, `createAgent 失败：${JSON.stringify(agent)}`);
  agentId = agent.id;
  ownerId = ensureOwnerUser().id;
  setRoomTurnDependencies({
    executor: async (input) => { calls.push(input); return { ok: true }; },
    replyReader: async () => "",
    notifier: async () => ({ ok: true }),
    sessionCreator: async (_room, turn) => {
      const sessionId = `fake-${calls.length}`;
      setRoomTurnSession(turn.id, sessionId);
      return sessionId;
    },
  });
  setRoomMessageListener(onRoomMessage);
  const created = await createRoom({ title: "origin 测试房", agentIds: [agentId], ownerUserId: ownerId });
  assert.ok(created.ok, `建房失败：${JSON.stringify(created)}`);
  roomId = created.room.id;
});

after(() => {
  setRoomMessageListener(undefined);
  closeGuestDb();
});

async function waitFor(predicate, what, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`等不到：${what}`);
}

async function makeGuest(prefix) {
  const invite = createInvite({ role: "viewer", allowed: [{ agentId, projectId: "workspace" }] });
  assert.ok("id" in invite, `建邀请码失败：${JSON.stringify(invite)}`);
  const registered = await registerGuestUser(invite, { username: `${prefix}-${Date.now()}`, email: `${prefix}${Date.now()}@example.com` });
  assert.ok("user" in registered, `注册访客失败：${JSON.stringify(registered)}`);
  // 生产里访客只能以房间成员身份发言（房间码注册 → 入房）——测试里补上这一步，
  // 否则“是 guest 还是未知 user”根本分不出来（调度器的判据是 readUser 命中 + room.members）。
  const joined = await addRoomMember({ roomId, principalType: "user", principalId: registered.user.id });
  assert.ok(joined.ok, `入房失败：${JSON.stringify(joined)}`);
  return registered.user;
}

/** 发一条**不带 @** 的消息（不触发回合——带 @ 会在空闲时立刻跑，批次就被拆开），返回它（要 seq 去排 queued turn）。 */
async function say(text, authorId) {
  const appended = await appendRoomMessage({ roomId, authorType: "user", authorId, text });
  assert.ok(appended.ok, `append 失败：${JSON.stringify(appended)}`);
  return appended.message;
}

test("O1/O2 同一批两个不同 guest → origins 两条，且都是 guest origin（去重键 = (kind,id)）", async () => {
  const guestA = await makeGuest("ga");
  const guestB = await makeGuest("gb");
  calls.length = 0;
  await say("A 说话", guestA.id);
  const last = await say("B 说话", guestB.id);
  // 一条 queued turn 覆盖这两条（批次边界确定：从游标到 triggerSeq）
  upsertQueuedTurn({ roomId, agentId, triggerSeq: last.seq });
  runNext(roomId);
  await waitFor(() => calls.length > 0, "房间轮开跑");
  const parsed = parseOrigin(calls[0].origin);
  assert.ok(parsed !== undefined && parsed.kind === "batch");
  assert.equal(parsed.triggerSeq, last.seq, "批次覆盖到后一条消息");
  const guests = parsed.origins.filter((inner) => inner.kind === "guest");
  assert.deepEqual(guests.map((inner) => inner.userId).sort(), [guestA.id, guestB.id].sort(),
    `两个不同 guest 各一条（旧实现只比 kind → 只留第一个）；实际：${JSON.stringify(parsed.origins)}`);
  for (const guest of guests) {
    assert.ok(guest.inviteId !== undefined && guest.inviteId !== "", "inviteId 必填（parseOrigin 缺它就不认）");
  }
  assert.equal(parsed.hasUnresolvableGuest, undefined, "都能解析时不打不可解标记");
});

test("O3 guest_users 查不到邀请码但仍在该房 user 成员里 → guest + inviteId:'unknown' + hasUnresolvableGuest", async () => {
  const guest = await makeGuest("gc");
  // 模拟“guest_users 行被删、成员关系还在”
  openGuestDb().prepare("DELETE FROM guest_users WHERE id = ?").run(guest.id);
  calls.length = 0;
  const message = await say("旧访客说话", guest.id);
  upsertQueuedTurn({ roomId, agentId, triggerSeq: message.seq });
  runNext(roomId);
  await waitFor(() => calls.length > 0, "房间轮开跑");
  const parsed = parseOrigin(calls[0].origin);
  assert.ok(parsed !== undefined && parsed.kind === "batch");
  assert.equal(parsed.hasUnresolvableGuest, true, "不可解 guest 必须打标记（第二道保险）");
  const guestOrigin = parsed.origins.find((inner) => inner.kind === "guest");
  assert.ok(guestOrigin !== undefined, `仍写成 guest，不折叠成 user；实际：${JSON.stringify(parsed.origins)}`);
  assert.equal(guestOrigin.inviteId, "unknown", "非空占位 inviteId（parseOrigin 才认）");
});
