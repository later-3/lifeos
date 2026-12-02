/**
 * 工具正文取回的**失败归因与作用域**契约（Task 0046）。
 *
 * ## 为什么用源码级断言
 *
 * 这三条都是"少写一行就静默退化"的类型，行为测试很难覆盖：
 *
 *  ① 三种 404 糊成一句 → 界面照样显示一句话，看不出区别；
 *  ② `PeerPanel` 少传一个 prop → 侧边栏里工具正文永远取不回，但主对话完全正常；
 *  ③ 取回 effect 依赖是布尔 → 失败后收起再展开不重试，只有真的那样操作才暴露。
 *
 * 用 `grep`-式断言把这三点钉住，比"点一遍看有没有反应"更能防回归
 * （与 `test/design-discipline.test.mjs` 的取法一致：能机器判的不靠人眼）。
 *
 * ## 活性
 *
 * 把任一条改回旧写法，对应断言立刻红：
 *  - 404 合并成一句 → 第 1 条红（找不到三种 code）
 *  - PeerPanel 去掉 `loadToolPayload={...}` → 第 3 条红
 *  - effect 依赖改回 `[needsDetail]` → 第 4 条红
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const TOOL = read("frontend/src/api/tool-payload.ts");
const PANEL = read("frontend/src/views/PeerPanel.tsx");
const APP = read("frontend/src/App.tsx");
const MSG = read("frontend/src/views/Message.tsx");

/* ── 缺陷 A：三种 404 必须分开 ─────────────────────────── */

test("三种 404 的 code 都要被前端识别（不能糊成一句）", () => {
  for (const code of ["session_not_found", "entry_not_found", "tool_call_not_found"]) {
    assert.ok(TOOL.includes(code), `tool-payload.ts 没有处理 ${code} —— 用户看到的会是一句含糊的"取不回"`);
  }
});

test("三种 404 的文案必须互不相同（相同 = 又被合并了）", () => {
  const block = TOOL.slice(TOOL.indexOf('code === "session_not_found"'), TOOL.indexOf('throw new ToolPayloadError("not_found"'));
  const texts = [...block.matchAll(/"([^"]{4,})"/g)].map((m) => m[1])
    .filter((t) => !t.startsWith("session_not_found") && !t.startsWith("entry_not_found")
      && !t.startsWith("tool_call_not_found") && t !== "not_found");
  assert.ok(new Set(texts).size >= 3, `应至少有 3 句不同的文案，实际：${[...new Set(texts)].join(" | ")}`);
});

test("不再出现那句含糊的统一文案（只看代码，不看注释）", () => {
  /* 注释里引用用户截图是允许的；断言只针对**字符串字面量** */
  const code = TOOL.split("\n")
    .filter((line) => !line.trimStart().startsWith("*") && !line.trimStart().startsWith("//") && !line.trimStart().startsWith("/*"))
    .join("\n");
  assert.equal(code.includes('"这条工具记录已经不在了"'), false,
    "「这条工具记录已经不在了」是三种病共用的一句话 —— 排查时看不出是哪一种");
});

/* ── 缺陷 B：PeerPanel 必须传 loader ──────────────────── */

test("PeerPanel 的 props 里有 loadToolPayload", () => {
  assert.ok(/loadToolPayload\??:/.test(PANEL), "PeerPanel 的 props 类型里没有 loadToolPayload");
});

test("PeerPanel 把 loadToolPayload 透传给 MessageView", () => {
  assert.ok(PANEL.includes("{...(loadToolPayload !== undefined ? { loadToolPayload } : {})}"),
    "PeerPanel 没有透传 loadToolPayload —— 侧边栏里工具正文会永远取不回");
});

test("PeerPanel 的 messageId 在只有 loadToolPayload 时也要给", () => {
  const line = PANEL.split("\n").find((l) => l.includes("messageId: row.id"));
  assert.ok(line !== undefined, "找不到 messageId 那一行");
  assert.ok(line.includes("loadToolPayload !== undefined"),
    `messageId 的给出条件必须涵盖 loadToolPayload，否则取回缺 entry id：${line.trim()}`);
});

test("App 给 PeerPanel 传的是**绑定对端会话**的 loader", () => {
  assert.ok(APP.includes("toolPayloadLoaderFor"),
    "没有作用域工厂 —— 侧边栏会用主对话的 agent/session 去取，后端返回 session_not_found");
  const line = APP.split("\n").find((l) => l.includes("<PeerPanel"));
  assert.ok(line !== undefined, "找不到 PeerPanel 的调用点");
  assert.ok(line.includes("loadToolPayload={toolPayloadLoaderFor(activePeer.agentId, activePeer.sessionId)}"),
    `PeerPanel 的 loadToolPayload 必须绑定 activePeer 的作用域：${(line ?? "").slice(0, 140)}`);
});

/* ── 缺陷 C：effect 依赖必须是事实 ────────────────────── */

test("取回 effect 的依赖含事实（messageId / block.id），不能只有布尔", () => {
  const idx = MSG.indexOf("if (!needsDetail) return;");
  assert.ok(idx > 0, "找不到取回 effect 的守卫");
  const tail = MSG.slice(idx, idx + 800);
  const depsLine = tail.split("\n").find((l) => l.trim().startsWith("}, ["));
  assert.ok(depsLine !== undefined, "找不到依赖数组");
  assert.ok(depsLine.includes("messageId") || depsLine.includes("block.id"),
    `依赖里必须有取数所需的事实，只有布尔时"失败后收起再展开"不会重试：${depsLine.trim()}`);
});

test("effect 里对失败的处理是「等用户点重试」而不是自动重试风暴", () => {
  const idx = MSG.indexOf("if (!needsDetail) return;");
  const tail = MSG.slice(idx, idx + 800);
  assert.ok(tail.includes("detailError !== undefined"), "缺少失败短路：会在失败后无限重取");
  assert.ok(tail.includes("detailFetching"), "缺少在飞短路：会重复发同一个请求");
});
