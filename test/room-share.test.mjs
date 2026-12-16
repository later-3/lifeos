// 房间分享链接与注册入房（R2-2 · 0033）六条验收（01-background）：每条验收一个 test。
// 起真服务器（server-harness）、真 guest.db（LIFEOS_HOME=mkdtemp，testing 2.1 隔离），
// 不打桩模型 —— 本片零模型调用（只有身份/成员/码的 CRUD）。
//
// 覆盖：share 三接口（复用/轮换/撤销）· 注册即入房 · 幂等（alreadyMember 免注册 + 409 不假装成功）
// · P0-2 借道登录（含 disabled 拒绝）· owner-only 403 · route-matrix 登记（见 route-matrix.test.mjs 自动枚举）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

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
  home = await mkdtemp(join(tmpdir(), "lifeos-room-share-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

/** 建一间纯人房（owner 段无鉴权，与 rooms.test.mjs 同口径）。 */
async function makeRoom(title) {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title, agentIds: [], projectId: "workspace" }) });
  assert.equal(created.status, 201, `建房应 201：${JSON.stringify(created.body)}`);
  return created.body.room;
}

test("验收 1：建房 → POST share → 新用户注册 → room_members 有它（role=member）→ 该用户 GET /api/rooms 看得到此房", async () => {
  const room = await makeRoom("验收1房");
  const post = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  assert.equal(post.status, 200, `POST share 应 200：${JSON.stringify(post.body)}`);
  const { code, url } = post.body.share;
  assert.match(url, new RegExp(`/g/${code}$`), "url 形状 = /g/<code>");
  assert.equal(post.body.share.uses, 0);

  const reg = await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code, username: "验收一", email: "y1@example.com" }),
  });
  assert.equal(reg.status, 200, `注册应 200：${JSON.stringify(reg.body)}`);
  assert.equal(reg.body.invite.roomId, room.id, "publicInvite 带 roomId");
  assert.equal(reg.body.invite.roomTitle, "验收1房", "publicInvite 带 roomTitle");

  const member = openGuestDb()
    .prepare("SELECT * FROM room_members WHERE room_id = ? AND principal_type = 'user' AND principal_id = ?")
    .get(room.id, reg.body.user.id);
  assert.ok(member !== undefined, "room_members 应有该用户");
  assert.equal(member.role, "member");

  const rooms = await api("/api/rooms", { headers: { cookie: cookieOf(reg) } });
  assert.equal(rooms.status, 200);
  assert.ok(rooms.body.items.some((item) => item.id === room.id), "成员的 GET /api/rooms 应看到此房");
});

test("验收 2：同一用户再点同一链接 → 幂等（alreadyMember 免注册；再 register 409 新文案；无重复行）", async () => {
  const room = await makeRoom("验收2房");
  const post = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  const { code } = post.body.share;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code, username: "验收二", email: "y2@example.com" }),
  });
  assert.equal(reg.status, 200);
  const cookie = cookieOf(reg);

  // 带 cookie 再点链接 → alreadyMember:true（前端据此直接进房，不调 register）
  const probe = await api(`/api/guest/invite/${code}`, { headers: { cookie } });
  assert.equal(probe.status, 200);
  assert.equal(probe.body.alreadyMember, true, "带 cookie 的成员探测应 alreadyMember:true");
  assert.equal(probe.body.roomId, room.id);
  assert.equal(probe.body.roomTitle, "验收2房");

  // 不带 cookie 再 register 同名 → 409 + 可行动文案（不假装成功：访客没有密码）
  const again = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code, username: "验收二", email: "y2@example.com" }),
  });
  assert.equal(again.status, 409, `再注册应 409：${JSON.stringify(again.body)}`);
  assert.match(again.body.error.message, /登录码/);

  const count = openGuestDb()
    .prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND principal_id = ?")
    .get(room.id, reg.body.user.id);
  assert.equal(count.n, 1, "room_members 无重复行");
});

test("验收 2b（Task 0056 改）：同设置复用（同 code）；改设置**新建**一条，旧码不被撤（Q1：不误伤）", async () => {
  const room = await makeRoom("轮换房");
  const first = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  const second = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  assert.equal(second.body.share.code, first.body.share.code, "缺省重复 POST 应复用同一条（不因缺省值滚动误轮换）");

  // GET share 回显
  const got = await api(`/api/rooms/${room.id}/share`);
  assert.equal(got.status, 200);
  assert.equal(got.body.share.code, first.body.share.code, "GET share 有值（刷新回显）");

  // 改设置 → 新建一条（Task 0056：**不再轮换/不撤旧码**，Q1 一房可挂多码、各自独立）
  const rotated = await api(`/api/rooms/${room.id}/share`, {
    method: "POST", body: JSON.stringify({ maxUses: 5 }),
  });
  assert.equal(rotated.status, 200);
  assert.notEqual(rotated.body.share.code, first.body.share.code, "改设置应新建出新 code");
  assert.equal(rotated.body.share.maxUses, 5);
  const gotAfter = await api(`/api/rooms/${room.id}/share`);
  assert.equal(gotAfter.body.share.code, rotated.body.share.code, "GET 的 share = items[0]（最新那条）");
  assert.equal(gotAfter.body.items.length, 2, "两条只含本房的码并存（都为有效）");

  // 新旧码都还能注册（旧码**不被**撤销——撤销会误伤同一码里的 Agent 分享）
  const oldReg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: first.body.share.code, username: "旧码人", email: "old@example.com" }),
  });
  assert.equal(oldReg.status, 200, "旧码仍有效（不再轮换）");
  const newReg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: rotated.body.share.code, username: "新码人", email: "new@example.com" }),
  });
  assert.equal(newReg.status, 200, "新码可注册");
});

