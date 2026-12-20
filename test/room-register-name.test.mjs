// D1/Q2 修复探针（0037）：注册同名入库检查下沉 + share 三接口房主比对。
// 真服务器（server-harness）、真 guest.db（LIFEOS_HOME=mkdtemp，testing 2.1 隔离）、零模型调用。
//
// D1（reviewer 真 HTTP 探针复现）：房间链接注册不查同房显示名 → 可用房主名/成员名注册进房，
// @<该名> 静默命中。修前这两条探针**必红**（注册 200）；修后 409 + 失败不留行。
// Q2 活性刀：share 三接口缺房主比对——非房主成员 403 今天就有（ownerOf），测不到新刀；
// 真正的 red 用例是「owner principal + 别人的房」→ 修前 200（写接口裸奔）、修后 403。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";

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

const userMembersOf = (roomId) =>
  openGuestDb().prepare("SELECT * FROM room_members WHERE room_id = ? AND principal_type = 'user'").all(roomId);
const guestUsersOf = (inviteId) =>
  openGuestDb().prepare("SELECT * FROM guest_users WHERE invite_id = ?").all(inviteId);
const inviteIdByCode = (code) =>
  openGuestDb().prepare("SELECT id FROM guest_invites WHERE code = ?").get(code)?.id;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-room-regname-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  // 房主显示名显式写（0001 载体唯一：唯一写入口 = PUT /api/profile → human 实体）
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const owner = (await import("../src/identity.ts")).ensureOwnerUser();
  const agentId2 = `reg-name-${Date.now()}`;
  void agentId2;
  // 直接经 agents.ts 的实体写（与 PUT /api/profile 同一落点：writeAgent），不经 HTTP（夹具层）
  const { readAgent, writeAgent, ensureOwnerEntity } = await import("../src/agents.ts");
  await ensureOwnerEntity();
  const record = await readAgent(owner.id);
  await writeAgent({ ...record, name: "Xu Later" });
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

async function makeRoom(title) {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title, agentIds: [], projectId: "workspace" }) });
  assert.equal(created.status, 201, `建房应 201：${JSON.stringify(created.body)}`);
  return created.body.room;
}

async function makeShare(roomId, body = "{}") {
  const post = await api(`/api/rooms/${roomId}/share`, { method: "POST", body });
  assert.equal(post.status, 200, `POST share 应 200：${JSON.stringify(post.body)}`);
  return post.body.share;
}

test("D1-1：用房主显示名注册 → 拒绝 409 可行动文案；不留 guest_users 行、不留 room_members 行", async () => {
  const room = await makeRoom("同名探针房");
  const share = await makeShare(room.id);
  const membersBefore = userMembersOf(room.id).length;

  const reg = await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: share.code, username: "Xu Later", email: "probe@example.com" }),
  });
  assert.equal(reg.status, 409, `用房主显示名注册应 409（修前会 200 复现缺陷）：${JSON.stringify(reg.body)}`);
  assert.equal(reg.body.error?.code, "user_exists");
  assert.match(reg.body.error?.message ?? "", /换一个|登录码/, "文案要可行动（换名字 / 走登录码）");

  // 失败要干净（验收 ③）：不开事务、不落任何行——直查 DB，不只看 HTTP
  assert.deepEqual(guestUsersOf(inviteIdByCode(share.code)), [], "不得留下 guest_users 行");
  assert.equal(userMembersOf(room.id).length, membersBefore, "不得留下 room_members 行");

  // mentions 前提（验收 ⑤）：成员条没有第二个 "Xu Later"；@<房主名> 只命中房主
  const detail = await api(`/api/rooms/${room.id}`);
  const names = detail.body.room.members.map((m) => m.displayName);
  assert.equal(names.filter((n) => n === "Xu Later").length, 1, "同名成员不得存在（@ 解析歧义前提）");
  const ping = await api(`/api/rooms/${room.id}/messages`, { method: "POST", body: JSON.stringify({ text: "@Xu Later 在吗" }) });
  assert.equal(ping.status, 201);
  const ownerMember = detail.body.room.members.find((m) => m.role === "owner");
  assert.deepEqual(ping.body.message.mentions.users, [ownerMember.principalId], "@房主名 只命中房主本人");
});

