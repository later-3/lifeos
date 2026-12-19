/**
 * 会话分页合并纯函数（Task 0044 · R3）：`mergeNewerTail` 的可穷举契约。
 *
 * 场景：同会话刷新（对账 / 轮末 / 重连）拿回服务端尾部窗口，用户可能正在翻历史——
 * 列表必须**保留已翻出的页**、只追加真正的新行；会话大改（压缩/分支）才允许整体替换。
 * 活性锚点：0043 repro（evidence/repro-drag-back.mjs 变体 C）。
 */
const { mergeNewerTail } = await import("../../src/session-page.ts");
import { test } from "node:test";
import assert from "node:assert/strict";

const m = (id) => ({ id, role: "user", text: id });

test("无新行（尾部窗口 ⊆ existing）→ null，列表零扰动", () => {
  const existing = [m("m1"), m("m2"), m("m3")];
  assert.equal(mergeNewerTail(existing, [m("m2"), m("m3")]), null);
});

test("尾部有新行 → 保留 existing、只追加新行，reset=false", () => {
  const existing = [m("m1"), m("m2")];
  const result = mergeNewerTail(existing, [m("m2"), m("m3"), m("m4")]);
  assert.deepEqual(result, { list: [m("m1"), m("m2"), m("m3"), m("m4")], reset: false });
});

test("existing 为空 → 尾部窗口全量进来（首屏路径），reset=false", () => {
  const result = mergeNewerTail([], [m("m1"), m("m2")]);
  assert.deepEqual(result, { list: [m("m1"), m("m2")], reset: false });
});

test("尾部窗口与 existing 无任何交集 → 大改（压缩/分支），reset=true 整体替换", () => {
  const existing = [m("old1"), m("old2"), m("old3")];
  const result = mergeNewerTail(existing, [m("new1"), m("new2")]);
  assert.deepEqual(result, { list: [m("new1"), m("new2")], reset: true });
});

test("existing 尾部的无 id 影子行被正式行替换（streaming/乐观 → 正式），不重复显示", () => {
  const existing = [m("m1"), { id: undefined, role: "assistant", text: "生成中…" }];
  const result = mergeNewerTail(existing, [m("m1"), { id: "m2", role: "assistant", text: "生成完了" }]);
  assert.deepEqual(result, { list: [m("m1"), { id: "m2", role: "assistant", text: "生成完了" }], reset: false });
});

test("只有影子、正式行全在 kept 里 → 返回 kept（剥影子），reset=false", () => {
  const existing = [m("m1"), { id: undefined, role: "assistant", text: "生成中…" }];
  const result = mergeNewerTail(existing, [m("m1")]);
  assert.deepEqual(result, { list: [m("m1")], reset: false });
});

test("newer 为空 → null", () => {
  assert.equal(mergeNewerTail([m("m1")], []), null);
});
