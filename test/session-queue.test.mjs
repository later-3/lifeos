// 会话队列（E 阶段）的行为断言。
//
// 覆盖 11 条验收里的 E-1..E-9、E-11（E-10 来源在 E-1/E-5 里一并断言）。
// E-7/E-8/E-9（自动发 / 打断不发 / 异常不发）走真实 runTurn 收尾，用例在
// test/queue-dispatch.test.mjs（打桩 prompt，不调模型）。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let home;

before(async () => {
  // 队列只需要 resolveHome() + 目录可写，不需要完整骨架（与 session-read 测试同一手法）。
  home = await mkdtemp(join(tmpdir(), "lifeos-queue-"));
  process.env.LIFEOS_HOME = home;
});

after(async () => {
  delete process.env.LIFEOS_HOME;
});

async function queue() {
  return await import("../src/session-queue.ts");
}

test("E-1/E-2/E-10 队列与 (agent, session) 绑定：A 的队列不出现在 B，来源带 kind", async () => {
  const { enqueue, readQueue } = await queue();
  await enqueue("agentA", "sessA", { text: "给 A 的第一条", from: { kind: "user" } });
  await enqueue("agentA", "sessA", { text: "来自 architect", from: { kind: "agent", agentId: "architect" } });

  const a = await readQueue("agentA", "sessA");
  assert.equal(a.items.length, 2, "A 的队列有两条");
  assert.deepEqual(a.items[0].from, { kind: "user" }, "E-10 第一条来源是用户");
  assert.deepEqual(a.items[1].from, { kind: "agent", agentId: "architect" }, "E-10 第二条来源是 Agent");

  const b = await readQueue("agentA", "sessB");
  assert.deepEqual(b.items, [], "E-2 同 Agent 的另一个会话看不到");
  const other = await readQueue("agentB", "sessA");
  assert.deepEqual(other.items, [], "E-2 同一个 sessionId 换个 Agent 也看不到（路径两段都隔离）");
});

test("E-3 落盘：重新读（模拟刷新/重启）仍在", async () => {
  const { enqueue, readQueue } = await queue();
  await enqueue("agentA", "sessPersist", { text: "刷新后还在", from: { kind: "user" } });
  // 读盘是每次新读文件（没有进程内缓存）——同一进程里读两次就是"重启后"的等价证据之一；
  // 更强的证据是直接读文件：见下一条断言。
  const first = await readQueue("agentA", "sessPersist");
  const second = await readQueue("agentA", "sessPersist");
  assert.equal(first.items.length, 1);
  assert.equal(second.items.length, 1);
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(join(home, "state", "queued", "agentA", "sessPersist.json"), "utf8");
  assert.match(raw, /刷新后还在/, "磁盘上真有这份内容");
});

test("E-4 单条删除：删一条不影响另一条；删不存在的 → queue_item_not_found", async () => {
  const { enqueue, removeQueued, readQueue } = await queue();
  const one = await enqueue("agentA", "sessDel", { text: "第一条", from: { kind: "user" } });
  const two = await enqueue("agentA", "sessDel", { text: "第二条", from: { kind: "user" } });

  const removed = await removeQueued("agentA", "sessDel", one.id);
  assert.equal(removed.ok, true);
  const after = await readQueue("agentA", "sessDel");
  assert.deepEqual(after.items.map((item) => item.text), ["第二条"], "只剩第二条");

  const again = await removeQueued("agentA", "sessDel", one.id);
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.code, "queue_item_not_found", "重复删是明确失败，不是静默成功");
  assert.equal((await readQueue("agentA", "sessDel")).items[0].id, two.id);
});

