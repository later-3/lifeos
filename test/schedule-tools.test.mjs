// 定时模块 8 个工具（T5）的行为断言。
//
// 覆盖 01-background §3 的验收：update→config_changed、delete 撤在途项、itemId 缺失只警告、
// 普通 Agent 没有 schedule_other、once+latest 拒绝、重复 create 拒绝、update 改到已过时刻立即到期；
// 另加三个接缝/权限单点的纯函数用例（schedule-doc / schedule-permission / schedule-fire）。
//
// 约定：不起服务、不碰模型；只建临时家目录 + 直接调工具 execute（与 agent-tools.test 同一手法）。
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installHome } from "../src/home.ts";
import { LIFEOS_TOOL_NAMES, createAgentTools } from "../src/agent-tools.ts";
import { TOOL_POLICY, effectiveToolsOf } from "../src/tool-policy.ts";
import { itemInDoc, readScheduleDoc } from "../src/schedule-doc.ts";
import { assertCanSchedule } from "../src/schedule-permission.ts";
import { fireManualSchedule, registerManualScheduleFire } from "../src/schedule-fire.ts";
import { appendRun, readSchedule } from "../src/schedules.ts";
import { enqueue, readQueue } from "../src/session-queue.ts";

let home;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-schedule-tools-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
});

after(async () => {
  delete process.env.LIFEOS_HOME;
  await rm(home, { recursive: true, force: true });
});

const SELF_TOOLS = [
  "lifeos_schedule_create", "lifeos_schedule_list", "lifeos_schedule_show",
  "lifeos_schedule_history", "lifeos_schedule_update", "lifeos_schedule_delete",
  "lifeos_schedule_run",
];

const DEFAULT_TASK = { projectId: "workspace", featureId: "f-default", taskId: "0001" };
const CTX = { agentId: "lifeosagent", projectId: "workspace", sessionId: "sess-test", taskId: "0001", featureId: "f-default" };

const toolNamed = (name, ctx = CTX) => {
  const tool = createAgentTools(ctx).find((candidate) => candidate.name === name);
  if (tool === undefined) assert.fail(`工具不存在：${name}`);
  return tool;
};
const runTool = async (name, params = {}, ctx = CTX) => await toolNamed(name, ctx).execute("call-1", params);

const everyTrigger = (everyMs = 600_000, anchorAt = new Date().toISOString()) => ({ kind: "every", everyMs, anchorAt });
const taskDirOf = (agentId, task = DEFAULT_TASK) =>
  join(home, "agents", agentId, "projects", task.projectId, "features", task.featureId, "tasks", "0001-default");
const scheduleFileOf = (agentId, id) => join(home, "state", "schedules", agentId, `${id}.json`);
const runsFileOf = (agentId, id, month = "2026-12") => join(home, "state", "schedules", agentId, "runs", id, `${month}.jsonl`);

// ── 登记与权限 ───────────────────────────────────────────────────────────────

test("S-1 八个定时工具进策略表：7 个 all + other admin；普通 Agent 的有效集没有 other", () => {
  const policy = new Map(TOOL_POLICY.map((entry) => [entry.name, entry]));
  for (const name of SELF_TOOLS) assert.equal(policy.get(name)?.access, "all", `${name} 应是 all`);
  assert.equal(policy.get("lifeos_schedule_other")?.access, "admin");
  // ALL_TOOL_NAMES 由策略表派生：8 个都在
  for (const name of [...SELF_TOOLS, "lifeos_schedule_other"]) assert.ok(LIFEOS_TOOL_NAMES.includes(name), `${name} 在全集里`);

  const coder = effectiveToolsOf({ id: "coder" });
  for (const name of SELF_TOOLS) assert.ok(coder.includes(name), `普通 Agent 有 ${name}`);
  assert.ok(!coder.includes("lifeos_schedule_other"), "普通 Agent 没有 schedule_other（验收 12）");
  assert.ok(effectiveToolsOf({ id: "lifeosagent" }).includes("lifeos_schedule_other"), "管理员有 schedule_other");
  // admin 档可授予
  assert.ok(effectiveToolsOf({ id: "x", tools: { granted: ["lifeos_schedule_other"] } }).includes("lifeos_schedule_other"));

  // 注册数组与策略顺序一致（既有断言同款，加在这里防「加了策略忘了注册」）
  const registered = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" }).map((tool) => tool.name);
  let cursor = 0;
  for (const name of registered) {
    const at = LIFEOS_TOOL_NAMES.indexOf(name);
    assert.ok(at >= cursor, `${name} 的顺序应与策略表一致`);
    cursor = at + 1;
  }
});

