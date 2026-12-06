// P7-b：`ask`/`send` 自动带 roomId + 成员增删 + 关联已有 session（Task 0034 · P7-b）。
//
// 覆盖 `phases/P7-b-自动带roomId与成员增删.md` §6 的 T-F2..T-F6b。
//
// 与两份既有 room 测试的分工：
//   - `room.test.mjs`：存储 / 校验 / 反查的语义；
//   - `room-guards.test.mjs`：路径边界（P0）与工具层（P1）；
//   - **这份**：房间"自己长"的那一层 —— ask/send 自动关联、成员增删、手动关联、缓存失效。
//
// 夹具纪律（`cases/2026-11-24.md` C004）：**先 `installHome`、后设 `LIFEOS_HOME`**。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession } from "../src/agent-host.ts";
import {
  addMember, attachSession, clearRoomOfSessionCache, createRoom, readRoom, removeMember,
  roomOfSession, roomsOfSession,
} from "../src/room.ts";
import { createAgentTools } from "../src/agent-tools.ts";

/** 全新家目录：先装、后设 env（C004 的纪律）。 */
const freshHome = async (prefix) => {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home;
  clearRoomOfSessionCache();   // 家变了，反查缓存必须清（否则跨用例串味）
  return home;
};

/** 起一套：3 个 Agent，各有 1 条 session。 */
const setup = async (prefix = "lifeos-p7b-") => {
  const home = await freshHome(prefix);
  const sessions = {};
  for (const id of ["arch", "code", "test"]) {
    await createAgent({ id, name: id });
    sessions[id] = await createSession(id, process.cwd(), "workspace");
  }
  return { home, sessions };
};

const toolCtx = (agentId, sessionId) => ({
  agentId, projectId: "workspace", sessionId,
  get taskId() { return undefined; },
});

const toolNamed = (tools, name) => {
  const hit = tools.find((tool) => tool.name === name);
  assert.ok(hit !== undefined, `工具 ${name} 必须存在`);
  return hit;
};

/** 调工具并返回结果（工具把结构化结果放 details）。 */
const callTool = async (tools, name, params) => await toolNamed(tools, name).execute("call-1", params, undefined, undefined);

/** 建房，arch 是 host。 */
const makeRoom = async (sessions, members = ["code", "test"]) => {
  const result = await createRoom({
    title: "测试房间",
    projectId: "workspace",
    members,
    caller: { agentId: "arch" },
  });
  assert.equal(result.ok, true, result.ok ? "" : `${result.code}: ${result.message}`);
  return result.room;
};

/** 读某个 project 下所有 room.json 的内容 + mtime（用来断言"一个都没被改"）。 */
const roomSnapshot = async (home, projectId = "workspace") => {
  const root = join(home, "projects", projectId, "rooms");
  const ids = await readdir(root, { withFileTypes: true }).catch(() => []);
  const out = {};
  for (const entry of ids) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name, "room.json");
    const [text, info] = await Promise.all([
      readFile(path, "utf8").catch(() => undefined),
      stat(path).catch(() => undefined),
    ]);
    out[entry.name] = { text, mtime: info?.mtimeMs };
  }
  return out;
};

/* ══════════════════ 反查：多命中 + 缓存（§2.1 / §2.2） ══════════════════ */

test("T-F6 反查缓存：命中后不再扫盘（删了 room.json 仍能返回）", async () => {
  const { sessions } = await setup();
  const room = await makeRoom(sessions);

  const first = await roomOfSession("arch", room.root.sessionId);
  assert.equal(first?.id, room.id, "第一次反查要命中 root 所在房间（root 恒新建，见 2026-12-06 拍板）");

  /*
   * 第二次必须走缓存 —— 判据不是"快不快"（那会 flaky），而是**删了盘上文件也照样命中**。
   * 这是缓存**生效**的直接证据，不看耗时。
   */
  const roomFile = join(process.env.LIFEOS_HOME, "projects", "workspace", "rooms", room.id, "room.json");
  const { rm } = await import("node:fs/promises");
  await rm(roomFile);
  const cached = await roomOfSession("arch", room.root.sessionId);
  assert.equal(cached?.id, room.id, "缓存命中：即使 room.json 已被删，仍返回同一个房间（说明这次没读盘）");
});

