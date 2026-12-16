// 0058 · A2/A3：房间消息增量读（?since）与成员名单放行。
//
// 真服务器 + 真 guest.db（LIFEOS_HOME=mkdtemp，testing 2.1）；不调模型。
//
// 活性（testing 2.4）：
// - 把 `listRoomMessages` 的 since 分支改回 before 的 `DESC+LIMIT` 再反序，
//   「limit=2&since=2 → 3,4」必红（DESC 会给出 4,5）——不是格式断言，是漏消息这件事本身；
// - 把 `/api/rooms/:id/members` 从 `PRINCIPAL_SCOPED` 删掉（回到默认 owner 闸），
//   成员 Bearer 的 200 断言必红。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";

let home;
let server;
let base;
let roomId;
let memberToken;    // 用本房 share 码注册（注册即入房）
let outsiderToken;  // 用另一间房的 share 码注册（不是本房成员）

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try { body = text === "" ? undefined : JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};
const bearer = (token) => ({ headers: { authorization: `Bearer ${token}` } });
const seqsOf = (response) => response.body.items.map((item) => item.seq);

async function makeRoom(title) {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title, agentIds: [], projectId: "workspace" }) });
  assert.equal(created.status, 201, `建房应 201：${JSON.stringify(created.body)}`);
  return created.body.room.id;
}

async function registerViaShare(room, username, email) {
  const share = await api(`/api/rooms/${room}/share`, { method: "POST", body: "{}" });
  assert.equal(share.status, 200, `建分享码应 200：${JSON.stringify(share.body)}`);
  const registered = await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: share.body.share.code, username, email }),
  });
  assert.equal(registered.status, 200, `注册应 200：${JSON.stringify(registered.body)}`);
  return registered.body.token;
}

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-rooms-0058-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));

  roomId = await makeRoom("0058 房间");
  for (let i = 1; i <= 5; i += 1) {
    const sent = await api(`/api/rooms/${roomId}/messages`, { method: "POST", body: JSON.stringify({ text: `第${i}条` }) });
    assert.equal(sent.status, 201, `发第${i}条应 201：${JSON.stringify(sent.body)}`);
  }

  memberToken = await registerViaShare(roomId, "成员甲", "member@example.com");
  outsiderToken = await registerViaShare(await makeRoom("别人的房"), "路人乙", "outsider@example.com");
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

// —— A2：messages ?since ——

test("A2：?since=2 只回 seq 3,4,5（升序）；?since=999 空数组；?since=0 从头发", async () => {
  const page = await api(`/api/rooms/${roomId}/messages?since=2`);
  assert.equal(page.status, 200);
  assert.deepEqual(seqsOf(page), [3, 4, 5]);

  const ahead = await api(`/api/rooms/${roomId}/messages?since=999`);
  assert.equal(ahead.status, 200);
  assert.deepEqual(ahead.body.items, []);

  const all = await api(`/api/rooms/${roomId}/messages?since=0`);
  assert.deepEqual(seqsOf(all), [1, 2, 3, 4, 5]);
});

test("A2：limit=2&since=2 取最早的 3,4（不是最新的 4,5）——增量不漏中间消息", async () => {
  const page = await api(`/api/rooms/${roomId}/messages?limit=2&since=2`);
  assert.equal(page.status, 200);
  assert.deepEqual(seqsOf(page), [3, 4], "since 方向必须 ASC+LIMIT；DESC+LIMIT 会跳过 seq 3");
});

test("A2：since 非整数/负数/空串 → 400，错误码与 before 一致；before+since 互斥 400", async () => {
  const badSince = await api(`/api/rooms/${roomId}/messages?since=abc`);
  const badBefore = await api(`/api/rooms/${roomId}/messages?before=abc`);
  assert.equal(badSince.status, 400);
  assert.equal(badBefore.status, 400);
  assert.equal(badSince.body.error.code, badBefore.body.error.code, "两个参数的错误码必须一致");
  assert.equal(badSince.body.error.code, "invalid_request");

  for (const query of ["since=-1", "since=1.5", "since="]) {
    const response = await api(`/api/rooms/${roomId}/messages?${query}`);
    assert.equal(response.status, 400, `${query} 应 400：${JSON.stringify(response.body)}`);
    assert.equal(response.body.error.code, "invalid_request", query);
  }

  const both = await api(`/api/rooms/${roomId}/messages?before=4&since=1`);
  assert.equal(both.status, 400);
  assert.equal(both.body.error.code, "invalid_request");
});

test("A2 兼容：?before 旧行为不变（limit=2&before=4 → 2,3）", async () => {
  const page = await api(`/api/rooms/${roomId}/messages?limit=2&before=4`);
  assert.equal(page.status, 200);
  assert.deepEqual(seqsOf(page), [2, 3]);
});

// —— A3：rooms members ——

test("A3：成员 Bearer 读 /members → 200，且与房间详情 room.members 是同一份事实", async () => {
  const members = await api(`/api/rooms/${roomId}/members`, bearer(memberToken));
  assert.equal(members.status, 200, `成员应能读名单：${JSON.stringify(members.body)}`);
  assert.ok(Array.isArray(members.body.items));

  const detail = await api(`/api/rooms/${roomId}`, bearer(memberToken));
  assert.equal(detail.status, 200);
  assert.deepEqual(members.body.items, detail.body.room.members, "两个端点必须同源同形");

  assert.ok(members.body.items.some((member) => member.role === "owner"), "名单里有房主");
  assert.ok(
    members.body.items.some((member) => member.principalType === "user" && member.displayName === "成员甲"),
    "名单里有访客成员且带 displayName",
  );
});

test("A3：非成员仍 404（与房间不存在同一形状，不泄漏存在性）；主人仍 200", async () => {
  const denied = await api(`/api/rooms/${roomId}/members`, bearer(outsiderToken));
  const missing = await api("/api/rooms/does-not-exist/members", bearer(outsiderToken));
  assert.equal(denied.status, 404);
  assert.equal(denied.body.error.code, "not_found");
  assert.deepEqual(denied.body, missing.body, "「存在但不可见」必须与「不存在」同一响应");

  const owner = await api(`/api/rooms/${roomId}/members`);
  assert.equal(owner.status, 200, "主人（本机无凭据）仍 200");
  assert.deepEqual(owner.body.items, (await api(`/api/rooms/${roomId}`)).body.room.members);
});
