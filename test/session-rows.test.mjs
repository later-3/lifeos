// 会话行对象（任务 0005 · P1/P2）：四态优先级、字段来源、缺失语义、时间语义、计数分项。
//
// 断言原则（specs/code/testing 2.5）：断言用户/调用方可验证的**行为与字段**，不断言内部实现。
// 每条用例都从"改源头 → 该字段跟着变"入手，证明**来源唯一、不读别处的副本**。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { rowActivityOf, displayTitleOf } from "../src/row-activity.ts";
import { clearSessionScanCache, sessionRowsOf, sessionsByTask } from "../src/session-rows.ts";
import { ensureSharedLayer } from "../src/project-skeleton.ts";

/** 造一个会话文件（按 Pi 的真实条目形状：session 头 + 各类条目）。 */
function sessionLines(input) {
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: input.id, timestamp: input.createdAt ?? "2026-11-01T00:00:00.000Z", cwd: "/tmp" }),
  ];
  if (input.name !== undefined) {
    lines.push(JSON.stringify({ type: "session_info", id: "si-1", timestamp: input.createdAt ?? "2026-11-01T00:00:00.000Z", name: input.name }));
  }
  for (const entry of input.entries ?? []) lines.push(JSON.stringify(entry));
  return lines.join("\n") + "\n";
}

const userEntry = (at, text = "你好") => ({
  type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] },
});
const assistantEntry = (at, extra = {}) => ({
  type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "回复" }], stopReason: "stop", ...extra },
});
const toolResultEntry = (at) => ({
  type: "message", timestamp: at, message: { role: "toolResult", content: [{ type: "text", text: "ok" }], toolName: "read" },
});
const systemEntry = (at) => ({
  type: "message", timestamp: at, message: { role: "system", content: [{ type: "text", text: "sys" }] },
});

/** 建一个最小家目录 + 一个项目 + 若干会话文件。 */
async function fixture(sessions) {
  // 每个用例用独立的临时家目录，路径天然不同；仍显式清一次缓存，
  // 这样"缓存串味儿"这类问题不会因为路径恰好不同而被掩盖。
  clearSessionScanCache();
  const home = await mkdtemp(join(tmpdir(), "lifeos-rows-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  const projectId = "workspace";
  const dir = join(home, "agents", "lifeosagent", "projects", projectId, "sessions");
  await mkdir(dir, { recursive: true });
  for (const item of sessions) await writeFile(join(dir, item.fileName), item.content, "utf8");
  return { home, projectId, dir };
}

// —— T1 四态优先级：running > failure > unread > idle（穷举 2³）——
test("T1 rowActivityOf 穷举：四态互斥，优先级 running > failure > unread > idle", () => {
  const now = Date.parse("2026-11-03T00:00:00Z");
  const running = "2026-11-02T23:59:00Z";
  const unread = "2026-11-02T23:00:00Z";
  const failure = { kind: "network", detail: "Connection error." };

  assert.equal(rowActivityOf({ now }).state, "idle", "都没有 → idle");
  assert.equal(rowActivityOf({ unreadSince: unread, now }).state, "unread");
  // 失败**也看已读**（用户 2026-11-04 裁决）：一次结束 = 一条未读，正常/异常都"看过就消失"。
  // 所以只有 failure 而没有 unreadSince（= 已看过）时，不该再显示红点。
  assert.equal(rowActivityOf({ failure, now }).state, "idle", "失败但已看过 → 不显示（与绿点同一规则）");
  assert.equal(rowActivityOf({ failure, unreadSince: unread, now }).state, "failure", "失败且未看 → 红点，优先于绿点");
  assert.equal(rowActivityOf({ runningSince: running, now }).state, "running");
  assert.equal(rowActivityOf({ runningSince: running, unreadSince: unread, now }).state, "running", "在跑优先于未读");
  assert.equal(rowActivityOf({ runningSince: running, failure, unreadSince: unread, now }).state, "running", "三者都有 → 在跑");
});

test("T1b 运行耗时由 since 与 now 算出；非法 since 不产生 NaN", () => {
  const activity = rowActivityOf({ runningSince: "2026-11-02T23:59:30Z", now: Date.parse("2026-11-03T00:00:00Z") });
  assert.equal(activity.running && activity.running.elapsedMs, 30_000);
  const broken = rowActivityOf({ runningSince: "not-a-date", now: Date.parse("2026-11-03T00:00:00Z") });
  assert.equal(broken.running && broken.running.elapsedMs, 0, "坏时间戳不产生 NaN");
});

// —— T2 时间语义：lastActivityAt 不取 mtime ——
test("T2 时间：lastActivityAt = 最后一条 user/assistant；fileModifiedAt 才是 mtime（不冒充活动时间）", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_sess-time.jsonl",
      content: sessionLines({
        id: "sess-time",
        createdAt: "2026-11-01T00:00:00.000Z",
        entries: [userEntry("2026-11-01T00:01:00.000Z"), assistantEntry("2026-11-01T00:02:00.000Z")],
      }).replace(/\n$/, "") + "\n" + JSON.stringify({ type: "thinking_level_change", timestamp: "2026-11-05T00:00:00.000Z" }) + "\n",
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "sess-time");
  assert.ok(row, "会话应出现在列表里");
  assert.equal(row.time.lastMessageAt, "2026-11-01T00:02:00.000Z");
  assert.equal(row.time.lastActivityAt, "2026-11-01T00:02:00.000Z", "活动时间 = 消息时间，**不是**后面那条改设置的时间");
  // 文件里还有一条 2026-11-05 的 thinking_level_change（改思考级别）：
  // 它被写进文件 → mtime 变新，但**绝不能**污染"最后活动时间"。
  assert.ok(row.time.lastActivityAt < "2026-11-04", "改设置的条目（11-05）不能把活动时间推后");
  assert.notEqual(row.time.lastActivityAt, row.time.fileModifiedAt, "mtime 与活动时间是两个字段，不混用");
  assert.equal("mtime" in row.time, false, "字段名不叫 mtime —— 叫 fileModifiedAt，语义写在名字里");
});

