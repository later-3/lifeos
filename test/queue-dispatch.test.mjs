// 队列下发（E-7 / E-8 / E-9）：回合收尾时"要不要把下一条发出去"。
//
// 全部打桩，不调模型（testing.md 2.25 三杆：挂起 / 失败 / 观察）。
//
// E-7 正常完成 → 自动发下一条
// E-8 手动打断 → 不发，保留
// E-9 异常结束 → 不发，保留，并写通知
//
// 另一层（不经过 runTurn 的直接单测）在 test/session-queue.test.mjs。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";

/**
 * 起服务 + 建一条会话；`state.session.prompt` 换成可控记录器。
 *
 * 返回的 `release()` 让"挂起的那一轮"正常结束（模拟回合跑完），
 * `prompts` 记录每次 `prompt()` 实际收到的文本（观察杆）。
 */
async function setup() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-qdispatch-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home);
  const agents = await (await fetch(`${base}/api/agents`)).json();
  const agentId = agents.items[0].id;
  const created = await (await fetch(`${base}/api/agents/${agentId}/projects/workspace/sessions`, { method: "POST" })).json();
  const sid = created.sessionId;
  const { getSession } = await import("../src/agent-host.ts");
  const state = await getSession(agentId, sid, home);
  assert.ok(state !== undefined);

  const prompts = [];
  let releases = [];
  /** 失败杆：设为 true 时，**当前挂起的这一轮**在 release 之后抛错（模拟模型/网关失败）。 */
  let throwOnRelease = false;
  /** D5 失败杆：设为 true 时，release 之后 prompt **正常返回**，但往会话文件写一条 stopReason="error"
   *  的 assistant 消息（模拟 Pi 不抛异常、把失败写进文件的真实现场，2026-11-04 实测）。 */
  let errorResultOnRelease = false;
  state.session.prompt = async (text) => {
    prompts.push(text);
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    // 挂起杆：这一轮不结束，直到用例显式 release
    await new Promise((resolve) => releases.push(resolve));
    if (throwOnRelease) { throwOnRelease = false; throw new Error("model exploded"); }
    if (errorResultOnRelease) {
      errorResultOnRelease = false;
      // appendMessage 走 _persist 同步写盘（session-manager.js），outcomeOfSessionFile 一定读得到
      state.session.sessionManager.appendMessage({
        role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "401 Unauthorized", timestamp: Date.now(),
      });
    }
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });

  return {
    server, base, home, agentId, sid, state,
    prompts,
    /** 放行当前挂起的回合（让那一轮正常结束）。 */
    release: () => { const list = releases; releases = []; for (const resolve of list) resolve(); },
    /** 下一次 release 让这一轮以抛错结束（E-9 的失败杆）。 */
    failNextRelease: () => { throwOnRelease = true; },
    /** 下一次 release 让这一轮正常返回、但回复本身失败（文件里 stopReason=error；D5 的失败杆）。 */
    failResultNextRelease: () => { errorResultOnRelease = true; },
    pending: () => releases.length,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询直到条件成立。 */
async function waitFor(fn, label, tries = 300) {
  for (let i = 0; i < tries; i += 1) {
    if (await fn()) return;
    await sleep(20);
  }
  throw new Error(`等不到：${label}`);
}

const queueOf = async (agentId, sid) => {
  const { readQueue } = await import("../src/session-queue.ts");
  return (await readQueue(agentId, sid)).items;
};

const enqueue = async (agentId, sid, text, from = { kind: "user" }) => {
  const { enqueue: push } = await import("../src/session-queue.ts");
  return await push(agentId, sid, { text, from });
};

async function post(base, agentId, sid, body) {
  return await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

/** 把 dispatcher 还原成**真注入**（reserveTurn + runTurn）：测试换了杆之后必须还原，否则后续用例下发全断。 */
async function rebindRealDispatcher() {
  const host = await import("../src/agent-host.ts");
  const { setQueueDispatcher: rebind } = await import("../src/queue-dispatch.ts");
  rebind(
    async (input) => {
      const slot = host.reserveTurn(input.agentId, input.sessionId);
      if (slot === undefined) return "failed";
      void host.runTurn(input.agentId, input.sessionId, input.text, {
        reserved: slot, origin: input.from,
        ...(input.images !== undefined && input.images.length > 0 ? { images: input.images.map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType })) } : {}),
        // 批字段随行（0019 + B9）：不转发的话回执扇出与 delegate 核销在全量跑时静默失效（单跑过、全量挂 —— 就是它）
        ...(input.batchSize !== undefined && ((input.receiptTargets?.length ?? 0) > 0 || (input.delegateTargets?.length ?? 0) > 0)
          ? {
            batch: {
              size: input.batchSize,
              receiptTargets: input.receiptTargets ?? [],
              ...(input.delegateTargets !== undefined && input.delegateTargets.length > 0 ? { delegateTargets: input.delegateTargets } : {}),
            },
          }
          : {}),
      }).catch(() => undefined);
      return "sent";
    },
    () => undefined,
  );
}

test("E-7/B3-1 正常完成 → 一次吃完：3 条排队拼一轮（各自带编号+作者），只起 1 轮", async () => {
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "第一轮" });
    await waitFor(async () => env.prompts.length === 1, "第一轮开跑");

    await enqueue(env.agentId, env.sid, "排队的第一条");
    await enqueue(env.agentId, env.sid, "排队的第二条");
    await enqueue(env.agentId, env.sid, "排队的第三条");
    assert.equal((await queueOf(env.agentId, env.sid)).length, 3, "前置：队列里有三条");

    env.release(); // 第一轮正常结束 → 一次吃完
    await waitFor(async () => env.prompts.length === 2, "合并轮起跑（不是三条链式三轮）");
    const composed = env.prompts[1];
    assert.match(composed, /【队列合并】/, "有合并头");
    assert.match(composed, /#1 · 用户/, "第一条带编号+作者");
    assert.match(composed, /#2 · 用户/, "第二条带编号+作者");
    assert.match(composed, /#3 · 用户/, "第三条带编号+作者");
    assert.match(composed, /排队的第一条[\s\S]*排队的第二条[\s\S]*排队的第三条/, "顺序 = 队列顺序");
    assert.doesNotMatch(composed, /用户本人/, "Q1：合并轮不说「用户本人」");
    assert.deepEqual(await queueOf(env.agentId, env.sid), [], "队列已空（一次吃完）");

    // Q1：合并轮的 origin = kind:batch，带全部来源；speakerSection 列出来源、不说「用户本人」
    const { originsOf, speakerSection } = await import("../src/turn-origin.ts");
    const last = originsOf(env.state.session.sessionManager.getBranch()).at(-1);
    assert.equal(last?.kind, "batch", "合并轮 origin = batch");
    assert.equal(last?.origins?.length, 3, "batch 带全部来源");
    const section = speakerSection(last);
    assert.match(section, /队列合并（3 条，来自 用户）/, "speaker 列出条数与来源");
    assert.doesNotMatch(section, /用户本人/, "speaker 不说「用户本人」");

    env.release();
    await sleep(300);
    assert.equal(env.prompts.length, 2, "队列空了不再起新轮：3 条排队只起 1 轮");
  } finally { env.server.close(); }
});

