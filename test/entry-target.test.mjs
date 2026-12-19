/**
 * 首屏入口落点（Task 0042 · P1-d）——**URL 与实际打开的会话必须一致**。
 *
 * ## 现场（实测 2026-11-30）
 *
 * `?project=workspace&session=01a21597…`（该会话属于 `lifeos`）：
 * 旧实现静默打开 workspace 里最新的 `01a1b083`（内容只有一个「hi」），
 * 并用 `replaceState` 把 URL 改写成它 —— 用户点的链接打开了别人的对话，且没有任何提示。
 *
 * ## 这些断言锁什么
 *
 * 1. **会话说了算**：`session` 存在时打开它，项目跟着它走；
 * 2. **不一致要说**：`project` 与 `session` 对不上时给一句明确提示（且**真的切过去**）；
 * 3. **不存在要说**：`session` 找不到 → 落项目最新，但必须提示；
 * 4. **草稿不是缺失**：`project` 有、`session` 没给 = 用户点过「新建会话」，不提示、不打开会话。
 *
 * 活性：把 `entryTargetOf` 换回旧逻辑（`wantGroup ?? 按 session 找 ?? 默认 ?? 第一个`，
 * 然后 `pickLatest` 兜底、不产生 notice），P1d-1/2/3 必红。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { entryTargetOf, latestOf, rememberedStaleOf } from "../frontend/src/api/entry-target.ts";

const row = (sessionId, at) => ({ sessionId, time: { lastActivityAt: at } });

const groups = [
  {
    project: { id: "workspace", name: "Workspace", isDefault: true },
    sessions: [row("ws-new", "2026-11-30T10:00:00Z"), row("ws-old", "2026-11-01T10:00:00Z")],
  },
  {
    project: { id: "lifeos", name: "Life OS" },
    sessions: [row("lifeos-a", "2026-11-29T10:00:00Z")],
  },
  { project: { id: "empty", name: "Empty" }, sessions: [] },
];

test("P1d-1 project 与 session 不匹配：**打开 session 那条**，项目跟着它走，并说明", () => {
  const target = entryTargetOf({ wantProject: "workspace", wantSession: "lifeos-a", groups, remembered: undefined });
  assert.equal(target.sessionId, "lifeos-a", "必须打开 URL 点名的会话，不是 workspace 的最新一条");
  assert.equal(target.projectId, "lifeos", "项目跟着会话走（会话属于 Life OS）");
  assert.equal(target.draft, false);
  assert.ok(target.notice !== undefined && target.notice.includes("Life OS"), `必须说明切了项目，实际 ${target.notice}`);
});

test("P1d-2 session 不存在：落项目最新会话，但**明确告知**（不静默）", () => {
  const target = entryTargetOf({ wantProject: "workspace", wantSession: "deleted-session", groups, remembered: undefined });
  assert.equal(target.sessionId, "ws-new", "落到该项目的最近会话");
  assert.equal(target.projectId, "workspace", "项目不变（用户明确在看它）");
  assert.ok(target.notice !== undefined && target.notice.includes("已经不在了"), `必须说清那条会话不在了，实际 ${target.notice}`);
});

test("P1d-3 不匹配时**绝不**静默替换成别的会话（活性：旧逻辑在这里必红）", () => {
  const target = entryTargetOf({ wantProject: "workspace", wantSession: "lifeos-a", groups, remembered: "ws-old" });
  assert.notEqual(target.sessionId, "ws-new", "不能拿 workspace 最新会话顶替");
  assert.notEqual(target.sessionId, "ws-old", "也不能拿上次记住的会话顶替");
  assert.equal(target.sessionId, "lifeos-a");
});

test("P1d-4 project 有、session 没给 = 草稿态：不打开任何会话、不提示", () => {
  const target = entryTargetOf({ wantProject: "lifeos", wantSession: undefined, groups, remembered: "ws-new" });
  assert.equal(target.projectId, "lifeos");
  assert.equal(target.sessionId, undefined, "草稿不打开会话（哪怕记住了别的）");
  assert.equal(target.draft, true);
  assert.equal(target.notice, undefined, "草稿是用户明确的状态，不是异常，不该提示");
});

test("P1d-5 project 不存在：落到有会话的项目并说明（不假装停在草稿）", () => {
  const target = entryTargetOf({ wantProject: "ghost-project", wantSession: undefined, groups, remembered: undefined });
  assert.equal(target.projectId, "workspace", "落到有会话的项目");
  assert.equal(target.sessionId, "ws-new");
  assert.equal(target.draft, false);
  assert.ok(target.notice !== undefined && target.notice.includes("ghost-project"), "要点名那个不存在的项目");
});

test("P1d-6 URL 什么都没给：接着上次的会话（不改既有习惯）", () => {
  const target = entryTargetOf({ wantProject: undefined, wantSession: undefined, groups, remembered: "lifeos-a" });
  assert.equal(target.sessionId, "lifeos-a");
  assert.equal(target.projectId, "lifeos");
  assert.equal(target.notice, undefined, "正常路径不该有提示");
});

test("P1d-7 URL 什么都没给、记住的会话已删：落到有会话的项目最新一条", () => {
  const target = entryTargetOf({ wantProject: undefined, wantSession: undefined, groups, remembered: "deleted" });
  assert.equal(target.sessionId, "ws-new", "有会话的项目优先（workspace 有 2 条）");
  assert.equal(target.projectId, "workspace");
  assert.equal(target.notice, undefined, "这不是异常（记住的会话被删很正常），不提示");
});

test("P1d-8 项目全空：落默认项目、不打开会话（不是草稿）", () => {
  const target = entryTargetOf({
    wantProject: undefined, wantSession: undefined,
    groups: [{ project: { id: "workspace", name: "Workspace", isDefault: true }, sessions: [] }],
    remembered: undefined,
  });
  assert.equal(target.projectId, "workspace");
  assert.equal(target.sessionId, undefined);
  assert.equal(target.draft, false, "空项目不等于草稿（草稿是用户点出来的）");
  assert.equal(target.notice, undefined);
});

test("P1d-9 一个项目都没有：projectId 为 undefined（调用方给「先选择项目」）", () => {
  const target = entryTargetOf({ wantProject: undefined, wantSession: undefined, groups: [], remembered: undefined });
  assert.equal(target.projectId, undefined);
  assert.equal(target.sessionId, undefined);
  assert.equal(target.notice, undefined);
});

test("latestOf：按 lastActivityAt 取最新，空列表给 undefined", () => {
  assert.equal(latestOf([row("a", "2026-01-01T00:00:00Z"), row("b", "2026-02-01T00:00:00Z")]), "b");
  assert.equal(latestOf([]), undefined);
});

/* ── Task 0002 返工验收：groups 空集（列表不可用）≠ 会话不存在 ── */

