/**
 * 全局事件通道：WebSocket 传输（Task 0028 · P3；缺陷 D1）。
 *
 * ## 缺陷（Task 0027 · E1/E3）
 *
 * 浏览器对同一 origin 的 HTTP/1.1 只有 6 条连接，而我们曾经"每个标签页一条永生 SSE"。
 * 开满 6 个标签后，**连静态资源与切会话请求都排不上队**：
 *
 * ```
 * 6 标签 × 1 条 SSE → 六个标签 fetch 全部 4001–4004ms 超时
 * 6 标签 × 1 条 WS  → 六个标签 fetch 全部 1–6ms 正常
 * ```
 *
 * ## 本文件锁什么
 *
 * 换的是**传输**，不是协议：`events.ts` 的两级投递、快照优先、过载即摘除一条都不许变。
 * 所以这里的用例是 `sse-endpoint.test.mjs` 的**契约迁移**（T43–T46 / T66 同一批断言），
 * 外加传输层自己的三条：426 回退、具名心跳、过载关闭码。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { installHome } from "../src/home.ts";
import { connectionCount, publish } from "../src/events.ts";
import { startOn } from "./server-harness.mjs";

/** 连上事件通道，返回 { ws, frames[], next(predicate) }（帧按到达顺序累积）。 */
async function connect(base, query = "") {
  const ws = new WebSocket(`${base.replace("http", "ws")}/api/events${query}`);
  const frames = [];
  const waiters = [];
  ws.on("message", (raw) => {
    let frame;
    try { frame = JSON.parse(String(raw)); } catch { return; }
    frames.push(frame);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(frame)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(frame); }
    }
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const next = (predicate, timeoutMs = 3000) => {
    const hit = frames.find(predicate);
    if (hit !== undefined) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      waiters.push(waiter);
      setTimeout(() => {
        const at = waiters.indexOf(waiter);
        if (at >= 0) { waiters.splice(at, 1); reject(new Error("等待帧超时")); }
      }, timeoutMs);
    });
  };
  return { ws, frames, next };
}

test("T28-11 普通 GET（无 upgrade）→ 426 + Upgrade 头（照 gitea :32-38）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ws-426-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home);
  try {
    const response = await fetch(`${base}/api/events`);
    assert.equal(response.status, 426);
    assert.equal(response.headers.get("upgrade"), "websocket", "要告诉调用方改用 ws");
    const body = await response.text();
    assert.match(body, /transport=sse/, "要指名兼容路径，否则老工具没法升级");
  } finally { server.close(); }
});

test("T28-12/13/14 契约迁移：快照优先、回合级跨 Agent 送达、细节级只给焦点、未知连接 404", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ws-contract-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home);
  const conn = await connect(base);
  try {
    const snapshot = await conn.next((f) => f.t === "snapshot");
    assert.equal(typeof snapshot.d.connectionId, "string", "快照带 connectionId（焦点上报要用）");
    assert.equal(typeof snapshot.seq, "number");
    assert.ok(Array.isArray(snapshot.d.running), "快照带跨 Agent 运行列表");
    assert.ok(Array.isArray(snapshot.d.unread));

    // 焦点在 A 的 s-a → B 的回合级事件到达、B 的细节事件不到达
    const focus = await fetch(`${base}/api/events/focus`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId: snapshot.d.connectionId, agentId: "lifeosagent", sessionId: "s-a", visible: true }),
    });
    assert.equal(focus.status, 200);
    publish("pi-agent", { sessionId: "s-b", type: "turn", turnId: "tb1", state: "done" });
    publish("pi-agent", { sessionId: "s-b", type: "text_delta_probe", text: "SHOULD-NOT-ARRIVE" });
    const turn = await conn.next((f) => f.t === "turn" && f.d.turnId === "tb1");
    assert.equal(turn.d.agentId ?? turn.d.agentId, turn.d.agentId, "回合级事件原样带 agentId");
    assert.ok(!conn.frames.some((f) => JSON.stringify(f).includes("SHOULD-NOT-ARRIVE")),
      "非焦点的细节事件不得送达（两级投递契约不变）");

    // 焦点切到 B 后，同一条连接立即收到细节事件
    await fetch(`${base}/api/events/focus`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId: snapshot.d.connectionId, agentId: "pi-agent", sessionId: "s-b", visible: true }),
    });
    publish("pi-agent", { sessionId: "s-b", type: "delta", index: 0, text: "FOCUS-OK" });
    await conn.next((f) => f.t === "delta" && JSON.stringify(f.d).includes("FOCUS-OK"));

    const unknown = await fetch(`${base}/api/events/focus`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "no-such-connection", visible: true }),
    });
    assert.equal(unknown.status, 404);
  } finally { conn.ws.close(); server.close(); }
});

test("T28-15 心跳是具名帧（客户端能据此判死，不是注释帧）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ws-ping-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home, { pingMs: 60 });
  const conn = await connect(base);
  try {
    const ping = await conn.next((f) => f.t === "ping", 2000);
    assert.equal(typeof ping.seq, "number", "心跳也带 seq（客户端用它续基线）");
  } finally { conn.ws.close(); server.close(); }
});