test("S-2 7 个自用工具的 schema 里没有 agent 参数；other 有（且必填）", () => {
  for (const name of SELF_TOOLS) {
    const properties = toolNamed(name).parameters.properties ?? {};
    assert.equal(properties.agent, undefined, `${name} 的 schema 不能声明 agent（Pi 不剥离未声明属性）`);
  }
  const other = toolNamed("lifeos_schedule_other").parameters;
  assert.ok(other.properties.agent !== undefined, "other 必须有 agent 参数");
  assert.ok(other.required.includes("agent") && other.required.includes("action"), "action/agent 必填");
});

test("S-3 schedules.md 解析：标题抓取、任意 heading 级别、代码块不算、文件缺失", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sched-doc-"));
  const path = join(dir, "schedules.md");
  await writeFile(path, [
    "# 定时",
    "## S1 每 10 分钟检查 3000 端口",
    "### S2",
    "```md",
    "## S9 代码块里的示例不算",
    "```",
    "",
  ].join("\n"));
  const doc = await readScheduleDoc(dir);
  assert.equal(doc.exists, true);
  assert.deepEqual(itemInDoc(doc, "S1"), { itemId: "S1", title: "每 10 分钟检查 3000 端口" });
  assert.deepEqual(itemInDoc(doc, "S2"), { itemId: "S2" }, "无标题 → title 缺省");
  assert.equal(itemInDoc(doc, "S9"), undefined, "代码块里的 heading 不算");

  const missing = await readScheduleDoc(join(dir, "nope"));
  assert.equal(missing.exists, false);
  assert.equal(itemInDoc(missing, "S1"), undefined);
  await rm(dir, { recursive: true, force: true });
});

test("S-4 assertCanSchedule：自己恒可；跨 Agent 要有跨 Agent 工具", () => {
  assert.deepEqual(assertCanSchedule({ actorAgentId: "coder", targetAgentId: "coder", holdsCrossAgentTool: false }), { ok: true });
  assert.deepEqual(assertCanSchedule({ actorAgentId: "lifeosagent", targetAgentId: "coder", holdsCrossAgentTool: true }), { ok: true });
  const denied = assertCanSchedule({ actorAgentId: "coder", targetAgentId: "reviewer", holdsCrossAgentTool: false });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "schedule_forbidden");
  assert.match(denied.message, /lifeos_schedule_other/);
});

test("S-5 fireManualSchedule：未注册 → schedule_runner_not_running；注册后收到 {agentId, scheduleId}", async () => {
  registerManualScheduleFire(undefined);
  const missing = await fireManualSchedule({ agentId: "lifeosagent", scheduleId: "x" });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "schedule_runner_not_running");

  let seen;
  registerManualScheduleFire(async (input) => { seen = input; return { ok: true, seq: 7 }; });
  const fired = await fireManualSchedule({ agentId: "lifeosagent", scheduleId: "a--b--0001--S1" });
  assert.deepEqual(seen, { agentId: "lifeosagent", scheduleId: "a--b--0001--S1" });
  assert.deepEqual(fired, { ok: true, seq: 7 });
  registerManualScheduleFire(undefined);
});

// ── create 的三条硬校验 ──────────────────────────────────────────────────────