test("ET-9 groups 空集 + URL 点名会话 → 直接开它（列表没看到 ≠ 不存在；URL 直达恢复的前提）", () => {
  const target = entryTargetOf({ wantProject: "workspace", wantSession: "01a24ba2-root", groups: [], remembered: undefined });
  assert.deepEqual(target, { projectId: "workspace", sessionId: "01a24ba2-root", draft: false, notice: undefined },
    "groups 不可用时点名的会话必须直接开，落到别的会话 = 调度方实测的退化现场");
});

test("ET-10 groups 空集 + 未点名会话 → 维持原语义（无可落点，不编）", () => {
  const target = entryTargetOf({ wantProject: undefined, wantSession: undefined, groups: [], remembered: undefined });
  assert.equal(target.draft, false);
  assert.equal(target.sessionId, undefined);
});

test("ET-11 活性：把空集直开分支删掉（回到 ② 落别处）→ ET-9 必红", () => {
  // 反证：groups 非空且点名会话在其中 → 正常 owner 分支（确保新分支没有劫持正常路径）
  const groups = [{ project: { id: "workspace", name: "workspace", isDefault: true }, sessions: [{ sessionId: "s-in", time: { lastActivityAt: "2026-12-06T00:00:00Z" } }] }];
  const target = entryTargetOf({ wantProject: "workspace", wantSession: "s-in", groups, remembered: undefined });
  assert.deepEqual(target, { projectId: "workspace", sessionId: "s-in", draft: false, notice: undefined });
});

test("ET-12 0080 约束①：被咨询的 remembered 不在可见列表（列表成功）= stale → 调用方清键", () => {
  assert.equal(rememberedStaleOf({ rememberedId: "s-guest-wrote", consulted: true, targetSessionId: "s-latest", listFailed: false }),
    true, "访客时代写进 owner 键的历史污染：忽略且必须清掉");
  assert.equal(rememberedStaleOf({ rememberedId: "s-in-list", consulted: true, targetSessionId: "s-in-list", listFailed: false }),
    false, "命中 → 不是 stale，不许清");
  assert.equal(rememberedStaleOf({ rememberedId: "s-x", consulted: false, targetSessionId: "s-latest", listFailed: false }),
    false, "URL 指向会话时 remembered 未被咨询 → 不清（用户没让它说话）");
  assert.equal(rememberedStaleOf({ rememberedId: undefined, consulted: true, targetSessionId: "s-latest", listFailed: false }),
    false, "没有 remembered → 无从 stale");
  assert.equal(rememberedStaleOf({ rememberedId: "s-x", consulted: true, targetSessionId: undefined, listFailed: true }),
    false, "列表失败 → 无法校验，不清（失败不代表不存在，entry-target ②' 同理）");
});
