/**
 * 「查看对话过程」入口的**纯函数段**（Task 0034 · P1）。
 *
 * ## 为什么从 `frontend/test/peer-panel.mjs` 搬到这里（reviewer 0005 · P1-A）
 *
 * 那 6 条断言只喂事件、断言块字段，**不需要浏览器**。留在 `.mjs` 界面契约里意味着：
 * 它们要么跟界面一起跑（要 dev server，且默认端口一度指向**别人分支**的服务），
 * 要么就永远没人跑 —— 实测全仓没有任何脚本引用 `peer-panel.mjs`，`package.json` 的 `verify`
 * 也没有它。于是"字段落块"这条核心语义**没有任何自动回归**（与 0028 那次"入口静默消失 16 天"
 * 同一个失败模式）。
 *
 * 搬进 `test/*.test.mjs` 之后它随 `pnpm test` 进主干门禁；界面段留在 `test:peer`（要 dev server）。
 *
 * ## 断言口径（`specs/code/testing/testing.md` 2.4）
 *
 * 每条都要能**变红**：删掉落字段 → T-A3 红；无条件写 → T-A3b①②红；空串不设防 → T-A3b③红。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyStreamEvent, blocksOfStream, createStreamState } from "../frontend/src/api/stream-blocks.ts";

const PEER_SESSION = "01a204ba-3c1e-7c4a-9d2f-2b6a1f5e8c31";
const ASK_ARGS = { agent: "coder", message: "帮我看一下 stream-blocks 的 tool_update 分支" };

const run = (events) => events.reduce((state, event) => applyStreamEvent(state, event), createStreamState());
const toolBlockOf = (state, id) => blocksOfStream(state).find((block) => block.type === "toolCall" && block.id === id);

test("T-A3 tool_update 带的 peerSessionId 落到工具块上（且此时工具仍在运行）", () => {
  /*
   * 前置（testing 2.26）：先证明被测对象存在 —— 否则"块上有值"可能在 undefined 上比。
   */
  const state = run([
    { type: "tool_call", index: 0, id: "call-1", name: "lifeos_ask", arguments: ASK_ARGS },
    { type: "tool_start", id: "call-1", name: "lifeos_ask", arguments: ASK_ARGS },
    { type: "tool_update", id: "call-1", peerSessionId: PEER_SESSION },
  ]);
  const block = toolBlockOf(state, "call-1");
  assert.ok(block !== undefined, "工具块必须存在（否则下面是在空集上断言）");
  assert.equal(block.peerSessionId, PEER_SESSION, "tool_update 带的 peerSessionId 必须落到块上");
  assert.equal(block.running, true, "此时工具仍在运行");
  assert.equal(block.result, undefined, "句柄不是靠 tool_result 才有的（那是 P0-1 的老路径）");
});

test("T-A3b ①：后到的无字段 update 不冲掉已有的 peerSessionId", () => {
  /*
   * 把落字段写成无条件 `peerSessionId: event.peerSessionId` 会把这里冲成 undefined。
   */
  const state = run([
    { type: "tool_call", index: 0, id: "call-2", name: "lifeos_ask", arguments: ASK_ARGS },
    { type: "tool_update", id: "call-2", peerSessionId: PEER_SESSION },
    { type: "tool_update", id: "call-2" },
  ]);
  assert.equal(toolBlockOf(state, "call-2")?.peerSessionId, PEER_SESSION);
});

test("T-A3b ②：老事件（无 peerSessionId）不往块上塞 undefined 键", () => {
  const state = run([
    { type: "tool_call", index: 0, id: "call-3", name: "read", arguments: { path: "a.md" } },
    { type: "tool_update", id: "call-3" },
  ]);
  const block = toolBlockOf(state, "call-3");
  assert.ok(block !== undefined);
  assert.equal("peerSessionId" in block, false, `不该有该键（实测 keys=${Object.keys(block).join(",")}）`);
});

test("T-A3b ③：空串 peerSessionId 不算有值（与后端 `!== \"\"` 同口径）", () => {
  /*
   * 口径不一致的代价：`canOpenPeer` 为 `""` 变真 → 点开是一条**不存在**的会话
   * （`404 entry_not_found` 那一族）。
   */
  const state = run([
    { type: "tool_call", index: 0, id: "call-4", name: "lifeos_ask", arguments: ASK_ARGS },
    { type: "tool_update", id: "call-4", peerSessionId: "" },
  ]);
  const block = toolBlockOf(state, "call-4");
  assert.ok(block !== undefined);
  assert.equal("peerSessionId" in block, false);
});

test("T-A3 回归：tool_update 仍然把块标成 running、把 phase 置 tool", () => {
  const state = run([
    { type: "tool_call", index: 0, id: "call-5", name: "read", arguments: { path: "a.md" } },
    { type: "tool_update", id: "call-5" },
  ]);
  assert.equal(toolBlockOf(state, "call-5")?.running, true);
  assert.equal(state.phase, "tool");
});
