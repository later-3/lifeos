// 首屏就绪状态（Task 0019）——「加载中」是第三种状态，不能拿空数组冒充。
//
// 这些断言锁的是**互斥与不撒谎**两条：
//   ① 有内容就画内容，骨架绝不与真实行同框（listSurfaceOf）；
//   ② 还没拿到的东西不写结论（chatSurfaceOf 的 loading 分支、headerTitleOf 的 restoring）；
//   ③ 状态只前进不后退（"内容 → 加载" 在矩阵里不存在，见最后一条穷举）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { chatSurfaceOf, columnCountOf, emptySessionCopyOf, listSurfaceOf, switchSurfaceOf } from "../frontend/src/api/boot-state.ts";
import { headerTitleOf } from "../frontend/src/api/header-strip.ts";

// ---------- 切 Agent：缓存命中就不闪骨架（2026-11-29） ----------

test("switchSurfaceOf：缓存有消息→content（零闪烁），未命中→blank（不立骨架，P5）", () => {
  // 命中：有 200 条消息 → 直接画内容，不等 fetchGroups
  assert.equal(switchSurfaceOf({ cachedMessageCount: 200, hasCachedMeta: true }), "content");
  assert.equal(switchSurfaceOf({ cachedMessageCount: 1, hasCachedMeta: false }), "content", "哪怕没 meta 也先画消息");
  /*
   * 未命中：`blank` 而不是 `loading`（Task 0042 · P5）。
   * 等待有界（切 Agent ≈175ms + 会话详情 ≈200ms），骨架会把"点了"变成"卡了一下"，
   * 且它与真实消息结构不同，出现即跳版。参考 pi-web `AppShell.tsx:885`（恢复期不画占位）。
   * 活性：改回 `"loading"` → 本条与 boot-frames 的 I5 一起红。
   */
  assert.equal(switchSurfaceOf({ cachedMessageCount: undefined, hasCachedMeta: false }), "blank");
  assert.equal(switchSurfaceOf({ cachedMessageCount: 0, hasCachedMeta: true }), "blank", "空缓存不算命中");
});

// ---------- 列表：骨架 / 空 / 有内容 ----------

test("列表：没就绪且没内容 = 加载中（冷启动）", () => {
  assert.equal(listSurfaceOf({ ready: false, count: 0 }), "loading");
  assert.equal(listSurfaceOf({ ready: false, count: 0, mode: "cold" }), "loading", "显式 cold 同义");
});

test("列表：**应用内导航**中没内容 = blank（不立骨架，P5）", () => {
  assert.equal(listSurfaceOf({ ready: false, count: 0, mode: "navigate" }), "blank");
  // 有内容仍然优先（骨架/空白都不该盖住已经画出来的行）
  assert.equal(listSurfaceOf({ ready: false, count: 14, mode: "navigate" }), "ready", "内容优先于一切");
  // 就绪且空 = 真空态（不是 blank：这是服务端确认过的事实）
  assert.equal(listSurfaceOf({ ready: true, count: 0, mode: "navigate" }), "empty");
});

test("列表：没就绪但**已有内容**（缓存/接口先到）= 直接画内容，不出骨架", () => {
  // 这就是用户截图里那一帧：14 个助手行 + 12 条骨架同框。
  assert.equal(listSurfaceOf({ ready: false, count: 14 }), "ready");
});

test("列表：就绪且空 = 真空态（不是骨架）", () => {
  assert.equal(listSurfaceOf({ ready: true, count: 0 }), "empty");
});

test("列表：就绪且有内容 = 内容", () => {
  assert.equal(listSurfaceOf({ ready: true, count: 3 }), "ready");
});

test("列头计数：没就绪且为 0 时不显 0（0 会被读成「这里没有」）", () => {
  assert.equal(columnCountOf({ ready: false, count: 0 }), undefined);
  assert.equal(columnCountOf({ ready: false, count: 14 }), 14, "有内容就显示真实数字");
  assert.equal(columnCountOf({ ready: true, count: 0 }), 0, "确实为空时 0 是事实");
});