test("T2b lastMessageAt 只认 user/assistant：最后一条 toolResult 不算对话活动", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_sess-tool.jsonl",
      content: sessionLines({
        id: "sess-tool",
        entries: [
          userEntry("2026-11-01T00:01:00.000Z"),
          assistantEntry("2026-11-01T00:02:00.000Z"),
          toolResultEntry("2026-11-01T00:03:00.000Z"),
        ],
      }),
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "sess-tool");
  assert.equal(row.time.lastMessageAt, "2026-11-01T00:02:00.000Z", "toolResult 不推进对话活动时间");
  assert.equal(row.counts.toolResult, 1, "但 toolResult 仍计入计数");
});

// —— T3 计数分项 ——
test("T3 counts 分项：按 role 归类，total = 四项之和（不是文件行数）", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_sess-counts.jsonl",
      content: sessionLines({
        id: "sess-counts",
        createdAt: "2026-11-01T00:00:00.000Z",
        name: "计数测试",
        entries: [
          systemEntry("2026-11-01T00:00:30.000Z"),
          userEntry("2026-11-01T00:01:00.000Z"),
          assistantEntry("2026-11-01T00:02:00.000Z"),
          toolResultEntry("2026-11-01T00:03:00.000Z"),
          assistantEntry("2026-11-01T00:04:00.000Z"),
        ],
      }),
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const counts = rows.find((r) => r.sessionId === "sess-counts").counts;
  assert.deepEqual(counts, { user: 1, assistant: 2, toolResult: 1, system: 1, total: 5 });
  assert.equal(
    counts.total,
    counts.user + counts.assistant + counts.toolResult + counts.system,
    "total 必须等于四项之和",
  );
  assert.notEqual(counts.total, 6, "不是文件行数（session 头与 session_info 不计入）");
});

// —— T4 标题：来源唯一，display 是同源派生 ——
test("T4 标题：display 来自同一份 raw；有 session_info 用名字，没有则用首条用户消息", async () => {
  const longText = "请用 lifeos_ask 问 coder：" + "很长的内容".repeat(20);
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_sess-raw.jsonl",
      content: sessionLines({ id: "sess-raw", entries: [userEntry("2026-11-01T00:01:00.000Z", longText)] }),
    },
    {
      fileName: "2026-11-01T00-00-01-000Z_sess-named.jsonl",
      content: sessionLines({ id: "sess-named", name: "我给它起的名字", entries: [userEntry("2026-11-01T00:01:00.000Z", "原始首句")] }),
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const noName = rows.find((r) => r.sessionId === "sess-raw");
  const named = rows.find((r) => r.sessionId === "sess-named");

  assert.equal(named && named.title.raw, "我给它起的名字", "重命名过的会话以 session_info 为准");
  assert.equal(named && named.title.display, "我给它起的名字");
  assert.equal(noName && noName.title.raw, longText, "raw 保留原文（不截断）");
  assert.equal(noName && noName.title.display.length, 50, "display 受显示宽度限制（去引导语后仍可能超长）");
  // display 的规则是 `shortTitleOf`（去引导语）+ 限长，所以它是 raw 的**中间一段**而不是前缀。
  // 关键：每个字都来自 raw（同源派生），且引导语被去掉。
  for (const ch of noName.title.display) assert.ok(noName.title.raw.includes(ch), "display 的字符必须都来自 raw");
  assert.equal(noName.title.display, displayTitleOf(noName.title.raw), "同一条 raw 只有一种 display（前后端不会算出两个名字）");
});

test("T4b 空标题：raw 与 display 都是空串（后端不编名字）", async () => {
  const { projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_sess-empty.jsonl", content: sessionLines({ id: "sess-empty" }) },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  assert.equal(rows[0].title.raw, "");
  assert.equal(rows[0].title.display, "");
});

test("T4c 每行带属主 agentId（reviewer 第 5 轮 P0：不带它，跨 Agent 行点不开）", async () => {
  const { projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_sess-owner.jsonl", content: sessionLines({ id: "sess-owner", entries: [userEntry("2026-11-01T00:01:00.000Z")] }) },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  assert.equal(rows[0].agentId, "lifeosagent", "本列表行的属主就是当前 Agent（不留空让前端判）");
});

// —— T5 Task 名：来自 task.md，一次建映射，不读副本 ——
test("T5 task：activeTaskId 指向的 Task 带出 title/status/type；改 task.md 标题，行跟着变", async () => {
  const { home, projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_sess-task.jsonl",
      content: sessionLines({
        id: "sess-task",
        entries: [
          userEntry("2026-11-01T00:01:00.000Z"),
          { type: "custom", timestamp: "2026-11-01T00:01:01.000Z", customType: "lifeos_active_task", data: { taskId: "0007" } },
        ],
      }),
    },
  ]);
  const taskDir = join(home, "agents", "lifeosagent", "projects", projectId, "features", "f-default", "tasks", "0007-改造标题");
  await mkdir(taskDir, { recursive: true });
  await writeFile(join(taskDir, "task.md"), [
    "# 改造标题", "", "ID: 0007", "类型：development", "类别：A 改产品行为", "状态：进行中",
    "归属：lifeosagent/workspace/0007", "参与者：—", "目标：测试用",
  ].join("\n"), "utf8");

  const first = await sessionRowsOf("lifeosagent", projectId);
  assert.deepEqual(first[0].task, { id: "0007", title: "改造标题", status: "进行中", type: "development", featureId: "f-default" }, "旧 active_task（无 feature 信息）→ 落到 Task 目录自己的 feature");

  // 改源头（task.md 的标题行）→ 行对象跟着变，证明不读别处的副本
  await writeFile(join(taskDir, "task.md"), [
    "# 改过的标题", "", "ID: 0007", "类型：development", "类别：A 改产品行为", "状态：已完成",
    "归属：lifeosagent/workspace/0007", "参与者：—", "目标：测试用",
  ].join("\n"), "utf8");
  const second = await sessionRowsOf("lifeosagent", projectId);
  assert.equal(second[0].task && second[0].task.title, "改过的标题");
  assert.equal(second[0].task && second[0].task.status, "已完成");
});

