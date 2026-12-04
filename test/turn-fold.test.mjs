// 回合结论的**挂点**与"过程折叠"判据（Task 0040）。
//
// 用户 2026-11-25 报障：同一句「正在生成中…（上一轮曾被中断，本轮结束前不提供重新发送）」
// 在一轮回复里被重复打印了上百次（截图 `evidence/screenshot-notice-repeat.png`）。
//
// 判据本身（`turnOutcomeOf`）在 `test/turn-state.test.mjs`，文案在 `test/turn-notice.test.mjs`。
// **本文件只测"挂在哪、挂几条"**——那是这次事故里真正错的那一层：
//   旧实现按 `messageLive`（**轮级** live）把结论挂到这一轮的每一条消息上；
//   折叠恰好把整轮收成一条时只看得见一次，折叠失效时按段数放大（实测 200 份，
//   `evidence/probe-duplication.out.txt`）。
import test from "node:test";
import assert from "node:assert/strict";
import { conclusionHostOf, foldDecisionOf, hostReplyOf, isCardMessage } from "../frontend/src/api/turn-fold.ts";

const user = () => ({ role: "user", blocks: [{ type: "text" }] });
const text = () => ({ role: "assistant", blocks: [{ type: "text" }] });
const tool = () => ({ role: "assistant", blocks: [{ type: "toolCall" }, { type: "text" }] });
const think = () => ({ role: "assistant", blocks: [{ type: "thinking" }] });
const card = () => ({ role: "assistant", blocks: [{ type: "compaction" }] });
// error 文案取真会话实测（coder/01a240f4 被打断轮）：Pi aborted 段的 errorMessage 非空（testing 2.7 夹具保真）。
const aborted = () => ({ role: "assistant", blocks: [], failure: "aborted", error: "Request was aborted" });

// ── 折叠判据 ────────────────────────────────────────────────────────────────
test("T0040-1 有过程块的一轮折叠到首条回复上，其余回复隐藏", () => {
  const messages = [user(), tool(), text(), tool()];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2, 3] });
  assert.equal(decision.kind, "folded");
  assert.equal(decision.hostIndex, 1);
  assert.deepEqual(decision.hidden, [2, 3]);
});

test("T0040-2 纯聊天（无工具无思考）不折：两个人都各自渲染", () => {
  const messages = [user(), text(), text()];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2] });
  assert.deepEqual(decision, { kind: "none", reason: "no-process" });
});

test("T0040-3 被打断的一轮照常折叠成宿主+过程组（Task 0027 · 用户 2026-12-04 裁决：打断也是这一轮结束，过程总体是一条）", () => {
  // 旧断言是 {kind:"none", reason:"failed"}（T0040-3/T0047-F3 均锁「打断不折」）。
  // 决策变化记录于本 Task 01-background D1；真失败轮仍不折（T0047-F2 保留）。
  const messages = [user(), tool(), aborted()];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2] });
  assert.deepEqual(decision, { kind: "folded", hostIndex: 1, hidden: [2], reason: "process" });
});

test("T0040-4 还没回复的一轮：无可折（no-reply）", () => {
  assert.deepEqual(foldDecisionOf([user()], { replyIndexes: [] }), { kind: "none", reason: "no-reply" });
});

test("T0040-5 首条是压缩卡时**照样折叠** —— 宿主取卡片之后的第一条回复（本次故障的放大因子）", () => {
  // 服务端把窗口外的压缩卡补回窗口首条（src/server.ts 的 markersBeforeWindow），
  // 而 `?tail=200` 可以整段落在一轮内部（实测某轮 292 段）。
  // 旧规则「首条是卡 → 整轮不折叠」把 200 段全部单独渲染，于是结论被挂 200 次。
  const messages = [card(), tool(), tool(), tool()];
  const decision = foldDecisionOf(messages, { replyIndexes: [0, 1, 2, 3] });
  assert.equal(decision.kind, "folded");
  assert.equal(decision.hostIndex, 1, "宿主必须是第一条真回复，不是卡片");
  assert.deepEqual(decision.hidden, [2, 3], "卡片不在 hidden 里（它要留在原位），真回复被折进去");
});