test("S-6 create：长命名空间 id、title 从文档抓、nextRunAt 未来、文件落盘", async () => {
  await writeFile(join(taskDirOf("lifeosagent"), "schedules.md"), "# 定时\n\n## S1 每 10 分钟检查 3000 端口\n");
  const created = await runTool("lifeos_schedule_create", { itemId: "S1", trigger: everyTrigger() });
  const details = created.details;
  assert.equal(details.id, "workspace--f-default--0001--S1", "id = project--feature--task--itemId");
  assert.equal(details.title, "每 10 分钟检查 3000 端口", "标题来自 schedules.md 的 heading");
  assert.deepEqual(details.task, DEFAULT_TASK);
  assert.ok(Date.parse(details.nextRunAt) > Date.now(), "every 的下一次在未来");

  const raw = JSON.parse(await readFile(scheduleFileOf("lifeosagent", details.id), "utf8"));
  assert.equal(raw.agentId, "lifeosagent");
  assert.equal(raw.catchUp, "latest", "repeating 默认 latest");
  assert.deepEqual(raw.session, { kind: "pinned", sessionId: "sess-test" }, "session 默认当前会话");
  assert.deepEqual(raw.createdBy, { kind: "agent", agentId: "lifeosagent", sessionId: "sess-test" });
  assert.equal(raw.seq, 0);
  await runTool("lifeos_schedule_delete", { id: details.id });
});

test("S-7 create：itemId 不在文档里 → 成功但带 ⚠（不拒绝）；list 同一行也有 ⚠", async () => {
  const created = await runTool("lifeos_schedule_create", { itemId: "S9", trigger: everyTrigger() });
  assert.match(created.content[0].text, /⚠ itemId S9 不在文档里/, "回执要带警告（验收 13）");
  assert.ok(created.details.warning !== undefined);

  const listed = await runTool("lifeos_schedule_list", {});
  const row = listed.details.schedules.find((item) => item.id === created.details.id);
  assert.equal(row.itemInDoc, false);
  const line = listed.content[0].text.split("\n").find((text) => text.includes(created.details.id));
  assert.match(line, /S9.*⚠ itemId 不在文档里/);
  await runTool("lifeos_schedule_delete", { id: created.details.id });
});

test("S-8 create：重复 itemId 拒绝并指向已有那条；不安全 itemId 拒绝", async () => {
  const first = await runTool("lifeos_schedule_create", { itemId: "S2", trigger: everyTrigger() });
  await assert.rejects(
    runTool("lifeos_schedule_create", { itemId: "S2", trigger: everyTrigger() }),
    /already_exists: 同一条已经存在：workspace--f-default--0001--S2/,
  );
  await assert.rejects(
    runTool("lifeos_schedule_create", { itemId: "../etc", trigger: everyTrigger() }),
    /invalid_request: itemId/,
  );
  await runTool("lifeos_schedule_delete", { id: first.details.id });
});

test("S-9 create：once 拒 catchUp:latest（文案给出口）；once 已过 → nextRunAt null + 警告", async () => {
  await assert.rejects(
    runTool("lifeos_schedule_create", { itemId: "S3", trigger: { kind: "once", at: "2030-01-01T00:00:00.000Z" }, catchUp: "latest" }),
    /once 不能 catchUp:"latest".*none.*calendar\/every/,
  );
  const past = await runTool("lifeos_schedule_create", { itemId: "S4", trigger: { kind: "once", at: "2020-01-01T00:00:00.000Z" } });
  assert.equal(past.details.nextRunAt, null);
  assert.match(past.content[0].text, /once 的时刻已经过去/);
  assert.equal(past.details.catchUp, "none");
  await runTool("lifeos_schedule_delete", { id: past.details.id });
});

test("S-10 create 读的是 worktree 里那份 schedules.md（不是主区）", async () => {
  const taskDir = taskDirOf("lifeosagent");
  const worktreeTask = join(taskDir, "home", "agents", "lifeosagent", "projects", "workspace", "features", "f-default", "tasks", "0001-default");
  await mkdir(worktreeTask, { recursive: true });
  await writeFile(join(worktreeTask, "task.md"), "# t\n");
  await writeFile(join(worktreeTask, "schedules.md"), "## S5 worktree 里的标题\n");
  // 主区那份故意写一个不同的标题：读错了就会抓到它
  await writeFile(join(taskDir, "schedules.md"), "## S5 主区的旧标题\n");
  try {
    const created = await runTool("lifeos_schedule_create", { itemId: "S5", trigger: everyTrigger() });
    assert.equal(created.details.title, "worktree 里的标题");
    assert.match(created.details.docPath, /tasks\/0001-default\/home\/agents\/lifeosagent/);
    await runTool("lifeos_schedule_delete", { id: created.details.id });
  } finally {
    await rm(join(taskDir, "home"), { recursive: true, force: true });
    await rm(join(taskDir, "schedules.md"), { force: true });
  }
});