/*
 * T-F6d 与 T-F6 是两个方向，**都必须有**：
 *  - T-F6 锁"缓存真的生效"（不生效等于没加，性能目标落空）；
 *  - T-F6d 锁"该失效时失效"（不失效 → **自动关联只发生一次**，这是本阶段最核心的行为）。
 *
 * 为什么 T-F6 单独不够：第一版只写了 T-F6，把 `forgetRoomOfSession()` 整行注释掉，**16 条全绿**。
 * 那是 `testing.md` 2.4 / 2.15 的同一个坑：断言只证明了"缓存存在"，没证明"它会清"。
 * 这正是 P1b.1 复审 r2 那句"门只测了打开、没测关掉"的同族：**一个机制的两个方向要各测一次**。
 */
test("T-F6d 缓存失效：关联一条新 session 之后，反查立刻能看到它（不是缓存里的旧值）", async () => {
  const { sessions } = await setup();
  const room = await makeRoom(sessions);
  /*
   * 关键前置：先反查一次，把"这条 session 不在任何房间"的**空结果**装进缓存。
   * 少了这一步就测不到失效 —— 如果不先装空结果，反查本来就会现扫。
   */
  const before = await roomOfSession("code", sessions.code);
  assert.equal(before, undefined, "前置：code 的会话此时还不在任何房间里（空结果已进缓存）");

  const attached = await attachSession(room.projectId, room.id, {
    agentId: "code", sessionId: sessions.code, via: "ask", addedBy: "arch", peerAgentId: "arch",
  });
  assert.equal(attached.ok, true);
  assert.equal(attached.added, true);

  const after = await roomOfSession("code", sessions.code);
  assert.equal(after?.id, room.id, "关联之后必须能反查到 —— 否则自动关联只会发生一次（缓存拿旧值）");
});

test("T-F6e 缓存失效：建房新建的 root 也要立即可反查（createRoom 后缓存不能是旧值）", async () => {
  /*
   * 失效点：`createRoom` 也要失效 root 那条的缓存。
   * 现场（root 恒新建后）：arch 的会话先被反查过（空，进缓存）→ 建房新建 root →
   * 新 root 必须立即可反查（否则 createRoom 没有维护缓存，反查拿到旧值）。
   */
  const { sessions } = await setup();
  const before = await roomOfSession("arch", sessions.arch);
  assert.equal(before, undefined, "前置：arch 的旧会话不属于任何房间（空结果已进缓存）");

  const room = await makeRoom(sessions);
  const after = await roomOfSession("arch", room.root.sessionId);
  assert.equal(after?.id, room.id, "建房后新 root 必须立刻能反查到");
});

test("T-F6b 缓存未命中：不在任何房间 → undefined，且不写任何文件", async () => {
  const { home, sessions } = await setup();
  await makeRoom(sessions);
  const before = await roomSnapshot(home);

  const missing = await roomOfSession("arch", "01a20000-0000-7000-8000-deadbeef9999");
  assert.equal(missing, undefined, "不在任何房间要返回 undefined（不报错：T-R13 的老约定）");

  const after = await roomSnapshot(home);
  assert.deepEqual(Object.keys(after), Object.keys(before), "反查不许多建房间目录");
  for (const id of Object.keys(before)) {
    assert.equal(after[id].text, before[id].text, `房间 ${id} 的 room.json 不该被反查改动`);
    assert.equal(after[id].mtime, before[id].mtime, `房间 ${id} 的 mtime 不该变（连空写都不行）`);
  }
});

test("T-F6c 一个 session 属于多个房间：反查按加入时间新→旧返回，取第一条", async () => {
  /*
   * 用户裁决允许"一个 session 被多个 room 关联"（`08-房间模型.md` §5.5-P3）。
   * 所以命中多条是**正常状态**，不是异常。取哪一条由调用方定：
   * `ask`/`send` 取最近加入的那条（§2.1 的保守选择）。
   */
  const { sessions } = await setup();
  const roomA = await makeRoom(sessions, ["code"]);
  const roomBResult = await createRoom({
    title: "第二个房间", projectId: "workspace", members: ["test"],
    caller: { agentId: "arch" },
  });
  assert.equal(roomBResult.ok, true);
  const roomB = roomBResult.room;
  assert.notEqual(roomA.id, roomB.id);

  // root 解耦后：同一条 session 进多个房间改为显式 attach（把 arch 的旧会话挂进两个房间）
  clearRoomOfSessionCache();
  await attachSession("workspace", roomA.id, { agentId: "arch", sessionId: sessions.arch, via: "manual", addedBy: "arch" });
  await attachSession("workspace", roomB.id, { agentId: "arch", sessionId: sessions.arch, via: "manual", addedBy: "arch" });
  const all = await roomsOfSession("arch", sessions.arch);
  assert.equal(all.length, 2, `两个房间都关联了这条 session（实测 ${all.length}）`);
  assert.deepEqual(new Set(all.map((r) => r.id)), new Set([roomA.id, roomB.id]));

  const newest = await roomOfSession("arch", sessions.arch);
  assert.equal(newest?.id, roomB.id, "取最近加入的那条（roomB 后建）");
});