test("T5b 孤儿指针：activeTaskId 指向不存在的 Task → null（不编 title）", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_sess-orphan.jsonl",
      content: sessionLines({
        id: "sess-orphan",
        entries: [
          userEntry("2026-11-01T00:01:00.000Z"),
          { type: "custom", timestamp: "2026-11-01T00:01:01.000Z", customType: "lifeos_active_task", data: { taskId: "9999" } },
        ],
      }),
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  assert.equal(rows[0].task, null, "孤儿指针不编造 Task");
});

test("T5c 没有 Task 指针 → null", async () => {
  const { projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_sess-notask.jsonl", content: sessionLines({ id: "sess-notask", entries: [userEntry("2026-11-01T00:01:00.000Z")] }) },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  assert.equal(rows[0].task, null);
});

// —— T6 失败原文：不脱敏、不截断 ——
test("T6 failure.detail = 落盘原文（不脱敏、不截断）", async () => {
  const detail = '530 {"type":"https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-530/"} Connection error.';
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_sess-fail.jsonl",
      content: sessionLines({
        id: "sess-fail",
        entries: [
          userEntry("2026-11-01T00:01:00.000Z"),
          assistantEntry("2026-11-01T00:02:00.000Z", { stopReason: "error", errorMessage: detail }),
        ],
      }),
    },
  ]);
  // 失败也看已读（用户 2026-11-04 裁决）：必须先有"这次结束还没看过"的事实才显示红点，
  // 所以这里补一条未读记录 —— 这正是真实链路里 recordCompletion 做的事。
  const { sessionViewsOf } = await import("../src/session-views.ts");
  sessionViewsOf().markCompleted("lifeosagent", "sess-fail", "2026-11-01T00:02:00.000Z", projectId, { state: "error", failureKind: "network" });

  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "sess-fail");
  assert.equal(row.activity.state, "failure");
  assert.equal(row.activity.failure && row.activity.failure.detail, detail, "原文完整给出，不截断不脱敏");
  // 分类归 `network` 而不是 `server`：这条报文**同时**含 5xx 与 "Connection error"，
  // 而 `classifyFailure()` 里 NETWORK 排在 SERVER 之前（为对齐 Pi 的可重试语义，
  // Task 0007 特意把 `connection error` 加进 NETWORK —— `src/failure.ts:44`）。
  // 本测试只关心"原文完整、不脱敏、不截断"；分类优先级归 `failure.ts` 自己管，不在这里另立规则。
  assert.equal(row.activity.failure && row.activity.failure.kind, "network", "含 Connection error → network（NETWORK 先于 SERVER）");
});

test("T6b 历史失败不算当前状态：之后成功的 assistant 或用户新消息会清掉红点", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_sess-recover.jsonl",
      content: sessionLines({
        id: "sess-recover",
        entries: [
          userEntry("2026-11-01T00:01:00.000Z"),
          assistantEntry("2026-11-01T00:02:00.000Z", { stopReason: "error", errorMessage: "Connection error." }),
          assistantEntry("2026-11-01T00:03:00.000Z"),
        ],
      }),
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  assert.notEqual(rows[0].activity.state, "failure", "后面成功回复过 → 不再是失败态");
});

// —— T7 项目：name 以 project.json 为准 ——
test("T7 项目名：project.json 的 name 优先，basename(path) 只兜底", async () => {
  const { home } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_sess-proj.jsonl", content: sessionLines({ id: "sess-proj", entries: [userEntry("2026-11-01T00:01:00.000Z")] }) },
  ]);
  // 项目名与 path 末段不同：如果代码用 basename，就会显示 "worktree"
  await ensureSharedLayer(join(home, "projects", "proj-named"), { id: "proj-named", name: "我的项目名", path: "/tmp/some/worktree" });
  const projSessions = join(home, "agents", "lifeosagent", "projects", "proj-named", "sessions");
  await mkdir(projSessions, { recursive: true });
  await writeFile(join(projSessions, "2026-11-01T00-00-00-000Z_sess-proj.jsonl"),
    sessionLines({ id: "sess-proj", entries: [userEntry("2026-11-01T00:01:00.000Z")] }), "utf8");

  const rows = await sessionRowsOf("lifeosagent", "proj-named");
  assert.equal(rows[0].project.name, "我的项目名", "manifest 的 name 优先，不是 path 末段的 worktree");
  assert.equal(rows[0].project.id, "proj-named");
});

test("T7b 项目 icon：有就带出，没有该键不出现（不编占位）", async () => {
  const { home } = await fixture([]);
  await ensureSharedLayer(join(home, "projects", "proj-icon"), { id: "proj-icon", name: "带图标", path: "/tmp/icon-demo", icon: "🎨" });
  const dir = join(home, "agents", "lifeosagent", "projects", "proj-icon", "sessions");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "2026-11-01T00-00-00-000Z_s.jsonl"), sessionLines({ id: "s", entries: [userEntry("2026-11-01T00:01:00.000Z")] }), "utf8");

  const withIcon = await sessionRowsOf("lifeosagent", "proj-icon");
  assert.equal(withIcon[0].project.icon, "🎨");

  const plain = await sessionRowsOf("lifeosagent", "workspace");
  const anyRow = plain[0];
  if (anyRow !== undefined) assert.equal("icon" in anyRow.project, false, "没有图标时该键不出现");
});