test("列表：**失败且没内容** = failed（不写「还没有项目」这个结论，Task 0054）", () => {
  // 实况：groups 超时 → fetchGroups 返回 []，而 ready 照样被置 true（为了不永久挂骨架）,
  // 旧判定把 "ready + 0 条" 当成真空态 → 同一帧里既说"你没有项目"又说"加载超时"。
  assert.equal(listSurfaceOf({ ready: true, count: 0, failed: true }), "failed", "失败也 ready：不能当成真空态");
  assert.equal(listSurfaceOf({ ready: false, count: 0, failed: true }), "failed", "失败比骨架更准确：骨架会一直挂着");
  assert.equal(listSurfaceOf({ ready: false, count: 0, failed: true, mode: "navigate" }), "failed", "导航态也一样");
});

test("列表：失败但**有内容** = 照旧画内容（一次失败的刷新不盖掉已画出的行）", () => {
  assert.equal(listSurfaceOf({ ready: true, count: 2, failed: true }), "ready");
  assert.equal(listSurfaceOf({ ready: true, count: 2, failed: false }), "ready");
});

test("列头计数：失败且为 0 不写「0」（与列表同一口径）", () => {
  assert.equal(columnCountOf({ ready: true, count: 0, failed: true }), undefined);
  assert.equal(columnCountOf({ ready: true, count: 4, failed: true }), 4, "有真实数字时照常显示");
});

// ---------- 聊天区：加载 / 三种空 / 内容 ----------

const idle = {
  resolving: false,
  sessionId: undefined,
  selectedProjectId: undefined,
  messagesLoading: false,
  messageCount: 0,
};

test("聊天区：会话解析中 = 加载中，不写任何结论", () => {
  assert.equal(chatSurfaceOf({ ...idle, resolving: true }), "loading");
  // 恢复中即使 URL 里已经有 project/session，也不能先画"发一条消息开始对话"
  assert.equal(chatSurfaceOf({ ...idle, resolving: true, sessionId: "s1", selectedProjectId: "workspace" }), "loading");
});

test("聊天区：有会话但消息没到 = 加载中（不是空会话）", () => {
  assert.equal(chatSurfaceOf({ ...idle, sessionId: "s1", selectedProjectId: "workspace", messagesLoading: true }), "loading");
});

test("聊天区：**导航中还在等** = blank —— 不画骨架、也不写任何结论（P5）", () => {
  const nav = { ...idle, mode: "navigate" };
  assert.equal(chatSurfaceOf({ ...nav, sessionId: "s1", selectedProjectId: "workspace", messagesLoading: true }), "blank");
  assert.equal(chatSurfaceOf({ ...nav, resolving: true }), "blank", "解析中也不写「先选择项目」");
  // 有消息仍然优先：导航中一次失败/慢刷新不该把已经渲染出来的对话换成空白或错误页
  assert.equal(chatSurfaceOf({ ...nav, messageCount: 3 }), "content");
  // 失败优先于 blank：用户要知道"取不到"，而不是看一片空白
  assert.equal(chatSurfaceOf({ ...nav, loadFailure: { kind: "timeout" } }), "error");
});

test("聊天区：导航中**已确定**的空态必须写出来（blank 只替代骨架，不替代结论）", () => {
  /*
   * 2026-12-01 自检修正：第一版把 `navigate` 一律判成 blank，于是"项目里没有会话"
   * 永远不显示「发一条消息开始对话」—— 用户看到一片空白且没有下一步。
   * `ui-contract` 的「空会话态有『直接发送即建会话』的提示」当场变红。
   *
   * 判据：`blank` 只覆盖"还在等"（resolving / messagesLoading）；空态是**结论**，必须说。
   */
  const nav = { ...idle, mode: "navigate" };
  assert.equal(chatSurfaceOf({ ...nav }), "empty-project", "没有项目 = 先选择项目（这是事实，不是等待）");
  assert.equal(chatSurfaceOf({ ...nav, selectedProjectId: "workspace" }), "empty-session", "项目里没有会话 = 草稿提示");
  assert.equal(
    chatSurfaceOf({ ...nav, sessionId: "s1", selectedProjectId: "workspace", messagesLoading: false }),
    "empty-message",
    "会话确实为空 = 发一条消息开始对话",
  );
});

test("聊天区：消息已到 = 内容（即使首屏恢复尚未收尾，内容优先——避免后退到骨架）", () => {
  assert.equal(
    chatSurfaceOf({ ...idle, resolving: true, sessionId: "s1", selectedProjectId: "workspace", messageCount: 2 }),
    "content",
  );
});