// ── list / show / history ────────────────────────────────────────────────────

test("S-11 list/show/history：fireCount 与上次结局、折叠倒序、month 与 limit", async () => {
  const created = await runTool("lifeos_schedule_create", { itemId: "S6", trigger: everyTrigger() });
  const id = created.details.id;
  const schedule = await readSchedule("lifeosagent", id);
  const base = { plannedAt: "2026-12-16T00:00:00.000Z", firedAt: "2026-12-16T00:00:00.000Z" };
  await appendRun(schedule, { seq: 1, ...base, state: "dispatched" });
  await appendRun(schedule, { seq: 1, ...base, state: "completed", endedAt: "2026-12-16T00:00:05.000Z" });
  await appendRun(schedule, { seq: 2, ...base, state: "dispatched" });
  await appendRun(schedule, { seq: 2, ...base, state: "failed", error: "x" });

  const listed = await runTool("lifeos_schedule_list", {});
  const row = listed.details.schedules.find((item) => item.id === id);
  assert.equal(row.fireCount, 2, "completed + failed 都算跑过");
  assert.equal(row.lastState, "failed", "fold 取同 seq 的最后一行");

  const shown = await runTool("lifeos_schedule_show", { id });
  assert.equal(shown.details.runs.length, 2);
  assert.deepEqual(shown.details.runs.map((item) => item.seq), [2, 1], "最近 5 次、倒序");

  const history = await runTool("lifeos_schedule_history", { id, month: "2026-12" });
  assert.deepEqual(history.details.runs.map((item) => item.state), ["failed", "completed"], "折叠后倒序");
  const limited = await runTool("lifeos_schedule_history", { id, limit: 1 });
  assert.equal(limited.details.runs.length, 1);
  await assert.rejects(runTool("lifeos_schedule_history", { id, month: "2026/12" }), /month 的形状/);
  await runTool("lifeos_schedule_delete", { id });
});

// ── update ───────────────────────────────────────────────────────────────────

test("S-12 update 改 trigger：config_changed 带 before/after、nextRunAt 重算、seq 新开", async () => {
  const created = await runTool("lifeos_schedule_create", { itemId: "S7", trigger: everyTrigger(600_000) });
  const id = created.details.id;
  const updated = await runTool("lifeos_schedule_update", {
    id,
    trigger: { kind: "every", everyMs: 3_600_000, anchorAt: new Date().toISOString() },
  });
  assert.notEqual(updated.details.nextRunAt, created.details.nextRunAt, "nextRunAt 必须重算");
  assert.deepEqual(updated.details.changed, ["trigger"]);

  const history = await runTool("lifeos_schedule_history", { id });
  const configRow = history.details.runs.find((item) => item.state === "config_changed");
  assert.ok(configRow !== undefined, "history 有 config_changed（验收 10）");
  assert.equal(configRow.before.trigger.everyMs, 600_000);
  assert.equal(configRow.after.trigger.everyMs, 3_600_000);
  assert.equal(configRow.seq, 1, "config_changed 新开 seq（seq 从 0 → 1）");
  await runTool("lifeos_schedule_delete", { id });
});

test("S-13 update 改 trigger 到已过时刻：once 保留 at（下一 tick 立即到期），catchUp 强制 none", async () => {
  const created = await runTool("lifeos_schedule_create", { itemId: "S8", trigger: everyTrigger() });
  const id = created.details.id;
  const at = "2026-01-01T00:00:00.000Z";
  const updated = await runTool("lifeos_schedule_update", { id, trigger: { kind: "once", at } });
  assert.equal(updated.details.nextRunAt, at, "once 的 nextRunAt 就是 at（已过 → 立即到期）");
  assert.equal(updated.details.catchUp, "none", "once 强制 catchUp:none");
  await runTool("lifeos_schedule_delete", { id });
});

