// room-rows：房间行组装的穷举（Task 0001 · P1-a）。
//
// 纯函数（roomActivityOf / roomRowOf）直接穷举；IO 组装（roomRowsOf）走真实临时家目录
// （testing 2.1 隔离），不 mock。
//
// 活性：把 roomActivityOf 的"取末条"改成"取首条"，对应断言必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession } from "../src/agent-host.ts";
import { createRoom } from "../src/room.ts";
import { appendRoomMessage } from "../src/room-messages.ts";
import { roomActivityOf, roomRowOf, roomRowsOf } from "../src/room-rows.ts";

const msg = (overrides = {}) => ({ id: "m-a", at: "2026-12-05T10:00:00.000Z", authorKind: "user", authorId: "xu", body: "你好", ...overrides });

test("RR-1 空消息 → 无活动时间 + 空摘要（正常空，不是错误）", () => {
  assert.deepEqual(roomActivityOf([]), { lastActivityAt: null, preview: "" });
});

test("RR-2 取**末条**：活动时间与摘要都来自最后一条", () => {
  const activity = roomActivityOf([
    msg({ id: "m-1", at: "2026-12-05T09:00:00.000Z", body: "第一条" }),
    msg({ id: "m-2", at: "2026-12-05T10:00:00.000Z", body: "第二条 带换行 " + "很长".repeat(40) + "的正文" }),
  ]);
  assert.equal(activity.lastActivityAt, "2026-12-05T10:00:00.000Z");
  assert.equal(activity.preview.includes("…"), true, "超宽摘要被 summarizeRoomText 截断（60 字上限，同一函数）");
  assert.equal(activity.preview.includes("\n"), false, "压空白成单行");
});

test("RR-3 Room → RoomRow 投影：supervisor 缺省 null、成员透传 role、root 透传", () => {
  const room = {
    id: "r-x", title: "联调", projectId: "workspace",
    root: { agentId: "host", sessionId: "s-1" },
    members: [
      { agentId: "host", role: "host", joinedAt: "2026-12-05T00:00:00.000Z" },
      { agentId: "coder", role: "participant", joinedAt: "2026-12-05T00:00:00.000Z" },
    ],
    sessions: [], participants: [{ kind: "user", id: "xu" }],
    createdAt: "2026-12-05T00:00:00.000Z",
    createdBy: { kind: "user", id: "xu" },
  };
  const row = roomRowOf(room, { lastActivityAt: null, preview: "" });
  assert.deepEqual(row, {
    id: "r-x", title: "联调", projectId: "workspace", createdAt: "2026-12-05T00:00:00.000Z",
    supervisorAgentId: null,
    root: { agentId: "host", sessionId: "s-1" },
    members: [
      { agentId: "host", role: "host" },
      { agentId: "coder", role: "participant" },
    ],
    lastActivityAt: null, lastMessagePreview: "",
  });
  const withSuper = roomRowOf({ ...room, supervisorAgentId: "coder" }, { lastActivityAt: null, preview: "" });
  assert.equal(withSuper.supervisorAgentId, "coder");
});

/* ── IO 组装：真实临时家目录（先 installHome、后设 LIFEOS_HOME，C004 纪律） ── */

test("RR-4 roomRowsOf：真实落盘的消息 → 行带活动时间与摘要；无消息行退回 null", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-room-rows-"));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home;

  await createAgent({ id: "host", name: "Host" });
  await createAgent({ id: "coder", name: "Coder" });
  const rootSession = await createSession("host", process.cwd(), "workspace");
  const created = await createRoom({
    title: "联调房间", projectId: "workspace", members: ["coder"],
    rootSessionId: rootSession,
    supervisorAgentId: "host",
    caller: { agentId: "host", sessionId: rootSession },
  });
  assert.equal(created.ok, true);
  const roomId = created.room.id;

  const rowsBefore = await roomRowsOf("workspace", "host");
  assert.equal(rowsBefore.length, 1);
  assert.equal(rowsBefore[0].lastActivityAt, null, "还没有消息：活动时间为 null");
  assert.equal(rowsBefore[0].lastMessagePreview, "");

  const written = await appendRoomMessage({
    projectId: "workspace", roomId, authorKind: "user", authorId: "xu", body: "开工",
  });
  assert.equal(written.ok, true);
  const rows = await roomRowsOf("workspace", "host");
  assert.equal(rows[0].lastActivityAt, written.message.at);
  assert.equal(rows[0].lastMessagePreview, "开工");
  assert.equal(rows[0].supervisorAgentId, "host");
  assert.deepEqual(rows[0].root, { agentId: "host", sessionId: rootSession });
});

test("RR-6 归属过滤（拍板 D1）：workspace 是共享 project，房间的 root.owner 之外的 agent 看不到它", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-room-rows-"));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed");
  process.env.LIFEOS_HOME = home;

  await createAgent({ id: "host", name: "Host" });
  await createAgent({ id: "other", name: "Other" });
  const rootSession = await createSession("host", process.cwd(), "workspace");
  const created = await createRoom({
    title: "host 的房", projectId: "workspace", members: ["other"],
    rootSessionId: rootSession,
    caller: { agentId: "host", sessionId: rootSession },
  });
  assert.equal(created.ok, true);
  const hostRows = await roomRowsOf("workspace", "host");
  assert.equal(hostRows.length, 1);
  const otherRows = await roomRowsOf("workspace", "other");
  assert.deepEqual(otherRows, [], "同一 project、别的 agent 的列表里没有这个房间（D1：挂创建者名下）");
});

test("RR-5 空列表 → 空数组（没有房间的 project 正常空）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-room-rows-"));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed");
  process.env.LIFEOS_HOME = home;
  assert.deepEqual(await roomRowsOf("workspace", "nobody"), []);
});