test("D1-2：用已入房成员名、经**另一条**房码注册 → 拒绝 409；同名成员不产生（查重是房间级，不是邀请码级）", async () => {
  const room = await makeRoom("跨码同名房");
  const share1 = await makeShare(room.id);
  const first = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: share1.code, username: "小明", email: "ming@example.com" }),
  });
  assert.equal(first.status, 200, `首次注册应 200：${JSON.stringify(first.body)}`);

  // 轮换出新码（给了 maxUses 且与现链接不同 → 轮换，share.ts 复用判据）：同房、不同 invite_id，
  // UNIQUE(invite_id, username_norm) 管不到 —— 只有房间级检查能挡（修前这里会 200，出现第二个小明）
  const share2 = await makeShare(room.id, JSON.stringify({ maxUses: 5 }));
  assert.notEqual(share2.code, share1.code, "轮换应产生新码");
  const second = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: share2.code, username: "小明", email: "ming@example.com" }),
  });
  assert.equal(second.status, 409, `已入房成员名经另一条码注册应 409：${JSON.stringify(second.body)}`);
  assert.equal(second.body.error?.code, "user_exists");

  const guestUsers = openGuestDb().prepare("SELECT * FROM guest_users WHERE username = '小明'").all();
  assert.equal(guestUsers.length, 1, "只应有首个注册的 guest_users 行");
  const details = await api(`/api/rooms/${room.id}`);
  const xiaomings = details.body.room.members.filter((m) => m.displayName === "小明");
  assert.equal(xiaomings.length, 1, "成员条只允许一个小明（@ 解析歧义前提）");
});

test("Q2-1：owner principal 调**别人的房**的 share 三接口 → 403（修前 200 = 写接口裸奔，此为活性刀）", async () => {
  const { createRoom } = await import("../src/rooms/store.ts");
  // 直建他人房（单测证明 createRoom 不校验 owner 存在性）——今天单 owner 不可达的状态，
  // 正是「不该只靠前置判据」要防的形状：ownerOf 只认 owner principal，不认"是不是这间房的房主"
  const foreign = await createRoom({ title: "别人的房", agentIds: [], ownerUserId: "user-other" });
  assert.equal(foreign.ok, true);

  const post = await api(`/api/rooms/${foreign.room.id}/share`, { method: "POST", body: "{}" });
  assert.equal(post.status, 403, `别人的房 POST share 应 403（修前会 200 给别人房发链接）：${JSON.stringify(post.body)}`);
  assert.equal(post.body.error?.code, "forbidden");
  const get = await api(`/api/rooms/${foreign.room.id}/share`);
  assert.equal(get.status, 403, `别人的房 GET share 应 403：${JSON.stringify(get.body)}`);
  const del = await api(`/api/rooms/${foreign.room.id}/share`, { method: "DELETE" });
  assert.equal(del.status, 403, `别人的房 DELETE share 应 403：${JSON.stringify(del.body)}`);
  // 新刀不得误伤房主自己的房
  const own = await makeRoom("自己的房");
  const ownPost = await api(`/api/rooms/${own.id}/share`, { method: "POST", body: "{}" });
  assert.equal(ownPost.status, 200, `房主自己的房 POST share 应 200：${JSON.stringify(ownPost.body)}`);
});

test("Q2-2（对照，修前后都绿）：非房主成员调 share → 403；房主 → 200", async () => {
  const room = await makeRoom("对照房");
  const share = await makeShare(room.id);
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: share.code, username: "对照员", email: "ctl@example.com" }),
  });
  assert.equal(reg.status, 200);
  const memberGet = await api(`/api/rooms/${room.id}/share`, { headers: { cookie: cookieOf(reg) } });
  assert.equal(memberGet.status, 403, `非房主成员 GET share 应 403（ownerOf 现行为）：${JSON.stringify(memberGet.body)}`);
  const ownerGet = await api(`/api/rooms/${room.id}/share`);
  assert.equal(ownerGet.status, 200, "房主 GET share 应 200");
  assert.equal(ownerGet.body.share.code, share.code, "房主看到当前有效链接");
});
