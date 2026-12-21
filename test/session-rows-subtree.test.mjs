// 跨 Agent 子树行组装（Task 0005 · 第 3 项）：四条护栏 + 同 Agent 去重 + 不可达降级。
//
// 每个用例都对应一条会静默出错的路：
// - 不认旧条目 → 存量边消失（由 test/child-link 的 C-2 锁）；
// - 不去重 → 同一会话渲染两份；
// - 用别的实现组行 → 字段来源分叉（这里锁的是"跨 Agent 行与本列表行同形"）；
// - 不可达被隐藏 → 用户看到"功能坏了"。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { clearSessionScanCache, sessionRowsOf, sessionRowsWithChildren } from "../src/session-rows.ts";
import { CHILD_LINK_ENTRY } from "../src/child-link.ts";
import { PEER_CALL_ENTRY } from "../src/peer-call.ts";

const sessionLines = (input) => [
  JSON.stringify({ type: "session", version: 3, id: input.id, timestamp: input.createdAt ?? "2026-12-01T00:00:00.000Z", cwd: "/tmp" }),
  ...(input.name !== undefined ? [JSON.stringify({ type: "session_info", id: "si", timestamp: "2026-12-01T00:00:00.000Z", name: input.name })] : []),
  ...(input.entries ?? []).map((entry) => JSON.stringify(entry)),
].join("\n") + "\n";

const userEntry = (at = "2026-12-01T00:01:00.000Z") => ({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text: "hi" }] } });
const assistantEntry = (at = "2026-12-01T00:02:00.000Z") => ({ type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } });
const agentOrigin = (initiatorSessionId, at = "2026-12-01T00:00:30.000Z") => ({
  type: "custom", timestamp: at, customType: "lifeos_turn_origin",
  data: { kind: "agent", agentId: "coder", via: "lifeos_send", initiatorSessionId, callId: "tc" },
});
const childLink = (link, at = "2026-12-01T00:03:00.000Z") => ({ type: "custom", timestamp: at, customType: CHILD_LINK_ENTRY, data: link });
const peerCall = (call, at = "2026-12-01T00:03:00.000Z") => ({ type: "custom", timestamp: at, customType: PEER_CALL_ENTRY, data: call });

/** 全新家目录 + 两个 Agent（parent=自己的会话在 workspace；child 在 lifeos 项目）。 */
async function fixture(sessions) {
  clearSessionScanCache();
  const home = await mkdtemp(join(tmpdir(), "lifeos-subtree-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "alpha", name: "Alpha" });
  await createAgent({ id: "beta", name: "Beta" });
  // beta 的 lifeos 项目（跨 Agent 子会话落在那里）
  await mkdir(join(home, "agents", "beta", "projects", "lifeos", "sessions"), { recursive: true });
  await mkdir(join(home, "projects", "lifeos"), { recursive: true });
  await writeFile(join(home, "projects", "lifeos", "project.json"),
    JSON.stringify({ schemaVersion: 1, id: "lifeos", name: "lifeos", path: join(home, "fake-project") }), "utf8");
  for (const item of sessions) {
    const dir = join(home, "agents", item.agentId, "projects", item.projectId, "sessions");
    await mkdir(dir, { recursive: true });
    /*
     * 文件名必须是 Pi 的形状 `<时间戳>_<sessionId>.jsonl`：`findSessionFile()` 靠这个后缀按 id 定位
     * （跨 Agent 组装只能按 id 取，不能扫对方目录）。随便起名会让"跨 Agent 行"退化成降级行 ——
     * 这条夹具本身就在锁"定位必须走 findSessionFile"。
     */
    await writeFile(join(dir, `2026-12-01T00-00-00-000Z_${item.id}.jsonl`),
      sessionLines({ id: item.id, name: item.name, entries: item.entries }), "utf8");
  }
  return { home };
}

const byId = (rows) => new Map(rows.map((row) => [row.sessionId, row]));

test("S-1 跨 Agent 子会话出现在父列表里，行与本列表行同形（featureId / task / counts 都在）", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent", name: "父会话",
      entries: [
        userEntry(),
        assistantEntry(),
        childLink({ sessionId: "s-child", agentId: "beta", projectId: "lifeos", origin: "tool", toolCallId: "tc-1" }),
      ] },
    { agentId: "beta", projectId: "lifeos", id: "s-child", name: "跨 Agent 的子会话",
      entries: [agentOrigin("s-parent"), userEntry(), assistantEntry()] },
  ]);

  const rows = await sessionRowsWithChildren("alpha", "workspace");
  const map = byId(rows);
  const child = map.get("s-child");
  assert.ok(child !== undefined, "跨 Agent 子会话必须出现在父的列表里（真实数据 22/26 条边是跨 Agent）");
  assert.equal(child.parentSessionId, "s-parent", "它的父来自自己的第 1 轮 origin");
  assert.equal(child.title.display, "跨 Agent 的子会话", "行组装复用 sessionRowsOf —— 标题/计数等字段都在");
  assert.equal(child.counts.user, 1, "counts 也在（不是只拼了 id 的空壳）");
  assert.equal(child.project.id, "lifeos", "行带着**它自己的**项目（不是父的项目）");
});