test("E-5 单条改：只改那一条；空文本 → invalid_request", async () => {
  const { enqueue, updateQueued, readQueue } = await queue();
  const one = await enqueue("agentA", "sessEdit", { text: "原文一", from: { kind: "user" } });
  await enqueue("agentA", "sessEdit", { text: "原文二", from: { kind: "user" } });

  const ok = await updateQueued("agentA", "sessEdit", one.id, "改过的");
  assert.equal(ok.ok, true);
  const after = await readQueue("agentA", "sessEdit");
  assert.deepEqual(after.items.map((item) => item.text), ["改过的", "原文二"], "只改第一条，第二条不动");

  const blank = await updateQueued("agentA", "sessEdit", one.id, "   ");
  assert.equal(blank.ok, false);
  if (!blank.ok) assert.equal(blank.code, "invalid_request");
  const missing = await updateQueued("agentA", "sessEdit", "q-999", "x");
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "queue_item_not_found");
});

test("E-6 调序：移到位置生效；越界 → invalid_request（不夹取）", async () => {
  const { enqueue, moveQueued, readQueue } = await queue();
  const one = await enqueue("agentA", "sessMove", { text: "①", from: { kind: "user" } });
  await enqueue("agentA", "sessMove", { text: "②", from: { kind: "user" } });
  await enqueue("agentA", "sessMove", { text: "③", from: { kind: "user" } });

  const moved = await moveQueued("agentA", "sessMove", one.id, 2);
  assert.equal(moved.ok, true);
  const after = await readQueue("agentA", "sessMove");
  assert.deepEqual(after.items.map((item) => item.text), ["②", "③", "①"], "① 移到末尾");

  const bad = await moveQueued("agentA", "sessMove", one.id, 3);
  assert.equal(bad.ok, false, "to === length 越界（合法下标 0..2）");
  if (!bad.ok) assert.equal(bad.code, "invalid_request");
  assert.deepEqual((await readQueue("agentA", "sessMove")).items.map((item) => item.text), ["②", "③", "①"], "越界不改动");
});

test("E-11 消费后消失：shiftQueued 取走队首并从队列里移除", async () => {
  const { enqueue, shiftQueued, readQueue } = await queue();
  await enqueue("agentA", "sessShift", { text: "先发", from: { kind: "user" } });
  await enqueue("agentA", "sessShift", { text: "后发", from: { kind: "user" } });

  const head = await shiftQueued("agentA", "sessShift");
  assert.equal(head?.text, "先发", "取到队首");
  const rest = await readQueue("agentA", "sessShift");
  assert.deepEqual(rest.items.map((item) => item.text), ["后发"], "队首已消费");

  await shiftQueued("agentA", "sessShift");
  assert.equal(await shiftQueued("agentA", "sessShift"), undefined, "空队列 → undefined");
});

test("并发 append 不丢条目（同一个 (agent, session) 串行化）", async () => {
  const { enqueue, readQueue } = await queue();
  await Promise.all(
    Array.from({ length: 12 }, (_unused, index) => enqueue("agentC", "sessConcurrent", { text: `第 ${index} 条`, from: { kind: "user" } })),
  );
  const result = await readQueue("agentC", "sessConcurrent");
  assert.equal(result.items.length, 12, "12 次并发追加一条不少");
  const ids = new Set(result.items.map((item) => item.id));
  assert.equal(ids.size, 12, "id 不重复");
  assert.deepEqual(result.items.map((item) => item.text), Array.from({ length: 12 }, (_unused, index) => `第 ${index} 条`), "顺序 = 到达顺序");
});

test("坏文件/不存在 → 空队列（不抛、不猜）", async () => {
  const { readQueue } = await queue();
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(join(home, "state", "queued", "agentD"), { recursive: true });
  await writeFile(join(home, "state", "queued", "agentD", "broken.json"), "{ not json", "utf8");
  assert.deepEqual((await readQueue("agentD", "broken")).items, [], "坏 JSON → 空");
  assert.deepEqual((await readQueue("agentD", "never-existed")).items, [], "不存在 → 空");
});

test("非法 id 不落到文件系统（路径穿越挡在写之前）", async () => {
  const { enqueue } = await queue();
  await assert.rejects(async () => await enqueue("../../outside", "sessX", { text: "x", from: { kind: "user" } }), /invalid_request|路径/);
  await assert.rejects(async () => await enqueue("agentE", "../escape", { text: "x", from: { kind: "user" } }), /invalid_request|路径/);
});

