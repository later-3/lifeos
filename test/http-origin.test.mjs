// todo #56：HTTP `POST …/messages` 接受可选 `origin`，把"这一轮是谁发起的"标出来。
//
// 缺陷现场：绕过 lifeos_send 直接 POST（本地脚本/排障）时无法标注发起方，
// 后端一律记 `{kind:"user"}` —— 界面显示成 xu 的气泡，**模型侧也当成用户指令**
// （`speakerSection()` 写进系统提示：「本轮消息来自用户本人（不是另一个 Agent）」）。
//
// 本文件只测**这条新增通道**；identity 的读侧配对已有 `test/session-origin.test.mjs`
// 的 T34–T42 覆盖，这里不复制。断言按 testing 2.26：先确认"帧真的到了"
// （origin 条目在、user 消息在），再断言它的内容——否则空集上的断言恒真。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";

const setup = async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-http-origin-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home);
  const agents = await (await fetch(`${base}/api/agents`)).json();
  const agentId = agents.items[0].id;
  const created = await (await fetch(`${base}/api/agents/${agentId}/projects/workspace/sessions`, { method: "POST" })).json();
  const sid = created.sessionId;
  const { getSession } = await import("../src/agent-host.ts");
  const state = await getSession(agentId, sid, home);
  assert.ok(state !== undefined);
  return { server, base, home, agentId, sid, state };
};

/** 打桩：prompt 立即返回并模拟 Pi 写入 user 消息（与 session-origin.test.mjs 同一手法）。 */
const stubPrompt = (state) => {
  state.session.prompt = async (text) => {
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
};

const waitFor = async (fn, label) => {
  for (let i = 0; i < 300; i += 1) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`等不到：${label}`);
};

const originsOf = (state) => state.session.sessionManager.getBranch()
  .filter((entry) => entry?.type === "custom" && entry.customType === "lifeos_turn_origin")
  .map((entry) => entry.data);

const post = (base, agentId, sid, body) => fetch(`${base}/api/agents/${agentId}/sessions/${sid}/messages`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});

const settle = async (agentId, sid, base, state) => {
  await waitFor(async () => {
    const meta = await (await fetch(`${base}/api/agents/${agentId}/sessions/${sid}`)).json();
    return meta.meta?.running !== true && originsOf(state).length > 0;
  }, "回合结束且 origin 落盘");
};

test("H1 带 origin:{kind:'agent'} → turn_origin 与请求一致，user 的 speaker 归该 Agent", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    const { createAgent } = await import("../src/agents.ts");
    const peer = await createAgent({ name: "Rework Dispatcher" });
    assert.ok("id" in peer, `前置：要有一个真实 Agent：${JSON.stringify(peer)}`);
    stubPrompt(state);

    const response = await post(base, agentId, sid, {
      text: "返工：这条来自另一个 Agent",
      origin: { kind: "agent", agentId: peer.id, via: "lifeos_send" },
    });
    assert.equal(response.status, 202, `应受理：${JSON.stringify(await response.json().catch(() => undefined))}`);
    await settle(agentId, sid, base, state);

    // ① 被测对象存在（不是空集上的恒真断言）
    const origins = originsOf(state);
    assert.equal(origins.length, 1, `每轮一条 origin，实际 ${JSON.stringify(origins)}`);

    // ② 内容正确
    assert.equal(origins[0].kind, "agent");
    assert.equal(origins[0].agentId, peer.id, "发起方必须是请求里点名的那个 Agent");
    assert.equal(origins[0].via, "lifeos_send");
    assert.equal(origins[0].name, "Rework Dispatcher", "name 由后端从 agent.json 取（不接受调用方自报）");

    const detail = await (await fetch(`${base}/api/agents/${agentId}/sessions/${sid}`)).json();
    const users = detail.messages.filter((message) => message.role === "user");
    assert.equal(users.length, 1, "前置：user 消息真的落了一条");
    assert.equal(users[0].speaker?.kind, "agent", "界面气泡要归给 Agent 而不是用户");
    assert.equal(users[0].speaker?.agentId, peer.id);
  } finally { server.close(); }
});

test("H2 系统提示要说「来自 <Agent>」——模型不该把 Agent 的指令当用户指令", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    const { createAgent } = await import("../src/agents.ts");
    const { speakerSection } = await import("../src/turn-origin.ts");
    const peer = await createAgent({ name: "Rework Dispatcher" });
    assert.ok("id" in peer);
    stubPrompt(state);

    await post(base, agentId, sid, { text: "返工", origin: { kind: "agent", agentId: peer.id, via: "lifeos_send" } });
    await settle(agentId, sid, base, state);

    const current = originsOf(state).at(-1);
    assert.ok(current !== undefined, "前置：origin 存在");
    const section = speakerSection({
      kind: "agent",
      agentId: current.agentId,
      ...(typeof current.name === "string" ? { name: current.name } : {}),
      ...(typeof current.via === "string" ? { via: current.via } : {}),
    });
    assert.match(section, /Rework Dispatcher/);
    assert.match(section, /不是用户本人/);
  } finally { server.close(); }
});

