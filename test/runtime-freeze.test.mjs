// T0：冻结闸与运行态自报（f-f3audtcicjkp/0001 · 任务书 P0 §6）。
//
// 冻结 = 装在唯一准入点 `reserveTurn` 上的瞬时闸：置位后任何入口都起不了新一轮，
// 在跑的照常跑完；60 秒不说解冻自己恢复（借用排空的 TTL，不自创）。
//
// 全部不依赖真模型（testing 2.25 三杆：挂起 / 失败 / 观察）。
// 活性：把 `reserveTurn` 里的冻结判断注释掉 → T0-3 / T0-6 / T0-8 / T0-10 必红。
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import {
  DRAIN_TTL_MS, FREEZE_TTL_MS, bootId, expireFreezeIfStale, frozenForMs, isFrozen, releaseId, setFrozen,
} from "../src/session-runtime.ts";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询直到条件成立（后台回合与日志写入都是异步的）。 */
async function waitFor(fn, label, tries = 300) {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return;
    await sleep(20);
  }
  throw new Error(`等不到：${label}`);
}

afterEach(() => { setFrozen(false); });

/** 全新家目录 + 起真实服务（真实 HTTP，不是直接调 handler）。 */
async function newServer() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-freeze-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home);
  return { home, server, base };
}

/** 用真实 HTTP 建一条会话（与 queue-dispatch 夹具同一手法）。 */
async function createSessionViaHttp(base) {
  const agents = await (await fetch(`${base}/api/agents`)).json();
  const agentId = agents.items[0].id;
  const created = await (await fetch(`${base}/api/agents/${agentId}/projects/workspace/sessions`, { method: "POST" })).json();
  return { agentId, sessionId: created.sessionId };
}

/**
 * 把 `session.prompt` 换成记录器（观察杆）+ 可选挂起杆。
 * `hang: true` 时这一轮停在 prompt 里，直到 `release()`。
 */