test("S-2 同 Agent 子会话不重复：本列表里已有的不再走跨 Agent 组装", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent", name: "父",
      entries: [childLink({ sessionId: "s-child", agentId: "alpha", projectId: "workspace", origin: "tool", toolCallId: "tc" })] },
    { agentId: "alpha", projectId: "workspace", id: "s-child", name: "同 Agent 的子",
      entries: [agentOrigin("s-parent"), userEntry()] },
  ]);

  const rows = await sessionRowsWithChildren("alpha", "workspace");
  assert.equal(rows.filter((row) => row.sessionId === "s-child").length, 1, "同一条会话只能渲染一份（4/26 条边是这种）");
  assert.equal(byId(rows).get("s-child")?.parentSessionId, "s-parent");
});

test("S-3 旧 lifeos_peer_call 写的边也能组装（存量数据）", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent",
      entries: [peerCall({ toolCallId: "tc-old", sessionId: "s-child", peerAgentId: "beta" })] },
    { agentId: "beta", projectId: "lifeos", id: "s-child", name: "老边",
      entries: [agentOrigin("s-parent"), userEntry()] },
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  assert.ok(rows.some((row) => row.sessionId === "s-child"), "旧条目的边必须照样组装（projectId 由文件位置反推）");
});

test("S-4 【护栏四】子会话取不到 → 降级行，带 unreachable 原因，不隐藏不报错", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent", name: "父",
      entries: [
        userEntry("2026-12-01T05:00:00.000Z"),
        childLink({ sessionId: "s-gone", agentId: "beta", projectId: "lifeos", origin: "tool" }),
      ] },
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  const gone = rows.find((row) => row.sessionId === "s-gone");
  assert.ok(gone !== undefined, "边在、会话不在 —— 行仍必须出现（否则用户以为功能坏了）");
  assert.equal(typeof gone.unreachable, "string");
  assert.match(gone.unreachable, /取不到|不存在/);
  assert.equal(gone.parentSessionId, "s-parent", "它仍然挂在父下面");
  assert.equal(gone.time.lastActivityAt, byId(rows).get("s-parent")?.time.lastActivityAt,
    "降级行跟着父排序（用 1970 会沉底看不见）");
});

/*
 * ## S-5 是**结构性断言**，不是活性断言（reviewer 第 5 轮 P1-1 指出：一行变异翻不红）
 *
 * 为什么翻不红：它断言的是"结果里没有 s-stranger"。而 `s-stranger` 的父指针只存在于它**自己**
 * 的文件里 —— 组装行时压根不会去读"别的 Agent 的会话声称谁是父"，所以无论怎么改组装逻辑，
 * 这条都不会变成红。它挡的风险是**将来有人加一条"扫全库反查"的捷径**：那时这里会红。
 *
 * ## 它挡什么、不挡什么
 *
 * - **挡**：运行时把别人的会话挂到自己树下（只有父会话**显式登记**的边才算）。
 * - **不挡**：启动回填。回填读的是子会话第 1 轮 origin 的 `initiatorSessionId`，而那个字段
 *   **只能由派活工具写** —— `parseOriginInput()` 把 `initiatorSessionId` 列进
 *   `ORIGIN_INPUT_FORBIDDEN`（`src/turn-origin.ts:177`），从 HTTP 传进来会被 400 拒
 *   （同文件 `:196-203`）。用户伪造不了，所以回填读它 = 读系统事实（reviewer 已裁决为一次性豁免）。
 */