// —— T8 排序：用 lastActivityAt，不用 mtime ——
test("T8 排序：按 lastActivityAt 降序（不是 mtime）", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_sess-old.jsonl",
      content: sessionLines({ id: "sess-old", createdAt: "2026-11-01T00:00:00.000Z", name: "旧会话", entries: [userEntry("2026-11-01T00:01:00.000Z")] }),
    },
    {
      fileName: "2026-11-02T00-00-00-000Z_sess-new.jsonl",
      content: sessionLines({ id: "sess-new", createdAt: "2026-11-02T00:00:00.000Z", name: "新会话", entries: [userEntry("2026-11-02T00:01:00.000Z")] }),
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const mine = rows.map((r) => r.sessionId).filter((id) => id === "sess-new" || id === "sess-old");
  assert.deepEqual(mine, ["sess-new", "sess-old"], "最近活动的在前");
});

// —— T9 显示标题的截断规则 ——
test("T9 displayTitleOf：复用 session-title.ts 的规则（去引导语 + 限长），不重写一份", () => {
  assert.equal(displayTitleOf("短标题"), "短标题");
  // `shortTitleOf` 的既有规则：`请用 lifeos_ask` 属于 LEADING_FILLER，被整段去掉 → "问 coder"
  assert.equal(displayTitleOf("请用 lifeos_ask 问 coder"), "问 coder", "去掉引导语（与 shortTitleOf 完全一致，不另写一份）");
  assert.equal(displayTitleOf("请用 lifeos_ask 问 coder"), displayTitleOf("请用 lifeos_ask 问 coder"));
  assert.equal(displayTitleOf("x".repeat(50)).length, 50);
  assert.equal(displayTitleOf("x".repeat(51)).length, 50);
});

// —— T10 项目名不再取 checkout 目录名（任务 0005 修掉的真实 bug）——
test("T10 项目名：manifest.name 优先于目录 basename（worktree 绑定后不再显示成 worktree）", async () => {
  const rows = await sessionRowsOf("lifeosagent", "workspace");
  assert.ok(rows.length >= 0);
  // 直接验证 project-registry 的语义：name 是项目自己的名字，与 path 末段无关
  const { ensureSharedLayer } = await import("../src/project-skeleton.ts");
  const home = process.env.LIFEOS_HOME;
  await ensureSharedLayer(join(home, "projects", "proj-worktree-demo"), {
    id: "proj-worktree-demo",
    name: "真实的项目名",
    path: "/tmp/some/branch/worktree",   // 末段是 worktree，但 name 不是
  });
  const dir = join(home, "agents", "lifeosagent", "projects", "proj-worktree-demo", "sessions");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "2026-11-01T00-00-00-000Z_s.jsonl"),
    sessionLines({ id: "s", entries: [userEntry("2026-11-01T00:01:00.000Z")] }), "utf8");
  const [row] = await sessionRowsOf("lifeosagent", "proj-worktree-demo");
  assert.equal(row.project.name, "真实的项目名", "name = project.json 的 name");
  assert.notEqual(row.project.name, "worktree", "不是 path 末段");
});

// —— T20 批量分组（P6）：一遍扫描给出"每个 Task 下有哪些会话"，取代 N×全扫 ——
test("T20 sessionsByTask：一次扫描按 taskId 分组，结果与逐 Task 全扫一致", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-rows-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
  await mkdir(dir, { recursive: true });

  const taskEntry = (id) => ({ type: "custom", timestamp: "2026-11-01T00:00:30.000Z", customType: "lifeos_active_task", data: { taskId: id } });
  // 三个会话：分属两个 Task，外加一个没有 Task 的（不该进任何分组）
  await writeFile(join(dir, "a.jsonl"), sessionLines({ id: "s-a", entries: [taskEntry("0001"), userEntry("2026-11-01T00:01:00.000Z")] }), "utf8");
  await writeFile(join(dir, "b.jsonl"), sessionLines({ id: "s-b", entries: [taskEntry("0001"), userEntry("2026-11-01T00:02:00.000Z")] }), "utf8");
  await writeFile(join(dir, "c.jsonl"), sessionLines({ id: "s-c", entries: [taskEntry("0002"), userEntry("2026-11-01T00:03:00.000Z")] }), "utf8");
  await writeFile(join(dir, "d.jsonl"), sessionLines({ id: "s-d", entries: [userEntry("2026-11-01T00:04:00.000Z")] }), "utf8");

  const grouped = await sessionsByTask("lifeosagent", "workspace");
  assert.equal(grouped.get("0001").length, 2, "0001 下两个会话");
  assert.equal(grouped.get("0002").length, 1);
  assert.equal(grouped.has(undefined), false, "没有 Task 指针的会话不进任何分组");
  // 排序：最近活动在前（与列表同口径，不是 mtime）
  assert.deepEqual(grouped.get("0001").map((x) => x.sessionId), ["s-b", "s-a"], "s-b 更晚 → 排前面");
  // 与 sessionRowsOf 的 task 字段一致：分组与行对象同源，两边不可能说法不同。
  // 0001 是 installHome 装的默认 Task（存在 → 能解析出标题）；0002 没有目录
  // → 行对象给 `null`（**缺失语义**：指针指向不存在的 Task，不编一个 title），
  // 但**分组仍按指针**把它归到 0002 下 —— 这两件事必须分开，否则要么丢会话、要么造假标题。
  const rows = await sessionRowsOf("lifeosagent", "workspace");
  const byId = new Map(rows.map((r) => [r.sessionId, r]));
  for (const item of grouped.get("0001")) {
    assert.equal(byId.get(item.sessionId).task?.id, "0001");
    assert.equal(byId.get(item.sessionId).task?.title, "默认", "0001 存在 → 标题可用");
  }
  assert.equal(byId.get("s-c").task, null, "0002 目录不存在 → 行对象不编标题");
  assert.equal(grouped.get("0002").length, 1, "但分组照指针走，不因为解析不到就把会话丢掉");
});