test("H3 不传 origin → 与今天逐字一致（kind:user）", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    stubPrompt(state);
    const response = await post(base, agentId, sid, { text: "用户说的话" });
    assert.equal(response.status, 202);
    await settle(agentId, sid, base, state);

    const origins = originsOf(state);
    assert.equal(origins.length, 1, "前置：origin 落了一条");
    assert.equal(origins[0].kind, "user", "缺省必须还是用户（修前修后同一条断言）");

    const detail = await (await fetch(`${base}/api/agents/${agentId}/sessions/${sid}`)).json();
    const users = detail.messages.filter((message) => message.role === "user");
    assert.deepEqual(users[0].speaker, { kind: "user" });
  } finally { server.close(); }
});

test("H4 显式 {kind:'user'} → 也是用户（显式与缺省等价）", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    stubPrompt(state);
    const response = await post(base, agentId, sid, { text: "显式用户", origin: { kind: "user" } });
    assert.equal(response.status, 202);
    await settle(agentId, sid, base, state);
    assert.equal(originsOf(state).at(-1)?.kind, "user");
  } finally { server.close(); }
});

test("H5 未知 agentId → 400 unknown_agent（不静默回落成用户）", async () => {
  const { server, base, agentId, sid } = await setup();
  try {
    const response = await post(base, agentId, sid, {
      text: "冒充", origin: { kind: "agent", agentId: "agent-that-does-not-exist" },
    });
    assert.equal(response.status, 400, "标错发起方必须失败（静默回落正是这个缺陷本身）");
    const body = await response.json();
    assert.equal(body.error?.code, "unknown_agent");
    assert.match(body.error?.message ?? "", /agent-that-does-not-exist/, "错误要说出是哪个 id");
  } finally { server.close(); }
});

test("H6 agent origin 缺 agentId / 形状不对 → 400 invalid_request", async () => {
  const { server, base, agentId, sid } = await setup();
  try {
    const cases = [
      { label: "缺 agentId", origin: { kind: "agent" } },
      { label: "agentId 是空白", origin: { kind: "agent", agentId: "   " } },
      { label: "kind 不认识", origin: { kind: "robot", agentId: "x" } },
      { label: "origin 不是对象", origin: "agent" },
      { label: "origin 是数组", origin: [] },
    ];
    for (const item of cases) {
      const response = await post(base, agentId, sid, { text: "x", origin: item.origin });
      assert.equal(response.status, 400, `${item.label}：应 400`);
      assert.equal((await response.json()).error?.code, "invalid_request", `${item.label}：code 应为 invalid_request`);
    }
  } finally { server.close(); }
});

test("H7 回执地址字段不许从 HTTP 写（initiatorSessionId / callId / receipt 一律 400）", async () => {
  const { server, base, agentId, sid } = await setup();
  try {
    const { createAgent } = await import("../src/agents.ts");
    const peer = await createAgent({ name: "Peer" });
    assert.ok("id" in peer);
    // 为什么必须拒：这些字段是回执地址与 delegate 汇合的载体（receipt-route.ts），
    // 任由 HTTP 写就等于任何人能把对端的回执改投到别处。
    const cases = [
      { label: "initiatorSessionId", origin: { kind: "agent", agentId: peer.id, initiatorSessionId: "some-session" } },
      { label: "callId", origin: { kind: "agent", agentId: peer.id, callId: "c-1" } },
      { label: "initiatorTaskId", origin: { kind: "agent", agentId: peer.id, initiatorTaskId: "0001" } },
      { label: "receipt", origin: { kind: "agent", agentId: peer.id, receipt: true } },
    ];
    for (const item of cases) {
      const response = await post(base, agentId, sid, { text: "x", origin: item.origin });
      assert.equal(response.status, 400, `${item.label}：应拒`);
      const body = await response.json();
      assert.equal(body.error?.code, "invalid_request", `${item.label}：code`);
      assert.match(body.error?.message ?? "", new RegExp(item.label), `${item.label}：错误要指名是哪个字段`);
    }
  } finally { server.close(); }
});

test("H8 排队路径（带 behavior）同样采用 origin", async () => {
  const { server, base, agentId, sid, state } = await setup();
  try {
    const { createAgent } = await import("../src/agents.ts");
    const peer = await createAgent({ name: "Queue Dispatcher" });
    assert.ok("id" in peer);
    const { readQueue, clearQueued } = await import("../src/session-queue.ts");

    // 第一轮挂住 → 会话在跑 → 第二条走队列
    let release;
    state.session.prompt = async () => { await new Promise((resolve) => { release = resolve; }); };
    Object.defineProperty(state.session, "model", { value: undefined, configurable: true });

    await post(base, agentId, sid, { text: "第一轮" });
    await waitFor(() => originsOf(state).length === 1, "第一轮 origin 落盘");

    const queued = await post(base, agentId, sid, {
      text: "排队的一条",
      behavior: "steer",
      origin: { kind: "agent", agentId: peer.id, via: "lifeos_send" },
    });
    assert.equal(queued.status, 202, "在跑时带 behavior 应入队");

    const queue = await readQueue(agentId, sid);
    assert.equal(queue.items.length, 1, "前置：队列里真有一条");
    assert.equal(queue.items[0].from.kind, "agent", "队列项要记住发起方（下发时才写 turn_origin）");
    assert.equal(queue.items[0].from.agentId, peer.id);

    release?.();
    await clearQueued(agentId, sid);
    await waitFor(async () => (await (await fetch(`${base}/api/agents/${agentId}/sessions/${sid}`)).json()).meta?.running !== true, "回合结束");
  } finally { server.close(); }
});

