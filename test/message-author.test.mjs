// D12a（Task 0028）：会话详情每条 user 消息的 author 投影（TurnOrigin → {kind,id,name}）。
//
// 契约（architect 派活任务书，冻结）：
// - user → {kind:"user", id: profile.id, name: profile.name}
// - guest → {kind:"guest", id: userId, name: username ?? 表名 ?? userId}
// - agent → {kind:"agent", id: agentId, name: name ?? agentId}
// - schedule → {kind:"schedule", id: scheduleId, name: `定时任务 ${itemId}`}（T1 · f-97foptuixy5f）
// - 找不到 origin / batch → 不带 author（读侧不猜：说错作者比不说更糟）
//
// 纯函数穷举（backend 2.7）：deps 注入，不碰真家目录与真 guest db（testing 2.1）。

import assert from "node:assert/strict";
import { test } from "node:test";

import { authorOf, withMessageAuthors } from "../src/message-author.ts";

/** 受控 deps：profile/guestName 可编程，带调用计数供惰性与调用次数断言。 */
function fakeDeps({ profile = { id: "u-xu", name: "xu" }, guestNames = {} } = {}) {
  const calls = { profile: 0, guestName: [] };
  return {
    calls,
    deps: {
      profile: async () => {
        calls.profile += 1;
        return profile;
      },
      guestName: async (userId) => {
        calls.guestName.push(userId);
        return guestNames[userId];
      },
    },
  };
}

test("author=guest：name 用 origin.username，id 用 userId（验收 1 的形状）", async () => {
  const { deps, calls } = fakeDeps();
  const author = await authorOf(
    { kind: "guest", userId: "gu-1", inviteId: "inv-1", username: "laterzxhp@gmail.com" },
    deps,
  );
  assert.deepEqual(author, { kind: "guest", id: "gu-1", name: "laterzxhp@gmail.com" });
  // username 随消息走，不需要查表
  assert.deepEqual(calls.guestName, []);
});

test("author=guest：origin 缺 username（老数据）→ 查 users 表兜底", async () => {
  const { deps } = fakeDeps({ guestNames: { "gu-1": "表里的名字" } });
  const author = await authorOf({ kind: "guest", userId: "gu-1", inviteId: "inv-1" }, deps);
  assert.deepEqual(author, { kind: "guest", id: "gu-1", name: "表里的名字" });
});

test("author=guest：origin 与表都没有 → 回落 userId（originLabel 同口径，不空手）", async () => {
  const { deps } = fakeDeps({});
  const author = await authorOf({ kind: "guest", userId: "gu-1", inviteId: "inv-1" }, deps);
  assert.deepEqual(author, { kind: "guest", id: "gu-1", name: "gu-1" });
});

test("author=agent：name 用 origin 快照；缺失回落 agentId（originLabel 同口径）", async () => {
  const { deps, calls } = fakeDeps();
  const withName = await authorOf({ kind: "agent", agentId: "coder", name: "Coder" }, deps);
  assert.deepEqual(withName, { kind: "agent", id: "coder", name: "Coder" });
  const noName = await authorOf({ kind: "agent", agentId: "reviewer" }, deps);
  assert.deepEqual(noName, { kind: "agent", id: "reviewer", name: "reviewer" });
  // agent 分支不读 profile、不查 guest 表
  assert.equal(calls.profile, 0);
  assert.deepEqual(calls.guestName, []);
});

test("author=schedule：id 用 scheduleId，name 用「定时任务 itemId」（T1 验收 5）", async () => {
  const { deps, calls } = fakeDeps();
  const author = await authorOf(
    {
      kind: "schedule",
      agentId: "coder",
      scheduleId: "lifeos--f-97foptuixy5f--0003--S1",
      itemId: "S1",
      task: { projectId: "lifeos", featureId: "f-97foptuixy5f", taskId: "0003" },
      seq: 3,
    },
    deps,
  );
  assert.deepEqual(author, { kind: "schedule", id: "lifeos--f-97foptuixy5f--0003--S1", name: "定时任务 S1" });
  // 定时任务不查用户 profile、不查访客表
  assert.equal(calls.profile, 0);
  assert.deepEqual(calls.guestName, []);
});

