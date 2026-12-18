// R3-P2 私聊本体（Task 0050）十条验收（01-background）：每条验收一个 test。
// 起真服务器（server-harness）、真 guest.db（LIFEOS_HOME=mkdtemp），不打桩模型（零模型调用）。
//
// 一句话背景：私聊要能建、能读、能被房主看见、别人看不见 —— 判定一律查 `room_sessions` 登记表；
// 公屏会话首建时必须登记 `kind=public`，否则它会落进「未登记 → 按 private」，房间公屏列表与未读全错。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { insertLink, OWNER_LOCAL_PRINCIPAL, readGuestSessionLink } from "../src/guest/sessions.ts";
import { createAgent } from "../src/agents.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { TOOL_SETS } from "../src/authorize/index.ts";
import { readdirSync, readFileSync } from "node:fs";
import {
  backfillPublicRoomSessions, backfillRoomProjects, listRoomItems, listRoomSessions,
  readRoom, registerRoomSession, roomSessionOf, setRoomMessageListener,
  appendRoomMessage, upsertQueuedTurn,
} from "../src/rooms/store.ts";
import { onRoomMessage, runNext, setRoomTurnDependencies } from "../src/rooms/scheduler.ts";
import { sessionViewsOf } from "../src/session-views.ts";
import { markSessionViewed } from "../src/agent-host.ts";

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
  home = await mkdtemp(join(tmpdir(), "lifeos-room-dm-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  await createAgent({ id: "other-agent", name: "other-agent" }).catch(() => undefined);
});

after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

async function makeRoom(title, agentIds = [AGENT], projectId = "workspace") {
  const created = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title, agentIds, projectId }) });
  assert.equal(created.status, 201, `建房应 201：${JSON.stringify(created.body)}`);
  return created.body.room;
}

/** 房间码注册一个访客（同时入房）。 */
async function joinGuest(room, name) {
  const share = await api(`/api/rooms/${room.id}/share`, { method: "POST", body: "{}" });
  assert.equal(share.status, 200, `share 应 200：${JSON.stringify(share.body)}`);
  const reg = await api("/api/guest/register", {
    method: "POST",
    body: JSON.stringify({ code: share.body.share.code, username: name, email: `${encodeURIComponent(name)}@example.com` }),
  });
  assert.equal(reg.status, 200, `注册应 200：${JSON.stringify(reg.body)}`);
  return { user: reg.body.user, cookie: cookieOf(reg) };
}

// ── 验收 1：建房必须带 projectId ──────────────────────────────────────────

test("验收 1：建房不带 projectId → 400；带 → 201 且落库", async () => {
  const missing = await api("/api/rooms", { method: "POST", body: JSON.stringify({ title: "无项目房", agentIds: [AGENT] }) });
  assert.equal(missing.status, 400, "缺 projectId 必须 400（DM 的目录/归属取它）");
  assert.match(JSON.stringify(missing.body), /projectId/, "错误要说清缺什么");

  const room = await makeRoom("有项目房", [AGENT], "workspace");
  assert.equal(room.projectId, "workspace", "建房落库 projectId");
  assert.equal(readRoom(room.id).projectId, "workspace", "库里读回来一致");
});

// ── 验收 2 / 6：房主建 DM；工具集 = viewer 四件 ────────────────────────────

test("验收 2+6：房主建 DM → 201、登记 private、房主能读；工具集落盘 = viewer 四件", async () => {
  const room = await makeRoom("房主 DM 房");
  const created = await api(`/api/rooms/${room.id}/dm`, { method: "POST", body: JSON.stringify({ agentId: AGENT }) });
  assert.equal(created.status, 201, `建 DM 应 201：${JSON.stringify(created.body)}`);
  const sessionId = created.body.sessionId;

  const record = roomSessionOf(sessionId);
  assert.ok(record !== undefined, "room_sessions 必须有登记行");
  assert.equal(record.kind, "private", "登记 kind = private");
  assert.equal(record.roomId, room.id);

  // 房主能读该会话（详情 200）
  const detail = await api(`/api/agents/${AGENT}/sessions/${sessionId}`);
  assert.equal(detail.status, 200, `房主应能读 DM 会话：${JSON.stringify(detail.body)}`);

  // 验收 6（0065 起）：DM 会话落盘的是**超集**（能力上限），按身份的收窄由 tool-loadout 钩子每轮做。
  const tools = await allowedToolsOfSession(AGENT, "workspace", sessionId);
  assert.ok(tools.includes("bash"), `DM 会话 registry 应为超集（含 bash）：${[...tools].join(",")}`);
  assert.ok(tools.includes("lifeos_send"), `DM 会话 registry 应含 lifeos_*：${[...tools].join(",")}`);
  assert.notDeepEqual([...tools].sort(), [...TOOL_SETS.viewer].sort(), "不再是写死 viewer 四件");
});

