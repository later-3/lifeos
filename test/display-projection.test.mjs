/**
 * 显示投影 vs 模型投影（Task 0042 · P4）。
 *
 * ## 为什么要分开（实测）
 *
 * `displayMessagesOf()` 读 Pi 的 `buildSessionProjection()` —— 那是**模型上下文**：压缩之后
 * `firstKeptEntryId` 之前的条目不再进入投影。实测 `01a21597`（真实会话）：
 *
 * | | 模型投影 | 原始分支 |
 * |---|---|---|
 * | 条目 | 312 条消息 | 6,281 条消息 |
 * | user 消息 | **1** | **130** |
 * | 压缩 | 1 张卡（放队首） | 3 条 compaction entry（各有自己的位置） |
 *
 * 用户报的"往上滚看不到历史"就是这张表的第一行。
 *
 * pi-desktop 的 ADR 0030 把它写成硬约束：
 * > the host appends a typed checkpoint line to the session JSONL and **never deletes,
 * > rewrites, or hides visible messages**; only the newest valid checkpoint rebuilds model context
 *
 * 所以显示侧改读"整条分支 + 按 `firstKeptEntryId` 摆压缩卡"，模型侧一个字不动。
 * 压缩卡位置与 pi-desktop 的 `throughMessageId` 同义（"the row renders right after it"）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { displayMessagesOf } from "../src/agent-host.ts";

const msg = (id, role, content, prevId = null, extra = {}) => ({
  type: "message", id, parentId: prevId, timestamp: "2026-01-01T00:00:01.000Z",
  message: { role, content, timestamp: 1, ...extra },
});

async function makeSession(entries) {
  const dir = await mkdtemp(join(tmpdir(), "display-projection-"));
  const file = join(dir, "2026-01-01T00-00-00-000Z_test.jsonl");
  const lines = [
    { type: "session", version: 3, id: "test-session", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    ...entries,
  ];
  await writeFile(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  return { dir, file };
}

const stateOf = (file, dir) => ({ session: { sessionManager: SessionManager.open(file, dir, dir) } });

/**
 * **对照事实源**：直接用 Pi 的 `buildSessionProjection()` 复刻"模型上下文"里的 user 消息数。
 * 不在产品代码里留一个只为测试存在的第二个读路径（api 2.7），所以对照放在测试这一侧。
 */
const modelUserCountOf = (state) => state.session.sessionManager.buildSessionProjection()
  .entries.flatMap((entry) => entry.messages)
  .filter((message) => message.role === "user").length;

const usersOf = (list) => list.filter((m) => m.role === "user");
const cardsOf = (list) => list.filter((m) => (m.blocks ?? []).some((b) => b.type === "compaction"));

test("P4-1 无压缩的会话：显示投影与模型投影逐条相同（含顺序与 id）", async () => {
  const { dir, file } = await makeSession([
    msg("u1", "user", [{ type: "text", text: "第一问" }]),
    msg("a1", "assistant", [{ type: "text", text: "第一答" }], "u1", { stopReason: "end" }),
    msg("u2", "user", [{ type: "text", text: "第二问" }], "a1"),
    msg("a2", "assistant", [{ type: "text", text: "第二答" }], "u2", { stopReason: "end" }),
  ]);
  const state = stateOf(file, dir);
  const display = displayMessagesOf(state);
  assert.deepEqual(display.map((m) => m.role), ["user", "assistant", "user", "assistant"], "无压缩时顺序原样");
  assert.deepEqual(usersOf(display).map((m) => m.text), ["第一问", "第二问"]);
  assert.equal(display.some((m) => (m.blocks ?? []).some((b) => b.type === "compaction")), false, "没有压缩就不该有卡");
});