test("验收 3：DELETE share 后 GET share 为 null、新用户注册失败", async () => {
  const room = await makeRoom("撤销房");
  const post = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  const { code } = post.body.share;
  const del = await api(`/api/rooms/${room.id}/share`, { method: "DELETE" });
  assert.equal(del.status, 200);
  const del2 = await api(`/api/rooms/${room.id}/share`, { method: "DELETE" });
  assert.equal(del2.status, 200, "重复 DELETE 幂等");

  const got = await api(`/api/rooms/${room.id}/share`);
  assert.equal(got.body.share, null, "撤销后 GET share 应为 null");

  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code, username: "撤销后来人", email: "late@example.com" }),
  });
  assert.equal(reg.status, 401, "撤销后新用户注册应失败");
});

test("验收 4：撤销后，已入房成员登出再登录 → 仍能进房（P0-2 借道）；disabled 成员拒绝", async () => {
  const room = await makeRoom("借道房");
  const post = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  const { code } = post.body.share;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code, username: "借道者", email: "jd2@example.com" }),
  });
  assert.equal(reg.status, 200);
  const userId = reg.body.user.id;

  // 登出（撤销 cookie 对应 token）
  const logout = await api("/api/guest/logout", { method: "POST", headers: { cookie: cookieOf(reg) } });
  assert.equal(logout.status, 200);

  // 房主撤销链接
  const del = await api(`/api/rooms/${room.id}/share`, { method: "DELETE" });
  assert.equal(del.status, 200);

  // 登录（码已撤销）→ 借道放行
  const login = await api("/api/guest/login", {
    method: "POST",
    body: JSON.stringify({ code, username: "借道者", email: "jd2@example.com", oneTimeCode: "占位" }),
  });
  // 等等：登录要 oneTimeCode。借道路径在 gate 失败分支（码撤销）——它在 oneTimeCode 校验**之前**放行。
  // 但 body 缺 oneTimeCode 会先 400（参数校验在最前）。所以给一个占位值即可（借道分支读不到它）。
  assert.equal(login.status, 200, `码已撤销但成员应借道登录成功：${JSON.stringify(login.body)}`);
  const reCookie = cookieOf(login);
  assert.ok(reCookie !== "", "借道登录应下发新 cookie");

  // 借道签出的 token 真的可用：/me 200
  const me = await api("/api/guest/me", { headers: { cookie: reCookie } });
  assert.equal(me.status, 200, `借道 token 应可用：${JSON.stringify(me.body)}`);
  assert.equal(me.body.user.id, userId);
  assert.equal(me.body.invite.roomId, room.id);

  // 仍能进房：GET /api/rooms 看得到
  const rooms = await api("/api/rooms", { headers: { cookie: reCookie } });
  assert.ok(rooms.body.items.some((item) => item.id === room.id), "借道登录后仍能看到房间");

  // 撤销后非成员登录仍拒绝
  const stranger = await api("/api/guest/login", {
    method: "POST",
    body: JSON.stringify({ code, username: "外人", email: "stranger@example.com", oneTimeCode: "x" }),
  });
  assert.equal(stranger.status, 401, "非成员借道应拒绝");
  // 码失效但 username/email 不命中 → 拒绝（不泄露"有没有这个用户"）
  const wrongCred = await api("/api/guest/login", {
    method: "POST",
    body: JSON.stringify({ code, username: "借道者", email: "wrong@example.com", oneTimeCode: "x" }),
  });
  assert.equal(wrongCred.status, 401, "凭据不命中不借道");
});

test("验收 4b：disabled 成员拿已撤销的码登录 → 拒绝（user_disabled，禁用不被借道绕过）", async () => {
  const room = await makeRoom("禁用借道房");
  const post = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  const { code } = post.body.share;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code, username: "被禁人", email: "dis@example.com" }),
  });
  assert.equal(reg.status, 200);
  // 主人禁用（owner 段 POST /:id/disable）
  const ban = await api(`/api/guest/users/${reg.body.user.id}/disable`, { method: "POST", body: "{}" });
  assert.equal(ban.status, 200, `禁用应成功：${JSON.stringify(ban.body)}`);
  // 撤销码
  await api(`/api/rooms/${room.id}/share`, { method: "DELETE" });
  // disabled 成员借道 → 拒绝（403 user_disabled）
  const login = await api("/api/guest/login", {
    method: "POST",
    body: JSON.stringify({ code, username: "被禁人", email: "dis@example.com", oneTimeCode: "x" }),
  });
  assert.equal(login.status, 403, `disabled 成员不得借道：${JSON.stringify(login.body)}`);
  assert.equal(login.body.error.code, "user_disabled");
});

