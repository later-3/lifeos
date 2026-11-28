// 房间的**边界与并发**门禁（Task 0034 · P7-a 检视 r1 补的）。
//
// 与 `room.test.mjs` 的分工：那份管存储 / 校验 / 反查的语义（T-R1..T-R18，19 条），
// 这份管两件在 r1 检视里被探针抓出来的事：
//   ① **模型参数没有边界**（P0：`projectId` / `roomId` 能拼出路径逃逸）；
//   ② **工具层没被验证过**（P1-1 假 peer、P1-2 没有 user 参与者、P2-5 零覆盖）。
// 它们本来也该住在 `room.test.mjs`，但那份已经有 19 条、且这份的夹具要自己造"家目录之外"，
// 分开更好读（`testing.md` 2.5：按行为组织，不按文件组织）。
//
// 夹具纪律（`cases/2026-11-24.md` C004）：**先 `installHome`、后设 `LIFEOS_HOME`**。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession } from "../src/agent-host.ts";
import { attachSession, createRoom, isSafeSegment, listRooms, readRoom } from "../src/room.ts";
import { createAgentTools } from "../src/agent-tools.ts";

/** 全新家目录：先装、后设 env（C004 的纪律）。 */
const freshHome = async (prefix) => {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home;
  return home;
};

/** 起一套：3 个 Agent，各有 1 条 session。 */
const setup = async (prefix = "lifeos-room-guard-") => {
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

const callTool = async (tools, name, params) => await toolNamed(tools, name).execute("call-1", params, undefined, undefined);

/* ══════════════════════ P0：模型参数的路径边界 ══════════════════════ */

test("T-R21【P0 门禁】路径逃逸：带 `..` 的 projectId / roomId 读与写都拒", async () => {
  /*
   * reviewer 0005 · P7-a 的 P0（我独立复现过）：
   *  - **写**：`projectId` 带 `..` → 建房成功，房间目录（room.json + AGENTS.md + log.md）
   *    被建到**家目录之外**；
   *  - **读**：`roomId` 带 `..` → 读到别的 project 的房间。
   *
   * 根因：两个参数都是**模型给的**，而原来只做 `trim()` + "readGlobalProject 能读到"。
   * 后者不是合法性判据 —— `../../x/manifest` 恰好也能读到。
   *
   * 这条门禁锁四件事：① 写逃逸被拒；② 家目录外**没有被建**任何东西；
   * ③ 读逃逸被拒；④ 正常 id 仍能建（白名单不能把功能一刀切死）。
   */
  const base = await mkdtemp(join(tmpdir(), "lifeos-room-escape-"));
  const home = join(base, "home");
  await mkdir(home, { recursive: true });
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "code", name: "code" });
  const archSession = await createSession("arch", process.cwd(), "workspace");

  // 家目录之外放一个"能读到的 project.json"（reviewer 的探针就是这么过的）
  const outside = join(base, "outside", "manifest");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "project.json"), JSON.stringify({
    schemaVersion: 1, id: "../../outside/manifest", name: "越权", path: outside,
  }));

  // ① 写逃逸被拒
  const writeEscape = await createRoom({
    title: "写逃逸", projectId: "../../outside/manifest", members: ["code"],
    caller: { agentId: "arch", sessionId: archSession },
  });
  assert.equal(writeEscape.ok, false, "带 `..` 的 projectId 必须被拒");
  assert.equal(writeEscape.code, "invalid_request");

  // ② 家目录之外没有被建任何东西
  assert.equal(await stat(join(outside, "rooms")).then(() => true, () => false), false,
    "家目录外不许出现 rooms/ —— 这是 P0 的实测现象，修好后必须消失");

  // ③ 读逃逸被拒（读也不能跑出边界）
  assert.equal(await readRoom("workspace", "../../outside/manifest/rooms/x"), undefined, "roomId 带 `..` 读不到");
  assert.equal(await readRoom("../outside", "r-aaaaaaaaaaaa"), undefined, "projectId 带 `..` 读不到");
  assert.deepEqual(await listRooms("../../outside/manifest"), [], "listRooms 同样不许跑偏");

  // ④ 正常 id 仍然能建（防止白名单把功能一刀切死）
  const normal = await createRoom({
    title: "正常", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: archSession },
  });
  assert.equal(normal.ok, true, normal.ok ? "" : `${normal.code}: ${normal.message}`);
});

