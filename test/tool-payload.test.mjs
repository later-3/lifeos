/**
 * 工具正文按需下发的契约（Task 0044 · P1）。
 *
 * 核心断言只有一条：**裁完之后，折叠行要读的每一个字段都还在**。
 * 折叠行的读取点散在 `views/Message.tsx`（ToolCallBlock）与 `api/stream-blocks.ts:argPreview`，
 * 这里按"它们实际读什么"逐项钉住 —— 漏一项就等于把某类工具的预览变成空白。
 *
 * 第二条：**`resultLength` 必须出现**，否则前端 `block.result !== undefined` 会判成"未完成"
 * （lobe-chat `packages/types/.../tools.ts:88-93` 记录的正是这个坑）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { isSlimmable, slimArguments, PREVIEW_FIELD_MAX, PREVIEW_ARGUMENT_FIELDS } =
  await import("../src/tool-payload.ts");

/* ── 能不能裁 ─────────────────────────────────────────────── */

test("正在跑的工具不裁（否则结果到了也没正文）", () => {
  assert.equal(isSlimmable({ running: true, hasResult: true, callId: "c1" }), false);
});

test("没有 result 的不裁（没什么可省的）", () => {
  assert.equal(isSlimmable({ hasResult: false, callId: "c1" }), false);
});

test("没有 callId 的不裁（取不回来）", () => {
  assert.equal(isSlimmable({ hasResult: true, callId: undefined }), false);
  assert.equal(isSlimmable({ hasResult: true, callId: "" }), false);
});

test("跑完了、有结果、有 id → 可以裁", () => {
  assert.equal(isSlimmable({ hasResult: true, callId: "c1" }), true);
});

/* ── 折叠行要读的字段（逐项）───────────────────────────────── */

test("bash 单行预览：command 保留", () => {
  const slim = slimArguments({ command: "npm run build", timeout: 120000 });
  assert.equal(slim.command, "npm run build");
});

test("read/grep 预览：path 与 pattern 都保留", () => {
  const slim = slimArguments({ path: "src/server.ts", pattern: "TODO" });
  assert.equal(slim.path, "src/server.ts");
  assert.equal(slim.pattern, "TODO");
});

test("write 预览：content 换成 contentLength（预览只用长度）", () => {
  const slim = slimArguments({ path: "a.ts", content: "x".repeat(5000) });
  assert.equal(slim.path, "a.ts");
  assert.equal(slim.contentLength, 5000);
  assert.equal(slim.content, undefined, "正文不能原样下发");
});

test("peer 工具：agent 与 message 都保留（折叠行要显示「→ 目标 · 首句」）", () => {
  const slim = slimArguments({ agent: "reviewer", message: "帮我看下这个 PR" });
  assert.equal(slim.agent, "reviewer");
  assert.equal(slim.message, "帮我看下这个 PR");
});

test("edit 预览：edits 只留条数（argPreview 只用 .length）", () => {
  const slim = slimArguments({ path: "a.ts", edits: [{}, {}, {}] });
  assert.equal(slim.editsCount, 3);
  assert.equal(slim.edits, undefined, "数组本身不下发");
});

test("每个预览字段都在 PREVIEW_ARGUMENT_FIELDS 里（新增预览字段必须同步）", () => {
  // argPreview 读的字段：command/path/pattern/query/content/agent/message/edits
  // 前 8 个必须在列表里；edits 走"只留条数"分支，所以单独断言它不会丢
  for (const key of ["command", "path", "pattern", "query", "content", "agent", "message"]) {
    assert.ok(PREVIEW_ARGUMENT_FIELDS.includes(key), `${key} 不在预览字段表里`);
  }
  const slim = slimArguments({ edits: [{}] });
  assert.equal(slim.editsCount, 1, "edits 必须留条数");
});

/* ── 截断 ─────────────────────────────────────────────────── */

test("超长字符串被截断到上限（多留一个省略号）", () => {
  const long = "x".repeat(PREVIEW_FIELD_MAX + 50);
  const slim = slimArguments({ command: long });
  assert.equal(slim.command.length, PREVIEW_FIELD_MAX + 1);
  assert.ok(slim.command.endsWith("…"));
});

test("正好等于上限的不截断（边界不多一个省略号）", () => {
  const exact = "x".repeat(PREVIEW_FIELD_MAX);
  assert.equal(slimArguments({ command: exact }).command, exact);
});

test("非字符串的原样保留（数字/布尔本来就小）", () => {
  const slim = slimArguments({ type: "bash", goal: true });
  assert.equal(slim.type, "bash");
  assert.equal(slim.goal, true);
});

/* ── 不该下发的 ───────────────────────────────────────────── */

test("预览字段之外的字段一律不下发（这就是省字节的来源）", () => {
  const slim = slimArguments({
    command: "ls",
    somethingHuge: "x".repeat(10000),
    timeout: 120000,
    cwd: "/some/path",
  });
  assert.equal(slim.command, "ls");
  assert.equal(slim.somethingHuge, undefined);
  assert.equal(slim.timeout, undefined, "timeout 预览不读，不下发");
  assert.equal(slim.cwd, undefined, "cwd 预览不读，不下发");
});

test("arguments 是 null / 非对象时返回空对象，不抛", () => {
  assert.deepEqual(slimArguments(null), {});
  assert.deepEqual(slimArguments(undefined), {});
  assert.deepEqual(slimArguments("字符串"), {});
  assert.deepEqual(slimArguments(42), {});
});

test("空字符串字段保留（预览可能要靠它判断有没有）", () => {
  const slim = slimArguments({ path: "" });
  assert.equal(slim.path, "");
});

/* ── 体积效果（用真实形态的数据算）────────────────────────── */

test("裁剪确实把大头省掉（命令正文 + 结果正文）", () => {
  const big = {
    command: "x".repeat(3000),
    content: "y".repeat(8000),
    path: "/a/b.ts",
    timeout: 120000,
  };
  const before = JSON.stringify(big).length;
  const after = JSON.stringify(slimArguments(big)).length;
  assert.ok(after < before / 10, `裁后应小于 1/10：${before} → ${after}`);
});