test("T0040-6 折叠永远不隐藏压缩卡（卡片必须留在原位，Task 0016 P7-S9b）", () => {
  const messages = [user(), card(), tool(), card(), tool()];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2, 3, 4] });
  assert.equal(decision.kind, "folded");
  assert.equal(decision.hostIndex, 2);
  assert.deepEqual(decision.hidden, [4], "两张卡都不在 hidden 里");
  assert.equal(isCardMessage(messages[3]), true);
});

test("T0040-7 整轮只有压缩卡（异常数据）：不折，也不崩", () => {
  assert.deepEqual(foldDecisionOf([card()], { replyIndexes: [0] }), { kind: "none", reason: "only-card" });
});

// ── 结论挂点（这次事故的核心）──────────────────────────────────────────────
test("T0040-8 一轮 200 段 → 结论只挂 1 条（不能按段数放大）", () => {
  const messages = [user(), ...Array.from({ length: 200 }, () => tool())];
  const host = conclusionHostOf(messages);
  assert.equal(host, 1, "折叠后宿主是首条回复，全对话只有这一个");
});

test("T0040-9 首条是压缩卡的一轮 200 段 → 结论仍然只挂 1 条（修前这里挂 200 条）", () => {
  const messages = [card(), ...Array.from({ length: 200 }, () => tool())];
  const host = conclusionHostOf(messages);
  assert.equal(host, 1, "卡不是宿主，第一条真回复才是");
});

test("T0040-10 纯聊天的一轮：结论挂在最后一条回复上（不折叠时一轮只渲染一条结论）", () => {
  const messages = [user(), text(), text()];
  assert.equal(conclusionHostOf(messages), 2);
});

test("T0040-11 还没有回复（刚发出）：没有挂点 —— 不渲染任何结论，也不退回逐条挂", () => {
  assert.equal(conclusionHostOf([user()]), undefined);
});

test("T0040-12 多轮对话：结论只挂最后那一轮，历史轮不重复", () => {
  const messages = [user(), tool(), tool(), user(), tool(), tool()];
  assert.equal(conclusionHostOf(messages), 4);
  // 历史轮自己的宿主仍然能被问到（MarkBar 用它），但它不持有"最新结论"
  assert.equal(hostReplyOf(messages, { replyIndexes: [1, 2] }), 1);
});

test("T0040-13 失败轮（不折叠）里也有一个宿主：最后一条非卡片回复", () => {
  // Task 0027：aborted 轮已归入折叠路径（T0040-3），「不折叠」的现场用真失败夹具（语义不变：
  // 失败轮不折，hostReplyOf 的不折叠兑底返回尾条）。
  const messages = [user(), tool(), failedTail()];
  assert.equal(conclusionHostOf(messages), 2);
});

test("T0040-14 只有压缩卡的会话：没有挂点（不渲染、不崩）", () => {
  assert.equal(conclusionHostOf([card()]), undefined);
  assert.equal(conclusionHostOf([]), undefined);
});

test("T0040-15 真实现场回放：压缩卡 + 200 段工具回复 → 恰好 1 个结论宿主（修前 200 个）", () => {
  // 现场：`~/.lifeos/agents/frontend-developer/.../01a1f269-…jsonl` 那一轮 292 段；
  // `?tail=200` 取回 201 条（1 张补回的压缩卡 + 200 段），客户端分组为单个 userIndex=-1 的隐式轮。
  const messages = [card(), ...Array.from({ length: 200 }, () => tool())];
  const decision = foldDecisionOf(messages, { replyIndexes: messages.map((_, i) => i) });
  assert.equal(decision.kind, "folded");
  const hosted = new Set();
  const host = conclusionHostOf(messages);
  if (host !== undefined) hosted.add(host);
  assert.equal(hosted.size, 1, "一条结论、一个宿主");
  // 对照：修前按 messageLive 逐条挂 → 200 个宿主。这里显式写出来，防止"改回去也绿"。
  assert.equal(messages.length - 1, 200, "对照：200 条真回复");
});