test("E-8 手动打断 → 不自动发，队列保留", async () => {
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "会被打断的一轮" });
    await waitFor(async () => env.prompts.length === 1, "第一轮开跑");
    await enqueue(env.agentId, env.sid, "打断后不该自动发");

    // 打断（abort 会调 session.abort，我们的打桩里它不会 reject；`abortRequested` 被标记）
    const aborted = await fetch(`${env.base}/api/agents/${env.agentId}/sessions/${env.sid}/abort`, { method: "POST" });
    assert.equal(aborted.status, 200, "打断被受理");

    env.release(); // 回合终于结束（被打断的那种结束）
    await sleep(400);

    assert.deepEqual(env.prompts, ["会被打断的一轮"], "打断后**没有**自动发下一条");
    const left = await queueOf(env.agentId, env.sid);
    assert.equal(left.length, 1, "队列保留");
    assert.equal(left[0].text, "打断后不该自动发");

    // 手动触发（resume）才发
    const resumed = await fetch(`${env.base}/api/agents/${env.agentId}/sessions/${env.sid}/queue/resume`, { method: "POST" });
    assert.equal(resumed.status, 202, "手动触发被受理");
    await waitFor(async () => env.prompts.length === 2, "手动触发后真的发了");
    assert.equal(env.prompts[1], "打断后不该自动发");
    env.release();
  } finally { env.server.close(); }
});

test("E-9 异常结束 → 不自动发，队列保留", async () => {
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "会失败的一轮" });
    await waitFor(async () => env.prompts.length === 1, "第一轮开跑");
    await enqueue(env.agentId, env.sid, "异常后不该自动发");

    /*
     * 失败杆：让**这一轮**（已挂起的那一轮）在结束时抛错 → runTurn 走 catch 分支。
     *
     * 注意不能"换掉 prompt 实现"来造失败：已经挂起的是旧闭包，换实现只影响下一轮，
     * 当前这轮仍会正常返回 → 结局变 done → 反而自动下发（第一版就这么写错了）。
     */
    env.failNextRelease();
    env.release();
    await sleep(500);

    const left = await queueOf(env.agentId, env.sid);
    assert.equal(left.length, 1, "异常结束后队列保留");
    assert.equal(env.prompts.length, 1, "**没有**自动发下一条（prompt 只被调了一次）");

    env.release();
  } finally { env.server.close(); }
});

test("resume 在会话正在跑时 → 409（不是静默排队）", async () => {
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "占着" });
    await waitFor(async () => env.prompts.length === 1, "开跑");
    await enqueue(env.agentId, env.sid, "等着");
    const resumed = await fetch(`${env.base}/api/agents/${env.agentId}/sessions/${env.sid}/queue/resume`, { method: "POST" });
    assert.equal(resumed.status, 409, "在跑 → 409");
    const body = await resumed.json();
    assert.equal(body.error?.code, "session_running");
    env.release();
    await sleep(200);
  } finally { env.server.close(); }
});

test("HTTP：运行中发消息 → 202 且进队；空闲发消息 → 照旧起新回合（不进队）", async () => {
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "先跑起来" });
    await waitFor(async () => env.prompts.length === 1, "开跑");

    const queued = await post(env.base, env.agentId, env.sid, { text: "运行中发的", behavior: "followUp" });
    assert.equal(queued.status, 202);
    assert.deepEqual(await queued.json(), { queued: true });
    assert.deepEqual((await queueOf(env.agentId, env.sid)).map((item) => item.text), ["运行中发的"], "进队");

    env.release();
    await waitFor(async () => env.prompts.length === 2, "自动发出去");
    env.release();
    await sleep(200);

    // 空闲时发消息 → 正常起新回合（不入队）
    const fresh = await post(env.base, env.agentId, env.sid, { text: "空闲直接发" });
    assert.equal(fresh.status, 202);
    await waitFor(async () => env.prompts.length === 3, "空闲直接跑起来");
    assert.deepEqual(await queueOf(env.agentId, env.sid), [], "空闲不发不产生队列项");
    env.release();
  } finally { env.server.close(); }
});