test("S-5 【护栏一·结构性】只认本列表里会话登记的边：别的 Agent 自己写的边不会冒出来", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent", entries: [userEntry()] },
    // beta 的会话声称父是 alpha 的 s-parent —— 但它不在 alpha 的列表里，也没有任何 alpha 的边指向它
    { agentId: "beta", projectId: "lifeos", id: "s-stranger",
      entries: [agentOrigin("s-parent"), userEntry()] },
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  assert.equal(rows.some((row) => row.sessionId === "s-stranger"), false,
    "子会话自己说'父是 X'不算授权 —— 只有父会话显式登记的边才算（否则谁都能挂到别人树上）");
});

test("S-6 【护栏三】ids 限定：只读命中那几个文件，不把对方项目里的其它会话带出来", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent",
      entries: [childLink({ sessionId: "s-child", agentId: "beta", projectId: "lifeos", origin: "tool" })] },
    { agentId: "beta", projectId: "lifeos", id: "s-child", name: "要的那条", entries: [agentOrigin("s-parent"), userEntry()] },
    { agentId: "beta", projectId: "lifeos", id: "s-other", name: "不要的那条", entries: [userEntry()] },
  ]);

  const rows = await sessionRowsWithChildren("alpha", "workspace");
  assert.ok(rows.some((row) => row.sessionId === "s-child"));
  assert.equal(rows.some((row) => row.sessionId === "s-other"), false,
    "对方项目里其它会话不该被带出来（只读指定 sessionId 的文件）");

  // 直接验 `ids`：只返回指定的那条
  const limited = await sessionRowsOf("beta", "lifeos", { ids: ["s-child"] });
  assert.deepEqual(limited.map((row) => row.sessionId), ["s-child"]);
  // 活性：把 ids 分支删掉（回到 scanProject）→ 这里会拿到 s-child + s-other 两条
});

test("S-7 manual 挂载会把子会话挂到挂它的那条会话下（边说了算）", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-root",
      entries: [childLink({ sessionId: "s-other-child", agentId: "alpha", projectId: "workspace", origin: "manual" })] },
    { agentId: "alpha", projectId: "workspace", id: "s-other-child", name: "本来在别处的会话",
      // 它自己的第 1 轮是用户开的（没有父）——manual 挂载要让它出现在 s-root 下
      entries: [{ type: "custom", timestamp: "2026-12-01T00:00:30.000Z", customType: "lifeos_turn_origin", data: { kind: "user" } }, userEntry()] },
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  assert.equal(byId(rows).get("s-other-child")?.parentSessionId, "s-root",
    "manual 边的语义就是'显示在这里'：以边为准（子会话自己的文件不改）");
});

test("S-8 自环边被忽略（A 登记 A 自己当子会话）", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-self",
      entries: [childLink({ sessionId: "s-self", agentId: "alpha", projectId: "workspace", origin: "manual" })] },
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  assert.equal(byId(rows).get("s-self")?.parentSessionId, undefined, "不许把自己挂到自己下面");
  void rm;
});

test("S-9 没有边时零开销：结果与 sessionRowsOf 完全一致", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-1", name: "甲", entries: [userEntry()] },
  ]);
  const plain = await sessionRowsOf("alpha", "workspace");
  const withChildren = await sessionRowsWithChildren("alpha", "workspace");
  assert.deepEqual(withChildren, plain, "没有子边时不应有任何差异（也不该偷偷多读别人的东西）");
});

// —— P0（reviewer 第 5 轮）：行必须带属主 agentId，否则跨 Agent 子行"看得见、点不开" ——