/* ══════════════════ ask/send 自动关联（T-F2 族） ══════════════════ */

/**
 * 用**真工具**跑一次 `lifeos_ask`，但不调模型。
 *
 * 手法（`testing.md` 2.25 的"打桩三杆"）：把对端**已经存在的**会话当成 lane 的目标，
 * 然后用 `sessionId` 显式指它 —— 这样 `peerConversation()` 判定为"复用"（`created: false`），
 * 而 `runTurn` 真的会去跑模型。
 *
 * 所以这里分两步：**能覆盖的段落**（反查 / 关联判据）走纯函数与 `attachSession`；
 * **端到端那一段**（真的 ask 一次）留给真机验证，不在这个文件里造假（`testing.md` 2.25：
 * 不依赖真模型，但也**不伪造**"跑过模型"）。
 *
 * 这个函数只负责"问一下工具层暴露了什么"，不执行真回合。
 */
test("T-F2b 复用会话（created: false）不进房间：判据在调用方，工具不白写", async () => {
  /*
   * 这条锁的是**边界**而不是实现细节：`attachNewSessionToRoom` 的第一行就是 `if (!input.created) return`。
   * 用 attachSession 的幂等性反证：先关联一次，再"复用"不该产生第二条。
   */
  const { home, sessions } = await setup();
  const room = await makeRoom(sessions);
  const peerSession = sessions.code;   // 假装这是 arch↔code 的那条会话

  const first = await attachSession(room.projectId, room.id, {
    agentId: "arch", sessionId: peerSession, via: "ask", addedBy: "arch", peerAgentId: "code",
  });
  assert.equal(first.ok, true);
  assert.equal(first.added, true, "第一次关联要报告 added=true（P7-b 新增的字段）");

  const before = await roomSnapshot(home);
  const again = await attachSession(room.projectId, room.id, {
    agentId: "arch", sessionId: peerSession, via: "ask", addedBy: "arch", peerAgentId: "code",
  });
  assert.equal(again.ok, true);
  assert.equal(again.added, false, "重复关联要报告 added=false（幂等但不重复写）");

  const after = await roomSnapshot(home);
  assert.equal(after[room.id].mtime, before[room.id].mtime, "幂等路径不许重写 room.json（连 mtime 都不变）");
});

test("T-F2c 不在任何房间时：attachSession 无从调用，房间一个都不被改", async () => {
  /*
   * `ask`/`send` 的第一道判据：`roomsOfSession()` 返回空 → 直接 return undefined，不写任何东西。
   * 这里断言的是那个判据的前置事实：**没有房间时反查确实返回空**（否则 T-F2c 无从成立）。
   */
  const { home, sessions } = await setup();
  const before = await roomSnapshot(home);
  const rooms = await roomsOfSession("arch", sessions.arch);
  assert.deepEqual(rooms, [], "没有任何房间时反查返回空数组");
  const after = await roomSnapshot(home);
  assert.deepEqual(after, before, "反查为空时什么文件都不该被创建");
});