/** 读会话落盘的工具集条目（直接扫那一份 jsonl 的 custom entry）。 */
async function allowedToolsOfSession(agentId, projectId, sessionId) {
  const { getSession } = await import("../src/agent-host.ts");
  const state = await getSession(agentId, sessionId);
  // Pi 只在有对话时才落盘：先 append 一条消息把 header+entries 写出去，再读文件（真·落盘断言）。
  state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "seed" }], timestamp: Date.now() });
  const dir = join(home, "agents", agentId, "projects", projectId, "sessions");
  const files = readdirSync(dir).filter((file) => file.includes(sessionId));
  assert.equal(files.length, 1, `会话文件应恰一个：${files.join(",")}`);
  const lines = readFileSync(join(dir, files[0]), "utf8").split("\n").filter((line) => line.trim() !== "");
  for (const line of lines.reverse()) {
    const entry = JSON.parse(line);
    if (entry.type === "custom" && entry.customType === "lifeos_allowed_tools") return entry.data.tools ?? [];
  }
  return [];
}

// ── 验收 3：访客建 DM（V3 创建闭环） ────────────────────────────────────

test("验收 3：房间码访客 A 建 DM → 201；A 能读自己的（GET /api/guest/sessions/:id 200）", async () => {
  const room = await makeRoom("访客 DM 房");
  const guest = await joinGuest(room, "访客A");
  const created = await api(`/api/rooms/${room.id}/dm`, {
    method: "POST", headers: { cookie: guest.cookie }, body: JSON.stringify({ agentId: AGENT }),
  });
  assert.equal(created.status, 201, `访客建 DM 应 201：${JSON.stringify(created.body)}`);
  const sessionId = created.body.sessionId;

  const link = openGuestDb().prepare("SELECT * FROM guest_sessions WHERE session_id = ?").get(sessionId);
  assert.ok(link !== undefined, "访客 DM 必须登记 guest_sessions");
  assert.equal(link.owner_principal, `user:${guest.user.id}`, "owner_principal = 发起访客");

  const detail = await api(`/api/guest/sessions/${sessionId}`, { headers: { cookie: guest.cookie } });
  assert.equal(detail.status, 200, `访客应能读自己的 DM：${JSON.stringify(detail.body)}`);
});

// ── 验收 4：目标校验 ───────────────────────────────────────────────────

test("验收 4：目标不在 room_members → 403；访客触发的轮次给别人建 DM → 拒（工具侧）", async () => {
  const room = await makeRoom("目标校验房", [AGENT]);
  const bad = await api(`/api/rooms/${room.id}/dm`, { method: "POST", body: JSON.stringify({ agentId: "other-agent" }) });
  assert.equal(bad.status, 403, `非成员 agent 应 403：${JSON.stringify(bad.body)}`);

  // 工具侧：访客触发的轮次只能给自己（P1-10）。直接驱动工具（不经模型）。
  const guest = await joinGuest(room, "访客B");
  const someoneElse = ensureOwnerUser().id;
  const { createSession, getSession } = await import("../src/agent-host.ts");
  const { TURN_ORIGIN_ENTRY } = await import("../src/turn-origin.ts");
  const readerSid = await createSession(AGENT, process.cwd(), "workspace");
  const state = await getSession(AGENT, readerSid);
  const inviteId = String(openGuestDb().prepare("SELECT invite_id FROM guest_users WHERE id = ?").get(guest.user.id).invite_id);
  state.session.sessionManager.appendCustomEntry(TURN_ORIGIN_ENTRY, {
    kind: "guest", userId: guest.user.id, inviteId, at: new Date().toISOString(),
  });
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({
    agentId: AGENT, projectId: "workspace", sessionId: readerSid, taskId: undefined, onEnterTask: async () => {},
  }).find((candidate) => candidate.name === "lifeos_room_dm");
  assert.ok(tool !== undefined, "工具必须注册");
  await assert.rejects(
    async () => await tool.execute("dm-1", { roomId: room.id, userId: someoneElse, text: "给别人建" }),
    /只给自己|访客/,
    "访客轮不能替别人建私聊",
  );
});