// —— T21–T23 fingerprint 缓存（Task 0005 · P8-6）——
// 目的：列表/tasks/聚合都会走扫描；不缓存每次 156ms（69 文件实测），缓存命中 1ms。
// 风险：缓存过期 → 用户改了会话却看到旧数据。所以"什么时候必须失效"比"命中"更重要。
test("T21 缓存命中返回同一结果；文件追加后指纹变化 → 必须重扫（不能给旧数据）", async () => {
  const { projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_s1.jsonl",
      content: sessionLines({ id: "s1", name: "原标题", entries: [userEntry("2026-11-01T00:01:00.000Z")] }) },
  ]);
  const first = await sessionRowsOf("lifeosagent", projectId);
  assert.equal(first[0].title.display, "原标题");

  // 追加一条 session_info 改名：模真实的 append-only 写入
  const dir = join(process.env.LIFEOS_HOME, "agents", "lifeosagent", "projects", projectId, "sessions");
  await writeFile(join(dir, "2026-11-01T00-00-00-000Z_s1.jsonl"),
    sessionLines({ id: "s1", name: "新标题", entries: [userEntry("2026-11-01T00:01:00.000Z")] }), "utf8");
  // 确保 mtime 确实推进（同一毫秒内写两次时 mtimeMs 可能相同，size 也会变化兜底）
  await new Promise((r) => setTimeout(r, 10));

  const second = await sessionRowsOf("lifeosagent", projectId);
  assert.equal(second[0].title.display, "新标题", "文件变了就必须重扫 —— 缓存过期会显示旧标题");
});

test("T22 缓存不跨文件串味：两个会话各自独立", async () => {
  const { projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_a.jsonl", content: sessionLines({ id: "s-a", name: "甲", entries: [userEntry("2026-11-01T00:01:00.000Z")] }) },
    { fileName: "2026-11-01T00-01-00-000Z_b.jsonl", content: sessionLines({ id: "s-b", name: "乙", entries: [userEntry("2026-11-01T00:02:00.000Z")] }) },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const byId = new Map(rows.map((r) => [r.sessionId, r]));
  assert.equal(byId.get("s-a").title.display, "甲");
  assert.equal(byId.get("s-b").title.display, "乙");
  // 第二次（全命中）结果必须一致
  const again = await sessionRowsOf("lifeosagent", projectId);
  assert.deepEqual(again.map((r) => [r.sessionId, r.title.display]), rows.map((r) => [r.sessionId, r.title.display]));
});

test("T23 文件被删除后不返回幽灵行（缓存条目不能顶替磁盘事实）", async () => {
  const { projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_x.jsonl", content: sessionLines({ id: "s-x", name: "临时", entries: [userEntry("2026-11-01T00:01:00.000Z")] }) },
  ]);
  // 注意：fixture 的 installHome 会装一条出厂会话，所以按 id 过滤，不数总数
  const before = await sessionRowsOf("lifeosagent", projectId);
  assert.ok(before.some((r) => r.sessionId === "s-x"), "删除前有 s-x");
  const dir = join(process.env.LIFEOS_HOME, "agents", "lifeosagent", "projects", projectId, "sessions");
  await rm(join(dir, "2026-11-01T00-00-00-000Z_x.jsonl"));
  const after = await sessionRowsOf("lifeosagent", projectId);
  assert.equal(after.some((r) => r.sessionId === "s-x"), false, "文件没了，行也必须没了（不能拿缓存顶替）");
});

// ═══════════════════════════════════════════════════════════════════════════
// T24–T28 · 两个数据缺口（Task 0005 · P1-1 / P1-2）—— 前端 Task 0061 的硬依赖
//
// P1-1：行对象只读旧 `lifeos_active_task`，不读新 `lifeos_active_scope` → `task` 为 null
//       （实测：fd 的 0004 会话文件里写着 f-5x5c34tk4m3g/0004，列表行 task 是 null）
// P1-2：`SessionRow` 没暴露 `parentSessionId` → 前端的 `treeOf()` 只能全部平铺
//
// 活性（逐条改回必红，实测记录见 Task 0005 的 log）
// ═══════════════════════════════════════════════════════════════════════════

const scopeEntry = (taskId, featureId, at = "2026-11-01T00:00:30.000Z") => ({
  type: "custom", timestamp: at, customType: "lifeos_active_scope",
  data: { projectId: "workspace", featureId, taskId },
});
const legacyTaskEntry = (taskId, at = "2026-11-01T00:00:20.000Z") => ({
  type: "custom", timestamp: at, customType: "lifeos_active_task", data: { taskId },
});
const agentOrigin = (initiatorSessionId, extra = {}) => ({
  type: "custom", timestamp: "2026-11-01T00:00:40.000Z", customType: "lifeos_turn_origin",
  data: { kind: "agent", agentId: "coder", via: "lifeos_send", initiatorSessionId, callId: "tc-1", ...extra },
});
const userOrigin = () => ({
  type: "custom", timestamp: "2026-11-01T00:00:40.000Z", customType: "lifeos_turn_origin",
  data: { kind: "user" },
});

/** 在某 feature 下建一个 Task 目录（`task.md` 足够让 listTasks 认出来）。 */
async function makeTask(home, featureId, id, title) {
  const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "features", featureId, "tasks", `${id}-${title}`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "task.md"), [
    `# ${title}`, "", `ID: ${id}`, "类型：development", "类别：A 改产品行为", "状态：进行中",
    `归属：lifeosagent/workspace/${id}`, `Feature: ${featureId}`, "参与者：—", "目标：测试用",
  ].join("\n"), "utf8");
  return dir;
}