test("E-6 queue_changed 事件：入队/删除都推整体快照，且带 agentId+sessionId", async () => {
  /*
   * 为什么必须测事件本身（而不只测接口返回）：前端**只**认这条事件
   * （它不自己往数组里 push）。事件没发出去 = 界面永远看不到队列，
   * 而接口返回 202 一切正常 —— 这种"服务端全绿、界面全无"的缺口只能靠事件断言抓。
   */
  const env = await setup();
  const controller = new AbortController();
  try {
    const response = await fetch(`${env.base}/api/events?transport=sse`, { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (needle, ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes(needle)) return true;
      }
      return false;
    };

    assert.equal(await readUntil("event: snapshot", 5_000), true, "前置：先拿到快照（否则基线之前的会被丢）");

    const item = await enqueue(env.agentId, env.sid, "会推送的排队项");
    assert.equal(await readUntil("event: queue_changed", 5_000), true, "入队推了一条 queue_changed");
    assert.match(buffer, /会推送的排队项/, "事件里带正文（前端直接用，不再请求一次）");
    assert.ok(buffer.includes(`"sessionId":"${env.sid}"`), "事件带 sessionId（一条队列 = 一条会话）");
    assert.ok(buffer.includes(`"agentId":"${env.agentId}"`), "事件带 agentId");

    buffer = "";
    const removed = await fetch(`${env.base}/api/agents/${env.agentId}/sessions/${env.sid}/queue/${item.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.equal(await readUntil("event: queue_changed", 5_000), true, "删除也推一条");
    assert.match(buffer, /"items":\[\]/, "删完是空快照（整体替换，不是增量）");
  } finally {
    controller.abort();
    env.server.close();
  }
});

test("删会话 → 队列一起清（否则下次同 id 复用会把死消息发出去）", async () => {
  const env = await setup();
  try {
    await enqueue(env.agentId, env.sid, "会话删除前排的队");
    assert.equal((await queueOf(env.agentId, env.sid)).length, 1, "前置：队列里有东西");

    const removed = await fetch(`${env.base}/api/agents/${env.agentId}/sessions/${env.sid}`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.deepEqual(await queueOf(env.agentId, env.sid), [], "会话没了，队列也清空");
  } finally { env.server.close(); }
});

test("下发失败（装载不到会话 / 起不来）→ 那一条**放回队首**，不是静默消失", async () => {
  /*
   * 现场：队列是**落盘**的（重启后还在），而"能不能起这一轮"要到内存里才知道。
   * 起不来时如果只是把消息从队列里删掉，用户看到的是"点了继续发送，什么也没发生，那条也没了"。
   *
   * 这条直接测 `queue-dispatch` 的契约（注入一个恒失败的实现），
   * 因为**唯一能造出"起不来"的确定手法**就是让下发实现失败 ——
   * 通过 HTTP 造很脆（会话在内存里就总能起来，删文件也不影响内存那份）。
   */
  const { setQueueDispatcher, dispatchPendingAfterTurn } = await import("../src/queue-dispatch.ts");
  const { enqueue, readQueue, clearQueued } = await import("../src/session-queue.ts");
  const agentId = "agentFail";
  const sessionId = "sessFail";
  try {
    await enqueue(agentId, sessionId, { text: "第一条", from: { kind: "user" } });
    await enqueue(agentId, sessionId, { text: "第二条", from: { kind: "user" } });

    setQueueDispatcher(async () => "failed", () => undefined);
    const sent = await dispatchPendingAfterTurn({ agentId, sessionId, ending: "done" });
    assert.equal(sent, 0, "没发出去 → 0（不谎报）");

    const after = await readQueue(agentId, sessionId);
    assert.equal(after.items.length, 2, "一条都没丢");
    assert.equal(after.items[0].text, "第一条", "**放回队首**（不是队尾 —— 用户没动过顺序）");
    assert.equal(after.items[1].text, "第二条");

    /*
     * E2：下发失败要**留一条通知**（"我排的那条没发出去"必须能回查，
     * 否则用户只记得自己排过一条，而队列里那条也可能被他一并删掉）。
     */
    const { readNotices } = await import("../src/notices.ts");
    const notices = await readNotices(agentId);
    assert.equal(notices.items.length, 1, "写了一条通知");
    assert.equal(notices.items[0]?.kind, "queue_failed", "种类是 queue_failed");
    assert.equal(notices.items[0]?.sessionId, sessionId, "带 sessionId（可跳转）");
    assert.match(notices.items[0]?.text ?? "", /第一条/, "正文里说清是哪一条");

    // 活性：把 restoreBatch 摘掉，上面的"一条都不丢"必须失败
    setQueueDispatcher(async () => "sent", () => undefined);
    const sent2 = await dispatchPendingAfterTurn({ agentId, sessionId, ending: "done" });
    assert.equal(sent2, 2, "成功时整批消费（2 条）");
    assert.equal((await readQueue(agentId, sessionId)).items.length, 0);
  } finally {
    /*
     * 恢复**真**注入（不是清成 undefined）：dispatcher 是 agent-host 模块级单例，
     * 清掉后这个进程里所有后续用例的下发都失灵（IMG-* 全量跑挂、单跑过 —— 就是它）。
     */
    await rebindRealDispatcher();
    await clearQueued(agentId, sessionId);
  }
});

test("IMG-HTTP 带图排队 → 队列项有图 → 自动下发后 runTurn 收到图（Pi 侧真的收到）", async () => {
  /*
   * 这是图片排队缺陷（2026-12-02）的**端到端**证明：
   * ① HTTP 带图 + 会话在跑 → 202 入队；
   * ② 队列项落盘带图（IMG-1 已单独验）；
   * ③ 回合结束自动下发 → `runTurn` 把图传给 Pi 的 `session.prompt`（第二参数 images）。
   *
   * 之前四层全丢：前端 body 没带、服务端没存、下发没传、附件还被清了。
   * 这条把 ②③（服务端两段）连起来；前端那段在 queue-contract.mjs。
   */
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "先跑起来" });
    await waitFor(async () => env.prompts.length === 1, "第一轮开跑");

    // 带图 + 会话在跑 → 入队
    const queued = await fetch(`${env.base}/api/agents/${env.agentId}/sessions/${env.sid}/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "看这张图", images: [{ type: "image", data: PNG, mimeType: "image/png" }], behavior: "followUp" }),
    });
    assert.equal(queued.status, 202, "带图 + 在跑 → 202 入队");

    const { readQueue } = await import("../src/session-queue.ts");
    assert.deepEqual((await readQueue(env.agentId, env.sid)).items[0]?.images,
      [{ data: PNG, mimeType: "image/png" }], "队列项落盘带图");

    /*
     * 在 release **之前**换 prompt（runTurn 调用时读 `state.session.prompt`，晚换无效）。
     *
     * 真实链路（runTurn → appendAttachmentRefs）：图先落盘到 attachments 目录，
     * prompt 的 text 变成「原话 + 引用行」。**成功的下发不传第二参数** ——
     * Pi 侧通过引用行 + context 重注入看到图（P7b/D7：存储不存 base64）。
     * 所以这里的断言是：text 带引用行 + 附件文件真的在磁盘上。
     */
    const seenPrompts = [];
    env.state.session.prompt = async (text) => {
      seenPrompts.push(text);
      env.state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    };

    env.release(); // 第一轮结束 → 自动下发带图那条
    await waitFor(async () => seenPrompts.length === 1, "队列下发");
    const dispatchedText = seenPrompts[0];
    assert.match(dispatchedText, /看这张图/, "原话在");
    /*
     * 引用行的路径在测试家是绝对路径（storeAttachment 落在 LIFEOS_HOME 下）。
     * 断言"带引用行 + 路径指向的文件真实存在"，不绑路径的绝对/相对形态
     * （那是安装形态的差异，不是行为）。
     */
    const refMatch = /图片 (\/[^\s]+\/attachments\/[0-9a-f]{2}\/[0-9a-f]{32}\.[a-z0-9]+)/.exec(dispatchedText)
      ?? /(attachments\/[0-9a-f]{2}\/[0-9a-f]{32}\.[a-z0-9]+)/.exec(dispatchedText);
    assert.ok(refMatch !== null, "带引用行（图已落盘）：实际 text=" + dispatchedText.slice(0, 120));

    const { readFile } = await import("node:fs/promises");
    const { resolveHome } = await import("../src/home.ts");
    const rawPath = refMatch[1].startsWith("/") ? refMatch[1] : join(resolveHome(), ...refMatch[1].split("/"));
    const stored = await readFile(rawPath);
    assert.ok(stored.length > 0, "附件文件存在且非空（PNG 字节真的写了）");
    // 磁盘字节 = base64 解码后的字节（我们排队项里存的 data 就是这份 base64）
    assert.equal(stored.length, Buffer.from(PNG, "base64").length, "磁盘字节数 = 排队项 base64 解码后的字节数");

    assert.deepEqual(await queueOf(env.agentId, env.sid), [], "消费后队列空");
    env.release();
    await sleep(200);
  } finally { env.server.close(); }
});

