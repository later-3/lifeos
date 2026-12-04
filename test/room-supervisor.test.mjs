// room.json 的 supervisorAgentId 字段（Task 0049）。
//
// supervisor 是房间级角色：房间内负责协调调度的 Agent，由用户（或建房者）在建房时指定。
// 底层只做**登记与查询**（路由"不 @ 的消息到 supervisor"在提示词层，不在本模块）。
//
// 与 `room.test.mjs` 的分工：那份管建房/校验/反查的整体语义（T-R1..T-R18），
// 这份只锁 supervisor 字段的三段链路（写入 → 落盘形状 → 读回）与查询口。
//
// 活性说明（testing.md 2.4）：把 `createRoom` 里写入 `supervisorAgentId` 的那行
// 注释掉 → T-SV1/T-SV4 变红；删掉 `readRoom` 读回构造里的那行 → T-SV4 变红。
// 已实测（Task 0049 log），不是纸面声明。
//
// 夹具纪律（`cases/2026-11-24.md` C004）：**先 `installHome`、后设 `LIFEOS_HOME`**。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession } from "../src/agent-host.ts";
import { createRoom, readRoom, supervisorOf } from "../src/room.ts";

/** 全新家目录：先装、后设 env（C004 的纪律）。 */
const freshHome = async (prefix) => {
  const home = await mkdtemp(join(tmpdir(), prefix));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home;
  return home;
};

/** 起一套：3 个 Agent，各有 1 条 session（root 校验要真会话；`createSession` 返回 sessionId 字符串本身）。 */
const setup = async () => {
  const home = await freshHome("lifeos-room-supervisor-");
  const sessions = {};
  for (const id of ["arch", "code", "test"]) {
    await createAgent({ id, name: id });
    sessions[id] = await createSession(id, process.cwd(), "workspace");
  }
  return { home, sessions };
};

/** room.json 的落盘路径（共享 project 层：`<home>/projects/<projectId>/rooms/<roomId>/room.json`）。 */
const roomJsonPath = (home, projectId, roomId) =>
  join(home, "projects", projectId, "rooms", roomId, "room.json");

const build = async (input) => {
  const result = await createRoom(input);
  assert.equal(result.ok, true, `建房失败：${JSON.stringify(result)}`);
  return result.room;
};

test("T-SV1 建房带 supervisorAgentId → room.json 有这个字段", async () => {
  const { home, sessions } = await setup();
  const room = await build({
    title: "带 supervisor 的房间",
    projectId: "workspace",
    members: ["code", "test"],
    rootSessionId: sessions.arch,
    caller: { agentId: "arch", sessionId: sessions.arch },
    supervisorAgentId: "code",
  });

  const raw = JSON.parse(await readFile(roomJsonPath(home, "workspace", room.id), "utf8"));
  // 断言落盘事实（room.json），不只断言内存返回值——persistRoom 是唯一落盘点
  assert.equal(raw.supervisorAgentId, "code");
});

test("T-SV2 建房不带 supervisorAgentId → room.json 没有这个键（不留空值）", async () => {
  const { home, sessions } = await setup();
  const room = await build({
    title: "无 supervisor 的房间",
    projectId: "workspace",
    members: ["code", "test"],
    rootSessionId: sessions.arch,
    caller: { agentId: "arch", sessionId: sessions.arch },
  });

  const raw = JSON.parse(await readFile(roomJsonPath(home, "workspace", room.id), "utf8"));
  assert.equal(Object.hasOwn(raw, "supervisorAgentId"), false, "room.json 不应出现 supervisorAgentId 键");
  // 同一房间照常能读回（可选字段缺席是合法状态，不是坏文件）
  const readBack = await readRoom("workspace", room.id);
  assert.ok(readBack !== undefined);
  assert.equal(readBack.supervisorAgentId, undefined);
});

test("T-SV3 supervisorOf 返回正确值 / undefined", async () => {
  const { sessions } = await setup();
  const withSupervisor = await build({
    title: "查询-有",
    projectId: "workspace",
    members: ["code", "test"],
    rootSessionId: sessions.arch,
    caller: { agentId: "arch", sessionId: sessions.arch },
    supervisorAgentId: "test",
  });
  assert.equal(supervisorOf(withSupervisor), "test");

  const without = await build({
    title: "查询-无",
    projectId: "workspace",
    members: ["code", "test"],
    rootSessionId: sessions.arch,
    caller: { agentId: "arch", sessionId: sessions.arch },
  });
  assert.equal(supervisorOf(without), undefined);
});

test("T-SV4 readRoom 读回后字段保留（含空白值不写键）", async () => {
  const { home, sessions } = await setup();
  const room = await build({
    title: "读回保留",
    projectId: "workspace",
    members: ["code", "test"],
    rootSessionId: sessions.arch,
    caller: { agentId: "arch", sessionId: sessions.arch },
    supervisorAgentId: "code",
  });

  const readBack = await readRoom("workspace", room.id);
  assert.ok(readBack !== undefined);
  assert.equal(readBack.supervisorAgentId, "code", "readRoom 必须把 room.json 里的 supervisorAgentId 带回来");
  assert.equal(supervisorOf(readBack), "code");
});

test("T-SV5 建房传空白 supervisorAgentId → 不写键（与'只在有值时写'一致）", async () => {
  const { home, sessions } = await setup();
  for (const blank of ["", "   "]) {
    const room = await build({
      title: `空白值 ${JSON.stringify(blank)}`,
      projectId: "workspace",
      members: ["code", "test"],
      rootSessionId: sessions.arch,
      caller: { agentId: "arch", sessionId: sessions.arch },
      supervisorAgentId: blank,
    });
    const raw = JSON.parse(await readFile(roomJsonPath(home, "workspace", room.id), "utf8"));
    assert.equal(Object.hasOwn(raw, "supervisorAgentId"), false, `空白值 ${JSON.stringify(blank)} 不应落盘`);
  }
});