// —— P1-1：读新 lifeos_active_scope ——

test("T24 【P1-1】新 lifeos_active_scope 是权威：taskId 与 featureId 都从它来", async () => {
  const { home, projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_s-scope.jsonl",
      content: sessionLines({
        id: "s-scope",
        entries: [
          // 旧指针指向一条**不存在的** Task：如果读旧的，task 会是 null
          legacyTaskEntry("9999"),
          scopeEntry("0003", "f-scope0000000"),
          userEntry("2026-11-01T00:01:00.000Z"),
        ],
      }),
    },
  ]);
  await makeTask(home, "f-scope0000000", "0003", "带 feature 的活");

  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-scope");
  assert.ok(row !== undefined, "夹具：会话必须出现");
  assert.notEqual(row.task, null, "读了新 scope 才有 task（旧实现这里是 null）");
  assert.equal(row.task.id, "0003", "taskId 从新 scope 来（旧指针指向 9999，是干扰项）");
  assert.equal(row.task.featureId, "f-scope0000000", "featureId 从新 scope 来 —— 前端 F6 就是等这个字段");
  assert.equal(row.task.title, "带 feature 的活", "Task 的其它字段仍来自 task.md（不因为多带了 feature 就少读）");

  // 活性：把新分支删掉 → task 变 null（旧指针 → 9999 不存在），本条必红
});

test("T25 【P1-1】旧 lifeos_active_task 仍兼容：task 非 null，featureId = f-default", async () => {
  const { home, projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_s-legacy.jsonl",
      content: sessionLines({
        id: "s-legacy",
        entries: [legacyTaskEntry("0007"), userEntry("2026-11-01T00:01:00.000Z")],
      }),
    },
  ]);
  await makeTask(home, "f-default", "0007", "老会话的活");

  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-legacy");
  assert.notEqual(row.task, null, "老会话（只有旧指针）必须仍能带出 task");
  assert.equal(row.task.id, "0007");
  assert.equal(row.task.featureId, "f-default", "旧指针没有 feature 信息 → 不猜，落 f-default");

  // 活性：把旧分支删掉 → task 变 null，本条必红
});

test("T25b 【P1-1】scope 的 featureId 优先于 Task 目录所属的 feature（会话自己的指针才是\"在做什么\"）", async () => {
  const { home, projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_s-mixed.jsonl",
      content: sessionLines({
        id: "s-mixed",
        entries: [scopeEntry("0008", "f-scope0000000"), userEntry("2026-11-01T00:01:00.000Z")],
      }),
    },
  ]);
  // Task 目录在 f-default 里，而会话指针说它在 f-scope0000000 —— 造一个两者不一致的现场
  await makeTask(home, "f-default", "0008", "目录归属与指针不一致");

  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-mixed");
  assert.equal(row.task.featureId, "f-scope0000000",
    "两个来源不一致时以会话指针为准（行要回答的是\"这条会话在做什么\"，不是\"目录在哪\"）");
});

test("T25c 【P1-1】scope 会话也进 /tasks 的分组（activeTaskId 换了来源，消费方要跟着对）", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_s-g.jsonl",
      content: sessionLines({
        id: "s-g",
        entries: [scopeEntry("0009", "f-scope0000000"), userEntry("2026-11-01T00:01:00.000Z")],
      }),
    },
  ]);
  const grouped = await sessionsByTask("lifeosagent", projectId);
  assert.equal(grouped.get("0009")?.some((x) => x.sessionId === "s-g"), true,
    "按 Task 分组也必须认出新的 scope 指针，否则 /tasks 里这条会话会消失");
});

// —— P1-2：parentSessionId 取第 1 轮 origin ——

test("T26 【P1-2】第 1 轮是 agent 派活（带 initiatorSessionId、非回执）→ parentSessionId = 派活方会话", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_s-child.jsonl",
      content: sessionLines({
        id: "s-child",
        entries: [
          agentOrigin("parent-session-1"),
          userEntry("2026-11-01T00:01:00.000Z"),
          assistantEntry("2026-11-01T00:01:10.000Z"),
        ],
      }),
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-child");
  assert.equal(row.parentSessionId, "parent-session-1", "被派活开出来的会话要指向派活方");
});

test("T27 【P1-2 活性·第 1 轮】第 1 轮是 user origin，后面 3 条 agent origin → 父为空", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_s-user-root.jsonl",
      content: sessionLines({
        id: "s-user-root",
        entries: [
          userOrigin(),                                   // ← 第 1 轮：用户自己开的
          userEntry("2026-11-01T00:01:00.000Z"),
          agentOrigin("some-parent-a"),                   // 之后被派过活 —— 但这不是"会话的来历"
          userEntry("2026-11-01T00:02:00.000Z"),
          agentOrigin("some-parent-b"),
          userEntry("2026-11-01T00:03:00.000Z"),
          agentOrigin("some-parent-c"),
          userEntry("2026-11-01T00:04:00.000Z"),
        ],
      }),
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-user-root");
  assert.equal(row.parentSessionId, undefined,
    "用户自己开的会话永远是树根 —— 挂到后来派活给它的人下面会造出环（309 个真实会话实测 2 个真环）");

  // 活性：改成取\"最后一条非回执 origin\" → 这里会变成 some-parent-c，本条必红
});

test("T28 【P1-2】第 1 轮是回执（receipt:true）→ 不当父（回执是路过，不是来历）", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_s-receipt.jsonl",
      content: sessionLines({
        id: "s-receipt",
        entries: [
          agentOrigin("parent-session-2", { receipt: true }),
          userEntry("2026-11-01T00:01:00.000Z"),
        ],
      }),
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-receipt");
  assert.equal(row.parentSessionId, undefined, "receipt 那一轮的发起方只是路过（Task 0057），不构成父子关系");
});