// ── 验收 5：端点与工具同一形状 ───────────────────────────────────────────

test("验收 5：lifeos_room_dm 与端点建出的会话同一形状（登记/entry/工具集/归属）", async () => {
  const room = await makeRoom("同形状房", [AGENT]);
  const byEndpoint = (await api(`/api/rooms/${room.id}/dm`, { method: "POST", body: JSON.stringify({ agentId: AGENT }) })).body.sessionId;

  // 工具：房主 origin（可发任意成员——目标设为自己所属的房主用户）
  const { createSession, getSession } = await import("../src/agent-host.ts");
  const { TURN_ORIGIN_ENTRY } = await import("../src/turn-origin.ts");
  const readerSid = await createSession(AGENT, process.cwd(), "workspace");
  (await getSession(AGENT, readerSid)).session.sessionManager.appendCustomEntry(TURN_ORIGIN_ENTRY, {
    kind: "user", at: new Date().toISOString(),
  });
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({
    agentId: AGENT, projectId: "workspace", sessionId: readerSid, taskId: undefined, onEnterTask: async () => {},
  }).find((candidate) => candidate.name === "lifeos_room_dm");
  const ownerId = ensureOwnerUser().id;
  const result = await tool.execute("dm-2", { roomId: room.id, userId: ownerId, text: "私聊一句" });
  const byTool = result.details.sessionId;
  const TWIN_TOOLS = await allowedToolsOfSession(AGENT, "workspace", byEndpoint);

  for (const sessionId of [byEndpoint, byTool]) {
    const record = roomSessionOf(sessionId);
    assert.equal(record?.kind, "private", `${sessionId} 登记 kind=private`);
    // 0065：两条路径都落**超集**（按码收窄改到每轮钩子做）；这里只断言两条路径一致。
    const tools = [...(await allowedToolsOfSession(AGENT, "workspace", sessionId))].sort();
    assert.ok(tools.includes("bash"), `${sessionId} 工具集应为超集（含 bash）`);
    assert.deepEqual(tools, [...TWIN_TOOLS].sort(), `${sessionId} 两条路径工具集一致`);
    const branch = (await getSession(AGENT, sessionId)).session.sessionManager.getBranch();
    assert.ok(branch.some((entry) => entry.type === "custom" && entry.customType === "lifeos_room" && entry.data?.roomId === room.id),
      `${sessionId} 带 lifeos_room 标记`);
  }
  // 工具建的那条已入队一条消息（不等模型）
  assert.equal(result.details.queued, true, "消息已入队（不阻塞）");
});

// ── 验收 7：未登记默认按 private（不当公屏） ───────────────────────────────

test("验收 7：有 lifeos_room 但无登记行 → 不当公屏（public 列表与 dmUnread 都不含它）", async () => {
  const room = await makeRoom("未登记房", [AGENT]);
  const { createSession, getSession } = await import("../src/agent-host.ts");
  const sid = await createSession(AGENT, process.cwd(), "workspace");
  (await getSession(AGENT, sid)).session.sessionManager.appendCustomEntry("lifeos_room", { roomId: room.id });

  assert.equal(roomSessionOf(sid), undefined, "没有登记行");
  assert.deepEqual(listRoomSessions(room.id, "public").map((row) => row.sessionId), [], "公屏登记里没有它");
  // 房主视角的 dmUnread：未登记的会话不参与统计（登记表是唯一判据）
  sessionViewsOf().markCompleted(AGENT, sid, new Date().toISOString(), "workspace", { state: "done" });
  const items = await listRoomItems({ userId: ensureOwnerUser().id, isOwner: true });
  assert.equal(items.find((item) => item.id === room.id)?.dmUnread ?? 0, 0, "未登记会话不计私聊未读");
});