test("S-14 update 改 session 撤旧会话在途项；paused:true 撤当前会话在途项", async () => {
  const created = await runTool("lifeos_schedule_create", { itemId: "S10", trigger: everyTrigger() });
  const id = created.details.id;
  const schedule = await readSchedule("lifeosagent", id);
  const origin = { kind: "schedule", agentId: "lifeosagent", scheduleId: id, itemId: "S10", task: DEFAULT_TASK, seq: 1 };
  await enqueue("lifeosagent", "sess-test", { text: "wake", from: origin });
  await enqueue("lifeosagent", "sess-other", { text: "wake", from: origin });
  // 目标会话要“存在”才允许 pin（sessionExists 只看文件名）
  const otherDir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
  await mkdir(otherDir, { recursive: true });
  await writeFile(join(otherDir, "2026-12-16T00-00-00_sess-other.jsonl"), JSON.stringify({ type: "session", id: "sess-other" }) + "\n");

  const moved = await runTool("lifeos_schedule_update", { id, session: { kind: "pinned", sessionId: "sess-other" } });
  assert.equal(moved.details.cancelled, 1);
  assert.equal((await readQueue("lifeosagent", "sess-test")).items.length, 0, "旧会话的在途项撤掉");
  assert.equal((await readQueue("lifeosagent", "sess-other")).items.length, 1, "新会话的不动");

  const paused = await runTool("lifeos_schedule_update", { id, paused: true });
  assert.equal(paused.details.paused, true);
  assert.equal(paused.details.cancelled, 1, "暂停也撤当前会话的在途项");
  assert.equal((await readQueue("lifeosagent", "sess-other")).items.length, 0);
  await runTool("lifeos_schedule_delete", { id });
});

// ── delete / run ─────────────────────────────────────────────────────────────

test("S-15 delete：在途队列项移除、定义删掉、runs 保留", async () => {
  const created = await runTool("lifeos_schedule_create", { itemId: "S11", trigger: everyTrigger() });
  const id = created.details.id;
  const schedule = await readSchedule("lifeosagent", id);
  await appendRun(schedule, { seq: 1, plannedAt: "2026-12-16T00:00:00.000Z", firedAt: "2026-12-16T00:00:00.000Z", state: "dispatched" });
  const origin = { kind: "schedule", agentId: "lifeosagent", scheduleId: id, itemId: "S11", task: DEFAULT_TASK, seq: 1 };
  await enqueue("lifeosagent", "sess-test", { text: "wake", from: origin });

  const deleted = await runTool("lifeos_schedule_delete", { id });
  assert.equal(deleted.details.cancelled, 1);
  assert.equal((await readQueue("lifeosagent", "sess-test")).items.length, 0, "在途项消失（验收 11 的队列侧）");
  await assert.rejects(stat(scheduleFileOf("lifeosagent", id)), undefined, "定义文件删掉");
  assert.ok((await stat(runsFileOf("lifeosagent", id))).isFile(), "runs 保留");
});

test("S-16 run：未注册 runner 如实报错；注册后把 {agentId, scheduleId} 交给 runner 并回 seq", async () => {
  const created = await runTool("lifeos_schedule_create", { itemId: "S12", trigger: everyTrigger() });
  const id = created.details.id;
  registerManualScheduleFire(undefined);
  await assert.rejects(runTool("lifeos_schedule_run", { id }), /schedule_runner_not_running/);

  let seen;
  registerManualScheduleFire(async (input) => { seen = input; return { ok: true, seq: 3 }; });
  const fired = await runTool("lifeos_schedule_run", { id });
  assert.equal(fired.details.seq, 3);
  assert.equal(fired.details.dueReason, "manual");
  assert.deepEqual(seen, { agentId: "lifeosagent", scheduleId: id });
  registerManualScheduleFire(undefined);
  await runTool("lifeos_schedule_delete", { id });
});