test("T-R21b 纯函数：isSafeSegment 的边界（白名单只有一处，穷举）", () => {
  for (const ok of ["workspace", "0019-probe-repo", "r-k8m2vx4qa9bd", "a", "A_b-c.d"]) {
    assert.equal(isSafeSegment(ok), true, `应允许：${ok}`);
  }
  for (const bad of ["", "..", "../x", "a/../b", "a/b", ".hidden", "/abs", "a b", "a\u0000b"]) {
    assert.equal(isSafeSegment(bad), false, `应拒绝：${JSON.stringify(bad)}`);
  }
});

/* ══════════════════════ P1：工具层（生产路径） ══════════════════════ */

test("T-R22【P1 门禁】生产路径（工具）建的房必须有 user 参与者", async () => {
  /*
   * reviewer 0005 · P7-a 的 P1-2：`ctx` 里没有 userId、`caller.userId` 全仓无一处传入，
   * 于是**工具建的房** participants 里永远没有 user（模型要求有，`08-房间模型.md` §10.2）。
   * T-R1 之所以绿，是因为它自己塞了 `userId: "xu"` —— **夹具比实现更完整**（testing 2.26 同族）。
   *
   * 这条走真工具（唯一的生产路径），断言：有且只有 1 个 user，且 id 非空。
   */
  const { sessions } = await setup();
  const tools = createAgentTools(toolCtx("arch", sessions.arch));
  const out = await callTool(tools, "lifeos_room_create", {
    title: "工具建房", projectId: "workspace", members: ["code"],
  });
  const participants = out.details.room.participants;
  const users = participants.filter((p) => p.kind === "user");
  assert.equal(users.length, 1, `生产路径也必须有一个 user 参与者（实测 ${users.length}）`);
  assert.ok(typeof users[0].id === "string" && users[0].id !== "", "user 参与者要有 id");
  assert.ok(participants.some((p) => p.kind === "agent" && p.id === "arch"), "agent 参与者仍在");
  assert.ok(participants.some((p) => p.kind === "agent" && p.id === "code"), "另一个 agent 也在");
});

test("T-R23 建房失败不许留下副作用：成员绑定要挪到校验之后", async () => {
  /*
   * reviewer 0005 · P7-a 的 P2-4：`ensureMemberProject()`（**真的** bindProject）原来在 root 校验
   * **之前**，于是建房失败时成员也被永久绑进了那个 project（实测）。
   * 修法：所有纯校验先做完，再动副作用。
   */
  const home = await freshHome("lifeos-room-sideeffect-");
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "code", name: "code" });
  const archSession = await createSession("arch", process.cwd(), "workspace");
  const projectPath = join(home, "some-project-dir");
  await mkdir(projectPath, { recursive: true });
  // `ensureGlobalProject(path)` 用目录路径注册，id 由路径派生（不是传对象）
  const { ensureGlobalProject } = await import("../src/project-registry.ts");
  const projX = await ensureGlobalProject(projectPath, "proj-x");
  const { listAgentProjects } = await import("../src/projects.ts");

  const before = (await listAgentProjects("code")).map((p) => p.id);
  const missing = "01a20000-0000-7000-8000-deadbeef0002";
  const failed = await createRoom({
    title: "失败不该留痕", projectId: projX.id, members: ["code"], rootSessionId: missing,
    caller: { agentId: "arch", sessionId: archSession },
  });
  assert.equal(failed.ok, false, "root 不存在 → 建房必须失败");
  const after = (await listAgentProjects("code")).map((p) => p.id);
  assert.deepEqual(after, before, `失败路径不许留下绑定副作用（before=${before.join(",")} after=${after.join(",")}）`);
});

