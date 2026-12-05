// assembly-rooms：房间上下文注入段的穷举（Task 0052 · P3）。
//
// `roomsSectionOf` 是纯函数（backend 2.7 / architecture 2.5）：
// 空房间 / 单房成员 / supervisor / 无消息 / 多房收缩 / 长文本截断 / 恒定性，各一条。
// IO 组装（roomContextInputsOf）走真实临时家目录（testing 2.1 隔离），不 mock。
//
// 活性：改收缩阈值、去掉「零注入」、摘要行注正文，对应断言必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";

const fresh = async (mod) => await import(`../src/${mod}.ts?c=${Date.now()}`);

const room = (overrides = {}) => ({
  roomId: "r-aaaaaaaaaaaa",
  projectId: "workspace",
  title: "联调",
  memberIds: ["arch", "coder"],
  messageCount: 0,
  ...overrides,
});

test("R-1 无房间 → undefined（零注入；不是空段）", async () => {
  const { roomsSectionOf } = await fresh("assembly-rooms");
  assert.equal(roomsSectionOf([], "coder"), undefined);
});

test("R-2 单房间成员：三行形态（房间行 / 成员角色 / 摘要行带指路）", async () => {
  const { roomsSectionOf } = await fresh("assembly-rooms");
  const section = roomsSectionOf([room({
    supervisorAgentId: "arch",
    lastMessage: { authorKind: "user", authorId: "xu", body: "开始联调" },
    messageCount: 3,
  })], "coder");
  assert.ok(section !== undefined);
  const lines = section.split("\n");
  assert.equal(lines[0], "你所在的房间：");
  assert.match(lines[1], /^- 房间「联调」\(r-aaaaaaaaaaaa\) · supervisor: arch · 成员: arch, coder$/);
  assert.equal(lines[2], "  你的角色：成员");
  assert.match(lines[3], /^  最近一条房间消息：用户\(xu\): 开始联调（共 3 条；用 lifeos_room_messages\(workspace, r-aaaaaaaaaaaa\) 读全文）$/);
  assert.equal(lines.length, 4, "只有四行（装配增量恒定）");
});

test("R-3 supervisor 角色行：职责是一句话提示词语义（不是代码机制）", async () => {
  const { roomsSectionOf } = await fresh("assembly-rooms");
  const section = roomsSectionOf([room({ supervisorAgentId: "coder" })], "coder");
  assert.match(section, /你的角色：supervisor（你负责这个房间的协调派活与结果汇合）/);
  // 非-supervisor viewer 在同一房间 → 成员角色（判定按 viewer，不按房间）
  const member = roomsSectionOf([room({ supervisorAgentId: "coder" })], "arch");
  assert.match(member, /你的角色：成员/);
});

test("R-4 四个房间 → 收缩为名字列表 + 指路（防装配膨胀）", async () => {
  const { roomsSectionOf } = await fresh("assembly-rooms");
  const four = [1, 2, 3, 4].map((i) => room({ roomId: `r-idx${i}`, title: `房${i}` }));
  const section = roomsSectionOf(four, "coder");
  assert.match(section, /超出注入上限只列名字/);
  assert.match(section, /lifeos_room_sessions/);
  assert.ok(!section.includes("你的角色"), "收缩形态不注入成员/角色/摘要");
  assert.ok(!section.includes("最近一条房间消息"), "收缩形态不注入摘要");
  for (const i of [1, 2, 3, 4]) assert.match(section, new RegExp(`「房${i}」\\(r-idx${i}\\)`));
  // 3 个正好在上限内 → 全量形态（阈值贴边）
  const three = [1, 2, 3].map((i) => room({ roomId: `r-idx${i}`, title: `房${i}`, supervisorAgentId: "arch" }));
  assert.match(roomsSectionOf(three, "coder"), /你的角色：成员/, "3 房仍走全量形态");
});

test("R-5 房间无消息 → 摘要行是「（还没有）」", async () => {
  const { roomsSectionOf } = await fresh("assembly-rooms");
  const section = roomsSectionOf([room({ messageCount: 0 })], "coder");
  assert.match(section, /最近一条房间消息：（还没有）$/m);
  assert.ok(!section.includes("lifeos_room_messages("), "没有消息时不需要指路");
});

