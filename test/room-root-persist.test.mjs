// 建房后 root session 必须落盘 + root 恒新建（Task 0002 · P1，2026-12-06 架构师拍板重写）。
//
// 本文件第一版测的是 assistant 公告——已随拍板作废（assistant 消息有 Pi 形状不变量，
// 合成形状是 wire 风险）。现行方案（实测选定）：
// - **user 公告**：首条 user 满足 Pi 的 wire 与落盘判据（`_hasConversation()` 只认
//   `type==="message" && role∈{user,assistant}`，session-manager.js:801-803；
//   appendSessionInfo 实测无法让空 session 落盘——拍板退路即最终方案）；
// - **root 恒新建**：CreateRoomInput 不再接受 rootSessionId / caller.sessionId，
//   房间的 root 是房间自己的对话空间，永不复用调用者的当前会话（P1-A/B）。
//
// 活性：删掉 appendRootAnnouncement 的 appendMessage（保留 appendSessionInfo），RP-1 必红——
// 那正是"appendSessionInfo 无法落盘"的实测形态。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, readSessionEntries, findSessionFile } from "../src/agent-host.ts";
import { createRoom } from "../src/room.ts";
import { readRoomMessages } from "../src/room-messages.ts";

const setup = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-room-persist-"));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home; // 先设 env 再建 Agent（rooms-api 同款；否则写到默认家目录）
  await createAgent({ id: "host", name: "Host" });
  await createAgent({ id: "coder", name: "Coder" });
  return { home };
};

/** root session 里的首条 message（user 公告）。 */
async function announcementOf(agentId, sessionId) {
  const read = await readSessionEntries(agentId, sessionId);
  if (read === undefined) return undefined;
  for (const entry of read.entries) {
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message?.role !== "user") continue;
    const text = (message.content ?? []).filter((block) => block?.type === "text").map((block) => block.text ?? "").join(" ");
    if (text !== "") return text;
  }
  return undefined;
}

test("RP-1 建房后 root 落盘：首条 message 是 user 公告（含 host 与成员名）+ 标题=房间标题", async () => {
  await setup();
  const result = await createRoom({
    title: "演示房", projectId: "workspace", members: ["coder"],
    caller: { agentId: "host" },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) return;

  // 缺陷 1 的直接判据：文件已存在（纯磁盘读，等价于"重启后的新进程"还能找到这条会话）
  const found = await findSessionFile(result.room.root.agentId, result.room.root.sessionId);
  assert.ok(found !== undefined, "root session 文件应已存在（user 公告触发 Pi 落盘）");

  const announcement = await announcementOf(result.room.root.agentId, result.room.root.sessionId);
  assert.ok(announcement !== undefined, "root session 应有一条 user 公告");
  assert.ok(announcement.includes("房间由 Host 创建"), `公告含 host 显示名：${announcement}`);
  assert.ok(announcement.includes("Coder"), `公告含成员显示名：${announcement}`);

  // 展示名 = 房间标题（列表行不再是裸 sessionId）
  const entriesRead = await readSessionEntries(result.room.root.agentId, result.room.root.sessionId);
  assert.ok(entriesRead !== undefined);
  const hasTitleEntry = entriesRead.entries.some((e) => e.type === "session_info" && e.name === "演示房");
  assert.ok(hasTitleEntry, "应有一条 session_info 标题条目（= 房间标题）");
});

test("RP-2 公告只写 root session，不写房间时间线（同一事实不落两处）", async () => {
  await setup();
  const result = await createRoom({
    title: "演示房", projectId: "workspace", members: ["coder"],
    caller: { agentId: "host" },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const messages = await readRoomMessages({ projectId: "workspace", roomId: result.room.id });
  assert.equal(messages.length, 0, "建房不产生房间时间线行（公告在会话流里渲染）");
});

test("RP-3 建房失败（成员不存在）→ 不新建 root、无脏副作用", async () => {
  const { home } = await setup();
  const sessionsDir = join(home, "agents", "host", "projects", "workspace", "sessions");
  const before = (await readdir(sessionsDir).catch(() => [])).length;
  const bad = await createRoom({
    title: "演示房", projectId: "workspace", members: ["ghost"],
    caller: { agentId: "host" },
  });
  assert.equal(bad.ok, false);
  const after = (await readdir(sessionsDir).catch(() => [])).length;
  assert.equal(after, before, "建房失败不新建 root session（root 新建在校验与绑定之后）");
});

test("RP-4 root 恒新建：caller 的当前会话不被占用、不被触碰（P1-A/B 的回归锁）", async () => {
  await setup();
  // 调用者当前会话（旧语义会把它当 root；新语义必须新建独立的）。
  // 先给它一条消息落盘（Pi 延迟写：无 message 不建文件），才能断言"零写入"。
  const callerSession = await createSession("host", process.cwd(), "workspace");
  const callerState = await (await import("../src/agent-host.ts")).getSession("host", callerSession, process.cwd());
  assert.ok(callerState !== undefined);
  callerState.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "caller 正在干自己的活" }], timestamp: Date.now() });
  const callerBefore = await readSessionEntries("host", callerSession);
  assert.ok(callerBefore !== undefined, "夹具：caller 会话已落盘");

  const result = await createRoom({
    title: "工具建房", projectId: "workspace", members: ["coder"],
    caller: { agentId: "host" },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.notEqual(result.room.root.sessionId, callerSession, "root 必须是新建的独立 session");
  assert.equal(result.room.root.agentId, "host", "root 归属 = 房间的 host");
  const callerAfter = await readSessionEntries("host", callerSession);
  assert.equal(callerAfter.entries.length, callerBefore.entries.length,
    "caller 会话零写入（公告绝不插进调用者的 toolCall/toolResult 对之间——P1-B 消失）");
  const announcement = await announcementOf("host", result.room.root.sessionId);
  assert.ok(announcement !== undefined && announcement.includes("房间由 Host 创建"), "公告写在新 root 里");
});
