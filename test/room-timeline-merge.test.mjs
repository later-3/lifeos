// room-timeline-merge：房间视图时间线合并的穷举（Task 0001 · P1-d，拍板 D3/D4）。
//
// 活性：把 isSameSourceUserMessage 的窗口从 10s 改成 0（或去掉文本比较），
// 对应断言必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mergedTimelineOf, roomLineOf, isSameSourceUserMessage, SAME_SOURCE_WINDOW_MS,
} from "../frontend/src/api/room-timeline-merge.ts";

const roomMsg = (overrides = {}) => ({
  id: "m-000000000a",
  at: "2026-12-05T10:00:00.000Z",
  authorKind: "user",
  authorId: "xu",
  body: "帮我看看这个",
  ...overrides,
});
const ROOT = "sess-root";

test("M-1 同源判定：规范化文本相等 + 时间差 ≤10s → 同源；文本或时间任一不符 → 不同源", () => {
  const messages = [{ role: "user", text: "帮我看看这个", at: Date.parse("2026-12-05T10:00:05.000Z") }];
  assert.equal(isSameSourceUserMessage(roomMsg(), messages), true);
  assert.equal(isSameSourceUserMessage(roomMsg({ body: "帮我看看这个\n" }), messages), true, "换行压空白后仍同源");
  assert.equal(
    isSameSourceUserMessage(roomMsg({ at: "2026-12-05T10:00:20.000Z" }), messages),
    false,
    `差 ${20 - 5}s > 窗口 ${SAME_SOURCE_WINDOW_MS / 1000}s → 不同源`,
  );
  assert.equal(isSameSourceUserMessage(roomMsg({ body: "另一句话" }), messages), false);
  assert.equal(
    isSameSourceUserMessage(roomMsg({ at: "not-a-time" }), messages),
    false,
    "房间行时间非法 → 不同源（不猜）",
  );
  assert.equal(
    isSameSourceUserMessage(roomMsg(), [{ role: "user", text: "帮我看看这个", at: undefined }]),
    false,
    "session 消息无时间 → 不同源（没法比就是不比）",
  );
  assert.equal(
    isSameSourceUserMessage(roomMsg(), [{ role: "assistant", text: "帮我看看这个", at: Date.parse("2026-12-05T10:00:05.000Z") }]),
    false,
    "assistant 同文不同源（user 行只和 user 消息对）",
  );
});

test("M-2 @ root 的同源 user 行 → 跳过（session 里那条有完整渲染，不重复）", () => {
  const messages = [{ role: "user", text: "帮我看看这个", at: Date.parse("2026-12-05T10:00:05.000Z") }];
  const merged = mergedTimelineOf(messages, [roomMsg({ mention: { agentId: "host", sessionId: ROOT, via: "new" } })], ROOT);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].kind, "message");
});

test("M-3 同源但 session 里已找不到（被裁剪/老数据）→ 兜底渲染房间行，不丢信息", () => {
  const merged = mergedTimelineOf([], [roomMsg({ mention: { agentId: "host", sessionId: ROOT, via: "new" } })], ROOT);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].kind, "room-line");
  assert.equal(merged[0].line.kind, "chat");
});

test("M-4 不 @ 的 user 行 → chat 行（session 流里没有对应，route 不写 session）", () => {
  const merged = mergedTimelineOf([], [roomMsg()], ROOT);
  assert.equal(merged[0].kind, "room-line");
  assert.equal(merged[0].line.kind, "chat");
  assert.equal(merged[0].line.authorId, "xu");
  assert.equal(merged[0].line.body, "帮我看看这个");
});

test("M-5 @ 其他成员 → mention 行（带落点，回复在成员会话）", () => {
  const merged = mergedTimelineOf(
    [],
    [roomMsg({ body: "@coder 把这个修了", mention: { agentId: "coder", sessionId: "sess-coder", via: "reuse" } })],
    ROOT,
  );
  assert.equal(merged[0].line.kind, "mention");
  assert.deepEqual(merged[0].line.mention, { agentId: "coder", sessionId: "sess-coder", via: "reuse" });
});

test("M-6 system 完成行 / 失败行 → done/error 行（灰底系统行的输入）", () => {
  const done = roomLineOf(roomMsg({ authorKind: "system", authorId: "coder", body: "[Coder 完成了 task 0054：修复归属]" }), ROOT);
  assert.equal(done.kind, "done");
  assert.equal(done.authorId, "coder");
  const error = roomLineOf(roomMsg({ authorKind: "system", authorId: "coder", body: "[Coder 失败了：timeout]" }), ROOT);
  assert.equal(error.kind, "error");
});

test("M-7 agent kind（当前无写入路径，类型兼容）→ agent 行，不崩溃", () => {
  const line = roomLineOf(roomMsg({ authorKind: "agent", authorId: "coder" }), ROOT);
  assert.equal(line.kind, "agent");
});

test("M-8 时间对齐：房间行按 at 插进 session 消息之间", () => {
  const messages = [
    { role: "user", text: "第一句", at: Date.parse("2026-12-05T09:00:00.000Z") },
    { role: "assistant", text: "回复", at: Date.parse("2026-12-05T09:01:00.000Z") },
    { role: "user", text: "第二句", at: Date.parse("2026-12-05T09:02:00.000Z") },
  ];
  const merged = mergedTimelineOf(messages, [roomMsg({ at: "2026-12-05T09:01:30.000Z", body: "插队的一句" })], ROOT);
  assert.deepEqual(merged.map((item) => (item.kind === "message" ? item.message.text : item.line.body)),
    ["第一句", "回复", "插队的一句", "第二句"]);
});

test("M-9 时间非法的房间行沉底（不编时间，不冒充中间）；分页边界：session 消息整体重排不影响房间行稳定插入", () => {
  const messages = [{ role: "user", text: "第一句", at: Date.parse("2026-12-05T09:00:00.000Z") }];
  const merged = mergedTimelineOf(messages, [roomMsg({ at: "garbage", body: "没有时间的一句" })], ROOT);
  assert.equal(merged[0].kind, "message");
  assert.equal(merged[1].kind, "room-line", "无时间行沉到已知时间之后");
  // 追加更早的页（分页 prepend 场景）：新页消息更早，房间行仍在它们之后
  const older = [{ role: "user", text: "更早的一句", at: Date.parse("2026-12-04T09:00:00.000Z") }, ...messages];
  const merged2 = mergedTimelineOf(older, [roomMsg({ at: "garbage", body: "没有时间的一句" })], ROOT);
  assert.equal(merged2[2].kind, "room-line", "同一房间行在新页之后仍在末尾");
});

test("M-10 同刻并列：session 消息在前、房间行在后（稳定序）", () => {
  const messages = [{ role: "user", text: "同刻", at: Date.parse("2026-12-05T10:00:00.000Z") }];
  const merged = mergedTimelineOf(messages, [roomMsg({ at: "2026-12-05T10:00:00.000Z", body: "另起一句（不同文不同源）" })], ROOT);
  assert.equal(merged[0].kind, "message");
  assert.equal(merged[1].kind, "room-line");
});