// ─────────────────────────────────────────────────────────────
// 图片随消息排队（2026-12-02 缺陷修复：之前入队丢弃图片，用户附图排队后图静默丢失）
// ─────────────────────────────────────────────────────────────

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("IMG-1 带图入队：images 原样落盘、读回不丢", async () => {
  const { enqueue, readQueue } = await queue();
  const images = [
    { data: PNG_1PX, mimeType: "image/png" },
    { data: PNG_1PX, mimeType: "image/jpeg" },
  ];
  await enqueue("agentImg", "s1", { text: "看这两张图", from: { kind: "user" }, images });
  const items = (await readQueue("agentImg", "s1")).items;
  assert.equal(items.length, 1);
  assert.deepEqual(items[0]?.images, images, "两张图都在（data + mimeType）");

  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(join(home, "state", "queued", "agentImg", "s1.json"), "utf8");
  assert.match(raw, /iVBORw0KGgo/, "base64 真的落盘了（刷新/重启后还在）");
});

test("IMG-2 不带图入队：不写 images 字段（不留空数组）", async () => {
  const { enqueue, readQueue } = await queue();
  await enqueue("agentImg", "s2", { text: "纯文字", from: { kind: "user" } });
  const item = (await readQueue("agentImg", "s2")).items[0];
  assert.equal(item?.images, undefined, "没有图就不写这个键");
});

test("IMG-3 坏图片元素被丢掉，好元素保留（不整条丢）", async () => {
  const { enqueue, readQueue } = await queue();
  await enqueue("agentImg", "s3", { text: "混合", from: { kind: "user" },
    images: [{ data: PNG_1PX, mimeType: "image/png" }] });
  // 直接改文件：塞一个坏元素（mimeType 不在白名单）+ 一个好元素
  const { writeFile, readFile } = await import("node:fs/promises");
  const path = join(home, "state", "queued", "agentImg", "s3.json");
  const raw = JSON.parse(await readFile(path, "utf8"));
  raw.items[0].images.push({ data: PNG_1PX, mimeType: "text/html" }, { data: 42, mimeType: "image/png" });
  await writeFile(path, JSON.stringify(raw), "utf8");
  const items = (await readQueue("agentImg", "s3")).items;
  assert.equal(items[0]?.images?.length, 1, "只有合法的那张留下（坏 mimeType / 坏 data 丢弃）");
});

test("IMG-4 编辑文字不动图片；下发载荷带图（DispatchPayload）", async () => {
  const { enqueue, readQueue, updateQueued, shiftQueued } = await queue();
  const item = await enqueue("agentImg", "s4", { text: "原文", from: { kind: "user" },
    images: [{ data: PNG_1PX, mimeType: "image/png" }] });
  await updateQueued("agentImg", "s4", item.id, "改过的文字");
  const after = (await readQueue("agentImg", "s4")).items[0];
  assert.equal(after?.images?.length, 1, "改文字不丢图");
  assert.equal(after?.text, "改过的文字");

  const head = await shiftQueued("agentImg", "s4");
  assert.deepEqual(head?.images, [{ data: PNG_1PX, mimeType: "image/png" }], "下发取到的队首带图");
});

// ===== 0043 · #142 派活幂等：入队去重 + delivered 留痕 =====
//
// 现场（01-background）：state/queued/coder/01a27529….json 同段正文 8 条、createdAt 挤在
// 146ms、8 个 callId 互不相同 → 发起侧同一秒 8 次独立 lifeos_send，全部入队 → 副作用 ×8。
// 修复：agent 来源同发起会话 + 同正文 + 5 秒窗口 → 不重复入队（返回已保留的那条）；
//       user/guest 豁免（用户连发两条一样的话是真实行为，吞掉 = 静默丢失）；
//       投递成功写 delivered 留痕段（最近 50 条，诊断"入队重复 vs 投递重复"）。