test("聊天区：确实没有项目 = 先选择项目（冷启动/已就绪）", () => {
  assert.equal(chatSurfaceOf(idle), "empty-project");
});

test("聊天区：有项目、没会话 = 发一条消息开始对话（可直接发送建会话）", () => {
  assert.equal(chatSurfaceOf({ ...idle, selectedProjectId: "workspace" }), "empty-session");
});

test("聊天区：有会话、确实一条消息都没有 = 空会话提示", () => {
  assert.equal(chatSurfaceOf({ ...idle, sessionId: "s1", selectedProjectId: "workspace" }), "empty-message");
});

test("穷举：五种 surface 都取得到，且不存在「内容 → 加载」的回退组合", () => {
  const seen = new Set();
  let contentWhoAlsoLoading = 0;
  for (const resolving of [true, false]) {
    for (const sessionId of [undefined, "s1"]) {
      for (const projectId of [undefined, "workspace"]) {
        for (const messagesLoading of [true, false]) {
          for (const messageCount of [0, 2]) {
            const surface = chatSurfaceOf({ resolving, sessionId, selectedProjectId: projectId, messagesLoading, messageCount });
            seen.add(surface);
            if (messageCount > 0 && surface === "loading") contentWhoAlsoLoading += 1;
          }
        }
      }
    }
  }
  assert.deepEqual([...seen].sort(), ["content", "empty-message", "empty-project", "empty-session", "loading"]);
  assert.equal(contentWhoAlsoLoading, 0, "有消息时必须给 content——否则内容会被骨架盖住");
});

// ---------- 头部标题：恢复中不写「新会话」 ----------

test("头部标题：会话解析中且没有会话 = 留空，不写「新会话」", () => {
  assert.equal(headerTitleOf({ sessionId: undefined, displayTitle: "", resolving: true }), "",
    "解析中写「新会话」是断言了一个还没确定的事实，随后会跳成真标题");
});

test("头部标题：解析结束后仍无会话 = 「新会话」（草稿态）", () => {
  assert.equal(headerTitleOf({ sessionId: undefined, displayTitle: "", resolving: false }), "新会话");
  assert.equal(headerTitleOf({ sessionId: undefined, displayTitle: "" }), "新会话", "不传 resolving = 旧行为");
});

test("头部标题：解析中但已经有会话 id 时照常给名字（会话事实已知，不必留白）", () => {
  assert.equal(headerTitleOf({ sessionId: "01a1aa92-9b5d", displayTitle: "修复会话标题", resolving: true }), "修复会话标题");
});

// ── 项目级空态的文案（Task 0016 · P1-S2）────────────────────────────────────
/*
 * 合并 Task 0019 之后暴露的缺口：0019 的 `chatSurfaceOf` 只有三种空态，项目级那一支
 * 一律说「发一条消息开始对话」。而 0016 的 P1-S2 修过同一个误读——**项目里有 11 条对话时**
 * 必须先说「选一条对话继续（11 条）」，否则用户以为对话列表丢了
 * （2026-11-16 实测，手机契约「选项目后空态不说"开始对话"」锁的就是这条）。
 *
 * 所以两件事都要留下：表面的**判定**归 0019（chatSurfaceOf），
 * 项目级的**文案**归 0016（emptySessionCopyOf）——一个位置只能出现一种事实。
 */
test("T-P1S2 项目里有对话 → 文案是「选一条对话继续（N 条）」，不是「开始对话」", () => {
  const copy = emptySessionCopyOf(11);
  assert.ok(copy.title.includes("选一条对话继续"), `实际：${copy.title}`);
  assert.ok(copy.title.includes("11"), `必须带上条数：${copy.title}`);
  assert.equal(copy.title.includes("发一条消息开始对话"), false, "有对话时不能说「开始对话」");
});

test("T-P1S2 项目里一条都没有 → 才说「发一条消息开始对话」", () => {
  const copy = emptySessionCopyOf(0);
  assert.equal(copy.title, "发一条消息开始对话");
});

test("T-P1S2 边界：1 条也要说「选一条」（1 不是 0）", () => {
  assert.ok(emptySessionCopyOf(1).title.includes("选一条对话继续（1 条）"));
});
