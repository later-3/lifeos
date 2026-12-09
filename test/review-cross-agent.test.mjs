// Task 0060（缺陷 H2）：检视工具接受可选 `agentId`，按**作者**定位别人的 Task。
//
// 真实夹具（不注入假函数）：临时家目录里放两个 Agent 各自的 Task，
// 再用**另一个 Agent 的 ctx** 调真实的工具外壳 —— 注入假解析会测不到真实路径。
// 依据：缺陷 H2（六个工具共用 `resolveReviewTask`，只按 `ctx.agentId` 定位）；
// 设计 02-design.md（agentId 缺省 = 调用者，与 `lifeos_merge` 同形同语义）；
// testing.md 2.5（断言行为结果）/ 2.26（注入类夹具第一条断言"被测对象存在"）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "review-cross-agent-"));
process.env.LIFEOS_HOME = HOME;

const { createAgentTools } = await import("../src/agent-tools.ts");
const { readComments, upsertComment } = await import("../src/review-comments.ts");

const ROOT = (agentId) => join(HOME, "agents", agentId, "projects", "lifeos", "features");
function makeTask(agentId, featureId, dirName) {
  const dir = join(ROOT(agentId), featureId, "tasks", dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "task.md"), `# ${dirName}\n\nID: ${dirName.slice(0, 4)}\n类型：development\n类别：B\n状态：进行中\n`);
  return dir;
}

// 被检视方（coder）：f-default/0057 + 另一个 feature 里的同号 0057（消歧用）。
const CODER_DEFAULT = makeTask("coder", "f-default", "0057-检视目标");
const CODER_OTHER = makeTask("coder", "f-x", "0057-同号另一条");
// 调用方（reviewer）：自己只有一条 0001，名下**没有** 0057。
const REVIEWER_OWN = makeTask("reviewer", "f-default", "0001-我自己的");

// 隔离断言：夹具确实造出了"跨 Agent"的形态（否则下面的红/绿都证明不了接通）。
test("RA-0 夹具：0057 只在 coder 名下，reviewer 名下只有 0001", async () => {
  const { taskDirsOf } = await import("../src/tasks.ts");
  const coder = await taskDirsOf({ agentId: "coder", projectId: "lifeos" });
  const reviewer = await taskDirsOf({ agentId: "reviewer", projectId: "lifeos" });
  assert.deepEqual(coder.map((entry) => entry.dir).sort(), [CODER_DEFAULT, CODER_OTHER].sort());
  assert.deepEqual(reviewer.map((entry) => entry.dir), [REVIEWER_OWN]);
});

const toolsOf = (agentId) => {
  const tools = createAgentTools({ agentId, projectId: "lifeos" });
  const list = Array.isArray(tools) ? tools : Object.values(tools);
  return (name) => {
    const tool = list.find((entry) => entry.name === name);
    assert.ok(tool, `缺工具 ${name}`);
    return tool;
  };
};
const reviewer = toolsOf("reviewer");
const coder = toolsOf("coder");

// ── RA-1：跨 Agent 的总览（改前：No task … in reviewer/lifeos）──────────────

test("RA-1 传 agentId:\"coder\" → 拿到 coder 那条 Task 的概览，details 回显四元组", async () => {
  const result = await reviewer("lifeos_review_state").execute("ra-1", {
    taskId: "0057", featureId: "f-default", agentId: "coder",
  });
  assert.equal(result.details.overview.taskDir, CODER_DEFAULT);
  assert.equal(result.details.overview.taskId, "0057");
  assert.deepEqual(result.details.task, { agentId: "coder", projectId: "lifeos", featureId: "f-default", taskId: "0057" });
});

test("RA-1b 同一个调用换个 featureId → 命中同号的另一条（feature 消歧在跨 Agent 下仍生效）", async () => {
  const result = await reviewer("lifeos_review_state").execute("ra-1b", {
    taskId: "0057", featureId: "f-x", agentId: "coder",
  });
  assert.equal(result.details.overview.taskDir, CODER_OTHER);
});