// ── 验收 8 / 9：未读两数 + 写侧收口 ─────────────────────────────────────

test("验收 8+9：房主读 A 的 DM → A 的未读不变；两个数分别返回（条数 vs 会话数）", async () => {
  const room = await makeRoom("未读房");
  const guest = await joinGuest(room, "访客C");
  const dm = (await api(`/api/rooms/${room.id}/dm`, {
    method: "POST", headers: { cookie: guest.cookie }, body: JSON.stringify({ agentId: AGENT }),
  })).body.sessionId;
  // 公屏一条消息（公屏未读 = 消息条数）
  await appendRoomMessage({ roomId: room.id, authorType: "user", authorId: guest.user.id, text: "公屏一条" });
  // A 的 DM 完成一次（未读来源）
  sessionViewsOf().markCompleted(AGENT, dm, new Date().toISOString(), "workspace", { state: "done" });

  const asGuest = await api("/api/rooms", { headers: { cookie: guest.cookie } });
  const guestItem = asGuest.body.items.find((item) => item.id === room.id);
  assert.equal(guestItem.dmUnread, 1, "A 看自己的私聊：1 条未读会话");
  assert.equal(guestItem.unread, 1, "公屏未读 = 消息条数（1 条）");

  const asOwner = await api("/api/rooms");
  const ownerItem = asOwner.body.items.find((item) => item.id === room.id);
  assert.equal(ownerItem.dmUnread, 0, "房主不是这条 DM 的 owner → 不计入他的私聊未读");

  // 写侧收口：房主读 A 的私聊什么都不写（A 的未读不变）
  markSessionViewed(AGENT, dm, new Date().toISOString(), "workspace", "owner:local");
  const stillUnread = sessionViewsOf().unread().some((item) => item.sessionId === dm);
  assert.equal(stillUnread, true, "房主看过不能清掉 A 的未读（§13.1）");

  // 正向对照：A 自己读 → 清掉
  markSessionViewed(AGENT, dm, new Date().toISOString(), "workspace", `user:${guest.user.id}`);
  const clearedForGuest = sessionViewsOf().unread().some((item) => item.sessionId === dm);
  assert.equal(clearedForGuest, false, "A 自己读过 → 自己的未读清零");
});

// ── 验收 10：迁移幂等 + 公屏登记判据 ───────────────────────────────────

test("验收 10a：迁移幂等（project_id 与公屏登记连跑两次不报错，第二次 0 行）", async () => {
  // 建一个"存量态"：直接 SQL 把 project_id 抹掉（模拟 P2 之前的库）
  const room = await makeRoom("存量房", [AGENT]);
  openGuestDb().prepare("UPDATE rooms SET project_id = NULL WHERE id = ?").run(room.id);
  const first = await backfillRoomProjects();
  assert.ok(first.updated >= 1, "第一次应补上");
  const second = await backfillRoomProjects();
  assert.equal(second.updated, 0, "第二次幂等：0 行");
  assert.equal(readRoom(room.id).projectId, "workspace", "取该房第一个 agent 成员的默认项目");

  const p1 = backfillPublicRoomSessions();
  const p2 = backfillPublicRoomSessions();
  assert.equal(p2.inserted, 0, "公屏登记回填幂等（第二次 0 条）");
  void p1;
});

