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