// ── Task 0047 · 折叠判据取「整轮的结局」，不取「轮内任何一段」(2026-12-02) ──────
//
// 用户 2026-12-02 截图：一轮里冒出十几个「Architect 20:03」头，每一段工具各自成行。
// 现场（`architect/…/2026-12-02T10-20-41…jsonl`，真会话）：
//   轮1 26 段 / 轮2 48 段 → 正常折叠；
//   轮3 36 段、轮4 6 段 → **每一段都摊开**，因为轮内各有一段 `stopReason=error`（Cloudflare 520），
//   而 Pi 之后继续跑完了。
//
// 旧判据 `replyMessages.some(m => m.failure || m.error)` 把"中途抖了一下"读成"这一轮挂了"，
// 代价是整轮收纳失效。判据要问的是**这一轮是不是以失败结束**。

/** 中途出错、随后恢复的一段（现场形状：stopReason=error + errorMessage 是网关 520）。 */
const midError = () => ({ role: "assistant", blocks: [{ type: "text" }], failure: "unknown", error: "520 upstream" });
/** 以失败结束的一段（有过程块，才能证明"不折"不是因为没过程）。 */
const failedTail = () => ({ role: "assistant", blocks: [{ type: "toolCall" }], failure: "network", error: "ECONNREFUSED" });

test("T0047-F1 轮内有中途错误、但整轮正常跑完 → **照样折叠**（现场轮3：36 段摊开）", () => {
  const messages = [user(), tool(), midError(), tool(), tool()];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2, 3, 4] });
  assert.equal(decision.kind, "folded", "中途一次 520 不该让整轮放弃收纳");
  assert.equal(decision.hostIndex, 1);
  assert.deepEqual(decision.hidden, [2, 3, 4], "中途出错的那段也要收进过程区，不单独占一行");
});

test("T0047-F2 以失败结束的一轮仍然不折（用户要看它停在哪、为什么停）", () => {
  const messages = [user(), tool(), tool(), failedTail()];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2, 3] });
  assert.deepEqual(decision, { kind: "none", reason: "failed" });
});

test("T0027-A2 尾段 aborted 带真实非空 errorMessage 仍折叠 —— 判据以 failure==\"aborted\" 为准，不看 error 字段", () => {
  // 真会话实测：aborted 段 failure:"aborted" + error:"Request was aborted" 同时存在；
  // 若判据看 error 字段，打断轮会被放回「failed → 摊开」。
  const messages = [user(), tool(), { role: "assistant", blocks: [{ type: "toolCall" }], failure: "aborted", error: "Request was aborted" }];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2] });
  assert.deepEqual(decision, { kind: "folded", hostIndex: 1, hidden: [2], reason: "process" });
});

test("T0047-F4 只看**结尾**：中途错误不算、结尾错误才算（对照同一轮的两种结尾）", () => {
  const replies = [tool(), midError(), tool()];
  assert.equal(foldDecisionOf([user(), ...replies], { replyIndexes: [1, 2, 3] }).kind, "folded");
  const tail = [tool(), midError(), failedTail()];
  assert.equal(foldDecisionOf([user(), ...tail], { replyIndexes: [1, 2, 3] }).kind, "none");
});

test("T0047-F5 尾部是压缩卡时，看的是**它前面那条真回复**的结局（卡不是回复）", () => {
  const messages = [user(), tool(), tool(), failedTail(), card()];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2, 3, 4] });
  assert.deepEqual(decision, { kind: "none", reason: "failed" }, "卡片的 failure 是 undefined，不能因此当成「这轮没失败」");
});

test("T0047-F6 多轮：只有**自己这一轮**的结局影响自己（上一轮失败不连累下一轮）", () => {
  const messages = [user(), tool(), failedTail(), user(), midError(), tool(), tool()];
  const turn1 = foldDecisionOf(messages, { replyIndexes: [1, 2] });
  const turn2 = foldDecisionOf(messages, { replyIndexes: [4, 5, 6] });
  assert.equal(turn1.kind, "none", "上一轮以失败结束");
  assert.equal(turn2.kind, "folded", "这一轮正常跑完（中途出错不算），不能被上一轮连累");
});