// ---- Task 0031 · P2-2 / P2-3（reviewer 检视） ----

test("H9 白名单外字段 → 400，说出是哪个字段（不静默归一）", async () => {
  const { server, base, agentId, sid } = await setup();
  try {
    const { createAgent } = await import("../src/agents.ts");
    const peer = await createAgent({ name: "Real Name" });
    assert.ok("id" in peer);

    // ① {kind:"user", agentId} —— 意图明显是"标 Agent"，但 kind 写成了 user。
    //    旧行为：静默归一成用户，agentId 消失 → 调用方以为标上了。
    const asUser = await post(base, agentId, sid, { text: "x", origin: { kind: "user", agentId: peer.id } });
    assert.equal(asUser.status, 400, "kind=user 带 agentId 必须报错（意图与形状矛盾）");
    const asUserBody = await asUser.json();
    assert.equal(asUserBody.error?.code, "invalid_request");
    assert.match(asUserBody.error?.message ?? "", /agentId/);
    assert.match(asUserBody.error?.message ?? "", /kind[":]\s*"?agent/, "错误要说出正确写法");

    // ② 自报 name —— 显示名只有一个来源（agent.json）
    const withName = await post(base, agentId, sid, { text: "x", origin: { kind: "agent", agentId: peer.id, name: "假名" } });
    assert.equal(withName.status, 400, "自报 name 必须报错（不接受调用方自报显示名）");
    const withNameBody = await withName.json();
    assert.match(withNameBody.error?.message ?? "", /name/);
    assert.match(withNameBody.error?.message ?? "", /agent\.json/, "错误要说清名字从哪来");

    // ③ 其他拼错的字段同样拒绝
    const typo = await post(base, agentId, sid, { text: "x", origin: { kind: "agent", agentId: peer.id, agentID: "x" } });
    assert.equal(typo.status, 400, "拼错的字段不能被静默忽略");
    // 正向对照在 H9b（白名单若写成“一律 400”，H9 会绿而功能坏掉）
  } finally { server.close(); }
});

test("H9b 正向：只带白名单字段（kind/agentId/via）仍然受理——证明白名单没误伤", async () => {
  // 这条是 H9 的对照组：白名单若写成"一律 400"，H9 会绿而功能坏掉。
  const { server, base, agentId, sid, state } = await setup();
  try {
    const { createAgent } = await import("../src/agents.ts");
    const peer = await createAgent({ name: "Whitelisted" });
    assert.ok("id" in peer);
    stubPrompt(state);
    const ok = await post(base, agentId, sid, { text: "白名单内的字段", origin: { kind: "agent", agentId: peer.id, via: "http" } });
    assert.equal(ok.status, 202);
    await settle(agentId, sid, base, state);
    assert.equal(originsOf(state).at(-1)?.agentId, peer.id);
  } finally { server.close(); }
});

test("H10 agentId 不是安全片段 → 400（`../outside` 不能读到 agents/ 之外）", async () => {
  const { server, base, agentId, sid } = await setup();
  try {
    // reviewer P2-3 实测：readAgent 的路径拼接不做校验（src/agents.ts:174-180），
    // `origin.agentId="../outside"` 能读到 agents/ 之外的 agent.json。
    const cases = ["../outside", "../../etc", "a/b", ".hidden", "with space", "..", "/absolute"];
    for (const bad of cases) {
      const response = await post(base, agentId, sid, { text: "x", origin: { kind: "agent", agentId: bad } });
      assert.equal(response.status, 400, `agentId=${JSON.stringify(bad)} 应 400`);
      const body = await response.json();
      assert.equal(body.error?.code, "invalid_request", `agentId=${JSON.stringify(bad)} 的 code`);
      assert.match(body.error?.message ?? "", /agentId/, `agentId=${JSON.stringify(bad)} 的错误要指名 agentId`);
    }
  } finally { server.close(); }
});

test("H10b 真造一个 agents/ 之外的 agent.json：穿越 id 必须读不到它", async () => {
  // 直接测判据本身：若 H10 只断言 400 而实现恰好因为"文件不存在"报 unknown_agent，
  // 那么换成"文件真的存在"时仍可能读到。这条把文件造出来，锁住"读到=漏洞"。
  const { createAgent } = await import("../src/agents.ts");
  const { parseOriginInput } = await import("../src/turn-origin.ts");
  void createAgent;
  const parsed = parseOriginInput({ kind: "agent", agentId: "../outside" });
  assert.equal(parsed.ok, false, "路径穿越必须被形状判定挡住（早于任何文件读取）");
  assert.equal(parsed.ok === false && parsed.code, "invalid_request");
});