test("IMG-resume 手动下发（继续发送）也带图", async () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "先跑起来" });
    await waitFor(async () => env.prompts.length === 1, "开跑");
    await fetch(`${env.base}/api/agents/${env.agentId}/sessions/${env.sid}/abort`, { method: "POST" });
    env.release();
    await sleep(300);

    // 打断后入队（会话空闲 → 直接入队的路没有；用 resume 场景：先手写队列文件）
    const { enqueue } = await import("../src/session-queue.ts");
    await enqueue(env.agentId, env.sid, { text: "带图的那条", from: { kind: "user" },
      images: [{ data: PNG, mimeType: "image/png" }] });

    const seenPrompts2 = [];
    env.state.session.prompt = async (text) => {
      seenPrompts2.push(text);
      env.state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    };

    const resumed = await fetch(`${env.base}/api/agents/${env.agentId}/sessions/${env.sid}/queue/resume`, { method: "POST" });
    assert.equal(resumed.status, 202, "手动触发被受理");
    await waitFor(async () => seenPrompts2.length === 1, "继续发送真的发了");
    assert.match(seenPrompts2[0], /带图的那条/, "原话在");
    assert.match(seenPrompts2[0], /图片 .*attachments\/[0-9a-f]{2}\/[0-9a-f]{32}\.[a-z0-9]+/, "手动下发也带引用行（图落盘）");
    env.release();
    await sleep(200);
  } finally { env.server.close(); }
});

test("IMG-noimages 纯文字排队：Pi 的 images 参数是 undefined（不退化）", async () => {
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "先跑起来" });
    await waitFor(async () => env.prompts.length === 1, "开跑");
    await post(env.base, env.agentId, env.sid, { text: "纯文字排队", behavior: "followUp" });
    const seenPrompts3 = [];
    env.state.session.prompt = async (text) => {
      seenPrompts3.push(text);
      env.state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    };
    env.release();
    await waitFor(async () => seenPrompts3.length === 1, "下发");
    assert.equal(seenPrompts3[0], "纯文字排队", "没图 → text 原样（无引用行、无第二参数）");
    env.release();
    await sleep(200);
  } finally { env.server.close(); }
});

test("E2 通知中心闭环：回合收尾写通知（含事件）、接口可读可标已读", async () => {
  /*
   * 为什么这条必须走真实 runTurn 收尾：通知的产生点在 `runTurn` 里，
   * 只测 `notices.ts` 的读写等于没测"谁在什么时候写"（那才是缺陷会出问题的地方）。
   *
   * 断言三段（testing 2.16 的同一条纪律）：
   * ① 源头：落盘文件里多了一条；
   * ② 通知带全了信息（sessionId 以便跳转，unread 计数对）；
   * ③ 对端收到事件（notices_changed）。
   */
  const env = await setup();
  const controller = new AbortController();
  try {
    const response = await fetch(`${env.base}/api/events?transport=sse`, { signal: controller.signal });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (needle, ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes(needle)) return true;
      }
      return false;
    };
    assert.equal(await readUntil("event: snapshot", 5_000), true, "前置：快照");

    // 制造一次失败（异常结束一定会留痕，不管用户看没看着）
    await post(env.base, env.agentId, env.sid, { text: "会失败" });
    await waitFor(async () => env.prompts.length === 1, "开跑");
    env.failNextRelease();
    env.release();
    await waitFor(async () => {
      const file = await (await fetch(`${env.base}/api/agents/${env.agentId}/notices`)).json();
      return Array.isArray(file.items) && file.items.length > 0;
    }, "通知落盘");

    const listed = await (await fetch(`${env.base}/api/agents/${env.agentId}/notices`)).json();
    const notice = listed.items[0];
    assert.equal(notice.kind, "turn_error", "失败留的是 turn_error");
    assert.equal(notice.sessionId, env.sid, "N-3 带 sessionId（界面才跳得动）");
    assert.equal(notice.read, false, "新的是未读");
    assert.equal(listed.unread, 1, "N-2 未读数是 1");
    assert.equal(await readUntil("event: notices_changed", 5_000), true, "推送了 notices_changed（界面不轮询）");

    // 标已读
    const read = await (await fetch(`${env.base}/api/agents/${env.agentId}/notices/read`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [notice.id] }),
    })).json();
    assert.equal(read.unread, 0, "标完归零");
    assert.equal(read.items.length, 1, "N-4 标已读不删历史（中心仍在）");

    // 失败路径：非法 ids
    const bad = await fetch(`${env.base}/api/agents/${env.agentId}/notices/read`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: "not-an-array" }),
    });
    assert.equal(bad.status, 400);
    const noAgent = await fetch(`${env.base}/api/agents/nobody/notices`);
    assert.equal(noAgent.status, 404);
  } finally {
    controller.abort();
    env.server.close();
  }
});