test("验收 5：互斥在 HTTP 层可见（主人段 invites 带 roomId → 400；不静默忽略）", async () => {
  const room = await makeRoom("互斥房");
  const both = await api("/api/guest/invites", {
    method: "POST",
    body: JSON.stringify({ allowed: [SCOPE], roomId: room.id }),
  });
  assert.equal(both.status, 400, `roomId+allowed 同给应 400：${JSON.stringify(both.body)}`);
  assert.match(both.body.error.message, /share/, "文案指去 share 接口");
});

test("owner-only：三条 share 路由对访客 cookie → 403（route-matrix 同口径的反例）", async () => {
  const room = await makeRoom("owneronly房");
  const sharePost = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  const realReg = await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: sharePost.body.share.code, username: "访客甲", email: "g1@example.com" }),
  });
  assert.equal(realReg.status, 200);
  const cookie = cookieOf(realReg);

  const post403 = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}", headers: { cookie } });
  assert.equal(post403.status, 403, "访客 POST share → 403");
  const get403 = await api(`/api/rooms/${room.id}/share`, { headers: { cookie } });
  assert.equal(get403.status, 403, "访客 GET share → 403");
  const del403 = await api(`/api/rooms/${room.id}/share`, { method: "DELETE", headers: { cookie } });
  assert.equal(del403.status, 403, "访客 DELETE share → 403");
});

// —— architect 复核（2026-12-14）新增两用例 ——

test("验收 4c：名额用尽（exhausted）后，已入房成员仍能借道登录；新用户注册被挡（uses>=maxUses 边界）", async () => {
  const room = await makeRoom("额度房");
  const post = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: JSON.stringify({ maxUses: 1 }) });
  const { code } = post.body.share;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code, username: "额内人", email: "ed1@example.com" }),
  });
  assert.equal(reg.status, 200, "第一次注册占掉唯一名额");
  // 名额已用尽：新用户注册 401（exhausted 的 message 与撤销/过期可区分——这里验证的就是它）
  const late = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code, username: "额外人", email: "ed2@example.com" }),
  });
  assert.equal(late.status, 401);
  assert.equal(late.body.error.message, "邀请码可用次数已用完");
  // 成员登出 → 登录（码已用尽）→ 借道放行（inviteProblem 三种问题都归 invite_invalid，都能命中借道）
  await api("/api/guest/logout", { method: "POST", headers: { cookie: cookieOf(reg) } });
  const login = await api("/api/guest/login", {
    method: "POST",
    body: JSON.stringify({ code, username: "额内人", email: "ed1@example.com", oneTimeCode: "x" }),
  });
  assert.equal(login.status, 200, `名额用尽后成员应借道登录：${JSON.stringify(login.body)}`);
  const me = await api("/api/guest/me", { headers: { cookie: cookieOf(login) } });
  assert.equal(me.status, 200, "借道 token 可用");
});

test("验收 2c：撤销 → unrevoke → GET share 仍读回同一条（单一事实源：无指针列可失同步）", async () => {
  const room = await makeRoom("复活房");
  const post = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  const code = post.body.share.code;
  await api(`/api/rooms/${room.id}/share`, { method: "DELETE" });
  const afterDel = await api(`/api/rooms/${room.id}/share`);
  assert.equal(afterDel.body.share, null, "撤销后 GET 为 null");
  // 主人段 unrevoke（PATCH revoked:false）——曾是指针失同步的入口，现在唯一事实源在 guest_invites，
  // 复活即回读。
  const row = openGuestDb().prepare("SELECT id FROM guest_invites WHERE code = ?").get(code);
  const patch = await api(`/api/guest/invites/${row.id}`, { method: "PATCH", body: JSON.stringify({ revoked: false }) });
  assert.equal(patch.status, 200, `unrevoke 应成功：${JSON.stringify(patch.body)}`);
  const back = await api(`/api/rooms/${room.id}/share`);
  assert.equal(back.body.share.code, code, "unrevoke 后 GET share 读回同一条链接");
  // 且这条链接真的能用
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code, username: "复活后来人", email: "rev@example.com" }),
  });
  assert.equal(reg.status, 200, "复活后的链接可注册");
  // Task 0056：改设置只**新建**，不撤任何码；复活码继续有效（Q1 不误伤）
  const rotated = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: JSON.stringify({ maxUses: 9 }) });
  assert.notEqual(rotated.body.share.code, code);
  const staleReg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code, username: "复活码再来", email: "rev2@example.com" }),
  });
  assert.equal(staleReg.status, 200, "旧（复活）码仍有效（不再轮换撤销）");
});