test("验收 10b（公屏登记判据）：建房间 → 被 @ 一次 → room_sessions 恰一条 kind=public，且 = room_turns.session_id", async () => {
  const room = await makeRoom("公屏登记房", [AGENT]);
  // 真调度器链路，只把执行面打桩（不跑模型）；**不覆盖 sessionCreator** → 走默认实现（写 kind=public）
  setRoomTurnDependencies({ executor: async () => ({ ok: true }), replyReader: async () => "", notifier: async () => ({ ok: true }) });
  setRoomMessageListener(onRoomMessage);
  try {
    const message = await appendRoomMessage({ roomId: room.id, authorType: "user", authorId: ensureOwnerUser().id, text: "hi" });
    assert.ok(message.ok);
    upsertQueuedTurn({ roomId: room.id, agentId: AGENT, triggerSeq: message.message.seq });
    runNext(room.id);
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && listRoomSessions(room.id, "public").length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    setRoomMessageListener(undefined);
  }
  const publics = listRoomSessions(room.id, "public");
  assert.equal(publics.length, 1, "公屏登记恰一条");
  const turnSession = openGuestDb().prepare("SELECT session_id FROM room_turns WHERE room_id = ? AND session_id IS NOT NULL").get(room.id);
  assert.equal(publics[0].sessionId, String(turnSession.session_id), "登记行 = room_turns.session_id");
  void registerRoomSession;
});

// ── 0069（A · 私聊矩阵对称化）：目标 = user、归属行、复用键 ─────────────────

/** 用给定 origin 造一条会话，返回可执行的 `lifeos_room_dm` 工具。 */
async function toolWithOrigin(originEntry) {
  const { createSession, getSession } = await import("../src/agent-host.ts");
  const { TURN_ORIGIN_ENTRY } = await import("../src/turn-origin.ts");
  const sessionId = await createSession(AGENT, process.cwd(), "workspace");
  (await getSession(AGENT, sessionId)).session.sessionManager.appendCustomEntry(TURN_ORIGIN_ENTRY, {
    ...originEntry, at: new Date().toISOString(),
  });
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({
    agentId: AGENT, projectId: "workspace", sessionId, taskId: undefined, onEnterTask: async () => {},
  }).find((candidate) => candidate.name === "lifeos_room_dm");
  assert.ok(tool !== undefined, "lifeos_room_dm 必须注册");
  return tool;
}

const roomsSessions = async (roomId, cookie) =>
  (await api(`/api/rooms/${roomId}/sessions`, cookie !== undefined ? { headers: { cookie } } : {})).body.items;

test("A1 agent → user 私聊：guest 行写全（A-1）+ 三视角可见性（A-9 不再假绿）", async () => {
  const room = await makeRoom("A1 目标用户房");
  const guestB = await joinGuest(room, "目标乙");
  const guestA = await joinGuest(room, "旁人甲");

  const tool = await toolWithOrigin({ kind: "agent", agentId: AGENT });
  const result = await tool.execute("dm-a1", { roomId: room.id, userId: guestB.user.id, text: "给乙的私聊" });
  const sessionId = result.details.sessionId;

  // 归属行：八列缺一列目标就看不见（toLink 直接 undefined）——逐列断言
  const link = readGuestSessionLink(sessionId);
  assert.ok(link !== undefined, "目标 user 必须拿到完整的 guest_sessions 行");
  assert.equal(link.userId, guestB.user.id);
  assert.equal(link.ownerPrincipal, `user:${guestB.user.id}`);
  assert.equal(link.agentId, AGENT);
  assert.equal(link.projectId, "workspace");
  const inviteId = String(openGuestDb().prepare("SELECT invite_id FROM guest_users WHERE id = ?").get(guestB.user.id).invite_id);
  assert.equal(link.inviteId, inviteId, "invite_id 取目标用户的邀请码（不是发起者的）");
  assert.ok(link.createdAt && link.lastActiveAt, "created_at / last_active_at 必须写");

  // 登记行的 target 也非 NULL（复用键的一维）
  assert.equal(roomSessionOf(sessionId).target, `user:${guestB.user.id}`);

  // 三视角
  const asB = await roomsSessions(room.id, guestB.cookie);
  assert.ok(asB.some((item) => item.sessionId === sessionId), "目标 user 看得到自己的私聊");
  const asA = await roomsSessions(room.id, guestA.cookie);
  assert.equal(asA.some((item) => item.sessionId === sessionId), false, "另一个 user 看不到");
  const asOwner = await roomsSessions(room.id);
  assert.ok(asOwner.some((item) => item.sessionId === sessionId), "房主看得到全部私聊");
});