// ── RA-2：不传 agentId = 调用者自己（行为与改前逐字一致）─────────────────

test("RA-2 不传 agentId：自己的 Task 照旧能定位，且 details 回显调用者", async () => {
  const result = await reviewer("lifeos_review_state").execute("ra-2", { taskId: "0001" });
  assert.equal(result.details.overview.taskDir, REVIEWER_OWN);
  assert.deepEqual(result.details.task, { agentId: "reviewer", projectId: "lifeos", featureId: "f-default", taskId: "0001" });
});

test("RA-2b 不传 agentId：别人的同号 Task 不会被我看到；报错说**调用者**这边没有", async () => {
  await assert.rejects(
    () => reviewer("lifeos_review_state").execute("ra-2b", { taskId: "0057", featureId: "f-default" }),
    (error) => {
      const text = String(error.message);
      assert.match(text, /No task 0057 in feature f-default in reviewer\/lifeos/);
      return true;
    },
  );
});

// ── RA-3：跨 Agent 的评论落在那条 Task 上（作者会话能读到）───────────────

test("RA-3 reviewer 在 coder 的 Task 上开线程 + 回复；coder 在自己的会话里读到同一份", async () => {
  const added = await reviewer("lifeos_review_comment_add").execute("ra-3a", {
    taskId: "0057", featureId: "f-default", agentId: "coder",
    source: "worktree", path: "src/a.ts", side: "new", start: 3, end: 5, body: "这 3 行建议合并成一个函数", marks: ["critic"],
  });
  const id = added.details.comment.id;
  assert.ok(id, JSON.stringify(added.details));
  assert.equal(added.details.task.agentId, "coder");

  // 落在被检视的 Task 目录里（不是调用者的目录），作者是 reviewer。
  const onDisk = await readComments(CODER_DEFAULT);
  assert.equal(onDisk.length, 1);
  assert.equal(onDisk[0].body, "这 3 行建议合并成一个函数");
  assert.deepEqual(onDisk[0].author, { kind: "agent", id: "reviewer" });
  assert.deepEqual(await readComments(REVIEWER_OWN), [], "评论落到了调用者自己的 Task 上");

  const replied = await reviewer("lifeos_review_comment_reply").execute("ra-3b", {
    taskId: "0057", featureId: "f-default", agentId: "coder", id, body: "已合并，见 src/a.ts:3",
  });
  assert.equal(replied.details.comment.awaiting, "user");

  // coder 在自己这一侧读到 reviewer 的全部往来（不传 agentId）。
  const read = await coder("lifeos_review_comments").execute("ra-3c", { taskId: "0057", featureId: "f-default" });
  assert.equal(read.details.comments.length, 1);
  assert.equal(read.details.comments[0].id, id);
  assert.equal(read.details.comments[0].replies[0].author.id, "reviewer");
  assert.equal(read.details.comments[0].replies[0].body, "已合并，见 src/a.ts:3");
});

test("RA-3b 权限判据不因跨 Agent 放宽：reviewer 关不掉用户在 coder Task 上提的线程", async () => {
  const userComment = await upsertComment(CODER_DEFAULT, {
    taskId: "0057", author: { kind: "user", id: "xu-later" },
    anchor: { source: "lifeos", path: "01.md", side: "new", start: 1, end: 1 },
    body: "用户的意见", marks: [], state: "open",
  });
  await assert.rejects(
    () => reviewer("lifeos_review_comment_resolve").execute("ra-3d", {
      taskId: "0057", featureId: "f-default", agentId: "coder", id: userComment.id,
    }),
    /不能关闭|提出者/,
  );
  const still = (await readComments(CODER_DEFAULT)).find((comment) => comment.id === userComment.id);
  assert.equal(still.state, "open", "被拒之后状态却变了——权限校验没生效");
});