test("S-10 【P0】每行都带属主 agentId：本列表行=当前 Agent，跨 Agent 行=子会话的 Agent", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent", name: "父",
      entries: [childLink({ sessionId: "s-child", agentId: "beta", projectId: "lifeos", origin: "tool" })] },
    { agentId: "beta", projectId: "lifeos", id: "s-child", name: "子", entries: [agentOrigin("s-parent"), userEntry()] },
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  const map = byId(rows);
  assert.equal(map.get("s-parent")?.agentId, "alpha", "本列表行 = 当前 Agent（不要留空让前端判）");
  assert.equal(map.get("s-child")?.agentId, "beta",
    "跨 Agent 行 = 子会话的 Agent —— 前端拿它拼 GET /api/agents/{agentId}/sessions/{id}，填错就 404（实测 22/26 条取不到）");
});

test("S-11 【P0·P2-6】降级行也带 agentId 与真形状的 project（不拿空串冒充）", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent", name: "父",
      entries: [userEntry("2026-12-01T05:00:00.000Z"),
        childLink({ sessionId: "s-gone", agentId: "beta", projectId: "lifeos", origin: "tool" })] },
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  const gone = rows.find((row) => row.sessionId === "s-gone");
  assert.ok(gone !== undefined);
  assert.equal(gone.agentId, "beta", "降级行也要能点开（agentId 指向它原本所属的 Agent）");
  assert.equal(gone.project.id, "lifeos", "project 用子会话自己的项目身份");
  assert.equal(gone.project.name, "lifeos", "name 是读到的真名，不是空串");
  assert.notEqual(gone.project.name, "", "空串会让前端显示一个无名项目");
});

test("S-12 【P2-8】/tasks 的分组包含跨 Agent 子会话（与四个列表端点同口径）", async () => {
  const { sessionsByTask } = await import("../src/session-rows.ts");
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent", name: "父",
      entries: [childLink({ sessionId: "s-child", agentId: "beta", projectId: "lifeos", origin: "tool" })] },
    // 子会话在 beta 名下、带自己的 task 指针（0001 是 installHome 装的默认 Task，解析得到）
    { agentId: "beta", projectId: "lifeos", id: "s-child", name: "子",
      entries: [agentOrigin("s-parent"), {
        type: "custom", timestamp: "2026-12-01T00:00:40.000Z", customType: "lifeos_active_scope",
        data: { projectId: "lifeos", featureId: "f-default", taskId: "0001" },
      }, userEntry()] },
  ]);
  // 子会话的 task 0001 必须真的存在（否则 row.task 为 null，跨 Agent 行无法归组）
  const { ensureDefaultTask } = await import("../src/tasks.ts");
  await ensureDefaultTask({ agentId: "beta", projectId: "lifeos" });
  const grouped = await sessionsByTask("alpha", "workspace");
  const inTask = grouped.get("0001") ?? [];
  assert.equal(inTask.some((item) => item.sessionId === "s-child"), true,
    "面板要看到跨 Agent 子会话（否则列表里有、面板里没有 —— 两套口径）");
});

// —— Task 0007：回执（向上）的 peer_call 不是子边 ——
//
// 现场（2026-12-08 真实数据）：architect 的 `01a252b8` 是 coder 派活开出来的会话，
// 它 back 了 3 次回执 → 3 条 `lifeos_peer_call` 全指向**自己的父** `01a21597`（coder 的主会话）。
// 读侧把它们当子边 → coder 的主会话被拉进 architect 的列表；又因为"父的父是我"触发环保护
// （`session-rows.ts` 的 cyclic 分支），它没有被挂父，而是**留在结果里当顶层行**。
//
// 下面四条锁的是「读侧结构约束 + 写侧方向标记」两侧，以及它们的正向对照。