test("T-F2e 命中多个房间时，关联进的是最近加入的那个", async () => {
  const { sessions } = await setup();
  const roomA = await makeRoom(sessions, ["code"]);
  const roomBResult = await createRoom({
    title: "后建的房间", projectId: "workspace", members: ["test"],
    caller: { agentId: "arch" },
  });
  assert.equal(roomBResult.ok, true);
  const roomB = roomBResult.room;

  // root 解耦后：同一条 session 进两个房间改为显式 attach
  await attachSession("workspace", roomA.id, { agentId: "arch", sessionId: sessions.arch, via: "manual", addedBy: "arch" });
  await attachSession("workspace", roomB.id, { agentId: "arch", sessionId: sessions.arch, via: "manual", addedBy: "arch" });
  clearRoomOfSessionCache();
  const rooms = await roomsOfSession("arch", sessions.arch);
  assert.equal(rooms.length, 2, "前置：两个房间都关联了这条 session");
  const chosen = rooms[0];
  assert.equal(chosen?.id, roomB.id, "第一条 = 最近加入的（roomB）");

  const result = await attachSession(chosen.projectId, chosen.id, {
    agentId: "arch", sessionId: sessions.code, via: "ask", addedBy: "arch", peerAgentId: "code",
  });
  assert.equal(result.ok, true);
  assert.equal(result.room.sessions.some((s) => s.sessionId === sessions.code), true, "新会话记进了 roomB");
  const roomAOnDisk = await readRoom(roomA.projectId, roomA.id);
  assert.equal(roomAOnDisk.sessions.some((s) => s.sessionId === sessions.code), false, "roomA 不该被写");
});

/* ══════════════════ 成员增删（T-F3 / T-F4 族） ══════════════════ */

test("T-F3 addMember：members +1，sessions 一条不变，被加的人绑上了 project", async () => {
  const { sessions } = await setup();
  await createAgent({ id: "extra", name: "extra" });
  const room = await makeRoom(sessions, ["code"]);
  const sessionsBefore = room.sessions.length;

  const result = await addMember({ projectId: "workspace", roomId: room.id, agentId: "extra" });
  assert.equal(result.ok, true, result.ok ? "" : `${result.code}: ${result.message}`);
  assert.equal(result.added, true);
  assert.equal(result.room.members.length, 3, "arch + code + extra");
  assert.equal(result.room.members.some((m) => m.agentId === "extra" && m.role === "participant"), true);
  assert.equal(result.room.sessions.length, sessionsBefore, "加成员不许动 sessions（用户裁决 §6.2）");

  // 落盘了才算数
  const onDisk = await readRoom("workspace", room.id);
  assert.equal(onDisk.members.some((m) => m.agentId === "extra"), true, "room.json 里要有它");
});

test("T-F3b addMember 幂等：重复加同一个成员不报错、不重复", async () => {
  const { sessions } = await setup();
  const room = await makeRoom(sessions, ["code"]);

  const first = await addMember({ projectId: "workspace", roomId: room.id, agentId: "code" });
  assert.equal(first.ok, true);
  assert.equal(first.added, false, "code 本来就是成员 → added=false");

  const second = await addMember({ projectId: "workspace", roomId: room.id, agentId: "code" });
  assert.equal(second.ok, true, "幂等：不报错（协议 §2.3）");
  assert.equal(second.room.members.length, 2, "成员数不变");
});

test("T-F3c addMember：找不到的 Agent / 已归档的 Agent 各有可行动的报错", async () => {
  const { sessions } = await setup();
  const room = await makeRoom(sessions, ["code"]);

  const missing = await addMember({ projectId: "workspace", roomId: room.id, agentId: "nobody" });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "member_not_found");

  const { archiveAgent } = await import("../src/agents.ts");
  await archiveAgent("code");
  const archived = await addMember({ projectId: "workspace", roomId: room.id, agentId: "code" });
  assert.equal(archived.ok, false);
  assert.equal(archived.code, "member_archived");
});

test("T-F4 removeMember：members -1，**sessions 一条不少**", async () => {
  /*
   * 用户原话：「删除了一个上层概念里面的东西，为什么要动底层 session 的东西？」
   * 这条是 P7-b 最容易被"顺手实现"错的一条 —— 写 `filter` 时一不小心把 sessions 也 filter 了。
   */
  const { sessions } = await setup();
  const room = await makeRoom(sessions, ["code", "test"]);
  // 先让 code 在房间里有一条会话
  const attached = await attachSession(room.projectId, room.id, {
    agentId: "code", sessionId: sessions.code, via: "ask", addedBy: "arch", peerAgentId: "arch",
  });
  assert.equal(attached.ok, true);
  const sessionsBefore = attached.room.sessions.map((s) => s.sessionId).sort();

  const result = await removeMember({ projectId: "workspace", roomId: room.id, agentId: "code" });
  assert.equal(result.ok, true, result.ok ? "" : `${result.code}: ${result.message}`);
  assert.equal(result.room.members.some((m) => m.agentId === "code"), false, "成员表里没有了");
  assert.deepEqual(
    result.room.sessions.map((s) => s.sessionId).sort(),
    sessionsBefore,
    "sessions 必须一条不少（M4：历史不改写）",
  );

  const onDisk = await readRoom("workspace", room.id);
  assert.deepEqual(onDisk.sessions.map((s) => s.sessionId).sort(), sessionsBefore, "落盘的 sessions 也不许少");
});