test("A2 复用键 = (room, agent, created_by, target)：同目标复用 / 换目标新建 / 房东多 agent 不串", async () => {
  const room = await makeRoom("A2 复用房", [AGENT, "other-agent"]);
  const guestB = await joinGuest(room, "复用乙");
  const guestC = await joinGuest(room, "复用丙");
  const tool = await toolWithOrigin({ kind: "agent", agentId: AGENT });

  const first = await tool.execute("dm-a2-1", { roomId: room.id, userId: guestB.user.id, text: "给乙" });
  const again = await tool.execute("dm-a2-2", { roomId: room.id, userId: guestB.user.id, text: "再给乙" });
  assert.equal(again.details.sessionId, first.details.sessionId, "同目标且上一条空 → 复用");
  assert.equal(again.details.reused, true);

  const other = await tool.execute("dm-a2-3", { roomId: room.id, userId: guestC.user.id, text: "给丙" });
  assert.notEqual(other.details.sessionId, first.details.sessionId, "换目标必须是新会话（串人回归）");

  // 房主在同一房对两个不同 agent 连点：agent 在键里 → 两条不同会话
  const ownerDmAgent = await api(`/api/rooms/${room.id}/dm`, { method: "POST", body: JSON.stringify({ agentId: AGENT }) });
  const ownerDmOther = await api(`/api/rooms/${room.id}/dm`, { method: "POST", body: JSON.stringify({ agentId: "other-agent" }) });
  assert.equal(ownerDmAgent.status, 201, JSON.stringify(ownerDmAgent.body));
  assert.equal(ownerDmOther.status, 201, JSON.stringify(ownerDmOther.body));
  assert.notEqual(ownerDmAgent.body.sessionId, ownerDmOther.body.sessionId, "不同 agent 不能复用同一条");
  const ownerAgain = await api(`/api/rooms/${room.id}/dm`, { method: "POST", body: JSON.stringify({ agentId: AGENT }) });
  assert.equal(ownerAgain.body.sessionId, ownerDmAgent.body.sessionId, "同 agent 再点 → 复用");
  assert.equal(ownerAgain.body.reused, true);
  assert.equal(roomSessionOf(ownerDmAgent.body.sessionId).target, OWNER_LOCAL_PRINCIPAL, "房主的私聊 target = owner:local（非 NULL）");
});

test("A-2 目标 = 房主：不写 guest 行，但 target 照写 owner:local（否则房主连点会重复建）", async () => {
  const room = await makeRoom("A-2 房主目标房");
  const ownerId = ensureOwnerUser().id;
  const tool = await toolWithOrigin({ kind: "user", at: new Date().toISOString() });

  const first = await tool.execute("dm-owner-1", { roomId: room.id, userId: ownerId, text: "房主给自己" });
  const sessionId = first.details.sessionId;
  assert.equal(readGuestSessionLink(sessionId), undefined, "房主私聊不写 guest_sessions 行（P2-1）");
  assert.equal(roomSessionOf(sessionId).target, OWNER_LOCAL_PRINCIPAL, "target 必须写 owner:local");

  const again = await tool.execute("dm-owner-2", { roomId: room.id, userId: ownerId, text: "再来一条" });
  assert.equal(again.details.sessionId, sessionId, "同 target 复用（不因无 guest 行而重复建）");
});