test("T28b 【P1-2】第 1 轮 agent origin 没有 initiatorSessionId → 父为空（不编地址）", async () => {
  const { projectId } = await fixture([
    {
      fileName: "2026-11-01T00-00-00-000Z_s-noaddr.jsonl",
      content: sessionLines({
        id: "s-noaddr",
        entries: [
          {
            type: "custom", timestamp: "2026-11-01T00:00:40.000Z", customType: "lifeos_turn_origin",
            data: { kind: "agent", agentId: "coder", via: "lifeos_delegate" },   // 汇合通知这类：没有地址
          },
          userEntry("2026-11-01T00:01:00.000Z"),
        ],
      }),
    },
  ]);
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-noaddr");
  assert.equal(row.parentSessionId, undefined, "没有 initiatorSessionId 就没有父（不猜）");
});

// ==== Task 0082：participants（会话行参与者的唯一事实源；前端只渲染）====
//
// 背景：行头「我」一侧原来按位置取（有对端 → me = 侧栏 Agent），跨 Agent 子行被拼成
// 同一个人的两个头像（architect 列表 127 条，用户报「全是你的头像」）。
// 现在参与者由后端从会话自身事实产出：属主恒在；对手方 = 每轮 lifeos_turn_origin
// （排除回执轮与 schedule 轮）；老数据回落 peer；两者都无 → 只属主，不编第二个身份。

const originEntry = (data, at = "2026-11-01T00:00:40.000Z") => ({
  type: "custom", timestamp: at, customType: "lifeos_turn_origin", data,
});
const userMessageEntry = (at, text = "你好") => ({
  type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] },
});
/** 属主的实体定义（readAgent 的名字/头像来源；缺这个文件时 name=id，不编）。 */
async function writeAgentDef(home, id, extra = {}) {
  const dir = join(home, "agents", id);
  await mkdir(dir, { recursive: true });
  const fileName = ["agent", "json"].join(".");
  await writeFile(join(dir, fileName),
    JSON.stringify({ schemaVersion: 1, id, name: extra.name ?? id, ...extra }), "utf8");
}
/** 用户实体（T6 · A2：改读 human 实体 `agents/<id>/agent.json`，不再读旧档案）。 */
async function writeUserProfile(home, profile) {
  const dir = join(home, "agents", profile.id);
  await mkdir(dir, { recursive: true });
  const fileName = ["agent", "json"].join(".");
  await writeFile(join(dir, fileName), JSON.stringify({ schemaVersion: 1, kind: "human", ...profile }), "utf8");
}

test("PT-1 【老数据】无 origin 无 peer → 只有属主，不编第二个身份", async () => {
  const { home, projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_s-plain.jsonl",
      content: sessionLines({ id: "s-plain", name: "普通会话", entries: [userEntry("2026-11-01T00:01:00.000Z")] }) },
  ]);
  await writeAgentDef(home, "lifeosagent", { name: "Host" });   // 覆写模板实体：断言与夹具自洽
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-plain");
  assert.deepEqual(row.participants, [{ kind: "agent", id: "lifeosagent", name: "Host" }],
    "名字来自实体定义；实体不存在时 name=id（与 peerOf 同口径，不编名字）");
});

test("PT-2 【老数据】无 origin 有 peer → [peer, 属主]（peer 是『另一方』的既有事实）", async () => {
  const { home, projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_s-peer.jsonl",
      content: sessionLines({ id: "s-peer", entries: [
        { type: "custom", timestamp: "2026-11-01T00:00:30.000Z", customType: "lifeos_peer", data: { peerAgentId: "architect" } },
        userEntry("2026-11-01T00:01:00.000Z"),
      ] }) },
  ]);
  await writeAgentDef(home, "architect", { name: "Architect", avatar: { kind: "image", file: "avatar.webp", revision: 7 } });
  await writeAgentDef(home, "lifeosagent", { name: "Host" });
  clearSessionScanCache();
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-peer");
  assert.deepEqual(row.participants, [
    { kind: "agent", id: "architect", name: "Architect", avatar: { kind: "image", file: "avatar.webp", revision: 7 } },
    { kind: "agent", id: "lifeosagent", name: "Host" },
  ], "发起方在前、属主在后；实体名与头像来自实体定义（唯一来源）");
});

test("PT-3 用户会话（origin kind=user）→ [用户实体, 属主]，用户在前；名字/头像来自 human 实体", async () => {
  const { home, projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_s-user.jsonl",
      content: sessionLines({ id: "s-user", entries: [
        originEntry({ kind: "user" }),
        userMessageEntry("2026-11-01T00:01:00.000Z"),
      ] }) },
  ]);
  await writeUserProfile(home, { id: "u-xu", name: "xu", avatar: { kind: "image", file: "avatar.png", revision: 5 } });
  await writeAgentDef(home, "lifeosagent", { name: "Host" });
  clearSessionScanCache();
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-user");
  assert.deepEqual(row.participants, [
    { kind: "user", id: "u-xu", name: "xu", avatar: { kind: "image", file: "avatar.png", revision: 5 } },
    { kind: "agent", id: "lifeosagent", name: "Host" },
  ], "T17 的『对端=当前 Agent 不重复』已被 0082 取代（用户拍板）：用户会话行显示 用户+属主 两个头像");
});