test("P4-2 一次压缩：**被压缩的提问仍在**，卡片在 firstKeptEntryId 那条之前", async () => {
  const { dir, file } = await makeSession([
    msg("u1", "user", [{ type: "text", text: "很早的提问 A" }]),
    msg("a1", "assistant", [{ type: "text", text: "很早的回答 A" }], "u1", { stopReason: "end" }),
    msg("u2", "user", [{ type: "text", text: "很早的提问 B" }], "a1"),
    msg("a2", "assistant", [{ type: "text", text: "保留段第一条" }], "u2", { stopReason: "end" }),
    /* 压缩条目接在链尾之前：先写 u3/a3，再把 c1 插在 a2 之后但**作为链上的节点**——
       这里用 parentId=u3 的方式不行（会把 a3 变旁支），正确做法是 c1 的 parent = a2、
       其后的 u3 的 parent = c1（见下面这个顺序）。 */
    {
      type: "compaction", id: "c1", parentId: "a2", timestamp: "2026-01-01T00:00:02.000Z",
      summary: "摘要正文", firstKeptEntryId: "a2", tokensBefore: 1000,
    },
    msg("u3", "user", [{ type: "text", text: "之后的提问" }], "c1"),
    msg("a3", "assistant", [{ type: "text", text: "之后的回答" }], "u3", { stopReason: "end" }),
  ]);
  const state = stateOf(file, dir);
  const display = displayMessagesOf(state);

  // 前提：模型投影里确实丢了前面的提问（否则这条测不到东西）
  assert.equal(modelUserCountOf(state), 1, "模型投影只剩 1 条 user（这是 P4 要修的现场）");
  // 显示投影：3 条 user 全在
  assert.equal(usersOf(display).length, 3, "显示投影必须保留被压缩掉的提问");
  assert.deepEqual(usersOf(display).map((m) => m.text), ["很早的提问 A", "很早的提问 B", "之后的提问"]);

  // 卡片位置：在 a2 之前（a2 是 firstKeptEntryId）
  const ids = display.map((m) => m.id);
  const cardIndex = ids.indexOf("c1");
  const keptIndex = ids.indexOf("a2");
  assert.ok(cardIndex >= 0, "卡片必须出现在显示投影里");
  assert.equal(cardIndex, keptIndex - 1, "卡片紧挨在 firstKeptEntryId 那条之前");
});

test("P4-3 三次压缩：3 张卡各在各的位置，互不干扰", async () => {
  const entries = [];
  const users = ["u1", "u2", "u3", "u4"];
  let prev = null;
  for (const id of users) {
    entries.push(msg(id, "user", [{ type: "text", text: `问 ${id}` }], prev));
    prev = id;
    const aid = `a${id.slice(1)}`;
    entries.push(msg(aid, "assistant", [{ type: "text", text: `答 ${aid}` }], prev, { stopReason: "end" }));
    prev = aid;
  }
  // 在 a1 / a2 / a3 三处各放一张卡（firstKeptEntryId 分别是它们的下一条）
  const withCards = [];
  for (const entry of entries) {
    withCards.push(entry);
    if (entry.id === "a1" || entry.id === "a2" || entry.id === "a3") {
      withCards.push({
        type: "compaction", id: `c-${entry.id}`, parentId: entry.id, timestamp: "2026-01-01T00:00:02.000Z",
        summary: `摘要 ${entry.id}`, firstKeptEntryId: entry.id, tokensBefore: 1000,
      });
    }
  }
  const { dir, file } = await makeSession(withCards);
  const display = displayMessagesOf(stateOf(file, dir));
  const cards = cardsOf(display);
  assert.equal(cards.length, 3, "三张卡都要在（不合并、不丢）");
  for (const kept of ["a1", "a2", "a3"]) {
    const ids = display.map((m) => m.id);
    assert.equal(ids.indexOf(`c-${kept}`), ids.indexOf(kept) - 1, `卡 c-${kept} 必须在 ${kept} 之前`);
  }
  assert.equal(usersOf(display).length, 4, "4 条提问一条不少");
});

