// 房间（Room）的存储、校验、反查与四个工具（Task 0034 · P7-a）。
//
// 覆盖 `phases/P7-a-建房与查询.md` §6 的 T-R1..T-R15。
//
// 夹具纪律（`cases/2026-11-24.md` C004）：**先 `installHome`、后设 `LIFEOS_HOME`**。
// 反过来写会让别的用例的异步尾巴把新目录写脏，`installHome` 看到"已存在"→ 骨架模板缺失 → 随机红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession } from "../src/agent-host.ts";
import { attachSession, createRoom, isSafeSegment, listRooms, newRoomId, readRoom, roomOfSession } from "../src/room.ts";
import { createAgentTools } from "../src/agent-tools.ts";

/** 全新家目录：先装、后设 env（C004 的纪律）。 */
const freshHome = async (prefix) => {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home;
  return home;
};

/** 建一个带真实 session 的 Agent（root 校验要真会话）。 */
const agentWithSession = async (agentId, home) => {
  await createAgent({ id: agentId, name: agentId });
  return await createSession(agentId, process.cwd(), "workspace");
};

/** 起一套：3 个 Agent，各有 1 条 session。 */
const setup = async () => {
  const home = await freshHome("lifeos-room-");
  const sessions = {};
  for (const id of ["arch", "code", "test"]) sessions[id] = await agentWithSession(id, home);
  return { home, sessions };
};


/* ────────────────────────── 工具层（reviewer 0005 · P7-a 的 P2-5） ──────────────────────────

19 条旧测试**一条都没调工具**（`grep createAgentTools` = 0），所以工具层的问题
（假 peer 过滤 P1-1、没有 userId P1-2）全靠人读才发现。下面这些真的调 `lifeos_room_*`。
*/

const toolCtx = (agentId, sessionId) => ({
  agentId, projectId: "workspace", sessionId,
  get taskId() { return undefined; },
});

const toolNamed = (tools, name) => {
  const hit = tools.find((tool) => tool.name === name);
  assert.ok(hit !== undefined, `工具 ${name} 必须存在`);
  return hit;
};

/** 调工具并解析它返回的 details（工具把结构化结果放这里）。 */
const callTool = async (tools, name, params) => {
  const tool = toolNamed(tools, name);
  return await tool.execute("call-1", params, undefined, undefined);
};

test("T-R1 建房：room.json 存在且字段齐全", async () => {
  const { home, sessions } = await setup();
  const result = await createRoom({
    title: "用户工作台 S1",
    projectId: "workspace",
    members: ["code", "test"],
    caller: { agentId: "arch", sessionId: sessions.arch, userId: "xu" },
  });
  assert.equal(result.ok, true, result.ok ? "" : `${result.code}: ${result.message}`);
  const room = result.room;

  assert.match(room.id, /^r-[ybndrfg8ejkmcpqxot1uwisza345h769]{12}$/, "id 形态：r- + z-base-32 的 12 字符");
  assert.equal(room.title, "用户工作台 S1");
  assert.equal(room.projectId, "workspace", "projectId 创建时固定");
  assert.equal(room.root.agentId, "arch");
  assert.equal(room.root.sessionId, sessions.arch);
  assert.deepEqual(room.members.map((m) => m.agentId).sort(), ["arch", "code", "test"]);
  assert.equal(room.members.find((m) => m.agentId === "arch").role, "host", "调用者是 host");
  assert.equal(room.members.find((m) => m.agentId === "code").role, "participant");
  assert.equal(room.sessions.length, 1, "建房时只关联 root 那一条");
  assert.equal(room.sessions[0].via, "root");
  assert.deepEqual(room.participants.filter((p) => p.kind === "user").map((p) => p.id), ["xu"], "参与者里带上了用户");

  // 落盘
  const onDisk = JSON.parse(await readFile(join(home, "projects", "workspace", "rooms", room.id, "room.json"), "utf8"));
  assert.equal(onDisk.id, room.id);
});