test("S-13 【结构】回执边（无 direction 的存量）不能把父会话拉进自己的列表（真实形状）", async () => {
  await fixture([
    {
      agentId: "alpha", projectId: "workspace", id: "s-arch", name: "与 coder 的对话",
      entries: [
        agentOrigin("s-coder-main"),
        // 3 条回执与真实数据同形状：无 direction，全部指向自己的父
        peerCall({ toolCallId: "tc-r1", sessionId: "s-coder-main", peerAgentId: "beta" }, "2026-12-01T00:03:00.000Z"),
        peerCall({ toolCallId: "tc-r2", sessionId: "s-coder-main", peerAgentId: "beta" }, "2026-12-01T00:04:00.000Z"),
        peerCall({ toolCallId: "tc-r3", sessionId: "s-coder-main", peerAgentId: "beta" }, "2026-12-01T00:05:00.000Z"),
        userEntry("2026-12-01T00:06:00.000Z"),
      ],
    },
    {
      agentId: "beta", projectId: "lifeos", id: "s-coder-main", name: "coder 的主会话",
      entries: [
        // 派活方自己那侧：一条**向下**的边（它确实派了活给 s-arch）—— 合法的，不该被误伤
        childLink({ sessionId: "s-arch", agentId: "alpha", projectId: "workspace", origin: "tool", toolCallId: "tc-dispatch" }),
        userEntry(),
      ],
    },
  ]);

  const rows = await sessionRowsWithChildren("alpha", "workspace");
  assert.equal(rows.some((row) => row.sessionId === "s-coder-main"), false,
    "自己的派活方（= 自己的父）绝不能作为子会话出现在自己的列表里 —— 用户报的就是这条");
  assert.equal(byId(rows).get("s-arch")?.parentSessionId, "s-coder-main",
    "被派活的会话自己的父来自它第 1 轮 origin，不受过滤影响");
  // 活性：把 scanSession 里的 ownParentSessionId 去掉 → 第一条断言红（真实数据它还会是顶层行）
});

test("S-14 【正向对照】知道自己有父时，正常派活的边仍然在（过滤不能写成一律丢）", async () => {
  await fixture([
    {
      agentId: "alpha", projectId: "workspace", id: "s-mid", name: "有父的会话",
      entries: [
        agentOrigin("s-top"),
        childLink({ sessionId: "s-child", agentId: "beta", projectId: "lifeos", origin: "tool", toolCallId: "tc-9" }),
        userEntry(),
      ],
    },
    { agentId: "beta", projectId: "lifeos", id: "s-top", name: "alpha 的父", entries: [userEntry()] },
    { agentId: "beta", projectId: "lifeos", id: "s-child", name: "正常派活的子", entries: [agentOrigin("s-mid"), userEntry()] },
  ]);

  const rows = await sessionRowsWithChildren("alpha", "workspace");
  const child = byId(rows).get("s-child");
  assert.ok(child !== undefined, "指向**非父**会话的边是真正的派活 —— 必须组装进来");
  assert.equal(child.parentSessionId, "s-mid");
  assert.equal(rows.some((row) => row.sessionId === "s-top"), false, "没有任何边指向 s-top，它不该出现");
  // 活性：把判据写成"ownParentSessionId 存在就全部丢弃" → 第一条断言红
});

test("S-15 【方向】direction:\"back\" 的边即使目标不是父也不成边（写侧标记单独可生效）", async () => {
  await fixture([
    {
      agentId: "alpha", projectId: "workspace", id: "s-solo", name: "用户自己开的会话",
      entries: [
        peerCall({ toolCallId: "tc-b", sessionId: "s-target", peerAgentId: "beta", direction: "back" }),
        userEntry(),
      ],
    },
    { agentId: "beta", projectId: "lifeos", id: "s-target", name: "回执对象", entries: [userEntry()] },
  ]);

  const rows = await sessionRowsWithChildren("alpha", "workspace");
  assert.equal(rows.some((row) => row.sessionId === "s-target"), false,
    "回执是向上边 —— 结构过滤（父是谁）之外还要有方向判据，两者互为兜底");
  // 活性：去掉 childLinkFromEntry 里对 direction 的判断 → 这条红（s-target 会被拉进来）
});