test("P4-4 `context_edit` 在显示侧被忽略（用户看到的是他当时看到的）", async () => {
  const { dir, file } = await makeSession([
    msg("u1", "user", [{ type: "text", text: "原始提问" }]),
    {
      type: "context_edit", id: "e1", parentId: "u1", timestamp: "2026-01-01T00:00:02.000Z",
      targetId: "u1", replacement: { content: [{ type: "text", text: "被改写后的提问" }] },
    },
    msg("a1", "assistant", [{ type: "text", text: "回答" }], "e1", { stopReason: "end" }),
  ]);
  const display = displayMessagesOf(stateOf(file, dir));
  const u1 = display.find((m) => m.id === "u1");
  assert.equal(u1?.text, "原始提问", "显示侧不应用 context_edit（ADR 0030：never rewrites visible messages）");
});

test("P4-5 `lifeos_turn_origin` 的说话人配对仍然正确（跨压缩边界也对）", async () => {
  const { dir, file } = await makeSession([
    {
      type: "custom", id: "o1", customType: "lifeos_turn_origin", parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      data: { kind: "agent", agentId: "reviewer", name: "Reviewer" },
    },
    msg("u1", "user", [{ type: "text", text: "来自 reviewer 的提问" }], "o1"),
    msg("a1", "assistant", [{ type: "text", text: "回答" }], "u1", { stopReason: "end" }),
    {
      type: "compaction", id: "c1", parentId: "a1", timestamp: "2026-01-01T00:00:02.000Z",
      summary: "摘要", firstKeptEntryId: "a1", tokensBefore: 1000,
    },
    msg("u2", "user", [{ type: "text", text: "用户自己的提问" }], "c1"),
    msg("a2", "assistant", [{ type: "text", text: "回答 2" }], "u2", { stopReason: "end" }),
  ]);
  const display = displayMessagesOf(stateOf(file, dir));
  const first = display.find((m) => m.id === "u1");
  assert.equal(first?.speaker?.kind, "agent", "第一条 user 的说话人必须还是 reviewer（不适明成用户）");
  assert.equal(first?.speaker?.agentId, "reviewer");
  // 没有 origin 的下一条：**不带 speaker**（D12a），也不吃上一条的 origin ——
  // 回落成用户是读侧（前端 author 缺省→当前用户）的事，投影层不猜（说错作者比不说更糟）。
  const second = display.find((m) => m.id === "u2");
  assert.equal(second?.speaker, undefined);
});

test("P4-6 现场回放：12 轮问答 + 一次压缩 → 12 条 user 全部可见", async () => {
  const entries = [];
  let prev = null;
  for (let i = 1; i <= 12; i += 1) {
    entries.push(msg(`u${i}`, "user", [{ type: "text", text: `第 ${i} 问` }], prev));
    prev = `u${i}`;
    entries.push(msg(`a${i}`, "assistant", [{ type: "text", text: `第 ${i} 答` }], prev, { stopReason: "end" }));
    prev = `a${i}`;
  }
  /*
   * 在第 6 轮后压缩：firstKeptEntryId = a6。
   * 注意 parent 必须接在**链尾**（a12）——把 compaction 挂到中间会把后面的条目变成旁支，
   * 真实数据里 pi 也是追加到叶子上（`appendCompaction` 用当前 leaf 作 parent）。
   */
  entries.splice(entries.length, 0, {
    type: "compaction", id: "c1", parentId: "a12", timestamp: "2026-01-01T00:00:02.000Z",
    summary: "前 6 轮的摘要", firstKeptEntryId: "a6", tokensBefore: 5000,
  });
  const { dir, file } = await makeSession(entries);
  const state = stateOf(file, dir);
  assert.ok(modelUserCountOf(state) < 12,
    `前提：模型投影丢掉了部分 user（实际 ${modelUserCountOf(state)} 条）`);
  const display = displayMessagesOf(state);
  assert.equal(usersOf(display).length, 12, "显示投影必须让 12 条提问全部可见");
  assert.equal(cardsOf(display).length, 1);
});