async function stubPrompt(agentId, sessionId, home, options = {}) {
  const { getSession } = await import("../src/agent-host.ts");
  const state = await getSession(agentId, sessionId, home);
  assert.ok(state !== undefined, "夹具：会话必须能装载");
  const prompts = [];
  let releases = [];
  let entered;
  const inPrompt = new Promise((resolve) => { entered = resolve; });
  state.session.prompt = async (text) => {
    prompts.push(text);
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    entered();
    if (options.hang === true) await new Promise((resolve) => { releases.push(resolve); });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
  return {
    state,
    prompts,
    inPrompt,
    release: () => { const list = releases; releases = []; for (const resolve of list) resolve(); },
  };
}

async function postMessage(base, agentId, sessionId, text) {
  const response = await fetch(`${base}/api/agents/${agentId}/sessions/${sessionId}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }),
  });
  return { status: response.status, body: await response.json() };
}

const freeze = (base) => fetch(`${base}/api/runtime/freeze`, { method: "POST" });
/** 带 ttlMs 的冻结（真实 HTTP body）。 */
const freezeWith = (base, body) => fetch(`${base}/api/runtime/freeze`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const unfreeze = (base) => fetch(`${base}/api/runtime/unfreeze`, { method: "POST" });
const runtimeOf = async (base) => (await fetch(`${base}/api/runtime`)).json();

/** 读 backend 日志里 temp home 的全部行（按天分文件，逐行拼）。 */
async function backendRows(home) {
  const dir = join(home, "logs");
  const files = await readdir(dir).catch(() => []);
  const rows = [];
  for (const file of files) {
    if (!/^backend-.*\.jsonl$/.test(file)) continue;
    const text = await readFile(join(dir, file), "utf8").catch(() => "");
    for (const line of text.trim().split("\n")) {
      if (line === "") continue;
      try { rows.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
    }
  }
  return rows;
}

// —— T0-1 / T0-2：纯函数（与排空同形的状态 + 自失效）——

test("T0-1 置位/查询/诊断时长：setFrozen(true) 后 isFrozen 为真且 frozenForMs 是数；解冻后复原", () => {
  assert.equal(isFrozen(), false, "前置：默认未冻结");
  setFrozen(true);
  try {
    assert.equal(isFrozen(), true);
    assert.equal(typeof frozenForMs(), "number", "诊断时长要与 drainingForMs 同形");
  } finally { setFrozen(false); }
  assert.equal(isFrozen(), false);
  assert.equal(frozenForMs(), undefined);
});

test("T0-2 冻结自失效借用排空的 60 秒：未到不动、到了清除并返回时长、没冻结是空操作", () => {
  assert.equal(FREEZE_TTL_MS, DRAIN_TTL_MS, "协议 §3.13：冻结的 TTL 必须借排空的值，不自创");
  setFrozen(false);
  assert.equal(expireFreezeIfStale(Date.now() + FREEZE_TTL_MS * 5), undefined, "没冻结时是空操作");

  setFrozen(true);
  try {
    assert.equal(expireFreezeIfStale(Date.now() + FREEZE_TTL_MS - 1000), undefined, "未到 TTL 不动");
    const expiredFor = expireFreezeIfStale(Date.now() + FREEZE_TTL_MS + 1000);
    assert.ok(expiredFor !== undefined && expiredFor > FREEZE_TTL_MS, "到期应返回已冻结时长");
    assert.equal(isFrozen(), false, "到期后必须恢复受理");
  } finally { setFrozen(false); }
});

// —— T0-2b：可选的 ttlMs（2026-12-18 · Task 0070：多端切换需要“非活跃端长期冻结”）——

test("T0-2b ttlMs=0 不自动过期；显式 ttlMs 到点才过期；缺省仍是 60 秒", () => {
  // 0 = 不自动过期（切换工具冻非活跃端用）：跑十天也不摘
  setFrozen(true, 0);
  try {
    assert.equal(expireFreezeIfStale(Date.now() + 10 * 24 * 60 * 60 * 1000), undefined, "ttlMs=0 必须永不自动解冻");
    assert.equal(isFrozen(), true);
  } finally { setFrozen(false); }
  // 显式短 TTL：到点就过期（不是只认 60s）
  setFrozen(true, 200);
  try {
    assert.equal(expireFreezeIfStale(Date.now() + 100), undefined, "未到 200ms 不动");
    assert.ok(expireFreezeIfStale(Date.now() + 400) !== undefined, "过了 200ms 必须过期");
  } finally { setFrozen(false); }
  // 缺省不变：仍是 60 秒（旧 drain 语义不动）
  setFrozen(true);
  try {
    assert.equal(expireFreezeIfStale(Date.now() + FREEZE_TTL_MS - 1000), undefined);
    assert.ok(expireFreezeIfStale(Date.now() + FREEZE_TTL_MS + 1000) !== undefined);
  } finally { setFrozen(false); }
});

// —— T0-3 / T0-10：真实服务 + 真实 HTTP ——

test("T0-3 冻结后发消息 → 503 backend_draining；解冻后同一条消息 202（真实入口）", async () => {
  const { home, server, base } = await newServer();
  try {
    const { agentId, sessionId } = await createSessionViaHttp(base);
    await stubPrompt(agentId, sessionId, home);

    const frozen = await freeze(base);
    assert.equal(frozen.status, 200);
    assert.equal((await frozen.json()).frozen, true);

    const rejected = await postMessage(base, agentId, sessionId, "冻结期间发的");
    assert.equal(rejected.status, 503, "冻结期间不受理新回合");
    assert.equal(rejected.body.error.code, "backend_draining", "与排空同一个码（前端不用改）");
    assert.doesNotMatch(rejected.body.error.message, /开发热更新/, "文案改成不分场景的说法");

    assert.equal((await unfreeze(base)).status, 200);
    const accepted = await postMessage(base, agentId, sessionId, "解冻之后发的");
    assert.equal(accepted.status, 202, "解冻后同一条消息能正常起");
    assert.match(accepted.body.turnId, /\S+/, "202 带回 turnId");
  } finally { server.close(); }
});

test("T0-10 冻结时 dispatchToSession 给 backend_draining（HTTP 回 503 而不是 409）", async () => {
  const { home, server, base } = await newServer();
  try {
    const { agentId, sessionId } = await createSessionViaHttp(base);
    await stubPrompt(agentId, sessionId, home);

    setFrozen(true);
    // ① 投递链本身：占位失败且此刻冻结 → 新结局，不是 409 的「打架」
    const { dispatchToSession } = await import("../src/session-dispatch.ts");
    const direct = await dispatchToSession({ agentId, sessionId, text: "冻结时直调" });
    assert.equal(direct.ok, false);
    if (!direct.ok) {
      assert.equal(direct.code, "backend_draining", "冻结不是「打架」，不该报 session_running");
    }
    // ② 真实 HTTP：同一条链映射成 503
    const response = await postMessage(base, agentId, sessionId, "冻结时发 HTTP");
    assert.equal(response.status, 503, "HTTP 冻结 → 503（不是 409）");
    assert.equal(response.body.error.code, "backend_draining");
  } finally { server.close(); }
});

// —— T0-4：60 秒自愈（真实服务 + 可注入时钟）——

test("T0-4 冻结超过 TTL 自动恢复：下一个请求被受理，且有一条 error 级日志", async (t) => {
  const { home, server, base } = await newServer();
  try {
    const { agentId, sessionId } = await createSessionViaHttp(base);
    await stubPrompt(agentId, sessionId, home);

    await freeze(base);
    assert.equal((await runtimeOf(base)).frozen, true);

    // 可注入时钟：只 mock Date（不动 setTimeout），把"现在"拨过 TTL。
    // 先取真实时刻：enable 之后 Date.now() 从 0 起算，直接用会算出负的已冻结时长。
    const realNow = Date.now();
    t.mock.timers.enable({ apis: ["Date"] });
    t.mock.timers.setTime(realNow + FREEZE_TTL_MS + 1000);
    try {
      const accepted = await postMessage(base, agentId, sessionId, "TTL 到了之后发的");
      assert.equal(accepted.status, 202, "过了 TTL，下一个请求必须被受理");
    } finally { t.mock.timers.reset(); }

    assert.equal((await runtimeOf(base)).frozen, false, "自失效之后状态也要复原");
    await waitFor(
      async () => (await backendRows(home)).some((row) => row.level === "error" && row.module === "session-runtime" && row.fn === "expireFreezeIfStale"),
      "冻结超时写 error 级日志",
    );
  } finally { server.close(); }
});

// —— T0-5：运行态自报四个字段 ——

test("T0-5 GET /api/runtime 自报 starting / bootId / frozen / releaseId（releaseId 只回显）", async () => {
  const { server, base } = await newServer();
  try {
    delete process.env.LIFEOS_RELEASE_ID;
    const before = await runtimeOf(base);
    assert.ok(Array.isArray(before.starting), "starting 与 running 同形：数组，不是裸数字");
    assert.equal(typeof before.bootId, "string");
    assert.match(before.bootId, /^[0-9a-f-]{36}$/i, "bootId 是 randomUUID，用来区分重启前后");
    assert.equal(before.frozen, false);
    assert.equal(before.releaseId, null, "没设 LIFEOS_RELEASE_ID 就是 null（只回显，不判断）");

    const again = await runtimeOf(base);
    assert.equal(again.bootId, before.bootId, "同一进程 bootId 不变");

    process.env.LIFEOS_RELEASE_ID = "rel-test-1";
    assert.equal((await runtimeOf(base)).releaseId, "rel-test-1", "设了就原样回显");
  } finally {
    delete process.env.LIFEOS_RELEASE_ID;
    server.close();
  }
});

// —— T0-7：已受理未开跑被计入 ——

test("T0-7 已占位未开跑计入 starting：与冻结响应里的数一致", async () => {
  const { server, base } = await newServer();
  try {
    const { reserveTurn } = await import("../src/agent-host.ts");
    const slot = reserveTurn("lifeosagent", "s-starting");
    assert.ok(slot !== undefined, "前置：占位成功（这条会话不在跑）");
    try {
      const runtime = await runtimeOf(base);
      assert.equal(runtime.starting.length, 1, "已受理未开跑必须出现在 starting 里");
      assert.deepEqual(runtime.starting[0], { agentId: "lifeosagent", sessionId: "s-starting" });

      const frozen = await (await freeze(base)).json();
      assert.equal(frozen.starting, 1, "冻结响应里的数就是冻结生效之后的数");
      assert.equal(frozen.running, 0);
    } finally { slot.release(); }
    assert.deepEqual((await runtimeOf(base)).starting, [], "释放后不再计入");
  } finally {
    setFrozen(false);
    server.close();
  }
});

// —— T0-9：冻结不打断在跑的回合 ——

test("T0-9 冻结不杀在跑的回合：挂起 → 冻结 → 放行 → 回合终态与落盘都在", async () => {
  const { home, server, base } = await newServer();
  try {
    const { agentId, sessionId } = await createSessionViaHttp(base);
    const stub = await stubPrompt(agentId, sessionId, home, { hang: true });

    const started = await postMessage(base, agentId, sessionId, "冻结前开始的一轮");
    assert.equal(started.status, 202);
    await stub.inPrompt;

    const frozen = await (await freeze(base)).json();
    assert.equal(frozen.running, 1, "在跑的回合照常在跑，冻结不打断它");

    stub.release();
    const { sessionBusyOf, turnLastOf } = await import("../src/agent-host.ts");
    await waitFor(() => !sessionBusyOf(agentId, sessionId), "回合收尾");

    const last = await turnLastOf(agentId, sessionId);
    assert.equal(last.turn?.state, "done", "回合的终态事件必须落定");

    // 落盘：会话 JSONL 里能看到这一轮的 user 消息
    const dir = join(home, "agents", agentId, "projects", "workspace", "sessions");
    const files = await readdir(dir);
    const file = files.find((name) => name.includes(sessionId));
    assert.ok(file !== undefined, "会话文件必须存在");
    const text = await readFile(join(dir, file), "utf8");
    assert.match(text, /冻结前开始的一轮/, "回合内容必须落盘");
  } finally {
    setFrozen(false);
    server.close();
  }
});

// —— T0-6：Agent 间投递（lifeos_send · 新会话路径）——

/** send-contract 的 fullHome 夹具：两个 Agent + 默认 Task（lifeos_send 的校验要用）。 */
async function fullHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-freeze-send-"));
  if ((await installHome(process.cwd(), home)).status !== "installed") throw new Error("夹具要求全新家目录");
  process.env.LIFEOS_HOME = home;
  const { createAgent } = await import("../src/agents.ts");
  await createAgent({ id: "arch", name: "arch" });
  await createAgent({ id: "coder", name: "coder" });
  const { createSession } = await import("../src/agent-host.ts");
  const archSessionId = await createSession("arch", process.cwd(), "workspace");
  await createSession("coder", process.cwd(), "workspace");
  return { home, archSessionId };
}

test("T0-6 冻结期间 lifeos_send（新会话）→ 消息进队列文件、没有起跑；解冻后 resumeQueue 能发出", async () => {
  const { home, archSessionId } = await fullHome();
  try {
    const { createAgentTools } = await import("../src/agent-tools.ts");
    const { sessionBusyOf } = await import("../src/agent-host.ts");
    const { readQueue } = await import("../src/session-queue.ts");

    const tools = createAgentTools({ agentId: "arch", projectId: "workspace", sessionId: archSessionId });
    const send = tools.find((tool) => tool.name === "lifeos_send");
    assert.ok(send !== undefined, "前置：send 工具存在");

    setFrozen(true);
    const sent = await send.execute("t0-6", {
      agent: "coder", message: "冻结期间派活", session: { kind: "new" },
      projectId: "workspace", featureId: "f-default", task: { kind: "one", taskId: "0001" }, receipt: "required",
    });
    assert.equal(sent.details.queued, true, "冻结时 reserveTurn 失败 → 走补偿进队");

    const target = sent.details.sessionId;
    const queued = (await readQueue("coder", target)).items;
    assert.equal(queued.length, 1, "消息必须真的落盘进队列，不能谎报已投递");
    assert.equal(queued[0].text, "冻结期间派活");
    assert.equal(sessionBusyOf("coder", target), false, "没有起跑");

    // 解冻后手动续发：这一条真的开跑（prompt 打桩，不调模型）
    setFrozen(false);
    const stub = await stubPrompt("coder", target, home);
    const { resumeQueue } = await import("../src/agent-host.ts");
    const resumed = await resumeQueue("coder", target);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.sent, true, "解冻后 resumeQueue 能把队首发出去");
    await waitFor(async () => stub.prompts.includes("冻结期间派活"), "那一轮真的开跑");
  } finally {
    setFrozen(false);
  }
});

// —— T0-8：队列下发（回合结束触发）在冻结时放回队首并留通知 ——

test("T0-8 冻结期间回合结束触发队列下发 → 那一条被放回队首并写通知，不丢", async () => {
  const { home, server, base } = await newServer();
  try {
    const { agentId, sessionId } = await createSessionViaHttp(base);
    const stub = await stubPrompt(agentId, sessionId, home);
    const { enqueue, readQueue } = await import("../src/session-queue.ts");
    await enqueue(agentId, sessionId, { text: "排队等冻结过去", from: { kind: "user" } });

    setFrozen(true);
    const { dispatchPendingAfterTurn } = await import("../src/queue-dispatch.ts");
    const sent = await dispatchPendingAfterTurn({ agentId, sessionId, ending: "done" });
    assert.equal(sent, 0, "冻结时下发失败");

    const items = (await readQueue(agentId, sessionId)).items;
    assert.equal(items.length, 1, "消息被放回队首，不丢");
    assert.equal(items[0]?.text, "排队等冻结过去");
    assert.deepEqual(stub.prompts, [], "没有起跑");

    const { readNotices } = await import("../src/notices.ts");
    const notices = (await readNotices(agentId)).items;
    assert.ok(notices.some((notice) => notice.kind === "queue_failed" && notice.sessionId === sessionId), "必须写一条可回查的通知");
  } finally {
    setFrozen(false);
    server.close();
  }
});

// —— T0-11：ttlMs 走真实 HTTP（Task 0070 要的就是“切走的旧端长期冻住”）——

test("T0-11 POST /api/runtime/freeze 带 ttlMs：0=不自动过期（/api/runtime 自报 freezeTtlMs），非法值 400", async () => {
  const { home, server, base } = await newServer();
  try {
    // ttlMs = 0：HTTP 层真的把 0 传进运行态，且 /api/runtime 如实自报
    const forever = await freezeWith(base, { ttlMs: 0 });
    assert.equal(forever.status, 200);
    assert.equal((await forever.json()).ttlMs, 0, "响应必须回显生效的 ttlMs（调用方可核对）");
    const state = await (await fetch(`${base}/api/runtime`)).json();
    assert.equal(state.frozen, true);
    assert.equal(state.freezeTtlMs, 0, "/api/runtime 要能说清这一轮冻结的批准时长");

    // 缺省（不带 body）仍是 60 秒：旧语义不动
    assert.equal((await unfreeze(base)).status, 200);
    const plain = await (await freeze(base)).json();
    assert.equal(plain.ttlMs, FREEZE_TTL_MS, "不带 ttlMs 时必须还是 60 秒");

    // 非法 ttlMs：400 + 可行动的 code，且不改动当前冻结状态
    for (const bad of [{ ttlMs: -1 }, { ttlMs: "5000" }, { ttlMs: null }]) {
      const rejected = await freezeWith(base, bad);
      assert.equal(rejected.status, 400, `${JSON.stringify(bad)} 应被拒`);
      assert.equal((await rejected.json()).error.code, "invalid_request");
    }
  } finally {
    setFrozen(false);
    server.close();
    void home;
  }
});