test("S-16 【防环守卫】两条真边互指（A→B→A，同一个列表里）→ 不画出环，行也不消失", async () => {
  /*
   * 为什么两条会话必须在**同一个列表**里：`parentOf` 只从「本列表扫描到的会话」收边（护栏一）。
   * 跨 Agent 的那一侧只有边、没有扫描 —— 它造不出真正的环（那正好说明为什么真实数据里
   * 只有"父的父是我"这一种半环）。这里把两条放在同一项目，才真的走到环守卫。
   */
  await fixture([
    {
      agentId: "alpha", projectId: "workspace", id: "s-a", name: "A",
      // Task 0087：`tool` 边现在要与“子会话自己的第一轮 origin”一致才挂载，本用例用 manual 对（不受该闸限制）
      // 才能真正把两条边同时留在 parentOf 里、走到环守卫。
      entries: [childLink({ sessionId: "s-b", agentId: "alpha", projectId: "workspace", origin: "manual" }), userEntry()],
    },
    {
      agentId: "alpha", projectId: "workspace", id: "s-b", name: "B",
      entries: [childLink({ sessionId: "s-a", agentId: "alpha", projectId: "workspace", origin: "manual" }), userEntry()],
    },
  ]);

  const rows = await sessionRowsWithChildren("alpha", "workspace");
  const map = byId(rows);
  assert.ok(map.get("s-a") !== undefined, "行不许因为造环被静默丢掉（用户会以为会话没了）");
  assert.ok(map.get("s-b") !== undefined);
  assert.equal(map.get("s-a")?.parentSessionId, undefined, "环里两条边都不许拿来校正父，否则前端画出 2 环");
  assert.equal(map.get("s-b")?.parentSessionId, undefined);
  // 活性：把 expandChildrenRows 的 `if (cyclic) continue;` 去掉 → 上面两条 parent 断言红（会互相当父）
});

test("S-17 【两方向】真实形状：P 派活给 A（向下边）仍在，A 的回执（向上边）不成边", async () => {
  await fixture([
    {
      agentId: "alpha", projectId: "workspace", id: "s-child", name: "被派活的会话",
      entries: [
        agentOrigin("s-main"),
        peerCall({ toolCallId: "tc-r1", sessionId: "s-main", peerAgentId: "beta" }),
        userEntry(),
      ],
    },
    {
      agentId: "beta", projectId: "lifeos", id: "s-main", name: "派活方",
      entries: [
        childLink({ sessionId: "s-child", agentId: "alpha", projectId: "workspace", origin: "tool", toolCallId: "tc-dispatch" }),
        userEntry(),
      ],
    },
  ]);

  // A 那一侧：P 不出现（回执边已被结构过滤）；A 自己的父仍是 P
  const alphaRows = await sessionRowsWithChildren("alpha", "workspace");
  assert.equal(alphaRows.some((row) => row.sessionId === "s-main"), false, "回执边不成边");
  assert.equal(byId(alphaRows).get("s-child")?.parentSessionId, "s-main", "A 的父来自它自己的 origin，不受影响");

  // P 那一侧：向下边照旧，A 是它列表里的子行（跨 Agent 子树功能本体）
  clearSessionScanCache();
  const betaRows = await sessionRowsWithChildren("beta", "lifeos");
  const child = byId(betaRows).get("s-child");
  assert.ok(child !== undefined, "P 派活出去的会话必须出现在 P 的列表里（否则跨 Agent 子树没了）");
  assert.equal(child.parentSessionId, "s-main");
  // 活性：把过滤写成"一律丢"（不看 ownParent）→ beta 侧这条红（跨 Agent 子树整块消失）
});

test("S-18 【正常父子】A.parent=P 但 P 没有任何指向 A 的边 → 父仍在（不靠边也能有父）", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-pop", name: "父在同一个列表", entries: [userEntry()] },
    { agentId: "alpha", projectId: "workspace", id: "s-kid", name: "子", entries: [agentOrigin("s-pop"), userEntry()] },
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  assert.equal(byId(rows).get("s-kid")?.parentSessionId, "s-pop",
    "同 Agent 的父子关系来自子会话自己的 origin，不依赖任何 lifeos_child_link");
  // 活性：把校正逻辑改成"没有边就当没父" → 这条红
});