test("HTTP：队列接口的失败路径各一条（404 / 400）", async () => {
  const env = await setup();
  try {
    const { agentId, base, sid } = env;

    const noAgent = await fetch(`${base}/api/agents/nobody/sessions/${sid}/queue`);
    assert.equal(noAgent.status, 404, "Agent 不在 → 404");
    assert.equal((await noAgent.json()).error?.code, "agent_not_found");

    const noSession = await fetch(`${base}/api/agents/${agentId}/sessions/no-such-session/queue`);
    assert.equal(noSession.status, 404, "会话不在 → 404");
    assert.equal((await noSession.json()).error?.code, "session_not_found");

    const item = await enqueue(agentId, sid, "占位");
    const missingItem = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/queue/q-999`, { method: "DELETE" });
    assert.equal(missingItem.status, 404, "条目不在 → 404");
    assert.equal((await missingItem.json()).error?.code, "queue_item_not_found");

    const badText = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/queue/${item.id}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "  " }),
    });
    assert.equal(badText.status, 400, "空文本 → 400");
    assert.equal((await badText.json()).error?.code, "invalid_request");

    const badMove = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/queue/${item.id}/move`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: 99 }),
    });
    assert.equal(badMove.status, 400, "越界 → 400");

    const traversal = await fetch(`${base}/api/agents/${agentId}/sessions/..%2Fescape/queue`);
    assert.ok(traversal.status === 400 || traversal.status === 404, `路径穿越被拒（实际 ${traversal.status}）`);
  } finally { env.server.close(); }
});

/* ———— Task 0029 · 单条立即发送（用户 2026-12-04 拍板：气泡上加「立即发送」）———— */

test("T0029 单条发送：打断后点第 2 条 → 第 2 条发出，第 1 条留在队首（顺序不变）", async () => {
  const env = await setup();
  try {
    const { agentId, base, sid } = env;
    await post(base, agentId, sid, { text: "会被打断的一轮" });
    await waitFor(async () => env.prompts.length === 1, "开跑");
    const first = await enqueue(agentId, sid, "排队的第一条");
    const second = await enqueue(agentId, sid, "排队的第二条");

    // 用户打断（0029 现场）：队列保留不自动发
    const aborted = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/abort`, { method: "POST" });
    assert.equal(aborted.status, 200);
    assert.equal((await aborted.json()).aborted, true, "真的打断了一轮");
    env.release();
    await sleep(400);
    assert.equal(env.prompts.length, 1, "打断后没有自动发（前置：队列完好）");

    // 用户点**第 2 条**气泡上的「立即发送」
    const send = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/queue/${second.id}/send`, { method: "POST" });
    assert.equal(send.status, 202, "受理");
    assert.equal((await send.json()).sent, true);
    await waitFor(async () => env.prompts.length === 2, "单条真的发出去了");
    assert.equal(env.prompts[1], "排队的第二条", "发出的是用户点的那条，不是队首");

    // 其余顺序不变：第 1 条还在队列里，且仍是队首
    const left = await queueOf(agentId, sid);
    assert.equal(left.length, 1);
    assert.equal(left[0].id, first.id, "第 1 条留在队首，顺序不被打乱");

    // 这一轮结束后自动发队首（既有语义不被单条发送破坏）
    env.release();
    await waitFor(async () => env.prompts.length === 3, "这轮结束后自动发队首");
    assert.equal(env.prompts[2], "排队的第一条");
    env.release();
  } finally { env.server.close(); }
});

test("T0029 单条发送失败路径：在跑 409 / 条不在 404 / 会话不在 404", async () => {
  const env = await setup();
  try {
    const { agentId, base, sid } = env;
    await post(base, agentId, sid, { text: "占着" });
    await waitFor(async () => env.prompts.length === 1, "开跑");
    await enqueue(agentId, sid, "等着");

    // 在跑 → 409（与 resume 同一个打架语义，backend 2.18 一处判定）
    const itemsNow = await queueOf(agentId, sid);
    const busy = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/queue/${itemsNow[0].id}/send`, { method: "POST" });
    assert.equal(busy.status, 409);
    assert.equal((await busy.json()).error?.code, "session_running");
    assert.equal(env.prompts.length, 1, "没有真的发（busy 时不动队列）");
    assert.equal((await queueOf(agentId, sid)).length, 1, "队列原样");

    // 打断后（空闲）才测缺失路径；不能只 release——正常完成会自动发队首，污染断言
    const aborted = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/abort`, { method: "POST" });
    assert.equal(aborted.status, 200);
    env.release();
    await sleep(300);
    assert.equal(env.prompts.length, 1, "打断后没有自动发（保持队列）");

    // 条不在 → 404
    const missing = await fetch(`${base}/api/agents/${agentId}/sessions/${sid}/queue/q-999/send`, { method: "POST" });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error?.code, "queue_item_not_found");
    // 会话不在 → 404
    const noSession = await fetch(`${base}/api/agents/${agentId}/sessions/no-such-session/queue/q-1/send`, { method: "POST" });
    assert.equal(noSession.status, 404);
    assert.equal((await noSession.json()).error?.code, "session_not_found");
    // 队列原样（失败路径都不能动队列）
    assert.equal((await queueOf(agentId, sid)).length, 1);
  } finally { env.server.close(); }
});

test("T0029 单条发送失败 → 放回**原位置**（纯层：stub 失败杆，不经过 server）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-qdispatch-"));
  await installHome(process.cwd(), home);
  try {
    const { agentId, sid } = { agentId: "coder", sid: "sess-restore" };
    const first = await enqueue(agentId, sid, "第一条");
    const second = await enqueue(agentId, sid, "第二条");
    const third = await enqueue(agentId, sid, "第三条");

    const { dispatchQueuedItem, setQueueDispatcher } = await import("../src/queue-dispatch.ts");
    setQueueDispatcher(async () => "failed", undefined);  // 失败杆：dispatch 必败
    const result = await dispatchQueuedItem({ agentId, sessionId: sid, itemId: second.id });
    assert.equal(result.ok, true);
    assert.equal(result.sent, false, "下发失败（stub 必败）");

    const items = await queueOf(agentId, sid);
    assert.equal(items.length, 3, "失败后三条都在（不静默消失）");
    assert.deepEqual(items.map((entry) => entry.id), [first.id, second.id, third.id],
      "失败的回到**原位置**（第 2 位）—— 不是队首（那是 shift 路径的语义）也不是队尾");
    // 还原**真**注入（测试隔离）：清成 undefined 会让本进程后续用例下发全断（0019 的 B3-* 就挂在这）
    await rebindRealDispatcher();
  } finally {
    const { rmSync } = await import("node:fs");
    rmSync(home, { recursive: true, force: true });
  }
});

