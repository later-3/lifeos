// 0006c1 · R1–R7：rooms.group_id（迁移 / 建房 / 按组查房 / 详情）+ 房间归档接口（archive/restore）。
//
// 夹具：临时家目录 + 真服务；**先造旧库形态**（rooms 无 group_id 列 + 5 间老房）→ closeGuestDb → 起服务
// （openGuestDb → applyColumnMigrations 补列）——R7 在真实开库路径上验迁移，不是空库上测。
// 写操作都读回落库（testing 2.33）：直查 guest.db + 真实 GET 读路径两条。
// 起真服务器（server-harness），真 guest.db，不打桩模型（本任务零模型调用）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { applyColumnMigrations, closeGuestDb, openGuestDb, nowIso } from "../src/guest/db.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { createRoom } from "../src/rooms/store.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };
const LEGACY_IDS = ["room-legacy-1", "room-legacy-2", "room-legacy-3", "room-legacy-4", "room-legacy-5"];

let home;
let server;
let base;
let ownerId;
let guestCookie;
let guestId;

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
  home = await mkdtemp(join(tmpdir(), "lifeos-room-group-archive-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);

  // 旧库形态：新库开出来 → DROP group_id 列（模拟 0006c1 之前的库）→ 插 5 间老房（archived_at NULL）→ 关库。
  {
    const db = openGuestDb();
    db.exec("ALTER TABLE rooms DROP COLUMN group_id");
    ownerId = ensureOwnerUser().id;
    const at = "2026-12-01T00:00:00.000Z";
    for (let index = 0; index < LEGACY_IDS.length; index += 1) {
      db.prepare(
        "INSERT INTO rooms(id, title, owner_user_id, speak_mode, project_id, created_at) VALUES(?, ?, ?, 'open', 'workspace', ?)",
      ).run(LEGACY_IDS[index], `老房间 ${index + 1}`, ownerId, at);
      db.prepare(
        "INSERT INTO room_members(room_id, principal_type, principal_id, role, joined_at) VALUES(?, 'user', ?, 'owner', ?)",
      ).run(LEGACY_IDS[index], ownerId, at);
    }
    closeGuestDb();
  }
  // 起服务：第一次开库自动跑 applyColumnMigrations（补 group_id，老房保持 NULL）。
  ({ server, base } = await startOn(home));

  // 访客 cookie（R5：非主人非房主）＋ guest id（插成员行用）。
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  guestCookie = cookieOf(reg);
  guestId = openGuestDb().prepare("SELECT id FROM guest_users WHERE username = ?").get("甲").id;
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

test("R7：迁移后 5 间老房 group_id 全 NULL、列表行为不变；迁移连跑两次不报列重复", async () => {
  const db = openGuestDb();
  const columns = db.prepare("PRAGMA table_info(rooms)").all().map((row) => String(row.name));
  assert.equal(columns.filter((name) => name === "group_id").length, 1, "rooms 应有且仅有一个 group_id 列");

  const rows = db
    .prepare(`SELECT id, group_id, archived_at FROM rooms WHERE id IN (${LEGACY_IDS.map(() => "?").join(", ")}) ORDER BY id`)
    .all(...LEGACY_IDS);
  assert.equal(rows.length, 5, `5 间老房都还在，实际 ${rows.length}`);
  assert.ok(rows.every((row) => row.group_id === null), `老房 group_id 必须全 NULL（不给默认值）：${JSON.stringify(rows)}`);
  assert.ok(rows.every((row) => row.archived_at === null), "老房 archived_at 保持 NULL");

  // 迁移幂等：连跑两次不报错、列集合不变。
  applyColumnMigrations(db);
  applyColumnMigrations(db);
  const afterColumns = db.prepare("PRAGMA table_info(rooms)").all().map((row) => String(row.name));
  assert.deepEqual(afterColumns, columns, "迁移连跑两次列集合不变（不报列重复）");

  // 列表行为不变：5 间老房仍在列表里，形状不多出 groupId / archivedAt 键。
  const list = await api("/api/rooms");
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const legacyItems = list.body.items.filter((item) => LEGACY_IDS.includes(item.id));
  assert.equal(legacyItems.length, 5, "列表应返回全部 5 间老房");
  for (const item of legacyItems) {
    assert.equal("groupId" in item, false, `老房列表项不得多出 groupId 键：${JSON.stringify(item)}`);
    assert.equal("archivedAt" in item, false, "老房不得有 archivedAt 键");
  }

  // 按组查：老房不属于任何组；空串 = 无组时 5 间都在（R3 的「按无组查到」）。
  const grouped = await api("/api/rooms?groupId=grp-legacy-none");
  assert.deepEqual(grouped.body.items.map((item) => item.id), [], "按不存在的组查 → 空");
  const ungrouped = await api("/api/rooms?groupId=");
  assert.deepEqual(ungrouped.body.items.map((item) => item.id).sort(), [...LEGACY_IDS].sort(), "?groupId= 空串 = 无组，5 间老房都在");
});

test("R1：建房带 groupId → 落库、详情/回包返回 groupId；不带 → group_id NULL 且无 groupId 键（R3）", async () => {
  const created = await api("/api/rooms", {
    method: "POST", body: JSON.stringify({ title: "小组房 A", agentIds: [], projectId: "workspace", groupId: "grp-alpha" }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const roomId = created.body.room.id;
  assert.equal(created.body.room.groupId, "grp-alpha", "建房回包带 groupId");
  const row = openGuestDb().prepare("SELECT group_id FROM rooms WHERE id = ?").get(roomId);
  assert.equal(row.group_id, "grp-alpha", "落库（直查 sqlite 读回）");
  const detail = await api(`/api/rooms/${roomId}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.room.groupId, "grp-alpha", "GET /api/rooms/:id 返回 groupId");

  // R3：不带 groupId → group_id NULL；回包/详情都不落键。
  const plain = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "普通房", agentIds: [], projectId: "workspace" }) });
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
  const plainId = plain.body.room.id;
  assert.equal("groupId" in plain.body.room, false, "不带 groupId 的回包不落键");
  assert.equal(openGuestDb().prepare("SELECT group_id FROM rooms WHERE id = ?").get(plainId).group_id, null, "不带 groupId → group_id 为 NULL");
  const plainDetail = await api(`/api/rooms/${plainId}`);
  assert.equal(plainDetail.status, 200);
  assert.equal("groupId" in plainDetail.body.room, false, "详情对 NULL 不落键");

  // null 同样视为无组。
  const nullGroup = await api("/api/rooms", {
    method: "POST", body: JSON.stringify({ title: "null 组房", agentIds: [], projectId: "workspace", groupId: null }),
  });
  assert.equal(nullGroup.status, 201, JSON.stringify(nullGroup.body));
  assert.equal(
    openGuestDb().prepare("SELECT group_id FROM rooms WHERE id = ?").get(nullGroup.body.room.id).group_id, null,
    "groupId:null → NULL",
  );
});

test("R1 失败路径：非法 groupId 400 invalid_request；组不存在不校验（照落库）", async () => {
  for (const bad of [123, "", "   ", ["grp-x"], { id: "grp-x" }]) {
    const res = await api("/api/rooms", {
      method: "POST", body: JSON.stringify({ title: "坏组房", agentIds: [], projectId: "workspace", groupId: bad }),
    });
    assert.equal(res.status, 400, `groupId=${JSON.stringify(bad)} 应 400：${JSON.stringify(res.body)}`);
    assert.equal(res.body.error?.code, "invalid_request");
  }
  // §5 不做：room 侧不校验组是否存在（给了就落库）。
  const ghost = await api("/api/rooms", {
    method: "POST", body: JSON.stringify({ title: "幽灵组房", agentIds: [], projectId: "workspace", groupId: "grp-no-such-group" }),
  });
  assert.equal(ghost.status, 201, JSON.stringify(ghost.body));
  assert.equal(
    openGuestDb().prepare("SELECT group_id FROM rooms WHERE id = ?").get(ghost.body.room.id).group_id,
    "grp-no-such-group",
    "组不存在也照落库",
  );
});

test("R2：GET /api/rooms?groupId=X 只返回该组；不传 = 全部；空串 = 无组", async () => {
  const make = async (title, groupId) => {
    const body = groupId === undefined ? { title, agentIds: [], projectId: "workspace" } : { title, agentIds: [], projectId: "workspace", groupId };
    const res = await api("/api/rooms", { method: "POST", body: JSON.stringify(body) });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.room.id;
  };
  const g1a = await make("过滤组 1 甲", "grp-filter-1");
  const g1b = await make("过滤组 1 乙", "grp-filter-1");
  const g2 = await make("过滤组 2", "grp-filter-2");
  const none = await make("无组房", undefined);

  const byGroup1 = await api("/api/rooms?groupId=grp-filter-1");
  assert.equal(byGroup1.status, 200);
  assert.deepEqual(byGroup1.body.items.map((item) => item.id).sort(), [g1a, g1b].sort(), "只返回 grp-filter-1 的两间房");
  assert.ok(byGroup1.body.items.every((item) => item.groupId === "grp-filter-1"), "每项带 groupId（列表项同源）");

  const byGroup2 = await api("/api/rooms?groupId=grp-filter-2");
  assert.deepEqual(byGroup2.body.items.map((item) => item.id), [g2], "只返回 grp-filter-2 的一间房");

  const all = await api("/api/rooms");
  const allIds = all.body.items.map((item) => item.id);
  for (const id of [...LEGACY_IDS, g1a, g1b, g2, none]) {
    assert.ok(allIds.includes(id), `不传 groupId = 全部，缺 ${id}`);
  }

  const ungrouped = await api("/api/rooms?groupId=");
  const ungroupedIds = ungrouped.body.items.map((item) => item.id);
  assert.ok(ungroupedIds.includes(none), "空串 = 无组：普通房（R3）按无组查到");
  assert.ok(ungroupedIds.includes(LEGACY_IDS[0]), "老房也在无组里");
  assert.ok(!ungroupedIds.includes(g1a) && !ungroupedIds.includes(g2), "无组列表不含任何有组房间");
  assert.ok(ungrouped.body.items.every((item) => !("groupId" in item)), "无组项不带 groupId 键");

  // 非成员（访客甲）带 ?groupId= 也拿不到别人的房（可见性仍由 routes 层的 roomVisibleFilter 收窄）：
  // listRoomItems 自己不做可见性过滤，靠调用方 filter（0006c1 检视缺口②）。
  const guestList = await fetch(`${base}/api/rooms?groupId=grp-filter-1`, { headers: { cookie: guestCookie } });
  assert.equal(guestList.status, 200, "非成员列表仍 200（principal 域），但内容按可见性过滤");
  const guestBody = await guestList.json();
  assert.deepEqual(
    guestBody.items.map((item) => item.id), [],
    "非成员用 ?groupId= 拿不到别人的房（可见性收窄不因 groupId 过滤而绕过）",
  );
});

test("R4/R6：archive → 列表不含、详情仍可（含 archivedAt）、消息仍可查；restore → 回列表", async () => {
  const created = await api("/api/rooms", {
    method: "POST", body: JSON.stringify({ title: "归档房", agentIds: [], projectId: "workspace", groupId: "grp-archive" }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const roomId = created.body.room.id;
  const sent = await api(`/api/rooms/${roomId}/messages`, { method: "POST", body: JSON.stringify({ text: "归档前的话" }) });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));

  const archived = await api(`/api/rooms/${roomId}/archive`, { method: "POST" });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(archived.body.room.id, roomId);
  assert.equal(typeof archived.body.room.archivedAt, "string", "回包带 archivedAt");
  assert.ok(!Number.isNaN(Date.parse(archived.body.room.archivedAt)), `archivedAt 应可解析：${archived.body.room.archivedAt}`);
  assert.equal(
    openGuestDb().prepare("SELECT archived_at FROM rooms WHERE id = ?").get(roomId).archived_at,
    archived.body.room.archivedAt,
    "archived_at 落库（直查 sqlite 读回）",
  );

  const list = await api("/api/rooms");
  assert.ok(!list.body.items.some((item) => item.id === roomId), "归档后不进 GET /api/rooms 列表");
  const byGroup = await api("/api/rooms?groupId=grp-archive");
  assert.deepEqual(byGroup.body.items.map((item) => item.id), [], "按组查同样不含归档房");

  const detail = await api(`/api/rooms/${roomId}`);
  assert.equal(detail.status, 200, "归档后 GET /:id 仍可");
  assert.equal(detail.body.room.archivedAt, archived.body.room.archivedAt, "详情带 archivedAt（与回包/库一致）");
  assert.equal(detail.body.room.groupId, "grp-archive");

  const messages = await api(`/api/rooms/${roomId}/messages`);
  assert.equal(messages.status, 200, "归档后消息仍可查");
  assert.ok(messages.body.items.some((item) => item.text === "归档前的话"), "归档前消息在时间线里");

  // 归档 = 只读：写入口 POST /:id/read 必须 404 且不得写 room_cursors（0006c1 检视缺陷 1 · C552）。
  const readArchived = await api(`/api/rooms/${roomId}/read`, { method: "POST", body: JSON.stringify({ seq: 1 }) });
  assert.equal(readArchived.status, 404, `归档后 POST /:id/read 必须 404（只读），实际 ${readArchived.status}`);
  assert.equal(readArchived.body.error?.code, "not_found", "归档房写入口按 404 not_found 拒");
  assert.equal(
    openGuestDb().prepare("SELECT COUNT(*) AS n FROM room_cursors WHERE room_id = ?").get(roomId).n, 0,
    "归档后 POST /:id/read 被拒时不得写 room_cursors",
  );

  // 幂等：重复归档不刷首次时间。
  const again = await api(`/api/rooms/${roomId}/archive`, { method: "POST" });
  assert.equal(again.status, 200);
  assert.equal(again.body.room.archivedAt, archived.body.room.archivedAt, "重复归档保留原 archivedAt");

  // R6：restore → 回列表。
  const restored = await api(`/api/rooms/${roomId}/archive?restore=true`, { method: "POST" });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal("archivedAt" in restored.body.room, false, "恢复后回包无 archivedAt 键");
  assert.equal(openGuestDb().prepare("SELECT archived_at FROM rooms WHERE id = ?").get(roomId).archived_at, null, "archived_at 清空（直查）");
  const listAfter = await api("/api/rooms");
  assert.ok(listAfter.body.items.some((item) => item.id === roomId), "恢复后回到列表");
  const detailAfter = await api(`/api/rooms/${roomId}`);
  assert.equal(detailAfter.status, 200);
  assert.equal("archivedAt" in detailAfter.body.room, false, "恢复后详情无 archivedAt");
  const restoredAgain = await api(`/api/rooms/${roomId}/archive?restore=true`, { method: "POST" });
  assert.equal(restoredAgain.status, 200, "重复恢复幂等");

  // 正向对照（testing 2.y）：恢复后同一个写入口 POST /:id/read 回到 200 且游标落库。
  const readRestored = await api(`/api/rooms/${roomId}/read`, { method: "POST", body: JSON.stringify({ seq: 1 }) });
  assert.equal(readRestored.status, 200, `恢复后 POST /:id/read 应 200，实际 ${readRestored.status}`);
  assert.equal(readRestored.body.cursor?.readSeq, 1);
  assert.equal(
    openGuestDb().prepare("SELECT read_seq FROM room_cursors WHERE room_id = ? AND consumer_type = 'user' AND consumer_id = ?")
      .get(roomId, ownerId)?.read_seq, 1,
    "恢复后 /read 的游标读回为 1",
  );
});

test("archive 失败路径：不存在 404、restore 非法 400 且不静默归档、无 DELETE 路由", async () => {
  const missing = await api("/api/rooms/room-does-not-exist/archive", { method: "POST" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error?.code, "not_found");

  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "非法恢复房", agentIds: [], projectId: "workspace" }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const roomId = created.body.room.id;
  const bad = await api(`/api/rooms/${roomId}/archive?restore=maybe`, { method: "POST" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error?.code, "invalid_request");
  assert.equal(
    openGuestDb().prepare("SELECT archived_at FROM rooms WHERE id = ?").get(roomId).archived_at, null,
    "restore 非法时不得静默当成归档执行",
  );
  // restore=false = 归档。
  const withFalse = await api(`/api/rooms/${roomId}/archive?restore=false`, { method: "POST" });
  assert.equal(withFalse.status, 200, JSON.stringify(withFalse.body));
  assert.equal(typeof withFalse.body.room.archivedAt, "string");
  // §2-3：不提供 DELETE（归档是唯一的收起来方式）。
  const del = await api(`/api/rooms/${roomId}`, { method: "DELETE" });
  assert.equal(del.status, 404, "DELETE /api/rooms/:id 不存在");
});

test("R5：非主人非房主调 archive → 403（含房间成员访客）；房主并集可调", async () => {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "权限房", agentIds: [], projectId: "workspace" }) });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const roomId = created.body.room.id;

  // 「非主人非房主」里更严格的一种：房间成员（访客甲）——能看到房间但不是主人/房主。
  openGuestDb()
    .prepare("INSERT INTO room_members(room_id, principal_type, principal_id, role, joined_at) VALUES(?, 'user', ?, 'member', ?)")
    .run(roomId, guestId, nowIso());
  const memberHit = await fetch(`${base}/api/rooms/${roomId}/archive`, { method: "POST", headers: { cookie: guestCookie } });
  assert.equal(memberHit.status, 403, `非主人非房主（成员访客）应 403，实际 ${memberHit.status}`);
  const memberBody = await memberHit.json();
  assert.equal(memberBody.error?.code, "forbidden");
  assert.equal(
    openGuestDb().prepare("SELECT archived_at FROM rooms WHERE id = ?").get(roomId).archived_at, null,
    "403 时不得写 archived_at",
  );

  // 非成员访客打不存在的房：同样 403（不泄存在性——403 恒定，不出现 404/403 差异）。
  const outsiderHit = await fetch(`${base}/api/rooms/room-no-such/archive`, { method: "POST", headers: { cookie: guestCookie } });
  assert.equal(outsiderHit.status, 403, "非主人打不存在的房同样 403（不泄存在性）");

  // 正例（「或房主」半边）：合成一个房主 = 访客的房（当前单 owner 不可达的状态），访客可归档自己的房。
  const hosted = await createRoom({ title: "访客自己的房", agentIds: [], ownerUserId: guestId, projectId: "workspace" });
  assert.equal(hosted.ok, true, JSON.stringify(hosted));
  const hostHit = await fetch(`${base}/api/rooms/${hosted.room.id}/archive`, { method: "POST", headers: { cookie: guestCookie } });
  assert.equal(hostHit.status, 200, `房主（非主人）应可归档自己的房，实际 ${hostHit.status}`);
});