test("S-18 【Task 0087】tool 边与目标自己的第一轮 origin 不一致 → 不挂载（存量假边自愈）", async () => {
  // s-p 的边声称 s-c 是它的子；但 s-c 自己的第一轮 origin 说“我是 s-other 派的” → 这条边是假的。
  await fixture([
    {
      agentId: "alpha", projectId: "workspace", id: "s-p", name: "P",
      entries: [childLink({ sessionId: "s-c", agentId: "alpha", projectId: "workspace", origin: "tool", toolCallId: "tc-x" }), userEntry()],
    },
    {
      agentId: "alpha", projectId: "workspace", id: "s-c", name: "C",
      entries: [agentOrigin("s-other"), userEntry()],
    },
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  const map = byId(rows);
  // 行自己的值是它第一轮 origin 说的 s-other；关键是**没有被假边改成 s-p**
  assert.equal(map.get("s-c")?.parentSessionId, "s-other", "假边不许校正父（C520 同族的“用位置当身份”）");
});

test("S-19 【Task 0087】正向对照：tool 边与第一轮 origin 一致 → 正常挂载", async () => {
  await fixture([
    {
      agentId: "alpha", projectId: "workspace", id: "s-p", name: "P",
      entries: [childLink({ sessionId: "s-c", agentId: "alpha", projectId: "workspace", origin: "tool", toolCallId: "tc-y" }), userEntry()],
    },
    {
      agentId: "alpha", projectId: "workspace", id: "s-c", name: "C",
      entries: [agentOrigin("s-p"), userEntry()],
    },
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  const map = byId(rows);
  assert.equal(map.get("s-c")?.parentSessionId, "s-p", "真边（确实由 s-p 开出）照旧挂载");
});

// ==== Task 0082：participants 在跨 Agent 子行上的事实（本次缺陷的形态锁）====

test("S-19 跨 Agent 子行的 participants = [发起方, 属主]，两个不同的 id（0082 缺陷回归锁）", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent", name: "父会话",
      entries: [
        userEntry(),
        childLink({ sessionId: "s-child", agentId: "beta", projectId: "lifeos", origin: "tool", toolCallId: "tc-1" }),
      ] },
    { agentId: "beta", projectId: "lifeos", id: "s-child", name: "子会话",
      entries: [agentOrigin("s-parent"), userEntry()] },
  ]);
  // 以 alpha 打开列表（侧栏 = alpha ≠ 子行属主 beta）——旧实现按位置推断 me=侧栏，
  // 拼成 alpha+alpha 两个相同头像；现在两侧都来自会话自身事实。
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  const child = byId(rows).get("s-child");
  assert.ok(child !== undefined);
  assert.deepEqual(child.participants.map((p) => `${p.kind}:${p.id}`), ["agent:coder", "agent:beta"],
    "子会话第 1 轮 origin 的发起方（agentOrigin 默认 coder）在前、属主在后；两侧 id 不等");
  assert.notEqual(child.participants[0].id, child.participants[1].id,
    "叠头像里两个 data-participant-id 不等——127 条『同一个人两个头像』的反向锁");
});

test("S-20 降级行的 participants = [属主单头像]（不读对方实体，不编名字，前端不崩）", async () => {
  await fixture([
    { agentId: "alpha", projectId: "workspace", id: "s-parent", name: "父",
      entries: [childLink({ sessionId: "s-gone", agentId: "beta", projectId: "lifeos", origin: "tool", toolCallId: "tc" })] },
    // s-gone 不存在 → 降级行
  ]);
  const rows = await sessionRowsWithChildren("alpha", "workspace");
  const gone = byId(rows).get("s-gone");
  assert.ok(gone !== undefined && gone.unreachable !== undefined);
  assert.deepEqual(gone.participants, [{ kind: "agent", id: "beta", name: "beta" }],
    "没有会话内容就不编参与者；name=id（读不到实体定义，与 peerOf 同口径）");
});