test("S-18 create 拒绝跨 project 的 task（P1 边界，文案给出口）；同 project 不受影响", async () => {
  // 造一个属于别的 project 的 Task（真实形态：agents/<agent>/projects/<pid>/features/<fid>/tasks/<NNNN-*>）。
  // 用 0002 避开模板自带的任务：模板里 lifeos project 已有 0001-default。
  const foreignTask = join(home, "agents", "lifeosagent", "projects", "lifeos", "features", "f-default", "tasks", "0002-probe");
  await mkdir(foreignTask, { recursive: true });
  await writeFile(join(foreignTask, "task.md"), "# probe\n");
  try {
    await assert.rejects(
      runTool("lifeos_schedule_create", {
        itemId: "S20",
        trigger: everyTrigger(),
        task: { projectId: "lifeos", featureId: "f-default", taskId: "0002" },
      }),
      /跨 project 的调度 P1 不支持：task 在 project lifeos，当前会话属于 workspace。请在目标 project 的会话里操作/,
    );
    // 同 project 的显式 task 照常成功（证明拒绝的是「跨 project」而不是「显式 task」）
    const sameProject = await runTool("lifeos_schedule_create", { itemId: "S21", trigger: everyTrigger(), task: DEFAULT_TASK });
    assert.equal(sameProject.details.task.projectId, "workspace");
    await runTool("lifeos_schedule_delete", { id: sameProject.details.id });
  } finally {
    await rm(foreignTask, { recursive: true, force: true });
  }
});

test("S-19 update 改 task 到别的 project 同样拒绝（同一不变量每一处入口都判），且不改任何字段", async () => {
  // 与 S-18 同一个外部 Task（lifeos project 的 0002-probe；避开模板自带的 0001-default）
  const foreignTask = join(home, "agents", "lifeosagent", "projects", "lifeos", "features", "f-default", "tasks", "0002-probe");
  await mkdir(foreignTask, { recursive: true });
  await writeFile(join(foreignTask, "task.md"), "# probe\n");
  const created = await runTool("lifeos_schedule_create", { itemId: "S22", trigger: everyTrigger() });
  const id = created.details.id;
  try {
    await assert.rejects(
      runTool("lifeos_schedule_update", { id, task: { projectId: "lifeos", featureId: "f-default", taskId: "0002" } }),
      /跨 project 的调度 P1 不支持：task 在 project lifeos，当前会话属于 workspace。请在目标 project 的会话里操作/,
    );
    const after = await readSchedule("lifeosagent", id);
    assert.deepEqual(after.task, DEFAULT_TASK, "拒绝时一个字段都不能改（校验在任何写之前）");

    // 同一 project 的 task 照常能改（拒的是「跨 project」，不是「update{task}」本身）
    const same = await runTool("lifeos_schedule_update", { id, task: DEFAULT_TASK });
    assert.deepEqual(same.details.changed, ["task"]);
  } finally {
    await runTool("lifeos_schedule_delete", { id });
    await rm(foreignTask, { recursive: true, force: true });
  }
});

// ── 会话侧跨 project（第三处入口）──────────────────────────────────────────

test("S-20 会话被钉到别的 project（pinned / new.projectId 给错）→ 同样拒绝，同一文案口径；同 project 的 new 照常", async () => {
  // 造一个属于 lifeos project 的会话文件（findSessionFile / sessionExists 按文件名与所在目录反推 project）
  const foreignSessions = join(home, "agents", "lifeosagent", "projects", "lifeos", "sessions");
  await mkdir(foreignSessions, { recursive: true });
  await writeFile(join(foreignSessions, "2026-12-16T00-00-00_sess-foreign.jsonl"), JSON.stringify({ type: "session", id: "sess-foreign" }) + "\n");
  const reason = /跨 project 的调度 P1 不支持：task 在 project workspace，当前会话属于 lifeos。请在目标 project 的会话里操作/;
  try {
    await assert.rejects(
      runTool("lifeos_schedule_create", { itemId: "S23", trigger: everyTrigger(), session: { kind: "pinned", sessionId: "sess-foreign" } }),
      reason,
    );
    await assert.rejects(
      runTool("lifeos_schedule_create", { itemId: "S24", trigger: everyTrigger(), session: { kind: "new", projectId: "lifeos" } }),
      reason,
    );

    const created = await runTool("lifeos_schedule_create", { itemId: "S25", trigger: everyTrigger() });
    const id = created.details.id;
    try {
      await assert.rejects(
        runTool("lifeos_schedule_update", { id, session: { kind: "pinned", sessionId: "sess-foreign" } }),
        reason,
      );
      const after = await readSchedule("lifeosagent", id);
      assert.deepEqual(after.session, { kind: "pinned", sessionId: "sess-test" }, "拒绝时 session 不变");
    } finally {
      await runTool("lifeos_schedule_delete", { id });
    }

    // 同一 project 的 new（不指定 projectId）照常能建
    const okNew = await runTool("lifeos_schedule_create", { itemId: "S26", trigger: everyTrigger(), session: { kind: "new" } });
    assert.deepEqual(okNew.details.session, { kind: "new" });
    await runTool("lifeos_schedule_delete", { id: okNew.details.id });
  } finally {
    await rm(foreignSessions, { recursive: true, force: true });
  }
});