/** agent origin（带发起会话与 callId，= lifeos_send 撞运行时入队的真实形状）。 */
function agentOrigin(agentId, callId, initiatorSessionId = "init-1") {
  return { kind: "agent", agentId, via: "lifeos_send", initiatorSessionId, callId };
}

/** 读当天 backend 日志里匹配 msg 片段的行数（断言"命中日志"用；先 flushLogs 排空写链）。 */
async function logLinesContaining(fragment) {
  const { flushLogs, logsDir } = await import("../src/logging.ts");
  const { readdir, readFile } = await import("node:fs/promises");
  await flushLogs();
  const dir = logsDir();
  let lines = [];
  for (const entry of await readdir(dir)) {
    if (!/^backend-\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry)) continue;
    const raw = await readFile(join(dir, entry), "utf8").catch(() => "");
    lines = lines.concat(raw.split("\n").filter((line) => line.includes(fragment)));
  }
  return lines;
}

test("0043-1 agent 同发起会话同正文 3 连发（callId 互异）→ 队列 1 条、返回同一条、命中日志 2 条", async () => {
  const { enqueue, readQueue } = await queue();
  const first = await enqueue("agentD", "sD1", { text: "同一句派活", from: agentOrigin("architect", "call-a") });
  const second = await enqueue("agentD", "sD1", { text: "同一句派活", from: agentOrigin("architect", "call-b") });
  const third = await enqueue("agentD", "sD1", { text: "同一句派活", from: agentOrigin("architect", "call-c") });

  const items = (await readQueue("agentD", "sD1")).items;
  assert.equal(items.length, 1, "三条只入队一条");
  assert.equal(second.id, first.id, "第二次返回已保留的那条（queued:true 形状不变）");
  assert.equal(third.id, first.id, "第三次同上");
  assert.equal(items[0].id, first.id);

  const hits = await logLinesContaining("重复入队已去重");
  assert.equal(hits.length, 2, "第 2、3 次各写一条命中日志");
  assert.ok(hits.every((line) => line.includes("agentD") && line.includes("sD1")), "日志带 agentId/sessionId");
  assert.ok(hits.some((line) => line.includes("call-b")) && hits.some((line) => line.includes("call-c")), "日志带被丢弃的 callId");
});

test("0043-2 同 from 不同正文 → 2 条（不去重）", async () => {
  const { enqueue, readQueue } = await queue();
  await enqueue("agentD", "sD2", { text: "第一条", from: agentOrigin("architect", "call-a") });
  await enqueue("agentD", "sD2", { text: "第二条", from: agentOrigin("architect", "call-b") });
  assert.equal((await readQueue("agentD", "sD2")).items.length, 2);
});

test("0043-3 同正文、键互不相同（agentId 或发起会话不同）→ 3 条全保留（回执地址各自在）", async () => {
  const { enqueue, readQueue } = await queue();
  await enqueue("agentD", "sD3", { text: "同一句", from: agentOrigin("architect", "call-a", "init-1") });
  await enqueue("agentD", "sD3", { text: "同一句", from: agentOrigin("architect", "call-b", "init-2") });
  await enqueue("agentD", "sD3", { text: "同一句", from: agentOrigin("coder", "call-c", "init-1") });
  const items = (await readQueue("agentD", "sD3")).items;
  assert.equal(items.length, 3, "三条键互不相同（agent:architect:init-1 / agent:architect:init-2 / agent:coder:init-1）→ 都不拦");
  assert.deepEqual(items.map((item) => item.from.initiatorSessionId).sort(), ["init-1", "init-1", "init-2"], "每发的回执地址都在");
});

