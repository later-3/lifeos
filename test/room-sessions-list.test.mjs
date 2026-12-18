// R3-P2.1 房间 session 列表接口（Task 0051）六条验收：每条一个 test。
// 起真服务器（server-harness）+ 临时家（LIFEOS_HOME=mkdtemp），不打桩模型（零模型调用）。
//
// 契约（P3 照此写，别改形状）：
//   GET /api/rooms/:id/sessions → { items: [{ sessionId, agentId, kind, ownerPrincipal?, title, lastActivityAt?, unread }] }
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { createAgent } from "../src/agents.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { sessionViewsOf } from "../src/session-views.ts";
import { registerRoomSession } from "../src/rooms/store.ts";

const AGENT = "lifeosagent";
let home;
let server;
let base;

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};
const cookieOf = (response) => (response.headers.get("set-cookie") ?? "").split(";")[0];

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-room-sessions-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  await createAgent({ id: "other-agent", name: "other-agent" }).catch(() => undefined);
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

async function makeRoom(title, agentIds = [AGENT], projectId = "workspace") {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title, agentIds, projectId }) });
  assert.equal(created.status, 201, `建房应 201：${JSON.stringify(created.body)}`);
  return created.body.room;
}

async function joinGuest(room, name) {
  const share = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  assert.equal(share.status, 200, `share 应 200：${JSON.stringify(share.body)}`);
  const reg = await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: share.body.share.code, username: name, email: `${encodeURIComponent(name)}@example.com` }),
  });
  assert.equal(reg.status, 200, `注册应 200：${JSON.stringify(reg.body)}`);
  return { user: reg.body.user, cookie: cookieOf(reg) };
}

const dm = async (roomId, cookie) =>
  (await api(`/api/rooms/${roomId}/dm`, { method: "POST", ...(cookie !== undefined ? { headers: { cookie } } : {}), body: JSON.stringify({ agentId: AGENT }) })).body.sessionId;

test("验收 1+2：房主看到 public + 全部 private；成员 A 只多看到自己的私聊（B 的不出现）", async () => {
  const room = await makeRoom("列表房");
  const guestA = await joinGuest(room, "甲");
  const guestB = await joinGuest(room, "乙");
  const dmA = await dm(room.id, guestA.cookie);
  const dmB = await dm(room.id, guestB.cookie);
  // 公屏登记一条（P2 的 scheduler 会写；这里直写登记表，列表只认它）
  const publicSession = await dm(room.id, undefined);   // 借用 DM 建出来的会话再改登记？不——直接造一条 public 行
  // 上面那条仍是 private；建公屏行用另一条真实会话：先用端点建 DM 再改 kind（测试夹具，不改产品语义）
  openGuestDb().prepare("UPDATE room_sessions SET kind = 'public' WHERE session_id = ?").run(publicSession);

  const asOwner = await api(`/api/rooms/${room.id}/sessions`);
  assert.equal(asOwner.status, 200, JSON.stringify(asOwner.body));
  const ownerItems = asOwner.body.items;
  assert.equal(ownerItems.filter((item) => item.kind === "public").length, 1, "房主看到公屏一条");
  const ownerPrivate = ownerItems.filter((item) => item.kind === "private").map((item) => item.sessionId).sort();
  assert.deepEqual(ownerPrivate, [dmA, dmB].sort(), "房主看到全部私聊（含成员的）");

  const asA = await api(`/api/rooms/${room.id}/sessions`, { headers: { cookie: guestA.cookie } });
  assert.equal(asA.status, 200, JSON.stringify(asA.body));
  const aPrivate = asA.body.items.filter((item) => item.kind === "private").map((item) => item.sessionId);
  assert.deepEqual(aPrivate, [dmA], "A 只看到自己的私聊");
  assert.equal(asA.body.items.some((item) => item.sessionId === dmB), false, "B 的私聊不出现（不是置灰）");
  // 3c（0069）：公屏**只房主可见**——reviewer B-2 显式取代 R3-P2.1 的"成员也能看公屏"。
  assert.equal(asA.body.items.filter((item) => item.kind === "public").length, 0, "3c：成员看不到公屏");
});

test("验收 3：非成员 → 404（反探测）", async () => {
  const room = await makeRoom("反探测房");
  const outsider = await joinGuest(await makeRoom("别的房"), "外人");
  const denied = await api(`/api/rooms/${room.id}/sessions`, { headers: { cookie: outsider.cookie } });
  assert.equal(denied.status, 404, `非成员应 404：${JSON.stringify(denied.body)}`);
});

test("验收 4：无消息的会话 → title=还没有消息、lastActivityAt 省略、unread=0", async () => {
  const room = await makeRoom("空会话房");
  const sid = await dm(room.id, undefined);
  const items = (await api(`/api/rooms/${room.id}/sessions`)).body.items;
  const item = items.find((candidate) => candidate.sessionId === sid);
  assert.ok(item !== undefined, "空会话也要出现在列表里（它是真实会话）");
  assert.equal(item.title, "还没有消息", "契约固定文案");
  assert.equal("lastActivityAt" in item, false, "无消息不编造活动时间");
  assert.equal(item.unread, 0, "无消息无未读");
});

test("验收 5：未读来自索引且不串：A 的私聊有新回复 → 该项 unread>0；房主自己那条不受影响", async () => {
  const room = await makeRoom("未读房");
  const guestA = await joinGuest(room, "丙");
  const dmA = await dm(room.id, guestA.cookie);
  const ownerDm = await dm(room.id, undefined);
  sessionViewsOf().markCompleted(AGENT, dmA, new Date().toISOString(), "workspace", { state: "done" });

  const asOwner = (await api(`/api/rooms/${room.id}/sessions`)).body.items;
  assert.equal(asOwner.find((item) => item.sessionId === dmA)?.unread, 1, "A 的私聊未读可见（索引）");
  assert.equal(asOwner.find((item) => item.sessionId === ownerDm)?.unread, 0, "房主自己那条不串");
});

test("验收 6：形状与 P3 期望一致（字段不多不少；private 带 ownerPrincipal、public 省略）", async () => {
  const room = await makeRoom("形状房");
  const guest = await joinGuest(room, "丁");
  const privateSid = await dm(room.id, guest.cookie);
  const publicSid = await dm(room.id, undefined);
  openGuestDb().prepare("UPDATE room_sessions SET kind = 'public' WHERE session_id = ?").run(publicSid);

  const items = (await api(`/api/rooms/${room.id}/sessions`)).body.items;
  const privateItem = items.find((item) => item.sessionId === privateSid);
  const publicItem = items.find((item) => item.sessionId === publicSid);
  assert.deepEqual(Object.keys(privateItem).sort(), ["agentId", "kind", "lastActivityAt", "ownerPrincipal", "sessionId", "title", "unread"].filter((key) => key !== "lastActivityAt" || "lastActivityAt" in privateItem).sort(), "private 形状");
  assert.equal(privateItem.ownerPrincipal, `user:${guest.user.id}`, "private 带 ownerPrincipal");
  assert.equal("ownerPrincipal" in publicItem, false, "public 省略 ownerPrincipal");
  for (const item of items) {
    assert.equal(typeof item.sessionId, "string");
    assert.equal(typeof item.agentId, "string");
    assert.ok(item.kind === "public" || item.kind === "private");
    assert.equal(typeof item.title, "string");
    assert.equal(typeof item.unread, "number");
  }
  // 排序：public 在前
  assert.equal(items[0].kind, "public", "public 段在前");
  void registerRoomSession;
});