test("R-6 作者标注：user → 用户(id)；agent → id", async () => {
  const { roomsSectionOf } = await fresh("assembly-rooms");
  const byUser = roomsSectionOf([room({ lastMessage: { authorKind: "user", authorId: "xu", body: "hi" }, messageCount: 1 })], "coder");
  assert.match(byUser, /最近一条房间消息：用户\(xu\): hi/);
  const byAgent = roomsSectionOf([room({ lastMessage: { authorKind: "agent", authorId: "coder", body: "收到" }, messageCount: 2 })], "coder");
  assert.match(byAgent, /最近一条房间消息：coder: 收到/);
});

test("R-7 摘要压空白再截 60 字（换行/连续空格 → 单空格；超宽加省略号）", async () => {
  const { roomsSectionOf } = await fresh("assembly-rooms");
  const multiline = roomsSectionOf([room({
    lastMessage: { authorKind: "user", authorId: "xu", body: "第一行\n\n第二行  很多   空格" },
    messageCount: 1,
  })], "coder");
  assert.match(multiline, /用户\(xu\): 第一行 第二行 很多 空格/, "换行与连续空白压成单空格");

  const longBody = "字".repeat(80);
  const truncated = roomsSectionOf([room({ lastMessage: { authorKind: "user", authorId: "xu", body: longBody }, messageCount: 1 })], "coder");
  assert.match(truncated, /: 字{60}…/, "截到 60 字加省略号");
  assert.ok(!truncated.includes("字".repeat(61)), "不超过 60 字");

  const exact = roomsSectionOf([room({ lastMessage: { authorKind: "user", authorId: "xu", body: "字".repeat(60) }, messageCount: 1 })], "coder");
  assert.match(exact, /: 字{60}（共 1 条/, "恰好 60 字不加省略号");
});

test("R-8 恒定性（验收句 3）：1 条与 300 条消息的注入段只有计数与摘要差异，正文不随 N 增长", async () => {
  const { roomsSectionOf } = await fresh("assembly-rooms");
  const last = { authorKind: "user", authorId: "xu", body: "最新一条" };
  const one = roomsSectionOf([room({ lastMessage: last, messageCount: 1 })], "coder");
  const threeHundred = roomsSectionOf([room({ lastMessage: last, messageCount: 300 })], "coder");
  // 只有计数数字不同；规范化后逐字相等 = 段长不随 N 增长（验收句 3）
  const normalize = (s) => s.replace(/共 \d+ 条/, "共 N 条");
  assert.equal(normalize(one), normalize(threeHundred));
  // 300 条里只有最后一条出现在段里
  assert.ok(!threeHundred.includes("更早"), "不注入历史正文");
});

test("R-9 viewer 不在成员名单（manual attach 未加成员）→ 角色仍是成员，不猜", async () => {
  const { roomsSectionOf } = await fresh("assembly-rooms");
  const section = roomsSectionOf([room({ memberIds: ["arch"], supervisorAgentId: "arch" })], "visitor");
  assert.match(section, /你的角色：成员/);
  assert.match(section, /成员: arch/);
});

// ───────────────────────── IO 组装（真实临时家目录） ─────────────────────────

/** 在临时家目录里手工摆 rooms/<id>/room.json + messages.jsonl（绕过 createRoom 的骨架写入，聚焦读侧）。 */
const seedRoom = async (home, projectId, { id, title, members, sessions, supervisor, messages }) => {
  const dir = join(home, "projects", projectId, "rooms", id);
  await mkdir(dir, { recursive: true });
  const now = new Date().toISOString();
  const roomJson = {
    id, title, projectId,
    root: { agentId: sessions[0]?.agentId ?? "arch", sessionId: sessions[0]?.sessionId ?? "s-root" },
    members: members.map((agentId, i) => ({ agentId, role: i === 0 ? "host" : "participant", joinedAt: now })),
    sessions: sessions.map((s) => ({ agentId: s.agentId, sessionId: s.sessionId, via: s.via ?? "manual", addedAt: now })),
    participants: [{ kind: "user", id: "xu" }],
    createdAt: now,
    createdBy: { kind: "user", id: "xu" },
    ...(supervisor !== undefined ? { supervisorAgentId: supervisor } : {}),
  };
  await writeFile(join(dir, "room.json"), JSON.stringify(roomJson));
  if (messages !== undefined && messages.length > 0) {
    const jsonl = messages.map((m) => JSON.stringify({
      id: `m-${Math.random().toString(36).slice(2, 12)}`,
      at: now,
      authorKind: m.authorKind,
      authorId: m.authorId,
      body: m.body,
      ...(m.mention !== undefined ? { mention: m.mention } : {}),
    })).join("\n") + "\n";
    await writeFile(join(dir, "messages.jsonl"), jsonl);
  }
};