/*
 * ===================== 0019「一次吃完」（R1-B3）新增 =====================
 * 对应任务书 44-r1-b3-taskbook.md 的七条验收（B3-7 = 全量门禁，不在单测里）。
 */

/** 给一个会话换上可控 prompt 杆（挂起式，附 user/assistant 落盘）。 */
function stubSuspendable(state, prompts, releases, assistantText) {
  state.session.prompt = async (text) => {
    prompts.push(text);
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    if (assistantText !== undefined) {
      state.session.sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text: assistantText }], timestamp: Date.now() });
    }
    await new Promise((resolve) => releases.push(resolve));
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
}

test("B3-2 回执扇出：批内 2 条来自 send → 两个发起方各收到一条回执（同一份结论 + 一并处理注）", async () => {
  const env = await setup();
  try {
    // 两个真实发起方（回执走 dispatchPeerTurn 全链路，不是打桩投递）
    const { createAgent } = await import("../src/agents.ts");
    const agentB = await createAgent({ name: "Queue Peer B" });
    const agentC = await createAgent({ name: "Queue Peer C" });
    const sidB = (await (await fetch(`${env.base}/api/agents/${agentB.id}/projects/workspace/sessions`, { method: "POST" })).json()).sessionId;
    const sidC = (await (await fetch(`${env.base}/api/agents/${agentC.id}/projects/workspace/sessions`, { method: "POST" })).json()).sessionId;
    const { getSession } = await import("../src/agent-host.ts");
    const stateB = await getSession(agentB.id, sidB, env.home);
    const stateC = await getSession(agentC.id, sidC, env.home);
    const promptsB = [];
    const promptsC = [];
    const releasesB = [];
    const releasesC = [];
    stubSuspendable(stateB, promptsB, releasesB);
    stubSuspendable(stateC, promptsC, releasesC);

    // 执行者：第一轮用 setup 的杆挂起；合并轮换成立即完成 + 写结论（回执的结论文本来源）
    await post(env.base, env.agentId, env.sid, { text: "占住执行者" });
    await waitFor(async () => env.prompts.length === 1, "执行者第一轮开跑");
    const releasesExecutor = [];
    stubSuspendable(env.state, env.prompts, releasesExecutor, "合并结论 R1-OK");

    // 排队 3 条：1 用户 + 2 Agent 来源（带完整回执地址）
    // 0044 起：扇出只给 expectsReceipt==="required" 的来源（老数据缺字段按 none 不发）——
    // 本用例测扇出机制本身，两条来源补上 required 对齐新契约（原为 R1-126 之前的老形状）。
    await enqueue(env.agentId, env.sid, "给执行者的活", { kind: "agent", agentId: agentB.id, name: "Queue Peer B", via: "lifeos_send", initiatorSessionId: sidB, callId: "call-b1", expectsReceipt: "required" });
    await enqueue(env.agentId, env.sid, "用户也插了一条");
    await enqueue(env.agentId, env.sid, "给执行者的活二", { kind: "agent", agentId: agentC.id, name: "Queue Peer C", via: "lifeos_send", initiatorSessionId: sidC, callId: "call-c1", expectsReceipt: "required" });

    env.release(); // 第一轮结束 → 批下发 → 合并轮起跑（挂起）
    await waitFor(async () => env.prompts.length === 2, "合并轮起跑");
    assert.match(env.prompts[1], /#1 · Queue Peer B/, "作者写清楚（Agent 名）");
    assert.match(env.prompts[1], /#3 · Queue Peer C/, "作者写清楚（Agent 名）");

    // 放行合并轮 → 正常完成 → done 分支扇出回执
    releasesExecutor.forEach((resolve) => resolve());
    await waitFor(async () => promptsB.length === 1, "B 收到回执", 500);
    await waitFor(async () => promptsC.length === 1, "C 收到回执", 500);
    assert.match(promptsB[0], /合并结论 R1-OK/, "同一份结论文本");
    assert.match(promptsB[0], /与另外 2 条.*一并处理/, "注明与另外 N-1 条一并处理");
    assert.match(promptsC[0], /与另外 2 条.*一并处理/, "每个发起方各一条");

    // 到达形状：B 会话的最后一轮 origin = receipt:true + 地址回执行者
    const { originsOf } = await import("../src/turn-origin.ts");
    const lastB = originsOf(stateB.session.sessionManager.getBranch()).at(-1);
    assert.equal(lastB?.kind, "agent");
    assert.equal(lastB?.receipt, true, "到达的是回执不是新派活");
    assert.equal(lastB?.initiatorSessionId, env.sid, "地址 = 执行者会话");
    assert.equal(lastB?.callId, "call-b1", "可追溯回原 send 的 callId");

    releasesB.forEach((resolve) => resolve());
    releasesC.forEach((resolve) => resolve());
  } finally { env.server.close(); }
});

test("B3-3 批里有带图项 → 图随批进入上下文（引用行 + 附件落盘）", async () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "先跑起来" });
    await waitFor(async () => env.prompts.length === 1, "开跑");

    const { enqueue: push } = await import("../src/session-queue.ts");
    await push(env.agentId, env.sid, { text: "带图的那条", from: { kind: "user" }, images: [{ data: PNG, mimeType: "image/png" }] });
    await push(env.agentId, env.sid, { text: "纯文本的那条", from: { kind: "user" } });

    env.release();
    await waitFor(async () => env.prompts.length === 2, "合并轮起跑");
    const composed = env.prompts[1];
    assert.match(composed, /带图的那条/, "带图原文在");
    assert.match(composed, /纯文本的那条/, "纯文本原文也在同一轮");
    const refMatch = /图片 (\/[^\s]+\/attachments\/[0-9a-f]{2}\/[0-9a-f]{32}\.[a-z0-9]+)/.exec(composed)
      ?? /(attachments\/[0-9a-f]{2}\/[0-9a-f]{32}\.[a-z0-9]+)/.exec(composed);
    assert.ok(refMatch !== null, "带引用行（图随批落盘）：实际 text=" + composed.slice(0, 160));
    const { readFile } = await import("node:fs/promises");
    const { resolveHome } = await import("../src/home.ts");
    const rawPath = refMatch[1].startsWith("/") ? refMatch[1] : join(resolveHome(), ...refMatch[1].split("/"));
    const stored = await readFile(rawPath);
    assert.equal(stored.length, Buffer.from(PNG, "base64").length, "附件字节 = 排队项 base64 解码字节");
    env.release();
  } finally { env.server.close(); }
});

