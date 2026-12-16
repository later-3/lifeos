// 邀请码公开探测的容器形状（Task 0055 验收 4 + 验收 6）：agents[]/rooms[] + 旧字段保留 + 归档房省略。
// 起真服务器（server-harness）、同一个临时家目录（与进程内 store/invites 共用 guest.db）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb, nowIso } from "../src/guest/db.ts";
import { createInvite } from "../src/guest/invites.ts";
import { isGuestError } from "../src/guest/errors.ts";
import { createRoom } from "../src/rooms/store.ts";

let server;
let base;

const api = async (path) => {
  const response = await fetch(`${base}${path}`);
  return { status: response.status, body: await response.json() };
};

before(async () => {
  closeGuestDb();
  const home = await mkdtemp(join(tmpdir(), "lifeos-invite-public-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  ({ server, base } = await startOn(home));
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

const makeRoom = async (title) => {
  const created = await createRoom({ title, agentIds: ["lifeosagent"], ownerUserId: "owner-u1", projectId: "workspace" });
  assert.ok(created.ok, `建房失败：${JSON.stringify(created)}`);
  return created.room;
};

const makeInvite = (rooms) => {
  const invite = createInvite({ allowed: [{ agentId: "lifeosagent", projectId: "workspace" }], rooms });
  assert.ok(!isGuestError(invite), `建码失败：${JSON.stringify(invite)}`);
  return invite;
};

test("验收 4：公开探测返回 agents[] + rooms[]，旧 roomId/roomTitle 仍保留（= rooms[0]）", async () => {
  const room = await makeRoom("公开探测房");
  const invite = makeInvite([{ roomId: room.id }]);
  const { status, body } = await api(`/api/guest/invite/${invite.code}`);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.agents.length, 1);
  assert.equal(body.agents[0].id, "lifeosagent");
  assert.equal(body.agents[0].projectId, "workspace");
  assert.ok(body.agents[0].name.length > 0, "名字来自 agent 注册表（installHome 的显示名是 Life Agent）");
  assert.deepEqual(body.rooms, [{ id: room.id, title: "公开探测房" }], "rooms 从 invite.rooms 解析");
  assert.equal(body.roomId, room.id, "旧字段保留一个版本");
  assert.equal(body.roomTitle, "公开探测房");
  assert.equal(body.readOnly, true);
});

test("验收 6：房被归档 → rooms 里省略该条，不 500；旧字段为 null", async () => {
  const room = await makeRoom("将被归档的房");
  const alive = await makeRoom("还活着的房");
  const invite = makeInvite([{ roomId: room.id }, { roomId: alive.id }]);
  openGuestDb().prepare("UPDATE rooms SET archived_at = ? WHERE id = ?").run(nowIso(), room.id);
  const { status, body } = await api(`/api/guest/invite/${invite.code}`);
  assert.equal(status, 200, "不能 500");
  assert.deepEqual(body.rooms.map((item) => item.id), [alive.id], "归档的房被省略，其余保留");
});