test("T7 IO 组装：绑了房间的会话产出正确输入；没绑 → []（T-F6c 锁多房排序，这里不重复）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-rooms-io-"));
  process.env.LIFEOS_HOME = home;
  try {
    await installHome(process.cwd(), home);
    await seedRoom(home, "workspace", {
      id: "r-roomone123", title: "房间一", supervisor: "arch",
      members: ["arch", "coder"],
      sessions: [{ agentId: "coder", sessionId: "sess-main", via: "manual" }],
      messages: [
        { authorKind: "user", authorId: "xu", body: "第一条" },
        { authorKind: "agent", authorId: "arch", body: "收到，我来协调" },
      ],
    });
    const { roomContextInputsOf, roomsSectionOf } = await fresh("assembly-rooms");
    const { inputs, degraded } = await roomContextInputsOf("coder", "sess-main");
    assert.equal(degraded, false, "正常读取不降级");
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].roomId, "r-roomone123");
    assert.equal(inputs[0].projectId, "workspace");
    assert.equal(inputs[0].title, "房间一");
    assert.deepEqual(inputs[0].memberIds, ["arch", "coder"]);
    assert.equal(inputs[0].supervisorAgentId, "arch");
    assert.equal(inputs[0].messageCount, 2, "总数是全量");
    assert.equal(inputs[0].lastMessage?.body, "收到，我来协调", "取最后一条");

    const section = roomsSectionOf(inputs, "coder");
    assert.match(section, /最近一条房间消息：arch: 收到，我来协调（共 2 条/);

    // 没绑房间的会话 → []（验收句 4 的数据侧）
    assert.deepEqual(await roomContextInputsOf("coder", "sess-not-in-room"), { inputs: [], degraded: false });
  } finally {
    delete process.env.LIFEOS_HOME;
    await rm(home, { recursive: true, force: true });
  }
});

test("T7b IO 降级（P2-4）：messages.jsonl 读不了 → degraded=true + 注入段带降级标注，不再静默空", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-rooms-degraded-"));
  process.env.LIFEOS_HOME = home;
  try {
    await installHome(process.cwd(), home);
    await seedRoom(home, "workspace", {
      id: "r-degraded1", title: "坏消息文件房",
      members: ["arch", "coder"],
      sessions: [{ agentId: "coder", sessionId: "sess-main", via: "manual" }],
      messages: [{ authorKind: "user", authorId: "xu", body: "写得好好的一条" }],
    });
    // 制造真 IO 失败：把 messages.jsonl 换成目录（readFile → EISDIR，不是 ENOENT）。
    // 修复前：.catch(() => []) 把它折叐成"房间没说过话"——静默、无痕迹。
    const msgFile = join(home, "projects", "workspace", "rooms", "r-degraded1", "messages.jsonl");
    await rm(msgFile);
    await mkdir(msgFile);

    const { roomContextInputsOf, roomsSectionOf } = await fresh("assembly-rooms");
    const { inputs, degraded } = await roomContextInputsOf("coder", "sess-main");
    assert.equal(degraded, true, "读了但失败必须升为可见的 degraded（backend 2.9）");
    assert.equal(inputs.length, 1, "房间元数据仍在——降级不是把整个房间抹掉");
    assert.equal(inputs[0].messageCount, 0, "消息读不到 → 计 0，但房间身份保留");

    const section = roomsSectionOf(inputs, "coder", degraded);
    assert.match(section, /房间上下文暂时不可用/, "注入段尾部带降级标注：用户/模型都看得见");
    assert.match(section, /坏消息文件房/, "元数据行保留");

    // 对照：无失败时无标注（防标注恒在的退化）
    assert.doesNotMatch(roomsSectionOf(inputs, "coder", false), /不可用/);

    // 反查本身失败（病态但可达）→ 空原料 + degraded → 注入段只有降级说明，不再静默 undefined
    const emptyDegraded = roomsSectionOf([], "coder", true);
    assert.match(emptyDegraded, /房间上下文暂时不可用/);
    assert.equal(roomsSectionOf([], "coder"), undefined, "无失败且无房间仍零注入（既有语义不变）");
  } finally {
    delete process.env.LIFEOS_HOME;
    await rm(home, { recursive: true, force: true });
  }
});