test("T-R27 root 在别人的 session 上：区分 root_not_member 与 root_session_not_found", async () => {
  /*
   * reviewer 0005 · P7-a 的 5.1：`RoomErrorCode` 有 `root_not_member`，但**没有任何路径产生它**
   * （两种失败都报 `root_session_not_found`），而阶段文档 §9.2 的表格是分开写的。
   * 两种都不误放行，区别只在错误信息能不能行动（"不存在" vs "存在但不是我们的人"）。
   */
  const { sessions } = await setup();
  await createAgent({ id: "outsider", name: "outsider" });
  const outsiderSession = await createSession("outsider", process.cwd(), "workspace");

  const notMember = await createRoom({
    title: "root 不是成员", projectId: "workspace", members: ["code"], rootSessionId: outsiderSession,
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(notMember.ok, false);
  assert.equal(notMember.code, "root_not_member", `session 存在但不属于成员 → root_not_member（实测 ${notMember.code}）`);
  assert.match(notMember.message, /outsider/, "错误信息要点名是谁的 session");

  const missing = "01a20000-0000-7000-8000-deadbeef0003";
  const notFound = await createRoom({
    title: "root 不存在", projectId: "workspace", members: ["code"], rootSessionId: missing,
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.code, "root_session_not_found", "真不存在 → root_session_not_found");
});

/* ══════════════════════ P2：并发 / 说明文件 / 坏文件 ══════════════════════ */

test("T-R24【P2-1】attachSession 并发：20 轮双路并发不许丢条目", async () => {
  /*
   * reviewer 0005 · P7-a 的 P2-1 实测：修复前 **20/20 轮**丢条目（read-modify-write 无锁）。
   * 修法是按 (projectId, roomId) 串行。这条在修复后必须是 0 丢；把串行去掉会立刻变红。
   */
  const { sessions } = await setup();
  const result = await createRoom({
    title: "并发", projectId: "workspace", members: ["code", "test"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  const roomId = result.room.id;
  let lost = 0;
  for (let round = 0; round < 20; round += 1) {
    const before = (await readRoom("workspace", roomId)).sessions.length;
    await Promise.all([
      attachSession("workspace", roomId, { agentId: "code", sessionId: `s-${round}-a`, via: "ask", addedBy: "arch", peerAgentId: "arch" }),
      attachSession("workspace", roomId, { agentId: "test", sessionId: `s-${round}-b`, via: "ask", addedBy: "arch", peerAgentId: "arch" }),
    ]);
    const after = (await readRoom("workspace", roomId)).sessions.length;
    if (after !== before + 2) lost += 1;
  }
  assert.equal(lost, 0, `20 轮并发不许丢（实测丢 ${lost} 轮；修复前是 20/20）`);
});

test("T-R26【P2-1b】writeTextAtomic 8 路并发不抛 ENOENT（固定 tmp 名会互相抢）", async () => {
  /*
   * 这是 P2-1 的**根因 B**（与业务层的读改写无锁是两个独立缺陷）：
   * `writeTextAtomic` 原来固定用 `<path>.tmp`，并发写互相删/覆盖同一个临时文件 →
   * 实测 8 路里抛 7 个 ENOENT。修法：tmp 名带 pid + 随机后缀。
   */
  const { writeTextAtomic } = await import("../src/atomic-file.ts");
  const dir = await mkdtemp(join(tmpdir(), "lifeos-atomic-race-"));
  const file = join(dir, "state.json");
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => writeTextAtomic(file, JSON.stringify({ i }))),
  );
  const failed = results.filter((r) => r.status === "rejected");
  assert.equal(failed.length, 0, `8 路并发不许抛（实测 ${failed.length} 个失败；修复前 7 个）`);
  const text = await readFile(file, "utf8");
  assert.doesNotThrow(() => JSON.parse(text), "落盘内容必须是完整的 JSON（原子替换的意义）");
});

test("T-R25【P2-3】建房后 home:check 不新增错误（rooms/ 这一层也有说明文件）", async () => {
  /*
   * reviewer 0005 · P7-a 的 P2-3：`persistRoom` 只给房间目录写 AGENTS.md，**没给 rooms/ 这层写**。
   * 协议 §5.2「建目录即写说明」，`home:check` 会因此从 0 错变 1 错（实测）。
   */
  const { home, sessions } = await setup();
  const { checkHome } = await import("../src/home-check.ts");
  const before = await checkHome(home);
  const result = await createRoom({
    title: "check 后", projectId: "workspace", members: ["code"],
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(result.ok, true);
  const after = await checkHome(home);
  const roomsRelated = after.errors.filter((message) => message.includes("rooms"));
  assert.deepEqual(roomsRelated, [], `建房不许让 home:check 报 rooms 相关错误：${roomsRelated.join(" | ")}`);
  assert.equal(after.errors.length, before.errors.length,
    `错误数不该增加（before=${before.errors.length} after=${after.errors.length}）`);
});

test("T-R20 工具层：坏 room.json（缺 root）→ room_not_found，不抛原始 TypeError", async () => {
  /*
   * reviewer 0005 · P7-a 的 P2-2：`readRoom` 只校验 id/projectId，`root` 原样 `as`。
   * 手写一个只有 {id, projectId} 的 room.json → `roomSummary` 抛
   * `Cannot read properties of undefined (reading 'agentId')`。
   * 契约是"坏文件返回 undefined、不抛"，那就完整兑现它。
   */
  const { home, sessions } = await setup();
  const roomId = "r-bbbbbbbbbbbb";
  const dir = join(home, "projects", "workspace", "rooms", roomId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "room.json"), JSON.stringify({ id: roomId, projectId: "workspace" }));
  assert.equal(await readRoom("workspace", roomId), undefined, "缺 root 的 room.json 要当坏文件");

  const tools = createAgentTools(toolCtx("arch", sessions.arch));
  await assert.rejects(
    () => callTool(tools, "lifeos_room_get", { roomId, projectId: "workspace" }),
    (error) => {
      assert.match(String(error.message), /room_not_found/);
      assert.equal(/Cannot read properties/.test(String(error.message)), false,
        "坏文件要当坏文件，不许抛原始 TypeError");
      return true;
    },
  );
});

test("T-R19 工具层：不存在的 room → 可读的错误（room_not_found）", async () => {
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

/* ══════════════════════ r2 复审补的两条 ══════════════════════ */

test("T-R28【P2-A】坏 members/participants（元素形状不对）→ 整份当坏文件，不抛 TypeError", async () => {
  /*
   * reviewer 0005 · P7-a r2 的 P2-A：`readRoom` 只校验了 `root`，
   * `members` / `participants` / `sessions` 还是"是数组就收"。
   * 实测：`members: [{foo:1}, null, "x"]`（root 合法）→ `readRoom` 放行 →
   * `lifeos_room_members` 在 `m.agentId` 上抛 `Cannot read properties of null`。
   *
   * 这是 P2-2 的同一类：「坏文件返回 undefined、不抛」覆盖的是**整个对象**，不是某一个字段。
   * 判据：任一元素形状不对 → 整份当坏文件（宁可"读不到"，也不让 TypeError 冒到工具层）。
   */
  const { home, sessions } = await setup();
  const roomId = "r-cccccccccccc";
  const dir = join(home, "projects", "workspace", "rooms", roomId);
  await mkdir(dir, { recursive: true });

  const valid = {
    id: roomId, title: "坏的成员表", projectId: "workspace",
    root: { agentId: "arch", sessionId: sessions.arch },
    members: [], sessions: [], participants: [],
    createdAt: new Date().toISOString(), createdBy: { kind: "agent", id: "arch" },
  };

  // ① 成员表里混进 null / 非对象 / 缺 agentId
  for (const badMembers of [[{ foo: 1 }], [null], ["x"], [{ agentId: "arch", role: "nope" }]]) {
    await writeFile(join(dir, "room.json"), JSON.stringify({ ...valid, members: badMembers }));
    assert.equal(await readRoom("workspace", roomId), undefined,
      `坏 members（${JSON.stringify(badMembers)}）应整份当坏文件`);
  }

  // ② participants 里混进非法 kind
  await writeFile(join(dir, "room.json"), JSON.stringify({ ...valid, participants: [{ kind: "robot", id: "x" }] }));
  assert.equal(await readRoom("workspace", roomId), undefined, "非法 kind 也算坏文件");

  // ③ sessions 里混进非法 via
  await writeFile(join(dir, "room.json"), JSON.stringify({ ...valid, sessions: [{ agentId: "arch", sessionId: "s", via: "bogus" }] }));
  assert.equal(await readRoom("workspace", roomId), undefined, "非法 via 也算坏文件");

  // ④ createdBy 缺 → 坏文件（原来给 {kind:"agent", id:""} 兜底，那是在编数据）
  await writeFile(join(dir, "room.json"), JSON.stringify({ ...valid, createdBy: undefined }));
  assert.equal(await readRoom("workspace", roomId), undefined, "createdBy 缺失也算坏文件");

  // ⑤ 合法文件仍然读得出来（防止校验写得太严把正常数据一刀切死）
  await writeFile(join(dir, "room.json"), JSON.stringify(valid));
  const ok = await readRoom("workspace", roomId);
  assert.equal(ok?.id, roomId, "合法文件必须读得出来");
  assert.deepEqual(ok?.members, [], "空数组合法");

  // ⑥ 工具层：坏文件 → room_not_found，不许是 TypeError
  await writeFile(join(dir, "room.json"), JSON.stringify({ ...valid, members: [null] }));
  const tools = createAgentTools(toolCtx("arch", sessions.arch));
  await assert.rejects(
    () => callTool(tools, "lifeos_room_members", { roomId, projectId: "workspace" }),
    (error) => {
      assert.match(String(error.message), /room_not_found/);
      assert.equal(/Cannot read properties/.test(String(error.message)), false, "不许抛原始 TypeError");
      return true;
    },
  );
});

test("T-R29【P2-B】注释承诺与实现一致：assertWithinProjects 只防字符串穿越（软链明确不在范围）", async () => {
  /*
   * reviewer 0005 · P7-a r2 的 P2-B：`assertWithinProjects` 用 `resolve()`，**不能**防软链，
   * 而原注释写着"防软链这类" —— 承诺与实现不一致。
   *
   * 两个可选修法（reviewer 说后者也行）：补 `realpath`，或把注释改成事实。
   * 本期选**后者**：补 realpath 要牵连"用户/别的程序已放软链"这种前置，而模型侧造不出
   * （`ln` 在 write-guard 的 WRITE_COMMANDS 里，实测被拦），且与"`lifeos_*` 纳入写边界"
   * 是同一类架构级工作 → 登记 todo，不在这里夹带。
   *
   * 这条**锁的是注释与行为一致**：断言"软链确实不被拦"，且源码里不再出现"防软链"的承诺。
   * 哪天有人补了 realpath，这条会红 —— 那时把断言反过来即可（这是它的用途，不是缺陷）。
   */
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/room.ts", import.meta.url), "utf8");
  /*
   * 判据要精确：不能只 grep "防软链" —— 注释里**解释"原来那句做不到"**时也会出现这三个字
   * （第一版就是这么假红的）。真正要禁的是**承诺句**：`（防软链…）` 这种括号补充、
   * 或 `防软链与边界差一层` 这种并列。所以断言"没有把它当成能力来承诺"。
   */
  assert.equal(/（防软链/.test(source), false, "不许再用\"（防软链…）\"这种承诺句");
  assert.equal(/防软链与/.test(source), false, "不许再把防软链与别的能力并列承诺");
  assert.match(source, /只防字符串穿越/, "注释要写清它到底防什么");
  assert.match(source, /不含软链/, "并明说软链不在范围（读者才不会以为挡住了）");

  // 行为侧：造一个指向"家目录之外"的软链，确认它**不被拦**（= 注释说的是事实）
  const base = await mkdtemp(join(tmpdir(), "lifeos-room-symlink-"));
  const home = join(base, "home");
  await mkdir(home, { recursive: true });
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "code", name: "code" });
  const archSession = await createSession("arch", process.cwd(), "workspace");

  const outside = join(base, "outside-target");
  await mkdir(outside, { recursive: true });
  const { symlink } = await import("node:fs/promises");
  await symlink(outside, join(home, "projects", "linked"));
  await writeFile(join(outside, "project.json"), JSON.stringify({ schemaVersion: 1, id: "linked", name: "linked", path: outside }));

  const viaSymlink = await createRoom({
    title: "软链", projectId: "linked", members: ["code"],
    caller: { agentId: "arch", sessionId: archSession },
  });
  // 当前行为：软链**不被拦**（所以注释改成"只防字符串穿越"）。这条断言是"事实记录"，
  // 不是"应该这样"—— 若将来补了 realpath，把它反过来即可。
  assert.equal(viaSymlink.ok, true, "当前实现不解析软链，所以这条会成功（与注释一致）");
});