test("RA-3c 跨 Agent 的 comment_resolve：能关自己提的（作用在正确的 Task 上）", async () => {
  const own = await upsertComment(CODER_DEFAULT, {
    taskId: "0057", author: { kind: "agent", id: "reviewer" },
    anchor: { source: "worktree", path: "src/b.ts", side: "new", start: 1, end: 1 },
    body: "我自己提的", marks: [], state: "open",
  });
  const closed = await reviewer("lifeos_review_comment_resolve").execute("ra-3e", {
    taskId: "0057", featureId: "f-default", agentId: "coder", id: own.id,
  });
  assert.equal(closed.details.comment.state, "resolved");
  assert.equal((await readComments(CODER_OTHER)).length, 0, "关闭作用到了同号的另一条 Task");
});

// ── RA-4：同号多 feature 的消歧不变（跨 Agent 下也不猜）───────────────────

test("RA-4 传 agentId 但不传 featureId，同号两条 → 报候选，候选里是**目标** agent", async () => {
  await assert.rejects(
    () => reviewer("lifeos_review_state").execute("ra-4", { taskId: "0057", agentId: "coder" }),
    (error) => {
      const text = String(error.message);
      assert.match(text, /matches 2 tasks/);
      assert.match(text, /agent coder · project lifeos · feature f-default/);
      assert.match(text, /agent coder · project lifeos · feature f-x/);
      assert.doesNotMatch(text, /agent reviewer/);
      assert.match(text, /Pass featureId/);
      return true;
    },
  );
});

// ── RA-5：目标 Agent 下没有这条 Task → 文案指向**目标** Agent ─────────────

test("RA-5 目标 Agent 没有该 Task：报错点名 coder（不是调用者 reviewer）", async () => {
  await assert.rejects(
    () => reviewer("lifeos_review_state").execute("ra-5", { taskId: "0099", agentId: "coder" }),
    (error) => {
      const text = String(error.message);
      assert.match(text, /No task 0099 in coder\/lifeos/);
      assert.doesNotMatch(text, /reviewer\/lifeos/);
      assert.match(text, /lifeos_task_list/);
      return true;
    },
  );
});

// ── 六个工具都声明可选 agentId（同一份参数形状只写一次，api 2.7）─────────

test("RA-6 六个 review 工具都声明了可选 agentId", () => {
  const names = [
    "lifeos_review_state", "lifeos_review_open", "lifeos_review_comments",
    "lifeos_review_comment_add", "lifeos_review_comment_reply", "lifeos_review_comment_resolve",
  ];
  for (const name of names) {
    const props = reviewer(name).parameters?.properties ?? {};
    assert.ok("agentId" in props, `${name} 没有 agentId 参数`);
    const required = reviewer(name).parameters?.required ?? [];
    assert.equal(required.includes("agentId"), false, `${name} 把 agentId 标成了必填（缺省必须 = 调用者）`);
  }
});

// ── open：跨 Agent 打开的是被检视那条 Task 的 diff ────────────────────────

test("RA-7 跨 Agent 的 review_open：广播带的是目标 Task 的 taskDir，且按调用者的上下文开面板", async () => {
  const { subscribeBus } = await import("../src/events.ts");
  const seen = [];
  const sub = subscribeBus({
    id: "ra-7", focus: () => undefined,
    offer: (event) => { if (event.type === "review_open") seen.push(event); },
    overflowed: () => {},
  });
  sub.ready();
  const result = await reviewer("lifeos_review_open").execute("ra-7", {
    taskId: "0057", featureId: "f-default", agentId: "coder",
  });
  sub.close();
  assert.equal(seen.length, 1, `应广播 1 条 review_open，实际 ${seen.length}`);
  assert.equal(seen[0].taskDir, CODER_DEFAULT, "面板会打开错的那条 Task");
  // 决策（见 log）：事件里的 agentId/projectId 仍是**调用者**——前端据此判断"用户正在看的地方"，
  // 面板本身只认 taskDir；改成目标 Agent 会让用户在 reviewer 会话里被提示"在另一个项目里"。
  assert.equal(seen[0].agentId, "reviewer");
  assert.equal(result.details.task.agentId, "coder");
});

test.after(() => { rmSync(HOME, { recursive: true, force: true }); });