test("0043-3b 同发起会话同正文 → 拦；换发起会话同正文 → 不拦（键含 initiatorSessionId 的正向验证）", async () => {
  const { enqueue, readQueue } = await queue();
  await enqueue("agentD", "sD3b", { text: "同一句", from: agentOrigin("architect", "call-a", "init-1") });
  await enqueue("agentD", "sD3b", { text: "同一句", from: agentOrigin("architect", "call-b", "init-1") },);
  await enqueue("agentD", "sD3b", { text: "同一句", from: agentOrigin("architect", "call-c", "init-2") });
  const items = (await readQueue("agentD", "sD3b")).items;
  assert.equal(items.length, 2, "同键（init-1）的第二发被拦；init-2 的合法双发保留");
});

test("0043-4 窗口外（保留条 6 秒前）→ 2 条", async () => {
  const { enqueue, readQueue } = await queue();
  await enqueue("agentD", "sD4", { text: "同一句", from: agentOrigin("architect", "call-a") });
  // 直接改文件把保留条的 createdAt 拨到 6 秒前（避免测试钩子；IMG-3 同一手法）
  const { writeFile, readFile } = await import("node:fs/promises");
  const path = join(home, "state", "queued", "agentD", "sD4.json");
  const raw = JSON.parse(await readFile(path, "utf8"));
  raw.items[0].createdAt = new Date(Date.now() - 6000).toISOString();
  await writeFile(path, JSON.stringify(raw), "utf8");

  await enqueue("agentD", "sD4", { text: "同一句", from: agentOrigin("architect", "call-b") });
  assert.equal((await readQueue("agentD", "sD4")).items.length, 2, "5 秒窗口外不拦");
});

test("0043-5 user 豁免：1 秒内连发两条相同正文 → 2 条（architect 放行时加的验收）", async () => {
  const { enqueue, readQueue } = await queue();
  await enqueue("agentD", "sD5", { text: "好的", from: { kind: "user" } });
  await enqueue("agentD", "sD5", { text: "好的", from: { kind: "user" } });
  assert.equal((await readQueue("agentD", "sD5")).items.length, 2, "用户连发不吞（吞掉=前端已渲染排队、后端没有这条的静默丢失）");
});

test("0043-6 guest 豁免：同正文 2 连发 → 2 条", async () => {
  const { enqueue, readQueue } = await queue();
  await enqueue("agentD", "sD6", { text: "在吗", from: { kind: "guest", userId: "g1", inviteId: "inv1" } });
  await enqueue("agentD", "sD6", { text: "在吗", from: { kind: "guest", userId: "g1", inviteId: "inv1" } });
  assert.equal((await readQueue("agentD", "sD6")).items.length, 2);
});

test("0043-7 并发 8 连发（事故形态）→ 队列 1 条", async () => {
  const { enqueue, readQueue } = await queue();
  // 不 await 逐条，Promise.all 同时发：判重在 serial 锁内，8 个并发只放行第一个
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      enqueue("agentD", "sD7", { text: "同一秒的 8 连发", from: agentOrigin("architect", `call-${i}`) })),
  );
  assert.equal((await readQueue("agentD", "sD7")).items.length, 1, "并发判重不竞态（锁外判重会 8 条全过）");
});

test("0043-8 markDelivered：投递后 items 空、delivered 出现一条带 deliveredAt；readQueue 原样返回", async () => {
  const { enqueue, readQueue, markDelivered, takeQueued } = await queue();
  const item = await enqueue("agentD", "sD8", { text: "要投递的一条", from: agentOrigin("architect", "call-a") });
  // 真实投递流程：take 把条目移出 items（take/restore 一行没动）→ 投递成功 → markDelivered 留痕
  const taken = await takeQueued("agentD", "sD8", item.id);
  assert.ok(taken, "take 成功");
  await markDelivered("agentD", "sD8", [taken.item]);

  const queue1 = await readQueue("agentD", "sD8");
  assert.equal(queue1.items.length, 0, "items 空（take 语义没动，delivered 是附加段）");
  assert.equal(queue1.delivered?.length, 1, "delivered 出现一条");
  const row = queue1.delivered?.[0];
  assert.ok(row, "delivered[0] 存在");
  assert.equal(row.itemId, item.id, "itemId 对得上");
  assert.ok(Number.isFinite(Date.parse(row.deliveredAt)), "deliveredAt 是可解析的时间");
  assert.equal(row.text, "要投递的一条", "text 留痕");
  assert.deepEqual(row.from, agentOrigin("architect", "call-a"), "from 留痕（诊断入队重复 vs 投递重复）");

  const queue2 = await readQueue("agentD", "sD8");
  assert.deepEqual(queue2.delivered, queue1.delivered, "重新读（模拟刷新）一致：readQueue 原样透传 delivered 段");
});