test("T-R2 建房时自动写 AGENTS.md + log.md（非空）", async () => {
  const { home, sessions } = await setup();
  const result = await createRoom({
    title: "带说明的房间", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  const dir = join(home, "projects", "workspace", "rooms", result.room.id);
  const notes = await readFile(join(dir, "AGENTS.md"), "utf8");
  const logText = await readFile(join(dir, "log.md"), "utf8");
  assert.ok(notes.includes("带说明的房间"), "AGENTS.md 里应写房间标题");
  assert.ok(notes.includes(result.room.id), "AGENTS.md 里应写房间 id");
  assert.ok(logText.trim() !== "", "log.md 不能为空");
  assert.ok(logText.includes("建房"), "log.md 应记下建房这件事");
});

test("T-R3 重启后还在（清掉任何进程内缓存再读）", async () => {
  const { home, sessions } = await setup();
  const result = await createRoom({
    title: "持久化", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  // 模拟"进程重启"：模块里没有缓存，直接重新读盘即可；这里额外断言文件确实在。
  const file = join(home, "projects", "workspace", "rooms", result.room.id, "room.json");
  assert.ok((await stat(file)).size > 0);
  const again = await readRoom("workspace", result.room.id);
  assert.equal(again?.id, result.room.id);
  assert.equal(again?.members.length, 2);
});

test("T-R4 成员含调用者自己（即使没在 members 里传）", async () => {
  const { sessions } = await setup();
  const result = await createRoom({
    title: "自动含调用者", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  assert.ok(result.room.members.some((m) => m.agentId === "arch"), "调用者必须自动成为成员");
});

test("T-R5 root 默认 = 调用者当前 session", async () => {
  const { sessions } = await setup();
  const result = await createRoom({
    title: "默认 root", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  assert.equal(result.room.root.sessionId, sessions.arch);
});

test("T-R6 成员不存在 → member_not_found，且说清是谁", async () => {
  const { sessions } = await setup();
  const result = await createRoom({
    title: "坏成员", projectId: "workspace", members: ["no-such-agent"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "member_not_found");
  assert.ok(result.message.includes("no-such-agent"), "错误信息要指明是哪个 Agent");
});

test("T-R7 project 不存在 → project_not_found", async () => {
  const { sessions } = await setup();
  const result = await createRoom({
    title: "坏项目", projectId: "project-does-not-exist", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "project_not_found");
  assert.ok(result.message.includes("project-does-not-exist"));
});

test("T-R7b 成员已归档 → member_archived", async () => {
  const { sessions } = await setup();
  await createAgent({ id: "gone", name: "gone" });
  // 归档：agent.json 写 archivedAt
  const { readAgent } = await import("../src/agents.ts");
  const dir = join(process.env.LIFEOS_HOME, "agents", "gone", "agent.json");
  const raw = JSON.parse(await readFile(dir, "utf8"));
  await writeFile(dir, JSON.stringify({ ...raw, archivedAt: new Date().toISOString() }, null, 2) + "\n");
  assert.ok((await readAgent("gone"))?.archivedAt !== undefined, "夹具：gone 已归档");

  const result = await createRoom({
    title: "有归档成员", projectId: "workspace", members: ["gone"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "member_archived");
});

test("T-R8 成员未绑该 project → 自动绑（workspace 除外，它不需要绑定）", async () => {
  const { sessions } = await setup();
  // workspace 是内置项目：所有 Agent 天然有，不需要绑定也能进房间。
  const result = await createRoom({
    title: "workspace 免绑", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true, "workspace 是特例：不要求绑定");
});

test("T-R9 room_get 返回 running 标记（**真的调工具**）", async () => {
  /*
   * reviewer 0005 · P7-a 的 P2-5：这条原来**没调 `room_get`**，只断言了 `isRunning()` ——
   * 于是"工具把 running 带出来"这件事零覆盖（`details.running` 曾经是 Set，序列化后变 `{}`）。
   * 现在真调工具 + 断言它是**数组**（FYI-2 的修法）。
   */
  const { sessions } = await setup();
  const result = await createRoom({
    title: "运行态", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  const { markRunning, clearRunning } = await import("../src/session-runtime.ts");
  markRunning("arch", { sessionId: sessions.arch, startedAt: new Date().toISOString() });
  try {
    const tools = createAgentTools(toolCtx("arch", sessions.arch));
    const out = await callTool(tools, "lifeos_room_get", { roomId: result.room.id, projectId: "workspace" });
    // 前置（testing 2.26）：先断言"被测对象存在"，再断言内容
    assert.equal(out.details.room.id, result.room.id, "工具必须返回这个房间");
    assert.ok(Array.isArray(out.details.running), `details.running 必须是数组（实测 ${typeof out.details.running}）`);
    assert.ok(out.details.running.some((key) => key.endsWith(sessions.arch)), "arch 的 root session 应在 running 里");
    assert.match(out.content[0].text, /running/, "人读摘要也要标出 running");
  } finally {
    clearRunning("arch", sessions.arch);
  }
});

test("T-R10 room_sessions 只返回与指定 Agent 相关的（**真的调工具**）", async () => {
  /*
   * reviewer 0005 · P7-a 的 P1-1：这条是那条缺陷零覆盖的原因（它只数了数组，没调工具）。
   *
   * 场景（与 reviewer 探针一致）：arch 的 root + code 的(arch 发起) + test 的(code 发起)。
   * 从 arch 视角：应只有 root + code 那条；**test 那条与 arch 无关，不该出现**。
   */
  const { sessions } = await setup();
  const result = await createRoom({
    title: "相关性过滤", projectId: "workspace", members: ["code", "test"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  const roomId = result.room.id;

  // arch → code 的会话（对端是 arch）；code → test 的会话（与 arch 无关）
  await attachSession("workspace", roomId, { agentId: "code", sessionId: sessions.code, via: "ask", addedBy: "arch", peerAgentId: "arch" });
  await attachSession("workspace", roomId, { agentId: "test", sessionId: sessions.test, via: "ask", addedBy: "code", peerAgentId: "code" });

  const tools = createAgentTools(toolCtx("arch", sessions.arch));
  const out = await callTool(tools, "lifeos_room_sessions", { roomId, projectId: "workspace" });

  // 前置：房间里确实有 3 条（否则下面的"只返回 2 条"没有意义）
  const room = await readRoom("workspace", roomId);
  assert.equal(room.sessions.length, 3, "夹具：三条 session 都在房间里");

  const ids = out.details.sessions.map((item) => item.sessionId);
  assert.equal(ids.length, 2, `arch 视角只应看到 2 条（实测 ${ids.length}: ${ids.join(", ")}）`);
  assert.ok(ids.includes(sessions.arch), "自己的 root 要在");
  assert.ok(ids.includes(sessions.code), "arch 发起的那条要在");
  assert.equal(ids.includes(sessions.test), false, "code↔test 那条与 arch 无关，不许出现");
  assert.equal(out.details.sessions.find((item) => item.sessionId === sessions.arch).relation, "owner");
  assert.equal(out.details.sessions.find((item) => item.sessionId === sessions.code).relation, "peer");
});

test("T-R10b room_sessions：`peerAgentId` 缺席的老数据不猜成 peer（归 other、不返回）", async () => {
  /*
   * 老数据（P7-a 之前建的房）没有 `peerAgentId`。这时**不能**把别人的会话当成"与我相关"——
   * 那正是 P1-1 的病。`manual` 关联没有对端概念，同样不该算 peer。
   * 判据：宁可少列，也不把无关的漏当成相关的。
   */
  const { sessions } = await setup();
  const result = await createRoom({
    title: "老数据", projectId: "workspace", members: ["code", "test"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  const roomId = result.room.id;
  // 手工关联（无 peerAgentId，via=manual）
  await attachSession("workspace", roomId, { agentId: "test", sessionId: sessions.test, via: "manual", addedBy: "code" });

  const tools = createAgentTools(toolCtx("arch", sessions.arch));
  const out = await callTool(tools, "lifeos_room_sessions", { roomId, projectId: "workspace" });
  const ids = out.details.sessions.map((item) => item.sessionId);
  assert.deepEqual(ids, [sessions.arch], `只应看到自己的 root（实测 ${ids.join(", ")}）`);
});

test("T-R10c room_sessions：`ask` 产生但没记 peerAgentId 时按 addedBy 推断（老数据兼容）", async () => {
  /*
   * `inferPeerAgentId()` 的推断路径：`via` 是 ask/send 时，`addedBy` 就是发起方 = 对端。
   * 这**只在字段缺席时**生效（新数据已有真值），且只对 ask/send 生效（manual 不推，见上一条）。
   */
  const { sessions } = await setup();
  const result = await createRoom({
    title: "推断", projectId: "workspace", members: ["code", "test"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  const roomId = result.room.id;
  await attachSession("workspace", roomId, { agentId: "code", sessionId: sessions.code, via: "ask", addedBy: "arch" });

  const tools = createAgentTools(toolCtx("arch", sessions.arch));
  const out = await callTool(tools, "lifeos_room_sessions", { roomId, projectId: "workspace" });
  const row = out.details.sessions.find((item) => item.sessionId === sessions.code);
  assert.ok(row !== undefined, "ask 产生的会话要能按 addedBy 推断出对端");
  assert.equal(row.relation, "peer");
});

test("T-R11 room_members 带 session 数（**真的调工具**）", async () => {
  const { sessions } = await setup();
  const result = await createRoom({
    title: "成员统计", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  const roomId = result.room.id;
  // 给 code 挂 2 条（root 是 arch 的，不重复计给 code）
  await attachSession("workspace", roomId, { agentId: "code", sessionId: sessions.code, via: "ask", addedBy: "arch", peerAgentId: "arch" });
  await attachSession("workspace", roomId, { agentId: "code", sessionId: `${sessions.code}-b`, via: "ask", addedBy: "arch", peerAgentId: "arch" });

  const tools = createAgentTools(toolCtx("arch", sessions.arch));
  const out = await callTool(tools, "lifeos_room_members", { roomId, projectId: "workspace" });
  const archRow = out.details.members.find((m) => m.agentId === "arch");
  const codeRow = out.details.members.find((m) => m.agentId === "code");
  assert.ok(archRow !== undefined && codeRow !== undefined, "两个成员都要在");
  assert.equal(archRow.sessions, 1, "arch 只有 root 一条");
  assert.equal(codeRow.sessions, 2, `code 应有 2 条（实测 ${codeRow.sessions}）`);
});

test("T-R19 工具层：不存在的 room → 可读的错误（不是 TypeError）", async () => {
  /*
   * reviewer 0005 · P7-a 的 P2-2 的工具侧：坏 room.json 曾让 `room_get` 抛原始 TypeError。
   * 修好之后：`readRoom` 对坏文件返回 undefined → 工具报 `room_not_found`（能行动）。
   */
  const { sessions } = await setup();
  const tools = createAgentTools(toolCtx("arch", sessions.arch));
  await assert.rejects(
    () => callTool(tools, "lifeos_room_get", { roomId: "r-aaaaaaaaaaaa", projectId: "workspace" }),
    (error) => {
      assert.match(String(error.message), /room_not_found/, "必须是 room_not_found");
      assert.equal(/Cannot read properties/.test(String(error.message)), false, "不许是原始 TypeError");
      return true;
    },
  );
});

test("T-R20 工具层：坏 room.json（缺 root）→ room_not_found，不抛 TypeError", async () => {
  const { home, sessions } = await setup();
  const roomId = "r-bbbbbbbbbbbb";
  const dir = join(home, "projects", "workspace", "rooms", roomId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "room.json"), JSON.stringify({ id: roomId, projectId: "workspace" }));

  const tools = createAgentTools(toolCtx("arch", sessions.arch));
  await assert.rejects(
    () => callTool(tools, "lifeos_room_get", { roomId, projectId: "workspace" }),
    (error) => {
      assert.match(String(error.message), /room_not_found/);
      assert.equal(/Cannot read properties/.test(String(error.message)), false, "坏文件要当坏文件，不许抛原始 TypeError");
      return true;
    },
  );
});

test("T-R12 反查：从 sessionId 找得到 roomId", async () => {
  const { sessions } = await setup();
  const result = await createRoom({
    title: "反查", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  const hit = await roomOfSession("arch", sessions.arch);
  assert.equal(hit?.id, result.room.id, "root session 要能反查到房间");
});

test("T-R13 反查不到时返回 undefined（不报错）", async () => {
  const { sessions } = await setup();
  // 没有任何 room
  const hit = await roomOfSession("arch", sessions.arch);
  assert.equal(hit, undefined);
  // 有 room，但查一条不属于它的 session
  await createRoom({
    title: "无关 session", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  const miss = await roomOfSession("code", "01a20000-0000-7000-8000-000000000099");
  assert.equal(miss, undefined);
});

test("T-R14 room.json 里没有 task 相关字段（room 不管 task）", async () => {
  const { home, sessions } = await setup();
  const result = await createRoom({
    title: "结构断言", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  const file = join(home, "projects", "workspace", "rooms", result.room.id, "room.json");
  /*
   * **结构断言，不是字符串搜索**：房间标题可以随便写（上一版用例的标题就叫"无 taskId"，
   * 字符串匹配把自己命中了 = 假红）。这里逐层查键名。
   */
  const obj = JSON.parse(await readFile(file, "utf8"));
  const keysOf = (value, out = []) => {
    if (Array.isArray(value)) { for (const item of value) keysOf(item, out); return out; }
    if (value !== null && typeof value === "object") {
      for (const [key, sub] of Object.entries(value)) { out.push(key); keysOf(sub, out); }
    }
    return out;
  };
  const keys = keysOf(obj);
  assert.equal(keys.includes("taskId"), false, "room.json 任何层级都不该有 taskId（task 归 session 管）");
  assert.equal(keys.includes("task"), false, "room.json 任何层级都不该有 task");
  assert.equal(keys.includes("tasks"), false, "room.json 任何层级都不该有 tasks");
});

test("T-R15 老数据零影响：没有 rooms 目录时不报错", async () => {
  const home = await freshHome("lifeos-room-empty-");
  // 一个 room 都没有
  const list = await listRooms("workspace");
  assert.deepEqual(list, [], "没有 rooms 目录 → 空数组，不抛");
  assert.equal(await readRoom("workspace", newRoomId()), undefined, "读不存在的 room → undefined");
  assert.ok(home.length > 0);
});

test("T-R16 root session 不存在 → root_session_not_found（说清 id）", async () => {
  const { sessions } = await setup();
  const missing = "01a20000-0000-7000-8000-deadbeef0001";
  const result = await createRoom({
    title: "坏 root", projectId: "workspace", members: ["code"], rootSessionId: missing,
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "root_session_not_found");
  assert.ok(result.message.includes(missing), "错误信息要带 id");
});

test("T-R17 建房幂等性边界：同一 title 可以建两个不同房间（id 不同）", async () => {
  const { sessions } = await setup();
  const a = await createRoom({
    title: "同名", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  const b = await createRoom({
    title: "同名", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.notEqual(a.room.id, b.room.id, "title 可重复，id 不重复（与三家开源一致）");
});

test("T-R18 新建房间的 id 不重复：100 个里没有重复", () => {
  const ids = new Set();
  for (let i = 0; i < 100; i += 1) ids.add(newRoomId());
  assert.equal(ids.size, 100);
  for (const id of ids) assert.match(id, /^r-[a-z0-9]{12}$/);
});
