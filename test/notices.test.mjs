// 通知中心（E2）的行为断言：粒度是"一条通知该不该出现、能不能回查"。
//
// 4 条验收（02-阶段.md）：
// N-1 刷新后历史仍在（落盘）
// N-2 未读数正确（读/未读分别计数）
// N-3 点通知跳会话（事件里必须带 sessionId，界面才跳得动）
// N-4 toast 消失后中心仍在（中心与 toast 是两条独立通道）
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let home;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-notices-"));
  process.env.LIFEOS_HOME = home;
});

after(async () => {
  delete process.env.LIFEOS_HOME;
});

const notices = async () => await import("../src/notices.ts");

test("N-1 落盘：写进去的通知重新读还在（刷新/重启不丢）", async () => {
  const { appendNotice, readNotices } = await notices();
  await appendNotice("agentN1", { kind: "peer_done", sessionId: "s1", text: "coder 完成了" });
  const first = await readNotices("agentN1");
  const second = await readNotices("agentN1");
  assert.equal(first.items.length, 1);
  assert.equal(second.items.length, 1, "再读一次仍在（没有进程内缓存的假象）");
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(join(home, "state", "notices", "agentN1.json"), "utf8");
  assert.match(raw, /coder 完成了/, "磁盘上真有这份内容");
});

test("N-2 未读数：新写的是未读；标一条就少一条；全标完归零", async () => {
  const { appendNotice, readNotices, markNoticesRead, unreadCountOf } = await notices();
  const one = await appendNotice("agentN2", { kind: "peer_done", sessionId: "s1", text: "第一条" });
  await appendNotice("agentN2", { kind: "turn_error", sessionId: "s2", text: "第二条" });
  await appendNotice("agentN2", { kind: "queue_failed", sessionId: "s3", text: "第三条" });
  assert.equal(unreadCountOf(await readNotices("agentN2")), 3, "三条都未读");

  const afterOne = await markNoticesRead("agentN2", [one?.id ?? ""]);
  assert.equal(unreadCountOf(afterOne), 2, "标一条 → 剩 2");

  const afterAll = await markNoticesRead("agentN2");
  assert.equal(unreadCountOf(afterAll), 0, "不传 ids = 全部标已读 → 0");
  assert.equal(afterAll.items.length, 3, "标已读**不删**历史（那是它存在的意义）");
});

test("N-3 每条都带 sessionId（点通知要能跳过去）；顺序是新的在前", async () => {
  const { appendNotice, readNotices } = await notices();
  await appendNotice("agentN3", { kind: "peer_done", sessionId: "older", text: "早的" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await appendNotice("agentN3", { kind: "peer_done", sessionId: "newer", text: "晚的" });
  const file = await readNotices("agentN3");
  assert.equal(file.items[0]?.sessionId, "newer", "新的在前（界面不用每次排）");
  assert.ok(file.items.every((item) => typeof item.sessionId === "string" && item.sessionId !== ""), "每条都能跳");
});

test("N-4 与 toast 无关：写通知不依赖任何界面动作（服务端自己留痕）", async () => {
  /*
   * toast 是**前端**的瞬时反馈（2.6s 就没了），通知中心是**服务端**的历史。
   * 这条断言的是"服务端这一侧独立成立"：不调用任何前端代码，写进去的东西照样读得出来。
   * 反过来说：如果哪天有人把通知改成"前端收到 toast 时顺手写中心"，
   * 那么用户没打开页面那一刻发生的事就永远不会有记录 —— 这条用例不会红，
   * 但 e2e 的 N-4 会（见 test/queue-dispatch.test.mjs 的 notices_changed 用例）。
   */
  const { appendNotice, readNotices } = await notices();
  await appendNotice("agentN4", { kind: "turn_error", sessionId: "s9", text: "服务端自己写的" });
  const file = await readNotices("agentN4");
  assert.equal(file.items.length, 1);
});

test("坏文件 / 不存在的 agent → 空列表（不抛、不猜）", async () => {
  const { readNotices } = await notices();
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(join(home, "state", "notices"), { recursive: true });
  await writeFile(join(home, "state", "notices", "broken.json"), "{ not json", "utf8");
  assert.deepEqual((await readNotices("broken")).items, [], "坏 JSON → 空");
  assert.deepEqual((await readNotices("never-existed")).items, [], "不存在 → 空");
});

test("路径穿越被拒（非法 agentId 不落到文件系统）", async () => {
  const { readNotices } = await notices();
  // 读侧：非法 id 直接空（不尝试 join 出去）
  assert.deepEqual((await readNotices("../../outside")).items, [], "读侧不穿越");
});

test("并发写不丢条目（同一 Agent 串行化）", async () => {
  const { appendNotice, readNotices } = await notices();
  await Promise.all(Array.from({ length: 10 }, (_unused, index) =>
    appendNotice("agentNC", { kind: "peer_done", sessionId: `s${index}`, text: `第 ${index} 条` })));
  const file = await readNotices("agentNC");
  assert.equal(file.items.length, 10, "10 次并发一条不少");
  assert.equal(new Set(file.items.map((item) => item.id)).size, 10, "id 不重复");
});

test("逐元素校验：单条形状不对的被丢掉，其余照常读（不整份作废）", async () => {
  const { readNotices } = await notices();
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(join(home, "state", "notices"), { recursive: true });
  await writeFile(join(home, "state", "notices", "partial.json"), JSON.stringify({
    schemaVersion: 1,
    items: [
      { id: "n-1", at: "2026-11-30T00:00:00.000Z", kind: "peer_done", text: "好的那条", read: false },
      { id: 42, at: "x", kind: "peer_done", text: "坏的那条" },
      null,
    ],
  }), "utf8");
  const file = await readNotices("partial");
  assert.equal(file.items.length, 1, "只留形状对的那条");
  assert.equal(file.items[0]?.text, "好的那条");
});