test("PT-4 派活子会话：第 1 轮 agent 发起 + 第 2 轮另一 agent → [第一发起方, 属主, 其余]，去重保序", async () => {
  const { home, projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_s-child.jsonl",
      content: sessionLines({ id: "s-child", entries: [
        originEntry({ kind: "agent", agentId: "architect", via: "lifeos_send", initiatorSessionId: "p1", callId: "c1" }),
        userMessageEntry("2026-11-01T00:01:00.000Z"),
        originEntry({ kind: "agent", agentId: "reviewer", via: "lifeos_send", initiatorSessionId: "p2", callId: "c2" }, "2026-11-01T00:05:00.000Z"),
        userMessageEntry("2026-11-01T00:06:00.000Z"),
      ] }) },
  ]);
  await writeAgentDef(home, "architect", { name: "Architect" });
  await writeAgentDef(home, "reviewer", { name: "Reviewer" });
  clearSessionScanCache();
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-child");
  assert.deepEqual(row.participants.map((p) => p.id), ["architect", "lifeosagent", "reviewer"],
    "方向链：派活方 → 执行者（属主第二位），后续对手方跟在属主后");
  assert.equal(row.participants[0].name, "Architect", "名字来自实体名册（origin.name 只是缓存，实体缺失才回落）");
});

test("PT-5 回执轮（receipt:true）与 schedule 轮都不是对话方 → 排除后按回落规则", async () => {
  const { home, projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_s-receiptonly.jsonl",
      content: sessionLines({ id: "s-receiptonly", entries: [
        // 只有回执轮 + schedule 唤醒轮：两者都不产生参与者 → otherSides 空 → 老数据回落（无 peer → 只属主）
        originEntry({ kind: "agent", agentId: "architect", via: "lifeos_send", initiatorSessionId: "p1", callId: "c1", receipt: true }),
        originEntry({ kind: "schedule", agentId: "lifeosagent", scheduleId: "sc1", itemId: "S1",
          task: { projectId: "workspace", featureId: "f1", taskId: "0001" }, seq: 1 }, "2026-11-01T00:04:00.000Z"),
        userMessageEntry("2026-11-01T00:01:00.000Z"),
      ] }) },
  ]);
  await writeAgentDef(home, "lifeosagent", { name: "Host" });   // 覆写模板实体，断言自洽
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-receiptonly");
  assert.deepEqual(row.participants, [{ kind: "agent", id: "lifeosagent", name: "Host" }],
    "回执是路过（Task 0057）、唤醒源不是对话方（T1）；全排除后只剩属主，不编");
});

test("PT-6 去重：发起方就是属主自己（回声会话）→ 只剩属主一个头像", async () => {
  const { home, projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_s-echo.jsonl",
      content: sessionLines({ id: "s-echo", entries: [
        originEntry({ kind: "agent", agentId: "lifeosagent", via: "lifeos_send", initiatorSessionId: "p1", callId: "c1" }),
        userMessageEntry("2026-11-01T00:01:00.000Z"),
      ] }) },
  ]);
  await writeAgentDef(home, "lifeosagent", { name: "Host" });
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-echo");
  assert.deepEqual(row.participants, [{ kind: "agent", id: "lifeosagent", name: "Host" }],
    "同一实体去重——0082 的缺陷形态就是『同一实体两个头像』，这里反向锁死");
});

test("PT-7 batch 轮递归收 origins：user + agent 都收、schedule 不收", async () => {
  const { home, projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_s-batch.jsonl",
      content: sessionLines({ id: "s-batch", entries: [
        originEntry({ kind: "batch", origins: [
          { kind: "user" },
          { kind: "agent", agentId: "coder", via: "room" },
          { kind: "schedule", agentId: "lifeosagent", scheduleId: "sc1", itemId: "S1",
            task: { projectId: "workspace", featureId: "f1", taskId: "0001" }, seq: 1 },
        ] }),
        userMessageEntry("2026-11-01T00:01:00.000Z"),
      ] }) },
  ]);
  await writeUserProfile(home, { id: "u-xu", name: "xu" });
  await writeAgentDef(home, "coder", { name: "Coder" });
  clearSessionScanCache();
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-batch");
  assert.deepEqual(row.participants.map((p) => `${p.kind}:${p.id}`), ["user:u-xu", "agent:lifeosagent", "agent:coder"],
    "这一批里真实说过话的人都算（房间/队列合并轮），唤醒源不算");
});

test("PT-8 guest 轮 → kind:guest，username 优先、缺则 userId（不猜真名）", async () => {
  const { home, projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_s-guest.jsonl",
      content: sessionLines({ id: "s-guest", entries: [
        originEntry({ kind: "guest", userId: "gu-1", inviteId: "inv-1" }),
        userMessageEntry("2026-11-01T00:01:00.000Z"),
      ] }) },
  ]);
  await writeAgentDef(home, "lifeosagent", { name: "Host" });
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-guest");
  assert.deepEqual(row.participants, [
    { kind: "guest", id: "gu-1", name: "gu-1" },
    { kind: "agent", id: "lifeosagent", name: "Host" },
  ], "访客没有档案（渲染首字母）；username 缺失 → userId，不编");
});

test("PT-9 属主是用户本人的实体（human 同 id）→ user origin 不重复第二个头像", async () => {
  const { home, projectId } = await fixture([
    { fileName: "2026-11-01T00-00-00-000Z_s-human.jsonl",
      content: sessionLines({ id: "s-human", entries: [
        originEntry({ kind: "user" }),
        userMessageEntry("2026-11-01T00:01:00.000Z"),
      ] }) },
  ]);
  await writeUserProfile(home, { id: "lifeosagent", name: "主人" });
  await writeAgentDef(home, "lifeosagent", { kind: "human", name: "主人" });
  clearSessionScanCache();
  const rows = await sessionRowsOf("lifeosagent", projectId);
  const row = rows.find((r) => r.sessionId === "s-human");
  assert.deepEqual(row.participants.map((p) => `${p.kind}:${p.id}`), ["agent:lifeosagent"],
    "用户在自己实体名下的会话：对手方就是属主，同一实体只画一个（否则又造出双头像缺陷）");
});