test("T-F4b removeMember 拒绝删 host：房间要有主 Agent", async () => {
  const { sessions } = await setup();
  const room = await makeRoom(sessions, ["code"]);
  const result = await removeMember({ projectId: "workspace", roomId: room.id, agentId: "arch" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "host_already_left");
  assert.match(result.message, /host/, "报错要说到是什么身份挡住了");
});

test("T-F4c removeMember：不在成员里的人在报错里说清", async () => {
  const { sessions } = await setup();
  await createAgent({ id: "outsider", name: "outsider" });
  const room = await makeRoom(sessions, ["code"]);
  const result = await removeMember({ projectId: "workspace", roomId: room.id, agentId: "outsider" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "member_not_found");
});

/* ══════════════════ 关联已有 session（T-F5 族） ══════════════════ */

test("T-F5 attach 已存在的 session：出现在 sessions[]，via=manual", async () => {
  const { sessions } = await setup();
  const room = await makeRoom(sessions);
  const tools = createAgentTools(toolCtx("arch", sessions.arch));

  const out = await callTool(tools, "lifeos_room_attach_session", {
    roomId: room.id, projectId: "workspace", sessionId: sessions.code, agentId: "code",
  });
  assert.equal(out.details.added, true);

  const onDisk = await readRoom("workspace", room.id);
  const hit = onDisk.sessions.find((s) => s.sessionId === sessions.code);
  assert.ok(hit !== undefined, "关联的 session 要出现在 sessions[]");
  assert.equal(hit.via, "manual", "手动关联的 via 是 manual");
  assert.equal(hit.agentId, "code");
});

test("T-F5b attach 不存在的 session：session_not_found，room.json 一个字都不改", async () => {
  /*
   * 把一条不存在的会话记进房间，会让以后每次读都拿到一个永远读不到的对象 ——
   * 「错要错在写入时，不要让它变成长期脏数据」。
   */
  const { home, sessions } = await setup();
  const room = await makeRoom(sessions);
  const tools = createAgentTools(toolCtx("arch", sessions.arch));
  const before = await roomSnapshot(home);

  await assert.rejects(
    async () => await callTool(tools, "lifeos_room_attach_session", {
      roomId: room.id, projectId: "workspace",
      sessionId: "01a20000-0000-7000-8000-deadbeef0001", agentId: "code",
    }),
    /session_not_found/,
  );

  const after = await roomSnapshot(home);
  assert.equal(after[room.id].text, before[room.id].text, "失败路径不许写 room.json");
  assert.equal(after[room.id].mtime, before[room.id].mtime, "连 mtime 都不该变");
});

test("T-F5c attach 幂等：同一 session 关联两次只有一条", async () => {
  const { sessions } = await setup();
  const room = await makeRoom(sessions);
  const tools = createAgentTools(toolCtx("arch", sessions.arch));

  const first = await callTool(tools, "lifeos_room_attach_session", {
    roomId: room.id, projectId: "workspace", sessionId: sessions.code, agentId: "code",
  });
  assert.equal(first.details.added, true);
  const second = await callTool(tools, "lifeos_room_attach_session", {
    roomId: room.id, projectId: "workspace", sessionId: sessions.code, agentId: "code",
  });
  assert.equal(second.details.added, false);

  const onDisk = await readRoom("workspace", room.id);
  assert.equal(onDisk.sessions.filter((s) => s.sessionId === sessions.code).length, 1, "只能有一条");
});

test("T-F8 补充：混并写多轮循环（addMember 因 Agent 不存在而失败时）attach 仍不丢", async () => {
  /*
   * ⚠️ **这条不是主断言**，只作为补充。写下来是因为它记了一个我踩过的坑：
   *
   * 第一版把它当成“reviewer 点名的并发门禁”，但里面 `addMember` 用的是不存在的 Agent id、
   * 又把错误 catch 掉了 → **那条写路径实际从没成为写者**，于是“两路并发”退化成了“一路”。
   * 把 `addMember` 的 `serializeRoom` 整段去掉，本条仍然绿。
   *
   * 主断言在 T-F8b（四个**合法**并发写）。这条留下是因为它验证的是另一个事实：
   * **另一条路径失败不能把 attach 拖下水**。
   */
  const { sessions } = await setup();
  const room = await makeRoom(sessions, ["code"]);

  let lost = 0;
  for (let round = 0; round < 10; round += 1) {
    const before = await readRoom("workspace", room.id);
    const sessionBefore = before.sessions.length;
    await Promise.all([
      addMember({ projectId: "workspace", roomId: room.id, agentId: `extra-${round}` }).catch(() => undefined),
      attachSession(room.projectId, room.id, {
        agentId: "code", sessionId: `s-${round}`, via: "ask", addedBy: "arch", peerAgentId: "arch",
      }),
    ]);
    const after = await readRoom("workspace", room.id);
    if (after.sessions.length !== sessionBefore + 1) lost += 1;
  }
  assert.equal(lost, 0, `10 轮里 attach 一条都不能丢（实测丢 ${lost} 次）`);
});

test("T-F8b 【reviewer 点名】成员增删与 attachSession 走同一条串行链：四路合法并发都不丢", async () => {
  /*
   * reviewer 0005 在 P1b.1 r3 的回执里**提前点名**了这个复审重点：
   * 「成员增删是否走 `attachSession` 同一条串行链（不能把 P7-a r2 修掉的并发丢更新绕回去）」。
   *
   * 为什么会绕回去：`addMember` / `removeMember` 也是 read-modify-write
   * （读 room.json → 改数组 → 整份写回）。不跟 attach 共用 `serializeRoom` 的话，
   * attach 拿着“还没加成员”的旧快照写回，就把刚加上的成员覆掉了（反之亦然）。
   *
   * **活性（两个方向分开验过，各自只红本条）**：
   *  - 去掉 `addMember` 的 `serializeRoom` → 成员被 attach 的写覆盖 → x1/x2 消失；
   *  - 去掉 `attachSession` 的 `serializeRoom` → s-a/s-b 被成员写覆盖 → 会话消失。
   */
  const { sessions } = await setup();
  await createAgent({ id: "x1", name: "x1" });
  await createAgent({ id: "x2", name: "x2" });
  const room = await makeRoom(sessions, ["code"]);

  const results = await Promise.all([
    addMember({ projectId: "workspace", roomId: room.id, agentId: "x1" }),
    addMember({ projectId: "workspace", roomId: room.id, agentId: "x2" }),
    attachSession(room.projectId, room.id, { agentId: "code", sessionId: "s-a", via: "ask", addedBy: "arch" }),
    attachSession(room.projectId, room.id, { agentId: "test", sessionId: "s-b", via: "ask", addedBy: "arch" }),
  ]);
  for (const result of results) assert.equal(result.ok, true, `四路并发每一路都要成功：${JSON.stringify(result)}`);

  const after = await readRoom("workspace", room.id);
  const memberIds = after.members.map((m) => m.agentId);
  assert.equal(memberIds.includes("x1"), true, `x1 不能被 attach 的写覆盖（实测 members=${memberIds.join(",")}）`);
  assert.equal(memberIds.includes("x2"), true, `x2 不能被 attach 的写覆盖（实测 members=${memberIds.join(",")}）`);
  const sessionIds = after.sessions.map((s) => s.sessionId);
  assert.equal(sessionIds.includes("s-a"), true, `s-a 不能被成员写覆盖（实测 sessions=${sessionIds.join(",")}）`);
  assert.equal(sessionIds.includes("s-b"), true, `s-b 不能被成员写覆盖（实测 sessions=${sessionIds.join(",")}）`);
});

/* ══════════════════ 工具清单（漏了就不生效） ══════════════════ */

test("T-F7 三个新工具都在 LIFEOS_TOOL_NAMES 里", async () => {
  const { LIFEOS_TOOL_NAMES } = await import("../src/tool-names.ts");
  for (const name of ["lifeos_room_add_member", "lifeos_room_remove_member", "lifeos_room_attach_session"]) {
    assert.ok(LIFEOS_TOOL_NAMES.includes(name), `${name} 必须在工具名录里（不在就不会被注册进 allowlist）`);
  }
});

/*
 * ---------------------------------------------------------------------------
 * T-F6f【缓存失效粒度】`forgetRoomOfSession(sessionId)` 必须清掉**所有** agentId 变体
 * ---------------------------------------------------------------------------
 *
 * 为什么（reviewer 0005 · P7-b 的 P1-1）：
 * 失效的充分性要求"被写的 key == 被读的 key"，而这只在"自己关联自己的会话"时成立。
 * 反例都来自真实路径：`lifeos_room_attach_session` 支持传别人的 `agentId`；
 * 而且 P0-1 修好之后，自动关联写的 `agentId` 是**目标 Agent**，与反查用的发起方 key 更不一致。
 * 所以按 `(agentId, sessionId)` 精确删是不够的 —— 必须**按 sessionId 全清**。
 *
 * 这条怎么才可证伪（关键）：不能只断言"忘掉之后查到的还是对的"——那在缓存没清时也可能对。
 * 所以分四步，每一步都让"缓存生效 / 失效生效"各自可观察：
 *   ① 查一次 → 缓存住"空的"；
 *   ② **直接改盘**（绕过 attach，不触发失效）把会话写进房间；
 *   ③ 再查 → 仍是空的 = **缓存在生效**（这一步证明缓存不是摆设）；
 *   ④ `forgetRoomOfSession(sid)` 之后再查 → 拿到了 = **失效生效**。
 * 两个 agentId 变体各走一遍（那次修复正是"只清一个变体"漏掉的）。
 *
 * 活性：把 `forgetRoomOfSession` 改回"按 (agentId, sessionId) 精确删" → 换变的那个变体红。
 */
test("T-F6f 缓存失效按 sessionId 全清（不只清被写的那个 agentId 变体）", async () => {
  const home = await freshHome("lifeos-p7b-cache-scope-");
  await createAgent({ id: "peer-a", name: "Peer A" });
  await createAgent({ id: "peer-b", name: "Peer B" });
  const aSession = await createSession("peer-a", process.cwd(), "workspace");
  const bSession = await createSession("peer-b", process.cwd(), "workspace");
  const created = await createRoom({
    title: "缓存粒度", projectId: "workspace", members: ["peer-b"],
    caller: { agentId: "peer-a" },
  });
  assert.equal(created.ok, true);
  const roomId = created.room.id;

  const { roomsOfSession, forgetRoomOfSession, readRoom } = await import("../src/room.ts");
  const { writeTextAtomic } = await import("../src/atomic-file.ts");
  const roomPath = join(home, "projects", "workspace", "rooms", roomId, "room.json");

  /** 绕过 attach 直接改盘（= 模拟"别人在另一个进程/另一条路径写进去了"）。 */
  const patchOnDisk = async (agentId, sessionId) => {
    const room = await readRoom("workspace", roomId);
    const next = {
      ...room,
      sessions: [...room.sessions, { agentId, sessionId, via: "manual", addedAt: new Date().toISOString() }],
    };
    await writeTextAtomic(roomPath, JSON.stringify(next, null, 2) + "\n");
  };

  for (const [agentId, sessionId] of [["peer-a", bSession], ["peer-b", bSession]]) {
    // ① 先查一次，把"空的"缓存住
    assert.deepEqual(await roomsOfSession(agentId, sessionId), [], `① ${agentId} 视角先查应是空的`);
    // ② 直接改盘
    await patchOnDisk(agentId, sessionId);
    // ③ 再查：仍是空的 → 证明缓存真的生效（否则这条测不到失效）
    assert.deepEqual(await roomsOfSession(agentId, sessionId), [],
      `③ ${agentId} 视角：缓存应当仍返回旧结果（这条用来证明缓存不是摆设）`);
    // ④ 失效之后再查 → 必须拿到
    forgetRoomOfSession(sessionId);
    const after = await roomsOfSession(agentId, sessionId);
    assert.equal(after.length, 1,
      `④ forgetRoomOfSession(${sessionId.slice(0, 8)}…) 之后，${agentId} 视角必须拿到新结果`
      + `（实测 ${after.length} 条 —— 若为 0，说明失效只清了别的 agentId 变体）`);
  }
});