test("A3 矩阵：访客轮只能给自己；房主轮给任意成员允许；外部 user 调 POST /dm → 403（A-5）", async () => {
  const room = await makeRoom("A3 矩阵房");
  const guest = await joinGuest(room, "矩阵访客");

  const guestSelf = await toolWithOrigin({
    kind: "guest", userId: guest.user.id,
    inviteId: String(openGuestDb().prepare("SELECT invite_id FROM guest_users WHERE id = ?").get(guest.user.id).invite_id),
  });
  const selfDm = await guestSelf.execute("dm-g-1", { roomId: room.id, userId: guest.user.id, text: "给自己" });
  assert.equal(readGuestSessionLink(selfDm.details.sessionId).ownerPrincipal, `user:${guest.user.id}`, "访客轮给自己 → 归属自己");

  const ownerTool = await toolWithOrigin({ kind: "user" });
  const toGuest = await ownerTool.execute("dm-o-1", { roomId: room.id, userId: guest.user.id, text: "房主发给访客（relay）" });
  assert.equal(readGuestSessionLink(toGuest.details.sessionId).ownerPrincipal, `user:${guest.user.id}`, "A-4：房主经 Agent relay 给成员 → 允许");

  // 外部用户（kind=user 且非 owner）：不能当房主用
  const externalId = `u-${randomUUID()}`;
  openGuestDb().prepare(
    "INSERT INTO users(id, kind, username, email, status, created_at, last_seen_at) VALUES(?,?,?,?,?,?,NULL)",
  ).run(externalId, "external", `ext-${externalId.slice(-6)}`, null, "active", new Date().toISOString());
  const { issueUserSession } = await import("../src/identity.ts");
  const { token } = issueUserSession(externalId);
  const denied = await api(`/api/rooms/${room.id}/dm`, {
    method: "POST", headers: { cookie: `lifeos_session=${token}` }, body: JSON.stringify({ agentId: AGENT }),
  });
  assert.equal(denied.status, 403, `外部 user 不能建房主私聊：${JSON.stringify(denied.body)}`);
});

test("A5 / 3d：人工造 guest 行后，public 会话对访客一律 404（摘掉规则必红）；private 对照 200", async () => {
  const room = await makeRoom("3d 公屏房");

  // 对照 1：房间访客自己的私聊 → 200
  const roomGuest = await joinGuest(room, "3d 房客");
  const ownDm = await api(`/api/rooms/${room.id}/dm`, {
    method: "POST", headers: { cookie: roomGuest.cookie }, body: JSON.stringify({ agentId: AGENT }),
  });
  const privateDetail = await api(`/api/guest/sessions/${ownDm.body.sessionId}`, { headers: { cookie: roomGuest.cookie } });
  assert.equal(privateDetail.status, 200, "私聊访问正常（对照组）");

  /*
   * 3d 的活性要义：必须让"除了 public 规则之外，其余判据全放行"，否则摘掉规则仍然 404（假断言）。
   * 做法：用一个**普通邀请码**（allowed 含 agent+workspace）注册的访客 + 一条真实会话文件，
   * 手工写 guest 行与 `kind=public` 登记行——摘掉 public 规则时它会走 `isScopeAllowed` 放行（200）。
   */
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }] }),
  })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "3d 旁路", email: "3d@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const outsideGuest = { user: reg.body.user, cookie: cookieOf(reg) };
  const inviteId = String(openGuestDb().prepare("SELECT invite_id FROM guest_users WHERE id = ?").get(outsideGuest.user.id).invite_id);

  const { createSession, getSession } = await import("../src/agent-host.ts");
  const sessionId = await createSession(AGENT, process.cwd(), "workspace");
  // 让会话**真的落盘**：否则 404 来自"会话文件不在"，摘掉 public 规则也不会红（假断言）。
  (await getSession(AGENT, sessionId)).session.sessionManager.appendMessage({
    role: "user", content: [{ type: "text", text: "seed" }], timestamp: Date.now(),
  });
  const at = new Date().toISOString();
  insertLink({
    sessionId, userId: outsideGuest.user.id, inviteId, agentId: AGENT, projectId: "workspace",
    createdAt: at, lastActiveAt: at, ownerPrincipal: `user:${outsideGuest.user.id}`,
  });
  registerRoomSession({ roomId: room.id, sessionId, kind: "public", createdBy: `user:${ensureOwnerUser().id}` });

  const publicDetail = await api(`/api/guest/sessions/${sessionId}`, { headers: { cookie: outsideGuest.cookie } });
  assert.equal(publicDetail.status, 404, `3d：公屏会话即使有 guest 行、邀请码 scope 也放行，仍必须 404（实际 ${publicDetail.status} ${JSON.stringify(publicDetail.body)}）`);
});