test("0043-9 delivered 环形：投 60 条 → 长度 ≤ 50 且留的是最新的", async () => {
  const { enqueue, readQueue, markDelivered } = await queue();
  const items = [];
  for (let i = 0; i < 60; i += 1) {
    items.push(await enqueue("agentD", "sD9", { text: `第 ${i} 条`, from: { kind: "user" } }));
  }
  await markDelivered("agentD", "sD9", items);
  const { delivered } = await readQueue("agentD", "sD9");
  assert.ok(delivered.length <= 50, `上限 50（实际 ${delivered.length}）`);
  assert.equal(delivered[0].itemId, items[59].id, "最新的排最前");
  assert.equal(delivered.at(-1).itemId, items[10].id, "最旧的 10 条被挤出");
});

test("0043-10 接线·单条：dispatchQueuedItem 成功 → delivered 出现、items 空", async () => {
  const { enqueue, readQueue } = await queue();
  const { setQueueDispatcher, dispatchQueuedItem } = await import("../src/queue-dispatch.ts");
  setQueueDispatcher(async () => "sent");
  try {
    const item = await enqueue("agentD", "sD10", { text: "手动单发", from: { kind: "user" } });
    const result = await dispatchQueuedItem({ agentId: "agentD", sessionId: "sD10", itemId: item.id });
    assert.deepEqual(result, { ok: true, sent: true });
    const q = await readQueue("agentD", "sD10");
    assert.equal(q.items.length, 0);
    assert.equal(q.delivered?.length, 1);
    assert.equal(q.delivered[0].itemId, item.id);
  } finally {
    setQueueDispatcher(undefined);
  }
});

test("0043-11 接线·批：dispatchPendingAfterTurn(done) 成功 → 批内每条都进 delivered", async () => {
  const { enqueue, readQueue } = await queue();
  const { setQueueDispatcher, dispatchPendingAfterTurn } = await import("../src/queue-dispatch.ts");
  setQueueDispatcher(async () => "sent");
  try {
    const a = await enqueue("agentD", "sD11", { text: "批第一条", from: { kind: "user" } });
    const b = await enqueue("agentD", "sD11", { text: "批第二条", from: { kind: "user" } });
    const sent = await dispatchPendingAfterTurn({ agentId: "agentD", sessionId: "sD11", ending: "done" });
    assert.equal(sent, 2);
    const q = await readQueue("agentD", "sD11");
    assert.equal(q.items.length, 0);
    assert.deepEqual(q.delivered?.map((row) => row.itemId), [b.id, a.id], "批内两条都有留痕（最新的排最前，与环形语义一致）");
  } finally {
    setQueueDispatcher(undefined);
  }
});

test("0043-12 投递失败不写 delivered（失败=放回队列，不是投递）", async () => {
  const { enqueue, readQueue } = await queue();
  const { setQueueDispatcher, dispatchQueuedItem } = await import("../src/queue-dispatch.ts");
  setQueueDispatcher(async () => "failed");
  try {
    const item = await enqueue("agentD", "sD12", { text: "会失败的一条", from: { kind: "user" } });
    const result = await dispatchQueuedItem({ agentId: "agentD", sessionId: "sD12", itemId: item.id });
    assert.deepEqual(result, { ok: true, sent: false });
    const q = await readQueue("agentD", "sD12");
    assert.equal(q.items.length, 1, "失败放回队列");
    assert.equal(q.delivered, undefined, "没投出去就不留痕");
  } finally {
    setQueueDispatcher(undefined);
  }
});
