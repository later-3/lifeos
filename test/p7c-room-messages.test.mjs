// P7-c：房间消息 + @ 路由（Task 0034 · P7-c）。
//
// 覆盖 `phases/P7-c-房间消息与@路由.md` §6 的 T-M1..T-M12。
//
// ## 打桩手法：**原型**打桩（不是实例打桩）
//
// 路由会在内部**新建**会话（C1 自动选：没有会话就建一条），那个实例在测试手里根本不存在 ——
// 实例打桩打不到它。
//
// 这正是 reviewer 0005 在 P7-b r3 教的那一手：`prompt` 与 `model` 在 `AgentSession` 的**原型**上，
// 打在原型上对"之后新建的所有会话"同样生效。所以本文件的 `setup()` 先建一条 seed 会话拿到原型，
// 再把 `prompt` 换成"记一条 user 消息 + 永不 resolve"，`model` 换成 undefined 解掉 auth 守卫。
//
// 教训背景（写下来防止以后再犯）：P7-b 我用四种**实例**打桩都失败，得出结论"原理上造不出来"，
// 被 reviewer 推翻。**"我试过 N 种都不行"只等于"我没找到"，写 N 种时要交代它们的共同前提。**
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, appendFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { createSession, getSession, nameSessionFromFirstMessage, sessionBusyOf } from "../src/agent-host.ts";
import { createRoom, readRoom } from "../src/room.ts";
import { readRoomMessages } from "../src/room-messages.ts";
import { sessionRowsOf } from "../src/session-rows.ts";
import { startOn } from "./server-harness.mjs";

/**
 * 起一套：全新家目录 + 服务 + 两个 Agent + 一个房间。
 *
 * 房间：`host` = peer-a，成员 peer-a / peer-b；root = peer-a 当前的会话。
 */
