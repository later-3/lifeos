// 邀请码容器-3（Task 0057）：已登录访客凭码补加入（POST /api/guest/join）六条验收。
// 真服务器（server-harness）+ 临时家；邀请码用进程内 createInvite（与服务器共用同一个 guest.db）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { createInvite, readInvite, revokeInvite } from "../src/guest/invites.ts";
import { isGuestError } from "../src/guest/errors.ts";
import { createAgent } from "../src/agents.ts";

let server;
let base;
let otherAgent;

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
  closeGuestDb();
  const home = await mkdtemp(join(tmpdir(), "lifeos-guest-join-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  ({ server, base } = await startOn(home));
  const created = await createAgent({ id: "join-other", name: "join-other" }).catch(() => undefined);
  otherAgent = created?.id ?? "join-other";
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

const makeRoom = async (title) => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title, agentIds: ["lifeosagent"], projectId: "workspace" }) });
  assert.equal(created.status, 201, `建房失败：${JSON.stringify(created.body)}`);
  return created.body.room;
};

const makeInvite = (input) => {
  const invite = createInvite({ allowed: [], rooms: [], ...input });
  assert.ok(!isGuestError(invite), `建码失败：${JSON.stringify(invite)}`);
  return invite;
};

const register = (code, username, email) =>
  api("/api/guest/register", { method: "POST", body: JSON.stringify({ code, username, email }) });

const joinCall = (cookie, code) =>
  api("/api/guest/join", { method: "POST", headers: { cookie }, body: JSON.stringify({ code }) });

test("验收 1：老用户 + 新码（含 1 房）→ 200；GET /api/rooms 出现该房；alreadyMember:false", async () => {
  const oldRoom = await makeRoom("老房");
  const newRoom = await makeRoom("新房");
  const inviteA = makeInvite({ rooms: [{ roomId: oldRoom.id }] });
  const inviteB = makeInvite({ rooms: [{ roomId: newRoom.id }] });
  const reg = await register(inviteA.code, "老用户", "old-user@example.com");
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const cookie = cookieOf(reg);

  const roomsBefore = await api("/api/rooms", { headers: { cookie } });
  assert.equal(roomsBefore.body.items.some((item) => item.id === newRoom.id), false, "加入前看不到新房");

  const joined = await joinCall(cookie, inviteB.code);
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.equal(joined.body.alreadyMember, false);
  assert.deepEqual(joined.body.joined.rooms, [{ id: newRoom.id, title: "新房" }]);
  assert.deepEqual(joined.body.joined.agents, []);

  const roomsAfter = await api("/api/rooms", { headers: { cookie } });
  assert.equal(roomsAfter.body.items.some((item) => item.id === newRoom.id), true, "加入后 /api/rooms 能看到");
});

test("验收 2：再调一次 → alreadyMember:true；成员不重复加；invite_id 未被改写", async () => {
  const room = await makeRoom("幂等房");
  const inviteA = makeInvite({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] });
  const inviteB = makeInvite({ rooms: [{ roomId: room.id }] });
  const reg = await register(inviteA.code, "幂等用户", "idem@example.com");
  const cookie = cookieOf(reg);
  const first = await joinCall(cookie, inviteB.code);
  assert.equal(first.status, 200);
  const second = await joinCall(cookie, inviteB.code);
  assert.equal(second.status, 200);
  assert.equal(second.body.alreadyMember, true, "第二次应为已加入");
  const db = openGuestDb();
  const rows = db.prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND principal_type = 'user' AND principal_id = ?").get(room.id, reg.body.user.id);
  assert.equal(Number(rows.n), 1, "成员只有一行（幂等）");
  const userRow = db.prepare("SELECT invite_id FROM guest_users WHERE id = ?").get(reg.body.user.id);
  assert.equal(userRow.invite_id, inviteA.id, "invite_id 未被改写（仍是原码的用户）");
});

test("验收 3：无效/撤销码 → 404（反探测，不区分原因）", async () => {
  const inviteA = makeInvite({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] });
  const reg = await register(inviteA.code, "探测用户", "probe@example.com");
  const cookie = cookieOf(reg);

  const missing = await joinCall(cookie, "NOSUCHCODE00");
  assert.equal(missing.status, 404, "不存在的码 404");
  const revokedInvite = makeInvite({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] });
  revokeInvite(revokedInvite.id);
  const revoked = await joinCall(cookie, revokedInvite.code);
  assert.equal(revoked.status, 404, "撤销的码同样 404（不泄露状态）");
  assert.equal(revoked.body.error.code, missing.body.error.code, "两种失败同一 code（反探测）");
});

test("验收 4：两间房其一同名冲突 → 409 且两间都未加入", async () => {
  const conflictRoom = await makeRoom("冲突房");
  const otherRoom = await makeRoom("无冲突房");
  // 冲突房先有一个「小明」
  const inviteSeed = makeInvite({ rooms: [{ roomId: conflictRoom.id }] });
  const seed = await register(inviteSeed.code, "小明", "ming-seed@example.com");
  assert.equal(seed.status, 200);

  const inviteA = makeInvite({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] });
  const inviteB = makeInvite({ rooms: [{ roomId: otherRoom.id }, { roomId: conflictRoom.id }] });
  const reg = await register(inviteA.code, "小明", "ming-old@example.com");
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const cookie = cookieOf(reg);

  const joined = await joinCall(cookie, inviteB.code);
  assert.equal(joined.status, 409, JSON.stringify(joined.body));
  assert.match(joined.body.error.message, /冲突房/, "文案点出是哪一间");
  assert.equal(openGuestDb().prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND principal_id = ?")
    .get(conflictRoom.id, reg.body.user.id).n, 0, "冲突房未加入");
  assert.equal(openGuestDb().prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND principal_id = ?")
    .get(otherRoom.id, reg.body.user.id).n, 0, "另一间也未加入（不放半脚）");
});

test("验收 5：新码的 allowed 含我未有的 agent → 补上 grants（GET /api/agents 能看到）", async () => {
  const inviteA = makeInvite({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] });
  const inviteB = makeInvite({ allowed: [{ agentId: otherAgent, projectId: "workspace" }], rooms: [] });
  const reg = await register(inviteA.code, "补权用户", "grant@example.com");
  const cookie = cookieOf(reg);

  const before = await api("/api/agents", { headers: { cookie } });
  assert.equal(before.body.items.some((item) => item.id === otherAgent), false, "加入前看不到该 Agent");

  const joined = await joinCall(cookie, inviteB.code);
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.deepEqual(joined.body.joined.agents, [{ agentId: otherAgent, projectId: "workspace" }]);

  const after = await api("/api/agents", { headers: { cookie } });
  assert.equal(after.body.items.some((item) => item.id === otherAgent), true, "加入后 grants 生效（能看到 Agent）");
  // 再次加入 → alreadyMember:true（grant 已存在，不重复发）
  const again = await joinCall(cookie, inviteB.code);
  assert.equal(again.body.alreadyMember, true);
});

test("验收 6：未登录（无 cookie）→ 401", async () => {
  const invite = makeInvite({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }] });
  const { status, body } = await api("/api/guest/join", { method: "POST", body: JSON.stringify({ code: invite.code }) });
  assert.equal(status, 401, JSON.stringify(body));
});
