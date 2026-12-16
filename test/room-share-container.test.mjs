// 邀请码容器-2（Task 0056）：房间分享入口 = 把房间放进邀请码。
// 六条验收 + 架构师补充的「不误伤」用例；真服务器（server-harness）+ 同一临时家目录。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { createInvite, readInvite } from "../src/guest/invites.ts";
import { isGuestError } from "../src/guest/errors.ts";
import { isMember } from "../src/rooms/store.ts";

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
  closeGuestDb();
  const home = await mkdtemp(join(tmpdir(), "lifeos-share-container-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  ({ server, base } = await startOn(home));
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

const inviteWith = (rooms, allowed = []) => {
  const invite = createInvite({ allowed, rooms });
  assert.ok(!isGuestError(invite), `建码失败：${JSON.stringify(invite)}`);
  return invite;
};

test("验收 1：GET 返回多条（一房两码），每条带 inviteId + agents[]", async () => {
  const room = await makeRoom("两码房");
  const plain = inviteWith([{ roomId: room.id }]);
  const withAgent = inviteWith([{ roomId: room.id }], [{ agentId: "lifeosagent", projectId: "workspace" }]);
  const { status, body } = await api(`/api/rooms/${room.id}/share`);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.items.length, 2, "包含本房的两条码都在");
  assert.deepEqual(body.items.map((item) => item.inviteId).sort(), [plain.id, withAgent.id].sort());
  const item = body.items.find((entry) => entry.inviteId === withAgent.id);
  assert.deepEqual(item.agents, [{ agentId: "lifeosagent", projectId: "workspace" }], "带出该码分享的 Agent");
  assert.match(item.url, new RegExp(`/g/${item.code}$`));
  assert.equal(body.share.inviteId, body.items[0].inviteId, "兼容层 share = items[0]");
});

test("验收 2：POST 带 inviteId → 该码 rooms 出现本房；幂等（重复调用不重复加）", async () => {
  const room = await makeRoom("加入房");
  const other = await makeRoom("原有房");
  const invite = inviteWith([{ roomId: other.id }], [{ agentId: "lifeosagent", projectId: "workspace" }]);
  const first = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: JSON.stringify({ inviteId: invite.id }) });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.share.inviteId, invite.id);
  assert.deepEqual(readInvite(invite.id).rooms.map((item) => item.roomId).sort(), [room.id, other.id].sort(), "本房加入该码");
  const again = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: JSON.stringify({ inviteId: invite.id }) });
  assert.equal(again.status, 200);
  assert.deepEqual(readInvite(invite.id).rooms.map((item) => item.roomId).sort(), [room.id, other.id].sort(), "幂等：不重复加房");
});

test("验收 3：POST 不带 inviteId → 新建只含本房的码（allowed=[]）", async () => {
  const room = await makeRoom("新建码房");
  const { status, body } = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  assert.equal(status, 200);
  const invite = readInvite(body.share.inviteId);
  assert.deepEqual(invite.rooms, [{ roomId: room.id }]);
  assert.deepEqual(invite.allowed, [], "一键生成的码只含房间");
});

test("验收 4：DELETE 带 inviteId（该码还分享 Agent）→ 只移出本房，Agent 分享不受影响，码仍有效", async () => {
  const room = await makeRoom("只移出房");
  const invite = inviteWith([{ roomId: room.id }], [{ agentId: "lifeosagent", projectId: "workspace" }]);
  const del = await api(`/api/rooms/${room.id}/share?inviteId=${invite.id}`, { method: "DELETE" });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(del.body.revokedInvite, false, "不整条撤销");
  const after = readInvite(invite.id);
  assert.ok(after !== undefined && after.revokedAt === undefined, "码仍有效");
  assert.deepEqual(after.rooms, [], "本房已移出");
  assert.deepEqual(after.allowed, [{ agentId: "lifeosagent", projectId: "workspace" }], "Agent 分享保留");
  // 该码还能被用它分享的 Agent 注册（邀请没被停）
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: after.code, username: "Agent 用户", email: "agent-user@example.com" }),
  });
  assert.equal(reg.status, 200, "Agent 邀请仍然可用");
});

test("验收 5：DELETE 带 inviteId（该码只为本房）→ 整条撤销", async () => {
  const room = await makeRoom("整条撤房");
  const invite = inviteWith([{ roomId: room.id }]);
  const del = await api(`/api/rooms/${room.id}/share?inviteId=${invite.id}`, { method: "DELETE" });
  assert.equal(del.status, 200);
  assert.equal(del.body.revokedInvite, true, "整条撤销");
  assert.ok(readInvite(invite.id).revokedAt !== undefined, "库里已撤销");
});

test("验收 6：DELETE 不带 inviteId → 包含本房的全撤；已入房成员仍在", async () => {
  const room = await makeRoom("全撤房");
  const a = inviteWith([{ roomId: room.id }]);
  const b = inviteWith([{ roomId: room.id }], [{ agentId: "lifeosagent", projectId: "workspace" }]);
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: a.code, username: "全撤用户", email: "revoke-all@example.com" }),
  });
  assert.equal(reg.status, 200);
  const user = reg.body.user;
  const del = await api(`/api/rooms/${room.id}/share`, { method: "DELETE" });
  assert.equal(del.status, 200);
  assert.ok(readInvite(a.id).revokedAt !== undefined && readInvite(b.id).revokedAt !== undefined, "两条都撤");
  const items = (await api(`/api/rooms/${room.id}/share`)).body.items;
  assert.deepEqual(items, [], "GET 不再返回");
  assert.equal(isMember(room.id, "user", user.id), true, "已入房成员保留（撤销只停新注册）");
});

test("架构师补充：房 A 同时挂在「只含房」与「含 Agent+房」两条码 → POST 不带 inviteId **两条都不被撤**", async () => {
  const room = await makeRoom("不误伤房");
  const roomOnly = inviteWith([{ roomId: room.id }]);
  const withAgent = inviteWith([{ roomId: room.id }], [{ agentId: "lifeosagent", projectId: "workspace" }]);
  const posted = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  assert.equal(posted.status, 200);
  assert.equal(posted.body.share.inviteId, roomOnly.id, "参数相同 → 复用只含房那条（不新建）");
  assert.ok(readInvite(roomOnly.id).revokedAt === undefined, "只含房的码不被撤");
  assert.ok(readInvite(withAgent.id).revokedAt === undefined, "含 Agent 的码不被撤");
  // 含 Agent 的那条仍能注册（Agent 邀请活着）
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: withAgent.code, username: "不误伤用户", email: "no-harm@example.com" }),
  });
  assert.equal(reg.status, 200);
});
