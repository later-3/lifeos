// 邀请码容器-1（Task 0055）：rooms 字段 + 迁移 + 注册入房 + PATCH 语义 + 房列表。
// 库层单测（不起服务、不调模型、临时家目录）；publicInvite 的 HTTP 形状在 room-invite-public.test.mjs。
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { isGuestError } from "../src/guest/errors.ts";
import {
  createInvite, invitesOfRoom, latestRoomInvite, readInvite, readInviteByCode,
  revokeAllRoomInvites, revokeInvite, updateInvite,
} from "../src/guest/invites.ts";
import { registerGuestUser } from "../src/guest/users.ts";
import { createRoom, isMember } from "../src/rooms/store.ts";

const scope = { agentId: "lifeosagent", projectId: "workspace" };

beforeEach(async () => {
  closeGuestDb();
  process.env.LIFEOS_HOME = await mkdtemp(join(tmpdir(), "lifeos-invite-rooms-"));
});
after(() => { closeGuestDb(); });

const mustInvite = (created) => {
  assert.ok(!isGuestError(created), `建码失败：${JSON.stringify(created)}`);
  return created;
};

const room = async (title) => {
  const created = await createRoom({ title, agentIds: [], ownerUserId: "owner-u1", projectId: "workspace" });
  assert.ok(created.ok, `建房失败：${JSON.stringify(created)}`);
  return created.room.id;
};

test("验收 1：迁移幂等——只有 room_id 的老行读出来 rooms=[{roomId}]，连跑两次不重复不报错", async () => {
  const db = openGuestDb();
  // 模拟 P2 之前的存量行：room_id 有值、rooms_json 为 NULL（列由 ensureColumn 建出）。
  db.prepare(
    `INSERT INTO guest_invites(id, code, note, allowed_json, read_only, auto_reply, require_approval,
       expires_at, max_uses, uses, rotated_at, revoked_at, created_at, role, room_id, rooms_json)
     VALUES('gi-legacy','LEGACY000001',NULL,'[]',1,0,0,'2027-01-01T00:00:00.000Z',NULL,0,NULL,NULL,'2026-12-01T00:00:00.000Z','viewer','room-legacy',NULL)`,
  ).run();
  // 重开库 → 迁移跑第二遍（第一次在 before 打开时已跑，但那时还没有这行）
  closeGuestDb();
  const first = readInviteByCode("LEGACY000001");
  assert.deepEqual(first?.rooms, [{ roomId: "room-legacy" }], "老行折叠成 rooms");
  assert.equal(first?.roomId, "room-legacy", "派生 roomId 仍在（兼容旧代码）");
  // 再开一次：幂等（不重复、不报错、值不变）
  closeGuestDb();
  const second = readInviteByCode("LEGACY000001");
  assert.deepEqual(second?.rooms, [{ roomId: "room-legacy" }], "第二次读仍是一条");
});

test("验收 2：allowed 与 rooms 可并存；只 rooms / 只 allowed 都能建；都空 → 400", () => {
  const roomId = "room-aaaa";
  const both = createInvite({ allowed: [scope], rooms: [{ roomId }] });
  assert.ok(!isGuestError(both), `allowed+rooms 应可建：${JSON.stringify(both)}`);
  assert.deepEqual(both.rooms, [{ roomId }]);
  assert.deepEqual(both.allowed, [scope], "allowed 不被 rooms 清空（不再互斥）");

  const onlyRooms = createInvite({ allowed: [], rooms: [{ roomId }] });
  assert.ok(!isGuestError(onlyRooms), "只含 rooms 合法");
  const onlyAllowed = createInvite({ allowed: [scope], rooms: [] });
  assert.ok(!isGuestError(onlyAllowed), "只含 allowed 合法");

  const empty = createInvite({ allowed: [], rooms: [] });
  assert.ok(isGuestError(empty), "都空必须拒绝");
  assert.equal(empty.status, 400);
  assert.match(empty.message, /至少/, "错误信息可行动");
});

test("验收 3：注册自动加入全部 rooms；任一房同名冲突 → 整单失败（不放半只脚）", async () => {
  const a = await room("多房 A");
  const b = await room("多房 B");
  const invite = mustInvite(createInvite({ allowed: [], rooms: [{ roomId: a }, { roomId: b }] }));

  const ok = await registerGuestUser(invite, { username: "小明", email: "ming@example.com" });
  assert.ok(!isGuestError(ok), `注册应成功：${JSON.stringify(ok)}`);
  assert.equal(isMember(a, "user", ok.user.id), true, "进 A");
  assert.equal(isMember(b, "user", ok.user.id), true, "进 B");

  // 第二个邀请码：A 里已有同名（小明）→ 整单失败
  const invite2 = mustInvite(createInvite({ allowed: [], rooms: [{ roomId: b }, { roomId: a }] }));
  const conflict = await registerGuestUser(invite2, { username: "小明", email: "other@example.com" });
  assert.ok(isGuestError(conflict), "同名应被拒");
  assert.equal(conflict.status, 409);
  const db = openGuestDb();
  const created = db.prepare("SELECT COUNT(*) AS n FROM guest_users WHERE invite_id = ?").get(invite2.id);
  assert.equal(Number(created.n), 0, "冲突时用户一行都没建");
  const members = db.prepare(
    "SELECT COUNT(*) AS n FROM room_members WHERE principal_id IN (SELECT id FROM guest_users WHERE invite_id = ?)",
  ).get(invite2.id);
  assert.equal(Number(members.n), 0, "也没有半只脚进房（B 是第一个房，都不该进）");
});