test("B3-4 手动单条立即发送语义不变：只发那一条原文（不合并），其余顺序不变", async () => {
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "先跑起来" });
    await waitFor(async () => env.prompts.length === 1, "开跑");
    // 打断（T0029 同款前置）：手动发送要求会话空闲；打断后队列保留
    await fetch(`${env.base}/api/agents/${env.agentId}/sessions/${env.sid}/abort`, { method: "POST" });
    env.release();
    await sleep(300);

    await enqueue(env.agentId, env.sid, "排队的第一条");
    const target = await enqueue(env.agentId, env.sid, "被点名的第二条");
    await enqueue(env.agentId, env.sid, "排队的第三条");

    const sent = await fetch(`${env.base}/api/agents/${env.agentId}/sessions/${env.sid}/queue/${target.id}/send`, { method: "POST" });
    assert.equal(sent.status, 202, "手动那条被受理（路由成功返回 202）");
    await waitFor(async () => env.prompts.length === 2, "手动那条发出");
    assert.equal(env.prompts[1], "被点名的第二条", "发的是原文（无合并头、不带其他条）");

    const left = await queueOf(env.agentId, env.sid);
    assert.equal(left.length, 2, "其余两条保留");
    assert.deepEqual(left.map((item) => item.text), ["排队的第一条", "排队的第三条"], "顺序不变");
    await sleep(200);
  } finally { env.server.close(); }
});

test("B3-5 回合异常结束 → 整批保留不自动发（3 条原地不动）", async () => {
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "会失败的一轮" });
    await waitFor(async () => env.prompts.length === 1, "开跑");
    await enqueue(env.agentId, env.sid, "异常后不该动的一条");
    await enqueue(env.agentId, env.sid, "两条");
    await enqueue(env.agentId, env.sid, "三条");

    env.failNextRelease();
    env.release();
    await sleep(500);

    const left = await queueOf(env.agentId, env.sid);
    assert.deepEqual(left.map((item) => item.text), ["异常后不该动的一条", "两条", "三条"], "整批保留且顺序不变");
    assert.equal(env.prompts.length, 1, "没有起新轮");
    env.release();
  } finally { env.server.close(); }
});

test("D5 回复失败（prompt 正常返回、文件里 stopReason=error）→ 不自动发，队列保留", async () => {
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "失败但不抛的一轮" });
    await waitFor(async () => env.prompts.length === 1, "开跑");
    await enqueue(env.agentId, env.sid, "回复失败后不该动的一条");

    env.failResultNextRelease();
    env.release();
    await sleep(500);

    const left = await queueOf(env.agentId, env.sid);
    assert.deepEqual(left.map((item) => item.text), ["回复失败后不该动的一条"], "队列保留（三结局表：异常 → 不发）");
    assert.equal(env.prompts.length, 1, "没有起新轮（failedKind 回合同样不叫醒队列）");
  } finally { env.server.close(); }
});

test("B3-6 超预算 → 按条顺延：发前 N 条，剩余仍在队列（预算拿不到就不截断）", async () => {
  const env = await setup();
  try {
    await post(env.base, env.agentId, env.sid, { text: "先跑起来" });
    await waitFor(async () => env.prompts.length === 1, "开跑");
    const long = "字".repeat(60);
    await enqueue(env.agentId, env.sid, long + "一");
    await enqueue(env.agentId, env.sid, long + "二");
    await enqueue(env.agentId, env.sid, long + "三");

    // 注入小预算（itemCost ≈ text + 40 头行；60+40=100/条 → 预算 150 只装得下第一条）
    const { setQueueBudget } = await import("../src/queue-dispatch.ts");
    setQueueBudget(async () => 150);

    env.release();
    await waitFor(async () => env.prompts.length === 2, "合并轮起跑（只有一条装得下）");
    assert.ok(env.prompts[1].endsWith("一"), "发的是第一条");
    assert.doesNotMatch(env.prompts[1], /二/, "第二条没进这轮");
    const left = await queueOf(env.agentId, env.sid);
    assert.equal(left.length, 2, "剩余仍在队列");
    assert.deepEqual(left.map((item) => item.text.slice(-1)), ["二", "三"], "顺序不变");

    // 预算拿不到 → 不截断（宁可一大轮也不静默丢条）
    setQueueBudget(async () => undefined);
    env.release();
    await waitFor(async () => env.prompts.length === 3, "下一轮一次吃完剩余两条");
    assert.match(env.prompts[2], /二/);
    assert.match(env.prompts[2], /三/);
    assert.deepEqual(await queueOf(env.agentId, env.sid), [], "队列空");

    env.release();
    setQueueBudget(undefined); // 恢复无预算语义（真实注入在无模型环境同样拿不到）
  } finally { env.server.close(); }
});

