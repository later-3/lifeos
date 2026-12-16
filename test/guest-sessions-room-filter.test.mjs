// R3-fix 房主访客列表排除「房间私聊」（Task 0052，V11 / 设计 0010 §6.4 · Q3）：
// 私聊只在房间入口（GET /api/rooms/:id/sessions），**不进「访客」组**。
//
// 实测事故：R3 用 `guest_sessions` 存私聊归属后，房主 `GET /api/guest/sessions` 里冒出房间私聊。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";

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
  home = await mkdtemp(join(tmpdir(), "lifeos-room-filter-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

test("验收 1+2：房主访客列表只回普通访客会话；房间私聊只在房间入口可见", async () => {
  // 普通访客会话：普通邀请码（allowed 有范围）+ POST /api/guest/sessions
  const invite = await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }] }),
  });
  assert.equal(invite.status, 201, `建邀请码应 201：${JSON.stringify(invite.body)}`);
  const normalGuest = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.body.code, username: "普通访客", email: "normal@example.com" }),
  });
  assert.equal(normalGuest.status, 200, JSON.stringify(normalGuest.body));
  const normalCookie = cookieOf(normalGuest);
  const normal = await api("/api/guest/sessions", {
    method: "POST", headers: { cookie: normalCookie }, body: JSON.stringify({ agentId: AGENT, projectId: "workspace" }),
  });
  assert.equal(normal.status, 201, `建普通访客会话应 201：${JSON.stringify(normal.body)}`);
  const normalSid = normal.body.session.sessionId;

  // 房间私聊：房间码注册 → 入房 → POST /api/rooms/:id/dm
  const room = (await api("/api/rooms", {
    method: "POST", body: JSON.stringify({ title: "V11 房", agentIds: [AGENT], projectId: "workspace" }),
  })).body.room;
  const share = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  const roomGuest = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: share.body.share.code, username: "房间访客", email: "room@example.com" }),
  });
  assert.equal(roomGuest.status, 200, JSON.stringify(roomGuest.body));
  const dm = await api(`/api/rooms/${room.id}/dm`, {
    method: "POST", headers: { cookie: cookieOf(roomGuest) }, body: JSON.stringify({ agentId: AGENT }),
  });
  assert.equal(dm.status, 201, JSON.stringify(dm.body));
  const dmSid = dm.body.sessionId;

  // 验收 1：房主访客列表只回普通那条
  const ownerList = await api("/api/guest/sessions");
  assert.equal(ownerList.status, 200, JSON.stringify(ownerList.body));
  const ids = ownerList.body.items.map((item) => item.sessionId);
  assert.ok(ids.includes(normalSid), "普通访客会话仍在列表里");
  assert.equal(ids.includes(dmSid), false, "房间私聊不得出现在房主访客列表（V11）");

  // 验收 2：房间入口仍能看到该私聊（房主可见全部私聊）
  const roomSessions = await api(`/api/rooms/${room.id}/sessions`);
  assert.equal(roomSessions.status, 200, JSON.stringify(roomSessions.body));
  assert.ok(roomSessions.body.items.some((item) => item.sessionId === dmSid && item.kind === "private"),
    "房间入口应列出该私聊（私聊只在房间入口）");
});

test("验收 3（阴性对照）：没有登记行的普通访客会话不受影响（过滤按登记表，不按文件名）", async () => {
  const invite = await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }] }),
  });
  const guest = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.body.code, username: "对照访客", email: "ctrl@example.com" }),
  });
  const created = await api("/api/guest/sessions", {
    method: "POST", headers: { cookie: cookieOf(guest) }, body: JSON.stringify({ agentId: AGENT, projectId: "workspace" }),
  });
  const sid = created.body.session.sessionId;
  const ownerList = await api("/api/guest/sessions");
  assert.ok(ownerList.body.items.some((item) => item.sessionId === sid), "未登记的访客会话照常返回");
});