const setup = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-p7c-"));
  const installed = await installHome(process.cwd(), home);
  assert.equal(installed.status, "installed", "夹具要求一个全新的家目录");
  process.env.LIFEOS_HOME = home;

  await createAgent({ id: "peer-a", name: "Peer A" });
  await createAgent({ id: "peer-b", name: "Peer B" });
  const rootSessionId = await createSession("peer-a", process.cwd(), "workspace");

  /*
   * 原型打桩（见文件头注）。seed 会话只是原型的来源，它自己不参与断言。
   * 注意：**必须先有至少一条会话** —— 原型从实例上取。
   */
  const seedState = await getSession("peer-a", rootSessionId, home);
  assert.ok(seedState !== undefined, "前置：能拿到会话实例（原型从它取）");
  const proto = Object.getPrototypeOf(seedState.session);
  const realPrompt = proto.prompt;
  const realModel = Object.getOwnPropertyDescriptor(proto, "model");

  const promptCalls = [];
  /** 每次 `prompt` 都被挂住；测试用 `releaseAll()` 放行（避免用例之间互相卡死）。 */
  const gates = [];
  proto.prompt = async function patched(text) {
    promptCalls.push({ text });
    // 复刻 Pi 的真实副作用：真实 `prompt` 会把 user 消息写进会话
    // （`testing.md` 2.25：不模拟就等于"测了打桩、没测配对"）
    this.sessionManager?.appendMessage?.({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    await new Promise((resolve) => { gates.push(resolve); });
  };
  Object.defineProperty(proto, "model", { get() { return undefined; }, configurable: true });

  const created = await createRoom({
    title: "P7-c 房间", projectId: "workspace", members: ["peer-b"],
    caller: { agentId: "peer-a", sessionId: rootSessionId },
  });
  assert.equal(created.ok, true, created.ok ? "" : `${created.code}: ${created.message}`);
  const room = created.room;

  const { server, base } = await startOn(home);

  const releaseAll = () => { const pending = gates.splice(0); for (const release of pending) release(); };
  /** 等这一轮真的开跑（占位起来 + prompt 被调用），避免"还没开始就断言"。 */
  const waitForPromptCall = async (count) => {
    for (let i = 0; i < 250; i += 1) {
      if (promptCalls.length >= count) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  };
  const cleanup = async () => {
    releaseAll();
    server.close();
    proto.prompt = realPrompt;
    if (realModel === undefined) delete proto.model;
    else Object.defineProperty(proto, "model", realModel);
  };

  return { home, base, room, rootSessionId, promptCalls, releaseAll, waitForPromptCall, cleanup };
};

/** 发一条房间消息。 */
const postRoomMessage = async (base, room, body) =>
  await fetch(`${base}/api/agents/peer-a/projects/${room.projectId}/rooms/${room.id}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });

/** 读房间消息文件（直接从盘上读：断言落盘，而不是断言接口自己返回什么）。 */
const messagesOnDisk = async (room) => readRoomMessages({ projectId: room.projectId, roomId: room.id });

/** 会话里的消息条数（从盘上的会话文件数）。 */
const sessionMessageCount = async (home, agentId, sessionId) => {
  const { readdir } = await import("node:fs/promises");
  const dir = join(home, "agents", agentId, "projects", "workspace", "sessions");
  const files = await readdir(dir).catch(() => []);
  const file = files.find((name) => name.includes(sessionId));
  if (file === undefined) return 0;
  const text = await readFile(join(dir, file), "utf8");
  return text.split("\n").filter((line) => {
    if (line.trim() === "") return false;
    try {
      const entry = JSON.parse(line);
      return entry.type === "message";
    } catch { return false; }
  }).length;
};

/* ══════════════════ 不 @：只落消息，不唤醒任何人（T-M1/M2） ══════════════════ */

test("T-M1 不 @ 的消息：落一条房间消息，mention 字段**不存在**", async () => {
  const { base, room, cleanup } = await setup();
  try {
    const response = await postRoomMessage(base, room, { text: "大家先看一下这个方案" });
    assert.equal(response.status, 202, `受理应 202（实际 ${response.status}）`);
    const body = await response.json();
    assert.equal(body.accepted, true);
    assert.ok(typeof body.messageId === "string" && body.messageId.startsWith("m-"), "回执要带 messageId");
    assert.equal(body.mention, undefined, "不 @ 时不带 mention（不是 null）");

    const onDisk = await messagesOnDisk(room);
    assert.equal(onDisk.length, 1, "盘上要有一条");
    assert.equal(onDisk[0].body, "大家先看一下这个方案");
    assert.equal(onDisk[0].authorKind, "user");
    assert.equal("mention" in onDisk[0], false, "不 @ 的消息 mention 必须**缺席**（不是 null）");
  } finally { await cleanup(); }
});

test("T-M2 不 @ 的消息**不唤醒任何 Agent**（running 集合前后相同）", async () => {
  /*
   * 这是 P7-c 最关键的一条（`08-房间模型` §5.3 R6：不 @ 只说话 → 不唤醒任何 Agent）。
   *
   * 判据用 `/api/runtime` 的 running 集合（用户能看到的那个事实），
   * 而不是"prompt 没被调用" —— 后者是内部细节，前者是契约。
   */
  const { base, room, promptCalls, cleanup } = await setup();
  try {
    const before = await (await fetch(`${base}/api/runtime`)).json();
    const response = await postRoomMessage(base, room, { text: "只是说一句" });
    assert.equal(response.status, 202);
    // 给后台留出"如果真有回合"的时间窗（真跑起来的话 prompt 会被调）
    await new Promise((resolve) => setTimeout(resolve, 200));
    const after = await (await fetch(`${base}/api/runtime`)).json();

    assert.deepEqual(
      (after.running ?? []).map((item) => item.sessionId).sort(),
      (before.running ?? []).map((item) => item.sessionId).sort(),
      "不 @ 不许启动任何会话",
    );
    assert.equal(promptCalls.length, 0, "不 @ 时不许调任何 prompt");
  } finally { await cleanup(); }
});

/* ══════════════════ 存储（T-M3/M4/M5/M6） ══════════════════ */

test("T-M3 多条消息按写入顺序可读回", async () => {
  const { base, room, cleanup } = await setup();
  try {
    for (const text of ["第一句", "第二句", "第三句"]) {
      const response = await postRoomMessage(base, room, { text });
      assert.equal(response.status, 202);
    }
    const onDisk = await messagesOnDisk(room);
    assert.deepEqual(onDisk.map((item) => item.body), ["第一句", "第二句", "第三句"], "顺序必须与写入一致");
  } finally { await cleanup(); }
});

test("T-M4 房间不存在 → 404 room_not_found，且不创建任何文件", async () => {
  const { base, room, home, cleanup } = await setup();
  try {
    const response = await fetch(
      `${base}/api/agents/peer-a/projects/${room.projectId}/rooms/r-nonexistent00/messages`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hi" }) },
    );
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "room_not_found");

    const { stat } = await import("node:fs/promises");
    const stray = await stat(join(home, "projects", "workspace", "rooms", "r-nonexistent00")).catch(() => undefined);
    assert.equal(stray, undefined, "失败路径不许在盘上留下目录");
  } finally { await cleanup(); }
});

test("T-M5 空文本 → 400 invalid_request，不写文件", async () => {
  const { base, room, cleanup } = await setup();
  try {
    for (const body of [{}, { text: "" }, { text: "   " }]) {
      const response = await postRoomMessage(base, room, body);
      assert.equal(response.status, 400, `${JSON.stringify(body)} 应 400（实际 ${response.status}）`);
      assert.equal((await response.json()).error.code, "invalid_request");
    }
    assert.equal((await messagesOnDisk(room)).length, 0, "被拒的请求不许留下消息");
  } finally { await cleanup(); }
});

test("T-M6 并发写 10 条：一条都不丢", async () => {
  /*
   * 只追加写（`appendFile`）本身是原子追加，但这条锁的是**端到端**：
   * 10 个并发请求经过路由 → 存储，最后盘上必须有 10 条。
   */
  const { base, room, cleanup } = await setup();
  try {
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) => postRoomMessage(base, room, { text: `并发 ${i}` })),
    );
    for (const response of responses) assert.equal(response.status, 202);
    const onDisk = await messagesOnDisk(room);
    assert.equal(onDisk.length, 10, `并发 10 条应全在（实测 ${onDisk.length}）`);
    const bodies = new Set(onDisk.map((item) => item.body));
    for (let i = 0; i < 10; i += 1) assert.ok(bodies.has(`并发 ${i}`), `并发 ${i} 丢了`);
  } finally { await cleanup(); }
});

/* ══════════════════ @ 路由（T-M7..T-M11） ══════════════════ */

test("T-M7 @X（成员，无会话）→ 新建一条会话并投递；房间消息带 mention", async () => {
  const { base, room, promptCalls, waitForPromptCall, cleanup } = await setup();
  try {
    // 前置：peer-b 现在没有任何会话（保证走"新建"分支）
    const before = await (await fetch(`${base}/api/agents/peer-b/projects/workspace/sessions`)).json();
    assert.equal((before.items ?? []).length, 0, "前置：peer-b 还没有会话");

    const response = await postRoomMessage(base, room, { text: "@peer-b 帮我看一下" });
    assert.equal(response.status, 202, `应 202（实际 ${response.status}：${await response.clone().text()}）`);
    const body = await response.json();
    assert.equal(body.mention.agentId, "peer-b");
    assert.equal(body.mention.via, "new", "第一次 @ 应该新建会话");
    assert.ok(typeof body.mention.sessionId === "string" && body.mention.sessionId !== "");
    assert.ok(typeof body.mention.turnId === "string" && body.mention.turnId !== "", "202 要带 turnId");

    assert.equal(await waitForPromptCall(1), true, "对端真的被叫起来（这一轮确实起了）");
    assert.equal(promptCalls.length, 1);

    const onDisk = await messagesOnDisk(room);
    assert.equal(onDisk.length, 1);
    assert.equal(onDisk[0].mention?.agentId, "peer-b");
    assert.equal(onDisk[0].mention?.sessionId, body.mention.sessionId);
    assert.equal(onDisk[0].mention?.via, "new");

    // 新会话要被记进房间（P7-b 的边界：只有新建才关联）
    const roomOnDisk = await readRoom(room.projectId, room.id);
    assert.ok(
      roomOnDisk.sessions.some((item) => item.sessionId === body.mention.sessionId),
      "这次新建的会话要出现在 room.sessions 里",
    );
  } finally { await cleanup(); }
});

test("T-M8 同一房间再 @X → **复用**同一条会话（mention.sessionId 不变）", async () => {
  const { base, room, releaseAll, cleanup } = await setup();
  try {
    const first = await (await postRoomMessage(base, room, { text: "@peer-b 第一条" })).json();
    assert.equal(first.mention.via, "new");
    releaseAll();   // 放行第一轮，让它结束（否则第二轮会 409）
    // 等这一轮收尾
    for (let i = 0; i < 250 && sessionBusyOf("peer-b", first.mention.sessionId); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const second = await (await postRoomMessage(base, room, { text: "@peer-b 第二条" })).json();
    assert.equal(second.mention.sessionId, first.mention.sessionId, "第二次 @ 必须复用同一条会话（R4）");
    assert.equal(second.mention.via, "reuse", "via 要说明它是复用的");
  } finally { await cleanup(); }
});

test("T-M9 连续 @X、@Y → 两条会话**各自**被启动", async () => {
  const { base, room, room: r, cleanup } = await setup();
  try {
    // 先把 peer-c 加进房间（第三个成员）
    const { addMember } = await import("../src/room.ts");
    await createAgent({ id: "peer-c", name: "Peer C" });
    const added = await addMember({ projectId: r.projectId, roomId: r.id, agentId: "peer-c" });
    assert.equal(added.ok, true);

    const x = await (await postRoomMessage(base, room, { text: "@peer-b 你来做 A" })).json();
    const y = await (await postRoomMessage(base, room, { text: "@peer-c 你来做 B" })).json();
    assert.notEqual(x.mention.sessionId, y.mention.sessionId, "两个不同的 Agent 不许落在同一条会话");
    assert.equal(x.mention.agentId, "peer-b");
    assert.equal(y.mention.agentId, "peer-c");

    const sessions = await (await fetch(`${base}/api/agents/peer-b/projects/workspace/sessions`)).json();
    assert.ok((sessions.items ?? []).length >= 1, "peer-b 那边要有会话");
    const sessionsC = await (await fetch(`${base}/api/agents/peer-c/projects/workspace/sessions`)).json();
    assert.ok((sessionsC.items ?? []).length >= 1, "peer-c 那边也要有会话");
  } finally { await cleanup(); }
});

test("T-M10 @ 非成员 → **不报错**，按普通文本落一条；不唤醒任何人", async () => {
  /*
   * `08-房间模型` §4.1 的边界：用户可能就是想写一个 `@` 字符。
   * 把"写错名字"升级成发送失败是**错误的失败归因**（api 2.3）。
   */
  const { base, room, promptCalls, cleanup } = await setup();
  try {
    const response = await postRoomMessage(base, room, { text: "@nobody 你在吗" });
    assert.equal(response.status, 202, `非成员的 @ 不该报错（实际 ${response.status}）`);
    const body = await response.json();
    assert.equal(body.mention, undefined, "非成员不产生 mention");

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(promptCalls.length, 0, "非成员不许被唤醒");

    const onDisk = await messagesOnDisk(room);
    assert.equal(onDisk.length, 1);
    assert.equal(onDisk[0].body, "@nobody 你在吗", "正文原样保留（包括那个 @）");
  } finally { await cleanup(); }
});

test("T-M11 @X 但 X 的会话正在跑 → 409 session_running，且**不写房间消息**", async () => {
  /*
   * 两点一起断：
   * ① 409 且提示写出三种出口（review §4 交付四问）；
   * ② **没发出去的事不许留痕**（P7-b 的 P2-2 同一条原则）—— 房间消息条数不变。
   */
  const { base, room, releaseAll, cleanup } = await setup();
  try {
    const first = await (await postRoomMessage(base, room, { text: "@peer-b 长活" })).json();
    // 等这一轮真的在跑
    for (let i = 0; i < 250 && !sessionBusyOf("peer-b", first.mention.sessionId); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(sessionBusyOf("peer-b", first.mention.sessionId), true, "前置：第一轮确实在跑");
    const countBefore = (await messagesOnDisk(room)).length;

    const second = await postRoomMessage(base, room, { text: "@peer-b 再来一条" });
    assert.equal(second.status, 409, `在跑时必须拒绝（实际 ${second.status}）`);
    const errorBody = await second.json();
    assert.equal(errorBody.error.code, "session_running");
    assert.match(errorBody.error.message, /等它跑完|插话|停止/, "提示要给出三种出口");

    assert.equal((await messagesOnDisk(room)).length, countBefore, "没发出去的 @ 不许留痕");
    releaseAll();
  } finally { await cleanup(); }
});

test("T-M12 显式传 mentionAgentId 是结构化输入：非成员 → 400 报错（不是静默当文本）", async () => {
  /*
   * 与 T-M10 的差别：`@nobody` 是**人写的文字**（写错了当文本）；
   * `mentionAgentId: "nobody"` 是**结构化输入**（P7-e 点成员头像走这条）——
   * 它表示"用户明确选了这个人"，选的人不在房间里就必须说清楚，不能静默降级。
   */
  const { base, room, cleanup } = await setup();
  try {
    const response = await postRoomMessage(base, room, { text: "你好", mentionAgentId: "nobody" });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, "invalid_request");
    assert.match(body.error.message, /nobody/, "报错要说清是哪个 Agent");
    assert.match(body.error.message, /peer-a/, "报错要列出房间里有谁（能行动）");
    assert.equal((await messagesOnDisk(room)).length, 0);
  } finally { await cleanup(); }
});

test("T-M13 GET：按 limit 取最后 N 条", async () => {
  const { base, room, cleanup } = await setup();
  try {
    for (let i = 0; i < 5; i += 1) {
      await postRoomMessage(base, room, { text: `第 ${i} 条` });
    }
    const all = await (await fetch(`${base}/api/agents/peer-a/projects/${room.projectId}/rooms/${room.id}/messages`)).json();
    assert.equal(all.items.length, 5);
    const tail = await (await fetch(`${base}/api/agents/peer-a/projects/${room.projectId}/rooms/${room.id}/messages?limit=2`)).json();
    assert.deepEqual(tail.items.map((item) => item.body), ["第 3 条", "第 4 条"], "limit 取的是**最后** N 条");
  } finally { await cleanup(); }
});

/* ══════════════════ P7-c 检视 r1 补的四条（reviewer 0005） ══════════════════ */

/**
 * 让一条会话**出现在 `sessionRowsOf` 里**（"用户已经有会话"的真实样子）。
 *
 * 两件事都得做，缺一样它就不在候选集里（实测，见 `evidence/p7c/dbg-m14.mjs`）：
 * ① **起名**：`pendingSessions` 会跳过没名字的待落盘会话（草稿不进列表）；
 * ② **追加一条消息**：Pi 要等第一条 user/assistant 才落盘，而 `scanSessionFile` 要求文件里
 *    有 `type:"session"` 头 —— 只有 `lifeos_peer` 标记的裸文件**没有头**，会被整份跳过。
 *
 * 这两步是夹具在复刻真实路径，不是被测逻辑的一部分。
 */
const makeVisibleSession = async (home, agentId, sessionId, text) => {
  nameSessionFromFirstMessage(agentId, sessionId, text);
  const state = await getSession(agentId, sessionId, home);
  assert.ok(state !== undefined, "前置：能拿到会话实例");
  state.session.sessionManager.appendMessage({
    role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
};

test("T-M14【P1-2】@ 复用一条**不在房间里**的会话 → 也要把它关联进房间（否则回复回不到房间）", async () => {
  /*
   * 抓什么缺陷（reviewer 0005 · P7-c 的 P1-2）：
   * 上一版只对 `via === "new"` 做 `attachSession`，理由是"复用的那条可能属于别的上下文、
   * 不该因为这次 @ 就搬进房间（与 P7-b 的 T-F2b 同一条边界）"。
   * **那个类比是错的**：两条边界的主体不同 ——
   *
   * | 动作 | 谁决定的 | 该不该进房间 |
   * |---|---|---|
   * | `ask`/`send` 复用 | Agent 自己（内部优化） | 不自动 |
   * | 用户在房间 `@X` | 用户明确做的 | **要**（否则他刚说的那句话的回复回不到房间） |
   *
   * 实测代价：复用一条不在房间里的会话 → `room.sessions` 不变 → P7-d 按 `room.sessions` 合并
   * 时间线时，X 的回复**不会**出现在房间里。
   *
   * 活性：把 `attachSession` 那段改回 `if (via === "new") { … }` → 本条红。
   */
  const { home, base, room, cleanup, releaseAll } = await setup();
  try {
    // 在房间**之外**建一条 peer-b 的会话（模拟"它之前跟用户聊过，但没进过这个房间"）
    const outside = await createSession("peer-b", process.cwd(), "workspace");
    await makeVisibleSession(home, "peer-b", outside, "之前跟用户聊过");
    const before = await readRoom(room.projectId, room.id);
    assert.equal(before.sessions.some((s) => s.sessionId === outside), false,
      "前置：这条会话确实**不在**房间里（否则这条用例测不到 attach 那一步）");

    const body = await (await postRoomMessage(base, room, { text: "@peer-b 你也在" })).json();
    assert.equal(body.mention.sessionId, outside, "前置：应当复用到那条房间外的会话");
    assert.equal(body.mention.via, "reuse", "前置：这条走的是复用分支");

    const after = await readRoom(room.projectId, room.id);
    const hit = after.sessions.find((s) => s.sessionId === outside);
    assert.ok(hit !== undefined,
      `复用之后必须把它关联进房间（实测 room.sessions=${after.sessions.map((s) => s.sessionId.slice(0, 8)).join(",")}）`
      + " —— 否则 P7-d 按 room.sessions 合并时间线时看不到这条回复");
    assert.equal(hit.via, "manual", "via 记 manual：它是被 @ 带进来的，不是工具发起的");
    assert.equal(hit.agentId, "peer-b", "owner 仍是 peer-b");
    releaseAll();
  } finally { await cleanup(); }
});

test("T-M15【P2-2】@X 优先落到用户↔X 的会话，不落到 A↔X 的 peer 会话", async () => {
  /*
   * 抓什么缺陷（reviewer 0005 · P7-c 的 P2-2）：
   * 上一版只取"最近活跃那条"。实测出现过：code 名下最近活跃的是 **arch↔code 的 peer 会话** →
   * 用户 @code 的话**落进了 arch↔code 的对话**，而不是用户↔code 那条。
   *
   * 而"能区分"这件事代码里早就有了：`sessionRowsOf` 返回的 row 里有 `peer: RowPeer | null`
   * （`session-rows.ts:53`），不用去扫会话文件。
   *
   * 活性：去掉 `rows.find((row) => row.peer === null)` 那半句 → 本条红（落到 peer 会话）。
   */
  const { home, base, room, cleanup, releaseAll } = await setup();
  try {
    const { peerConversation } = await import("../src/peer.ts");

    // ① 用户↔peer-b（较老）
    const userSide = await createSession("peer-b", process.cwd(), "workspace");
    await makeVisibleSession(home, "peer-b", userSide, "用户与 peer-b 的旧对话");
    // ② peer-a↔peer-b（较新 —— 让它的 lastActivityAt 更大，成为"最近活跃那条"）
    const peerCall = await peerConversation("peer-a", "peer-b", "workspace", home, { newSession: true });
    assert.equal(peerCall.ok, true, "前置：peer 会话要能建出来");
    await makeVisibleSession(home, "peer-b", peerCall.conversation.sessionId, "arch 与 code 的旧对话");

    // 前置自检：此刻"最近活跃那条"确实是一条 peer 会话，否则这条用例测不到优先级
    const rows = await sessionRowsOf("peer-b", "workspace");
    assert.equal(rows[0]?.peer?.id, "peer-a",
      "前置：最近活跃那条应当是有 peer 标记的（没有这条前置，本条会因为'本来就选对'而假绿）");

    const body = await (await postRoomMessage(base, room, { text: "@peer-b 你看看" })).json();
    assert.equal(body.mention.sessionId, userSide,
      `必须落到用户↔peer-b 那条（实测落到 ${String(body.mention.sessionId).slice(0, 8)}，`
      + `userSide=${userSide.slice(0, 8)} / peer=${peerCall.conversation.sessionId.slice(0, 8)}）`);
    releaseAll();
  } finally { await cleanup(); }
});

test("T-M16【P2-2 退化分支】只有 A↔X 的会话时，@X 复用那条（不强行新建）", async () => {
  /*
   * reviewer 明确说"退化分支我不反对，但要写明"。这条把那段退化**钉成契约**：
   * 与 peer-b 的会话**只剩** peer 会话时，@ 它仍然复用（送达优先），
   * 而不是因为"挑不到用户↔X 的"就新建一条 —— 后者会让同一个 Agent 在房间里出现两条互不相干的会话。
   *
   * 活性：把 `?? rows[0]` 去掉（只保留 `find(peer === null)`）→ 本条红（via 变成 new）。
   */
  const { home, base, room, cleanup, releaseAll } = await setup();
  try {
    const { peerConversation } = await import("../src/peer.ts");
    const peerCall = await peerConversation("peer-a", "peer-b", "workspace", home, { newSession: true });
    assert.equal(peerCall.ok, true);
    await makeVisibleSession(home, "peer-b", peerCall.conversation.sessionId, "只有这条 peer 会话");

    const body = await (await postRoomMessage(base, room, { text: "@peer-b 在吗" })).json();
    assert.equal(body.mention.via, "reuse", "只有 peer 会话时也该复用（送达优先），不强行新建");
    assert.equal(body.mention.sessionId, peerCall.conversation.sessionId);
    releaseAll();
  } finally { await cleanup(); }
});

test("T-M17【P2-1】`@peer-b.`（句号收尾）也要唤醒 —— token 不含点", async () => {
  /*
   * 抓什么（reviewer 0005 · P7-c 的 P2-1）：真实 agentId 的形态是 `^[a-z0-9][a-z0-9-]{0,63}$`
   * （`segments.ts:31`），**没有点**。而上一版把 `.` 也算进 token，于是「@code. 你看一下」
   * 这种句号收尾**不唤醒**（实测 `@code，` / `@code!` / `@code(` 都正常，只有 `.` 被吃掉）。
   * 那是用户在正常打字时的常见写法。
   *
   * 活性：把 token 正则改回 `[A-Za-z0-9._-]*` → 本条红。
   */
  const { base, room, cleanup, releaseAll } = await setup();
  try {
    const body = await (await postRoomMessage(base, room, { text: "@peer-b. 你看一下" })).json();
    assert.equal(body.mention?.agentId, "peer-b", "句号收尾的 @ 也要认（实测上一版它是普通文本）");
    releaseAll();
  } finally { await cleanup(); }
});

test("T-M18【P2-3】`resolveMentionTarget` 自己判成员（不靠调用方先判）", async () => {
  /*
   * 抓什么（reviewer 0005 · P7-c 的 P2-3）：
   * 上一版把"是不是成员"的判定放在**调用方**（`room-routes.ts`）里，函数自己不看。
   * 现在唯一调用方确实先判过，于是这道看起来重复；但第二个调用方（P7-e 的"指定 session 发送"、
   * P7-f 的多路同屏）会照抄"先判再调"而漏掉一次，后果是**给非成员发消息**。
   *
   * 这条**直接调函数**，不过 HTTP —— 它测的是"函数自己会不会拒绝"，
   * 走接口的话只能测到调用方那道闸（那是另一条，T-M12）。
   *
   * 活性：把函数里那段成员判定删掉 → 本条红（返回 ok:true 并给出一条 session 或 new）。
   */
  const { room, cleanup } = await setup();
  try {
    const { resolveMentionTarget } = await import("../src/room-mention.ts");
    const outsider = await resolveMentionTarget({ room, agentId: "peer-zzz" });
    assert.equal(outsider.ok, false, "非成员必须被函数自己拒绝（不能返回一个可用的 target）");
    assert.equal(outsider.code, "invalid_request");

    // 反面对照：真成员要能通过（否则上面那条会因为"谁都拒绝"而假绿）
    const insider = await resolveMentionTarget({ room, agentId: "peer-b" });
    assert.equal(insider.ok, true, "成员必须能通过：本条断言不能变成'函数拒绝一切'");
  } finally { await cleanup(); }
});

/* ══════════════════ P7-c 复审 r3 补的两条（reviewer 0005） ══════════════════ */

test("T-M25【P1-N2】重启后 @ 一条**只存在于磁盘**的会话 → 真的跑起来（不是 202 后静默丢弃）", async () => {
  /*
   * 抓什么缺陷（reviewer 0005 · P7-c r3 的 P1-N2）：
   *
   * ```
   * let sessionId = target.target.sessionId;      // 来自 sessionRowsOf()，读的是**磁盘**
   * const slot = reserveTurn(...);                // 只查内存忙标记 → 一定成功
   * const turn = runTurn(...);                    // 第一句查内存 → 没有 → 回 busy
   * ```
   *
   * 触发条件是**常态**，不是边角：房间里有会话是**上一个进程**建的（重启后第一次 @ 就命中）、
   * 或这条会话在本进程里从没被读过。用户看到 202 + 房间消息都在，被 @ 的人**什么都没收到**。
   *
   * 这条用例用"直接写盘造一条会话"来复刻"上一个进程建的会话"——它在新进程里就是这种形态：
   * 文件在、内存里没有。
   *
   * 活性：删掉 `room-routes.ts` 复用分支的 `getSession()` 那句 → 本条红
   * （磁盘 user 消息不增加、日志出现 `runTurn 回报 not_found`）。
   */
  const { home, base, room, releaseAll, cleanup, promptCalls, waitForPromptCall } = await setup();
  try {
    /*
     * 直接写盘（**不经过 createSession**，所以内存里没有它）：
     * 头 + 一条 user 消息 + 一个名字（`pendingSessions` 只跳过没名字的，落盘会话要有名字才像真的）。
     */
    const { mkdir, writeFile } = await import("node:fs/promises");
    const dir = join(home, "agents", "peer-b", "projects", "workspace", "sessions");
    await mkdir(dir, { recursive: true });
    const previousProcessSession = "01a216ff-0000-7000-8000-000000000001";
    const file = join(dir, `2026-11-26T00-00-00-000Z_${previousProcessSession}.jsonl`);
    const now = Date.now();
    await writeFile(file, [
      JSON.stringify({ type: "session", version: 3, id: previousProcessSession, timestamp: "2026-11-26T00:00:00.000Z", cwd: home }),
      JSON.stringify({ type: "message", id: "m1", parentId: previousProcessSession, timestamp: new Date(now - 60_000).toISOString(), message: { role: "user", content: [{ type: "text", text: "上一个进程里说的话" }] } }),
      JSON.stringify({ type: "session_info", timestamp: new Date(now - 60_000).toISOString(), name: "上一个进程的会话" }),
    ].join("\n") + "\n", "utf8");

    /*
     * 前置自检：内存里**没有**它。
     *
     * 用 `sessionCwd()`（只查内存 Map）而不是 `getSession()` —— 后者会**装载**它，
     * 于是"前置检查"本身就破坏了前提（第一版就是这么写的，结果这条用例永远测不到装载那一步，
     * 而且 `getSession()` 在只打桩了 `prompt` 的夹具里会走完整装载路径，把测试拖到超时被杀）。
     */
    const { sessionCwd } = await import("../src/agent-host.ts");
    assert.equal(sessionCwd("peer-b", previousProcessSession), undefined,
      "前置：内存里确实没有它（否则这条用例测不到'复用分支装载'）");

    const before = await sessionMessageCount(home, "peer-b", previousProcessSession);
    const response = await postRoomMessage(base, room, { text: "@peer-b 重启后还在吗" });
    const body = await response.json();
    assert.equal(body.mention?.via, "reuse", `应当复用那条已有会话（实测 ${JSON.stringify(body.mention)}）`);
    assert.equal(body.mention?.sessionId, previousProcessSession);

    // 关键断言：这一轮**真的跑了** —— prompt 被调用了（原型打桩记录的）
    assert.equal(await waitForPromptCall(1), true,
      "复用分支必须真的起一轮（上一版这里是'占位成功但 runTurn 回报 busy'）");
    assert.ok(promptCalls.length >= 1);

    // 兜底断言（与 prompt 调用互相独立）：磁盘上多出一条 user 消息
    const after = await sessionMessageCount(home, "peer-b", previousProcessSession);
    assert.ok(after > before, `那一轮必须真的写进会话（磁盘消息 ${before} → ${after}）`);
    releaseAll();
  } finally { await cleanup(); }
});

/* ── Task 0002 返工：过程块（RoomMessage.blocks）── */
test("RMB-2 agent 发言可带过程块：落盘读回同形；坏块整行判坏；空数组=缺席", async () => {
  const { base, home, room, cleanup } = await setup();
  try {
    const dir = join(home, "projects", "workspace", "rooms", room.id);
    // 直写文件（seed 的落盘路径；appendRoomMessage 的 HTTP 外壳不收 blocks）
    const good = {
      id: "m-blocks", at: new Date().toISOString(), authorKind: "agent", authorId: "peer-b",
      body: "看过了，结论如下",
      blocks: [
        { type: "thinking", text: "先核对成员条的数据源" },
        { type: "toolCall", name: "read", arguments: { path: "a.ts" }, result: "ok", durationMs: 1200 },
        { type: "text", text: "看过了，结论如下" },
      ],
    };
    await appendFile(join(dir, "messages.jsonl"), `${JSON.stringify(good)}\n`);
    const bad = { id: "m-bad", at: new Date().toISOString(), authorKind: "agent", authorId: "peer-b", body: "x", blocks: [{ type: "unknown" }] };
    await appendFile(join(dir, "messages.jsonl"), `${JSON.stringify(bad)}\n`);
    const empty = { id: "m-empty", at: new Date().toISOString(), authorKind: "agent", authorId: "peer-b", body: "y", blocks: [] };
    await appendFile(join(dir, "messages.jsonl"), `${JSON.stringify(empty)}\n`);
    const { items } = await (await fetch(`${base}/api/agents/peer-a/projects/workspace/rooms/${room.id}/messages`)).json();
    const found = items.find((m) => m.id === "m-blocks");
    assert.equal(found?.blocks?.length, 3, "好块读回同形");
    assert.equal(items.some((m) => m.id === "m-bad"), false, "未知 type 整行判坏（跳过）");
    const emptyMsg = items.find((m) => m.id === "m-empty");
    assert.equal(emptyMsg?.blocks, undefined, "空数组 = 缺席（不是 []）");
  } finally { await cleanup(); }
});