// ── 先校验、后提交（P1-1）────────────────────────────────────────────────

test("S-21 update 校验失败（everyMs=0）→ 报错，且内存/盘上 Schedule 一字未变、在途项还在（P1-1）", async () => {
  const created = await runTool("lifeos_schedule_create", { itemId: "S27", trigger: everyTrigger() });
  const id = created.details.id;
  const beforeMemory = await readSchedule("lifeosagent", id);
  const beforeSnapshot = JSON.parse(JSON.stringify(beforeMemory));
  const beforeFile = await readFile(scheduleFileOf("lifeosagent", id), "utf8");
  const origin = { kind: "schedule", agentId: "lifeosagent", scheduleId: id, itemId: "S27", task: DEFAULT_TASK, seq: 1 };
  await enqueue("lifeosagent", "sess-test", { text: "wake", from: origin });
  try {
    // everyMs=0 能过 schema（Integer），由数据层的 coerceSchedule 拒（trigger 形状不合法）
    await assert.rejects(
      runTool("lifeos_schedule_update", { id, trigger: { kind: "every", everyMs: 0, anchorAt: new Date().toISOString() } }),
      /invalid_request: trigger 形状不合法/,
    );

    const afterMemory = await readSchedule("lifeosagent", id);
    assert.deepEqual(afterMemory, beforeSnapshot, "内存对象一字未变（校验失败的 update 不留任何副作用）");
    assert.equal(await readFile(scheduleFileOf("lifeosagent", id), "utf8"), beforeFile, "盘上文件一字未变");
    assert.equal((await readQueue("lifeosagent", "sess-test")).items.length, 1, "在途项没被提前撤掉（校验成功后才撤）");
  } finally {
    await runTool("lifeos_schedule_delete", { id });
  }
});

// ── other（跨 Agent）──────────────────────────────────────────────────────────

test("S-17 schedule_other：不能指向自己；未知 Agent 拒绝；能给目标建/查/删；create 必须带 task", async () => {
  const { createAgent } = await import("../src/agents.ts");
  const target = await createAgent({ name: "T5 Target" });
  assert.ok(!("code" in target));
  const targetId = target.id;
  await writeFile(join(taskDirOf(targetId), "schedules.md"), "## S1 目标自己写的标题\n");

  await assert.rejects(runTool("lifeos_schedule_other", { action: "list", agent: "lifeosagent" }), /agent 不能是自己/);
  await assert.rejects(runTool("lifeos_schedule_other", { action: "list", agent: "nobody-here" }), /unknown_agent/);
  await assert.rejects(
    runTool("lifeos_schedule_other", { action: "create", agent: targetId, itemId: "S1", trigger: everyTrigger() }),
    /必须显式传 task/,
  );

  const created = await runTool("lifeos_schedule_other", {
    action: "create", agent: targetId, itemId: "S1", trigger: everyTrigger(), task: DEFAULT_TASK,
  });
  assert.equal(created.details.id, "workspace--f-default--0001--S1");
  assert.equal(created.details.title, "目标自己写的标题");
  assert.deepEqual(created.details.session, { kind: "new", projectId: "workspace" }, "跨 Agent 缺省新建会话");
  assert.ok((await stat(scheduleFileOf(targetId, created.details.id))).isFile(), "落在目标 Agent 名下");

  const listed = await runTool("lifeos_schedule_other", { action: "list", agent: targetId });
  assert.match(listed.content[0].text, new RegExp(`\\[agent ${targetId}\\]`));
  assert.equal(listed.details.schedules.length, 1);

  const deleted = await runTool("lifeos_schedule_other", { action: "delete", agent: targetId, id: created.details.id });
  assert.equal(deleted.details.cancelled, 0);
  await assert.rejects(stat(scheduleFileOf(targetId, created.details.id)), undefined);
});