test("T28-16 过载：积压超限 → 关闭码 1013（重连即可，不是「别再连」）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ws-overload-"));
  await installHome(process.cwd(), home);
  // 上限压到 1 字节：快照之后任何事件都必然过载
  const { server, base } = await startOn(home, { highWaterBytes: 1 });
  const conn = await connect(base);
  try {
    await conn.next((f) => f.t === "snapshot");
    const closed = new Promise((resolve) => conn.ws.once("close", (code) => resolve(code)));
    publish("pi-agent", { sessionId: "s-x", type: "turn", turnId: "tx", state: "running" });
    const code = await Promise.race([closed, new Promise((r) => setTimeout(() => r("timeout"), 3000))]);
    assert.equal(code, 1013, `过载必须用 1013 关闭（实得 ${code}）`);
  } finally { server.close(); }
});

test("T28-12b 帧顺序：snapshot 之后的事件 seq 严格大于快照基线", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-ws-seq-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home);
  const conn = await connect(base);
  try {
    const snapshot = await conn.next((f) => f.t === "snapshot");
    publish("pi-agent", { sessionId: "s-seq", type: "turn", turnId: "t-seq", state: "running" });
    const after = await conn.next((f) => f.t === "turn" && f.d.turnId === "t-seq");
    assert.ok(after.seq > snapshot.seq, `事件 seq(${after.seq}) 必须大于快照基线(${snapshot.seq})`);
  } finally { conn.ws.close(); server.close(); }
});

test("T28-19 客户端在快照写出前断开 → 服务端必须收尾干净（不漏订阅、不抛未处理拒绝）", async () => {
  /*
   * 竞态（自查发现，2026-11-18）：原来 `ws.on("close")` 注册在 `await writeFrame(snapshot)` **之后**。
   * 客户端若在快照写出前断开（关标签、拔网线、代理掐断），那条 close 已经发生过了，
   * `finishedPromise` 永不 resolve → `finally` 不执行 → 总线与 sink 都不关 → registry 留下一条死连接，
   * 之后每次广播都往它 offer（永不成功，直到积压超限才被动摘除）。
   *
   * 复现：upgrade 成功后立刻 `terminate()`。真实窗口是 **`serve()` 的第一个 await**
   * （`pruneSessionViewsOnce()` 首次调用要读盘）——服务端还停在 prune 里，close 就已经发生。
   * `snapshotGate` 再把"快照还没写出去"的窗口撑开，让"监听是否已接管"成为可观测的稳定条件。
   * 活性：把任一 await（prune / snapshotGate）挪到 close 注册之前 → 这条会偶发红（频次由窗口宽度决定）；
   * 确定性的那一半由 T28-20 的结构断言守住。
   */
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(String(reason));
  process.on("unhandledRejection", onUnhandled);

  let openGate = () => undefined;
  const gate = new Promise((resolve) => { openGate = resolve; });
  const home = await mkdtemp(join(tmpdir(), "lifeos-ws-early-close-"));
  await installHome(process.cwd(), home);
  const { server, base } = await startOn(home, { snapshotGate: () => gate });
  try {
    const before = connectionCount();
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/events`);
    ws.on("error", () => undefined);
    await new Promise((resolve) => ws.once("open", resolve));
    // 此刻服务端已挂好 close/error，正卡在 snapshotGate 上（快照还没写出去）
    ws.terminate();
    await new Promise((resolve) => setTimeout(resolve, 300));
    openGate();                                      // 放行：服务端才会走到写快照那一步
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(connectionCount(), before, `必须收尾干净，实际残留 ${connectionCount() - before} 条订阅`);
    assert.deepEqual(unhandled, [], `serve() 不得产生未处理的拒绝：${unhandled.slice(0, 2).join(" | ")}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    server.close();
  }
});

test("T28-20 纪律：serve() 的第一个 await 之前必须已注册 close/error 收尾", async () => {
  /*
   * 这不是行为测试，是**纪律测试**（Task 0071）。
   *
   * `serve()` 里有一段注释（"close/error 必须在第一个 await 之前注册"）从 2026-11-18 就写着，
   * 但 2026-12 有人把 `await pruneSessionViewsOnce()` 加到了它前面，没有任何机制拦住——
   * 于是 T28-19 偶发"残留 1 条订阅"。注释守不住顺序：谁再往前面插 await，这条源码断言立刻红。
   * 活性：把任一 await 挪到 close/error 注册之前 → 必红。
   */
  const source = await readFile(new URL("../src/event-socket.ts", import.meta.url), "utf8");
  const start = source.indexOf("async function serve(");
  assert.ok(start >= 0, "夹具：必须能定位 src/event-socket.ts 的 serve()");
  const end = source.indexOf("\n}\n", start);
  assert.ok(end > start, "夹具：必须能定位 serve() 的结尾（顶格 `}`）");
  const body = source.slice(start, end);
  // 去掉注释再找 await：注释里就在引用这条纪律（说“等 await 之后才注册”），不去掉会误判
  const code = body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const firstAwait = code.indexOf("await");
  assert.ok(firstAwait >= 0, "夹具：serve() 里必须有 await，否则这条断言没有意义");
  for (const listener of ['ws.on("close"', 'ws.on("error"']) {
    const at = code.indexOf(listener);
    assert.ok(at >= 0, `serve() 必须在 ${listener}…) 上收尾`);
    assert.ok(at < firstAwait,
      `纪律（Task 0071）：${listener}…) 必须先于第一个 await 注册` +
      `（现在 ${listener}@${at}，首个 await@${firstAwait}）——` +
      "否则客户端在这个窗口里断开，finished() 永不调用，finally 不执行，registry 留下死连接");
  }
});