test("A6 审计：三入口的新写入 target 都非 NULL（HTTP guest / HTTP owner / 工具）", async () => {
  const room = await makeRoom("target 非空房", [AGENT]);
  const guest = await joinGuest(room, "非空访客");
  const guestDm = await api(`/api/rooms/${room.id}/dm`, {
    method: "POST", headers: { cookie: guest.cookie }, body: JSON.stringify({ agentId: AGENT }),
  });
  assert.equal(roomSessionOf(guestDm.body.sessionId).target, `user:${guest.user.id}`, "HTTP guest → user:<id>");

  const ownerDm = await api(`/api/rooms/${room.id}/dm`, { method: "POST", body: JSON.stringify({ agentId: AGENT }) });
  assert.equal(roomSessionOf(ownerDm.body.sessionId).target, OWNER_LOCAL_PRINCIPAL, "HTTP owner → owner:local");

  const tool = await toolWithOrigin({ kind: "agent", agentId: AGENT });
  const byTool = await tool.execute("dm-target-1", { roomId: room.id, userId: guest.user.id, text: "工具" });
  assert.equal(roomSessionOf(byTool.details.sessionId).target, `user:${guest.user.id}`, "工具 → user:<id>");
});

// ── 0070（reviewer A-8 / #190）：访客左栏的普通列表不出现房间私聊 ─────────────

test("0070：访客普通列表只回普通会话；房间私聊仍从房间入口可见；房主分支不回归", async () => {
  const room = await makeRoom("0070 左栏房", [AGENT]);

  // 1) 用**普通邀请码**注册的访客（房间码的 allowed 为空，建不了普通会话），再把他加进房间
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }] }),
  })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "左栏访客", email: "left@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const guest = { user: reg.body.user, cookie: cookieOf(reg) };
  const added = await api(`/api/rooms/${room.id}/members`, {
    method: "POST", body: JSON.stringify({ principalType: "user", principalId: guest.user.id }),
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));

  // 2) 一条普通会话（要落盘，否则列表按"文件不在"跳过）
  const normal = await api("/api/guest/sessions", {
    method: "POST", headers: { cookie: guest.cookie }, body: JSON.stringify({ agentId: AGENT, projectId: "workspace" }),
  });
  assert.equal(normal.status, 201, JSON.stringify(normal.body));
  const normalSid = normal.body.sessionId;
  const { getSession } = await import("../src/agent-host.ts");
  (await getSession(AGENT, normalSid)).session.sessionManager.appendMessage({
    role: "user", content: [{ type: "text", text: "普通会话" }], timestamp: Date.now(),
  });

  // 3) 一条房间私聊（访客自己发起）
  const dm = await api(`/api/rooms/${room.id}/dm`, {
    method: "POST", headers: { cookie: guest.cookie }, body: JSON.stringify({ agentId: AGENT }),
  });
  assert.equal(dm.status, 201, JSON.stringify(dm.body));
  const dmSid = dm.body.sessionId;

  // A1：普通列表只回普通会话
  const list = await api("/api/guest/sessions", { headers: { cookie: guest.cookie } });
  assert.equal(list.status, 200);
  const ids = list.body.items.map((item) => item.sessionId);
  assert.ok(ids.includes(normalSid), "普通会话要在列表里");
  assert.equal(ids.includes(dmSid), false, "房间私聊不进访客左栏的普通列表");

  // A2：房间私聊仍从房间入口可见
  const roomSessions = await api(`/api/rooms/${room.id}/sessions`, { headers: { cookie: guest.cookie } });
  assert.ok(roomSessions.body.items.some((item) => item.sessionId === dmSid), "房间私聊要在 /rooms/:id/sessions 里");

  // 房主分支（既有过滤）不回归：房主按 user 过滤时也不含房间私聊
  const ownerList = await api(`/api/guest/sessions?user=${encodeURIComponent(guest.user.id)}`);
  assert.equal(ownerList.status, 200);
  assert.equal(ownerList.body.items.some((item) => item.sessionId === dmSid), false, "房主分支行为不变（早已过滤）");
});