test("T0047-F7 现场回放：轮3 形状（36 段 + 1 个中途 520）→ 恰好 1 个结论宿主", () => {
  const replies = Array.from({ length: 36 }, (_, i) => (i === 18 ? midError() : tool()));
  const messages = [user(), ...replies];
  const decision = foldDecisionOf(messages, { replyIndexes: messages.map((_, i) => i).slice(1) });
  assert.equal(decision.kind, "folded");
  const hosted = new Set([conclusionHostOf(messages)].filter((v) => v !== undefined));
  assert.equal(hosted.size, 1, "一条结论、一个宿主（修前这里一段一个宿主，用户看到 36 个头）");
  assert.equal(decision.hidden.length, 35);
});

// ── Task 0047 · 失败重试轮：整轮都是"纯失败"→ 收成尾条一个头（2026-12-02 21:08 现场）──
//
// 用户截图：一轮里 4 个「Architect 21:08/21:08/21:09/21:10」头，各挂一张
// 「连不上模型服务」错误卡；最后一张带「已自动重试 3 次」。这是网断时 Pi 在**同一轮**里
// 自动重试，每次失败落一条 assistant（时间递增 = 退避节奏）。
//
// 为什么没折：这一轮**没有任何过程块**（模型根本没被够到，无工具无思考）→
// 旧判据命中 `no-process`（"纯聊天不折"）→ 4 张卡各自成行。
// 但它们是**同一件事的 4 次重复**：展开的收益为零（尾条已有同样的错误 + 重试次数），成本是 N 个头。

/** 纯失败回复（现场形状：网断时的重试产物——无过程块、无正文、只有错误）。 */
const failOnly = () => ({ role: "assistant", blocks: [], failure: "network", error: "fetch failed: ECONNREFUSED" });

test("T0047-F8 重试风暴：4 条纯失败 → 折到**最后一条**（它带重试次数与回合结论）", () => {
  const messages = [user(), failOnly(), failOnly(), failOnly(), failOnly()];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2, 3, 4] });
  assert.equal(decision.kind, "folded");
  assert.equal(decision.hostIndex, 4, "宿主是尾条：结论、失败原因、重试次数都在它身上");
  assert.deepEqual(decision.hidden, [1, 2, 3]);
});

test("T0047-F9 单条纯失败不折（没有可收的重复；一个头本来就是一行）", () => {
  const messages = [user(), failOnly()];
  assert.equal(foldDecisionOf(messages, { replyIndexes: [1] }).kind, "none");
});

test("T0047-F10 失败段里混着一条有正文的 → 不收（那条正文要一眼可读）", () => {
  const messages = [user(), failOnly(), { role: "assistant", blocks: [], failure: "network", error: "x", text: "试到一半说了一句话" }, failOnly()];
  assert.equal(foldDecisionOf(messages, { replyIndexes: [1, 2, 3] }).kind, "none");
});

test("T0047-F11 有过程块的失败轮不进这条分支（它走「failed → 展开」让用户看到它做过什么）", () => {
  const messages = [user(), tool(), failOnly()];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2] });
  assert.deepEqual(decision, { kind: "none", reason: "failed" });
});

test("T0047-F12 结论挂点跟着新宿主走：重试风暴的结论挂在尾条上", () => {
  const messages = [user(), failOnly(), failOnly(), failOnly(), failOnly()];
  assert.equal(conclusionHostOf(messages), 4);
  assert.equal(hostReplyOf(messages, { replyIndexes: [1, 2, 3, 4] }), 4);
});

test("T0047-F13 中间有压缩卡的重试风暴：卡留在原位，其余收到尾条", () => {
  const messages = [user(), failOnly(), card(), failOnly(), failOnly()];
  const decision = foldDecisionOf(messages, { replyIndexes: [1, 2, 3, 4] });
  assert.equal(decision.kind, "folded");
  assert.equal(decision.hostIndex, 4);
  assert.deepEqual(decision.hidden, [1, 3], "卡片不在 hidden 里");
});