test("author=user：id/name 来自 profile（验收 2 的形状）", async () => {
  const { deps, calls } = fakeDeps({ profile: { id: "u-xu", name: "xu" } });
  const author = await authorOf({ kind: "user" }, deps);
  assert.deepEqual(author, { kind: "user", id: "u-xu", name: "xu" });
  assert.equal(calls.profile, 1);
});

test("找不到 origin（undefined）与 batch → 不带 author（读侧不猜）", async () => {
  const { deps, calls } = fakeDeps();
  assert.equal(await authorOf(undefined, deps), undefined, "老会话无 origin：不带");
  assert.equal(
    await authorOf({ kind: "batch", origins: [{ kind: "user" }] }, deps),
    undefined,
    "batch 是集合来源，单 author 会说错话：不带",
  );
  assert.equal(calls.profile, 0, "不带 author 就不该读 profile");
});

test("withMessageAuthors：只给 user 消息挂 author，assistant/toolResult/压缩卡不动", async () => {
  const { deps } = fakeDeps({ profile: { id: "u-xu", name: "xu" } });
  const input = [
    { role: "user", text: "问", id: "u1", speaker: { kind: "user" } },
    { role: "assistant", text: "答", id: "a1" },
    { role: "user", text: "访客问", id: "u2", speaker: { kind: "guest", userId: "gu-1", inviteId: "i", username: "g@x" } },
    { role: "user", text: "老轮次", id: "u3" },
    { role: "assistant", text: "", id: "c1", blocks: [{ type: "compaction", summary: "s", tokensBefore: 1 }] },
  ];
  const out = await withMessageAuthors(input, deps);
  assert.deepEqual(out.find((m) => m.id === "u1")?.author, { kind: "user", id: "u-xu", name: "xu" });
  assert.equal("author" in (out.find((m) => m.id === "a1") ?? {}), false, "assistant 不挂 author");
  assert.deepEqual(out.find((m) => m.id === "u2")?.author, { kind: "guest", id: "gu-1", name: "g@x" });
  assert.equal("author" in (out.find((m) => m.id === "u3") ?? {}), false, "无 origin：不带 author（验收 3）");
  assert.equal("author" in (out.find((m) => m.id === "c1") ?? {}), false, "压缩卡不挂 author");
});

test("withMessageAuthors：不改输入对象（投影返回新数组）", async () => {
  const { deps } = fakeDeps({ profile: { id: "u-xu", name: "xu" } });
  const input = [
    { role: "user", text: "一", id: "u1", speaker: { kind: "user" } },
    { role: "user", text: "访客", id: "u3", speaker: { kind: "guest", userId: "gu-1", inviteId: "i", username: "g@x" } },
  ];
  const out = await withMessageAuthors(input, deps);
  assert.notEqual(out, input, "返回新数组");
  for (const message of input) assert.equal("author" in message, false, "输入对象不被污染");
  assert.deepEqual(out.map((m) => m.author?.name), ["xu", "g@x"]);
});

test("withMessageAuthors：窗口里没有 kind:user 的 speaker 就不读 profile（惰性）", async () => {
  const { deps, calls } = fakeDeps({ guestNames: {} });
  const input = [
    { role: "user", text: "访客问", id: "u1", speaker: { kind: "guest", userId: "gu-1", inviteId: "i", username: "g@x" } },
    { role: "assistant", text: "答", id: "a1" },
  ];
  const out = await withMessageAuthors(input, deps);
  assert.deepEqual(out.find((m) => m.id === "u1")?.author, { kind: "guest", id: "gu-1", name: "g@x" });
  assert.equal(calls.profile, 0, "访客会话首屏不该为主人读 profile");
});