test("验收 5：撤销邀请码 → 已入房成员仍在（不踢人）", async () => {
  const a = await room("撤销房");
  const invite = mustInvite(createInvite({ allowed: [], rooms: [{ roomId: a }] }));
  const user = await registerGuestUser(invite, { username: "小撤", email: "che@example.com" });
  assert.ok(!isGuestError(user));
  revokeInvite(invite.id);
  assert.equal(isMember(a, "user", user.user.id), true, "撤销只停新注册，成员保留");
});

test("约束 ③：PATCH rooms 可增可减；减房间 = 停新注册，不踢已有成员", async () => {
  const a = await room("PATCH A");
  const b = await room("PATCH B");
  const invite = mustInvite(createInvite({ allowed: [], rooms: [{ roomId: a }] }));
  const first = await registerGuestUser(invite, { username: "老成员", email: "old@example.com" });
  assert.ok(!isGuestError(first));

  // 加房（可增）
  const added = updateInvite(invite.id, { rooms: [{ roomId: a }, { roomId: b }] });
  assert.ok(!isGuestError(added), `加房应成功：${JSON.stringify(added)}`);
  assert.deepEqual(added.rooms.map((item) => item.roomId).sort(), [a, b].sort());
  // 新注册能进两个房
  const second = await registerGuestUser(added, { username: "新成员", email: "new@example.com" });
  assert.ok(!isGuestError(second));
  assert.equal(isMember(a, "user", second.user.id), true);
  assert.equal(isMember(b, "user", second.user.id), true);

  // 减房（可减）：只剩 A
  const removed = updateInvite(invite.id, { rooms: [{ roomId: a }] });
  assert.ok(!isGuestError(removed));
  assert.deepEqual(removed.rooms, [{ roomId: a }]);
  // 曾在 B 里的成员仍在 B（不踢人）；新注册不再进 B
  assert.equal(isMember(b, "user", second.user.id), true, "已有成员保留（不踢人）");
  assert.equal(isMember(b, "user", first.user.id), false, "加房不追溯：first 从没进过 B");
  const third = await registerGuestUser(removed, { username: "后来人", email: "later@example.com" });
  assert.ok(!isGuestError(third));
  assert.equal(isMember(b, "user", third.user.id), false, "移出的房间不再入");
  assert.equal(isMember(a, "user", third.user.id), true);
});

test("约束 ①：invitesOfRoom 列表（一房多码）+ latestRoomInvite 薄封装 + 撤销后不返回", async () => {
  const a = await room("列表房");
  const first = mustInvite(createInvite({ allowed: [], rooms: [{ roomId: a }] }));
  const second = mustInvite(createInvite({ allowed: [scope], rooms: [{ roomId: a }] }));
  const other = await room("别的房");
  mustInvite(createInvite({ allowed: [], rooms: [{ roomId: other }] }));

  const list = invitesOfRoom(a).map((invite) => invite.id).sort();
  assert.deepEqual(list, [first.id, second.id].sort(), "包含该房的所有未撤销码（≥1，不止最新一条）");
  // 两条 created_at 可能同毫秒（ISO 毫秒），latest 的并列裁决按 id；只断言「是这两条之一且=列表第一条」。
  assert.equal(latestRoomInvite(a)?.id, invitesOfRoom(a)[0]?.id, "latestRoomInvite = 列表第一条");

  revokeInvite(second.id);
  assert.deepEqual(invitesOfRoom(a).map((invite) => invite.id), [first.id], "撤销后不再返回");
  revokeAllRoomInvites(a);
  assert.deepEqual(invitesOfRoom(a), [], "批量撤销后为空");
  assert.equal(latestRoomInvite(a), undefined);
});

test("兼容：老码（只有 room_id 的存量行）继续可被 invitesOfRoom 命中并注册入房", async () => {
  const a = await room("老码房");
  const db = openGuestDb();
  db.prepare(
    `INSERT INTO guest_invites(id, code, note, allowed_json, read_only, auto_reply, require_approval,
       expires_at, max_uses, uses, rotated_at, revoked_at, created_at, role, room_id, rooms_json)
     VALUES('gi-old','OLDC0DE00001',NULL,'[]',1,0,0,'2027-01-01T00:00:00.000Z',NULL,0,NULL,NULL,'2026-12-01T00:00:00.000Z','viewer',?,NULL)`,
  ).run(a);
  const legacy = readInvite("gi-old");
  assert.deepEqual(legacy?.rooms, [{ roomId: a }], "老行按 room_id 折叠");
  assert.equal(invitesOfRoom(a).some((invite) => invite.id === "gi-old"), true, "老行也出现在列表里");
  const user = await registerGuestUser(legacy, { username: "老码用户", email: "old-code@example.com" });
  assert.ok(!isGuestError(user), `老码仍可注册：${JSON.stringify(user)}`);
  assert.equal(isMember(a, "user", user.user.id), true, "老码注册照旧入房");
});