test("B9-Q1 批内含 delegate 派活项 → 一次吃完；回合 done 后核销该 child，parent 恰收一条汇合（#107）", async () => {
  const env = await setup();
  try {
    // 真实 parent（核销 + 汇合走 dispatchPeerTurn 全链路，不打桩投递）
    const { createAgent } = await import("../src/agents.ts");
    const agentB = await createAgent({ name: "Queue Parent B" });
    const sidB = (await (await fetch(`${env.base}/api/agents/${agentB.id}/projects/workspace/sessions`, { method: "POST" })).json()).sessionId;
    const { getSession } = await import("../src/agent-host.ts");
    const stateB = await getSession(agentB.id, sidB, env.home);
    const promptsB = [];
    const releasesB = [];
    stubSuspendable(stateB, promptsB, releasesB);

    // 真账本：parent 对执行方（本会话）派了一条 delegate（一个 child，open）
    const { registerCall, readCalls } = await import("../src/delegate-coordination.ts");
    const callId = `dc-b9q1`;
    const childCallId = `${callId}#0`;
    await registerCall("workspace", {
      id: callId,
      parentAgentId: agentB.id,
      parentSessionId: sidB,
      projectId: "workspace",
      children: [{
        callId: childCallId,
        childAgentId: env.agentId,
        childSessionId: env.sid,
        projectId: "workspace",
        featureId: "",
        taskId: "",
        status: "open",
      }],
      createdAt: new Date().toISOString(),
    });

    // 执行者：第一轮用 setup 的杆挂起；合并轮换成立即完成 + 写结论（核销 receiptText 的来源）
    await post(env.base, env.agentId, env.sid, { text: "占住执行者" });
    await waitFor(async () => env.prompts.length === 1, "执行者第一轮开跑");
    const releasesExecutor = [];
    stubSuspendable(env.state, env.prompts, releasesExecutor, "批结论 B9-OK");

    // 排队 2 条：delegate 派活项 + 用户条目（旧行为：拆批只发 delegate 那条；新行为：一次吃完）
    await enqueue(env.agentId, env.sid, "delegate任务", { kind: "agent", agentId: agentB.id, name: "Queue Parent B", via: "lifeos_delegate", initiatorSessionId: sidB, callId: childCallId });
    await enqueue(env.agentId, env.sid, "用户条目");

    env.release(); // 第一轮结束 → 批下发 → 合并轮起跑（挂起）
    await waitFor(async () => env.prompts.length === 2, "合并轮起跑（delegate 项不再拆条）");
    assert.match(env.prompts[1], /【队列合并】/, "整批一次吃完（不再拆开逐条）");
    assert.match(env.prompts[1], /delegate任务/, "delegate 派活项在批里");
    assert.equal((await queueOf(env.agentId, env.sid)).length, 0, "队列空（含 delegate 项在内全部消费）");

    // 放行合并轮 → 正常完成 → done 分支核销 + 汇合
    releasesExecutor.forEach((resolve) => resolve());
    await waitFor(async () => promptsB.length === 1, "parent 收到汇合");
    const convergence = promptsB[0];
    assert.match(convergence, /delegate 汇合/, "到达的是汇合通知（convergenceTextOf）");
    assert.match(convergence, /批结论 B9-OK/, "汇合含 child 回执摘要");

    // 账本：child 被核销（done + note），call settledAt 落了（汇合已受理）
    const file = await readCalls("workspace");
    const call = file.calls.find((c) => c.id === callId);
    assert.ok(call, "账本里找得到这条 call");
    assert.equal(call?.children[0]?.status, "done", "child 被核销");
    assert.match(call?.children[0]?.summary ?? "", /批结论 B9-OK/, "回执文本 = 本批答复");
    assert.match(call?.children[0]?.summary ?? "", /与另外 1 条.*一并处理/, "注明与另外 N-1 条一并处理");
    assert.ok(call?.settledAt, "汇合受理时刻已落（settledAt）");

    // 到达形状：parent 最后一轮 origin = via:lifeos_delegate 无 callId 无 receipt（汇合，不是普通回执）
    const { originsOf } = await import("../src/turn-origin.ts");
    const lastB = originsOf(stateB.session.sessionManager.getBranch()).at(-1);
    assert.equal(lastB?.kind, "agent");
    assert.equal(lastB?.via, "lifeos_delegate", "汇合 origin");
    assert.equal(lastB?.callId, undefined, "汇合不带 callId（不是派活）");
    assert.notEqual(lastB?.receipt, true, "不是普通回执扇出（delegate 项已从 receiptTargets 排除）");

    releasesB.forEach((resolve) => resolve());
    await sleep(300);
    assert.equal(promptsB.length, 1, "恰一条：普通回执没有重复投给 parent");
  } finally { env.server.close(); }
});

test("B9-Q2 回合异常结束 → 不核销：整批保留、账本 child 仍 open、parent 收不到任何东西（#107）", async () => {
  const env = await setup();
  try {
    const { createAgent } = await import("../src/agents.ts");
    const agentB = await createAgent({ name: "Queue Parent C" });
    const sidB = (await (await fetch(`${env.base}/api/agents/${agentB.id}/projects/workspace/sessions`, { method: "POST" })).json()).sessionId;
    const { getSession } = await import("../src/agent-host.ts");
    const stateB = await getSession(agentB.id, sidB, env.home);
    const promptsB = [];
    const releasesB = [];
    stubSuspendable(stateB, promptsB, releasesB);

    const { registerCall, readCalls } = await import("../src/delegate-coordination.ts");
    const callId = `dc-b9q2`;
    const childCallId = `${callId}#0`;
    await registerCall("workspace", {
      id: callId,
      parentAgentId: agentB.id,
      parentSessionId: sidB,
      projectId: "workspace",
      children: [{
        callId: childCallId,
        childAgentId: env.agentId,
        childSessionId: env.sid,
        projectId: "workspace",
        featureId: "",
        taskId: "",
        status: "open",
      }],
      createdAt: new Date().toISOString(),
    });

    await post(env.base, env.agentId, env.sid, { text: "会失败的一轮" });
    await waitFor(async () => env.prompts.length === 1, "第一轮开跑");
    await enqueue(env.agentId, env.sid, "delegate任务", { kind: "agent", agentId: agentB.id, name: "Queue Parent C", via: "lifeos_delegate", initiatorSessionId: sidB, callId: childCallId });
    await enqueue(env.agentId, env.sid, "用户条目");

    env.failNextRelease();
    env.release(); // 第一轮抛错 → 异常结束 → 整批保留不自动发 → 不核销
    await sleep(500);

    const left = await queueOf(env.agentId, env.sid);
    assert.equal(left.length, 2, "整批保留（三结局表：异常 → 不发）");
    const file = await readCalls("workspace");
    assert.equal(file.calls.find((c) => c.id === callId)?.children[0]?.status, "open", "异常轮不核销：活没干就不能标完成");
    assert.equal(promptsB.length, 0, "parent 什么都没收到（无核销、无汇合、无普通回执）");
    releasesB.forEach((resolve) => resolve());
  } finally { env.server.close(); }
});
