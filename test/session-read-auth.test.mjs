// lifeos_session_read 的鉴权（R3-P1 · Task 0049 · 验收 4）：读前接 canSee。
//
// 场景：
//   S1 agent 轮次：读房主名下会话 → 允许（现状不变）；读访客名下会话 → 拒（§6.2.4）
//   S2 访客轮次：读自己的会话 → 允许（owner_principal 命中）；读房主会话 → 拒（不是你的会话）
//   S3 无 origin：拒（最严，§6.2.3）
//
// 鉴权在**工具 execute**（不是 readPeerSession）：session-read.test.mjs 测读实现，不经这里。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, getSession } from "../src/agent-host.ts";
import { createAgentTools } from "../src/agent-tools.ts";
import { TURN_ORIGIN_ENTRY } from "../src/turn-origin.ts";
import { openGuestDb, closeGuestDb } from "../src/guest/db.ts";

let home;
let readerSid;
let hostOwnedSid;
let guestOwnedSid;

async function fixture() {
  closeGuestDb();
  home = await mkdtemp(join(tmpdir(), "lifeos-read-auth-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "host", name: "Host" });
  await createAgent({ id: "peer", name: "Peer" });
  readerSid = await createSession("host", process.cwd(), "workspace");
  hostOwnedSid = await createSession("peer", process.cwd(), "workspace");
  guestOwnedSid = await createSession("peer", process.cwd(), "workspace");
  // 两条目标会话都要有内容（Pi 只在有对话时落盘；读工具靠 findSessionFile 定位）
  for (const [agentId, sessionId] of [["peer", hostOwnedSid], ["peer", guestOwnedSid]]) {
    const state = await getSession(agentId, sessionId);
    state.session.sessionManager.appendMessage({
      role: "user", content: [{ type: "text", text: "内容" }], timestamp: Date.now(),
    });
  }
  const at = new Date().toISOString();
  openGuestDb().prepare(
    "INSERT INTO guest_sessions(session_id, user_id, invite_id, agent_id, project_id, created_at, last_active_at, owner_principal) VALUES(?,?,?,?,?,?,?,?)",
  ).run(guestOwnedSid, "guest-u1", "inv-1", "peer", "workspace", at, at, "user:guest-u1");
  void mkdir;
}

async function cleanup() {
  closeGuestDb();
  await rm(home, { recursive: true, force: true });
}

/** 给读方会话追加一条 origin（最后一条为准，与真实 runTurn 同一手法：prompt 前落盘）。 */
async function setOrigin(origin) {
  const state = await getSession("host", readerSid);
  state.session.sessionManager.appendCustomEntry(TURN_ORIGIN_ENTRY, { ...origin, at: new Date().toISOString() });
}

function readTool() {
  const tool = createAgentTools({
    agentId: "host", projectId: "workspace", sessionId: readerSid, taskId: undefined,
    onEnterTask: async () => {},
  }).find((candidate) => candidate.name === "lifeos_session_read");
  if (tool === undefined) throw new Error("工具不存在：lifeos_session_read");
  return tool;
}

const read = async (sessionId) => await readTool().execute("test-call", { agent: "peer", sessionId, tail: 1 });

test("S1 agent 轮次：读房主名下会话允许；读访客名下会话拒", async () => {
  await fixture();
  try {
    await setOrigin({ kind: "agent", agentId: "arch" });
    const own = await read(hostOwnedSid);
    assert.ok(!("block" in own), "读房主会话是既有能力（回执流程靠它）");
    await assert.rejects(async () => await read(guestOwnedSid), /forbidden|不是你的会话|归 user:/,
      "agent 轮次读访客名下会话必须拒（§6.2.4）");
  } finally { await cleanup(); }
});

test("S2 访客轮次：读自己的会话允许；读房主会话拒", async () => {
  await fixture();
  try {
    await setOrigin({ kind: "guest", userId: "guest-u1", inviteId: "inv-1" });
    const own = await read(guestOwnedSid);
    assert.ok(!("block" in own), "访客读自己的会话（owner_principal 命中）应允许");
    await assert.rejects(async () => await read(hostOwnedSid), /forbidden|不是你的会话/,
      "访客读房主会话必须拒");
  } finally { await cleanup(); }
});

test("S3 无 origin：拒（最严，不回落房主）", async () => {
  await fixture();
  try {
    await assert.rejects(async () => await read(hostOwnedSid), /forbidden|最严/,
      "没有 turn origin 的会话不许读别人的会话");
  } finally { await cleanup(); }
});
