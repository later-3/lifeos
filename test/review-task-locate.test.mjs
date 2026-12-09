// Task 0059：review 工具的 Task 定位按 feature 消歧（先红后绿）。
//
// 真实夹具（不注入假函数）：临时家目录里放两个 feature 下的同号 Task，
// 再走真实的 `locateTaskDir` 与 `createAgentTools` 的工具外壳 —— 注入假解析会测不到真实路径。
// 依据：协议 §3.7（Task ID 只在 feature 内唯一）、backend 2.6（业务在共享模块，工具是外壳）、
// 2.7（参数解析/定位抽成可穷举的纯判定）。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "review-locate-"));
process.env.LIFEOS_HOME = HOME;

const { createAgentTools } = await import("../src/agent-tools.ts");
const { locateTaskDir } = await import("../src/tasks.ts");
const { readComments, upsertComment } = await import("../src/review-comments.ts");

const CTX = { agentId: "coder", projectId: "lifeos" };
const FEATURES = join(HOME, "agents", "coder", "projects", "lifeos", "features");

function makeTask(featureId, dirName) {
  const dir = join(FEATURES, featureId, "tasks", dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "task.md"), `# ${dirName}\n\nID: ${dirName.slice(0, 4)}\n类型：development\n类别：B\n状态：进行中\n`);
  return dir;
}

// 真实数据的形状：同一个编号在两个 feature 下各有一条（f-default/0057 与 f-5x5c34tk4m3g/0057）。
const SAME_A = makeTask("f-default", "0057-默认那条");
const SAME_B = makeTask("f-5x5c34tk4m3g", "0057-群聊那条");
// 同名标题跨 feature：目录名逐字相同，只能靠 featureId 区分。
const SAME_TITLE_A = makeTask("f-alpha", "0062-同名标题");
const SAME_TITLE_B = makeTask("f-beta", "0062-同名标题");
// 唯一编号：旧调用（只给 taskId）必须照旧工作。
const UNIQUE = makeTask("f-default", "0061-唯一那条");

const tools = createAgentTools(CTX);
const byName = (name) => {
  const list = Array.isArray(tools) ? tools : Object.values(tools);
  return list.find((tool) => tool.name === name);
};

// ── 定位本身（纯判定，穷举）────────────────────────────────────────────

test("L1 locateTaskDir：同号两 feature 各按 featureId 命中；不带 → 两条候选（不猜）", async () => {
  const a = await locateTaskDir(CTX, "0057", "f-default");
  assert.equal(a.kind, "found");
  assert.equal(a.entry.dir, SAME_A);
  const b = await locateTaskDir(CTX, "0057", "f-5x5c34tk4m3g");
  assert.equal(b.kind, "found");
  assert.equal(b.entry.dir, SAME_B);

  const ambiguous = await locateTaskDir(CTX, "0057");
  assert.equal(ambiguous.kind, "ambiguous", "同号且没有 featureId 时不能猜一条");
  assert.deepEqual(ambiguous.candidates.map((entry) => entry.featureId).sort(), ["f-5x5c34tk4m3g", "f-default"]);
});

test("L2 完整目录名是精确身份：只命中同名那条，不按编号把同号另一条也算进来", async () => {
  const located = await locateTaskDir(CTX, "0057-默认那条");
  assert.equal(located.kind, "found");
  assert.equal(located.entry.dir, SAME_A);

  const wrongFeature = await locateTaskDir(CTX, "0057-默认那条", "f-5x5c34tk4m3g");
  assert.equal(wrongFeature.kind, "none", "feature 里没有这个目录名时不能回落到同号的另一条");
});

test("L3 同名标题跨 feature：带 featureId 各取各；不带 → 候选（不因标题相同就猜一条）", async () => {
  const a = await locateTaskDir(CTX, "0062-同名标题", "f-alpha");
  assert.equal(a.kind, "found");
  assert.equal(a.entry.dir, SAME_TITLE_A);
  const b = await locateTaskDir(CTX, "0062-同名标题", "f-beta");
  assert.equal(b.kind, "found");
  assert.equal(b.entry.dir, SAME_TITLE_B);

  const ambiguous = await locateTaskDir(CTX, "0062-同名标题");
  assert.equal(ambiguous.kind, "ambiguous");
  assert.equal(ambiguous.candidates.length, 2, "同名标题的两条必须都报出来");
});

test("L4 唯一匹配保持旧行为：只给编号也能定位", async () => {
  const located = await locateTaskDir(CTX, "0061");
  assert.equal(located.kind, "found");
  assert.equal(located.entry.dir, UNIQUE);
});

test("L5 六个 review 工具都声明了可选 featureId（同一解析器覆盖全部入口）", () => {
  const names = [
    "lifeos_review_state", "lifeos_review_open", "lifeos_review_comments",
    "lifeos_review_comment_add", "lifeos_review_comment_reply", "lifeos_review_comment_resolve",
  ];
  for (const name of names) {
    const tool = byName(name);
    assert.ok(tool, `缺 ${name}`);
    const props = tool.parameters?.properties ?? {};
    assert.ok("taskId" in props, `${name} 没有 taskId 参数`);
    assert.ok("featureId" in props, `${name} 没有 featureId 参数`);
  }
});

// ── 工具外壳：同号按 featureId 各命中各的 ──────────────────────────────

test("T1 lifeos_review_state：同号按 featureId 各命中各的", async () => {
  const state = byName("lifeos_review_state");
  const a = await state.execute("s1", { taskId: "0057", featureId: "f-default" });
  assert.equal(a.details.overview.taskDir, SAME_A);
  const b = await state.execute("s2", { taskId: "0057", featureId: "f-5x5c34tk4m3g" });
  assert.equal(b.details.overview.taskDir, SAME_B);
});

test("T2 不给 featureId 且同号 → 可行动的候选列表（不是 No task、不猜）", async () => {
  const state = byName("lifeos_review_state");
  await assert.rejects(
    () => state.execute("s3", { taskId: "0057" }),
    (error) => {
      const text = String(error.message);
      assert.match(text, /matches 2 tasks/);
      assert.match(text, /agent coder · project lifeos/);
      assert.match(text, /feature f-default/);
      assert.match(text, /feature f-5x5c34tk4m3g/);
      assert.match(text, /task 0057/);
      assert.match(text, /title 默认那条/);
      assert.match(text, /title 群聊那条/);
      assert.match(text, /Pass featureId/);
      assert.doesNotMatch(text, /^No task/, "同号多条不是“找不到”，不能让调用方以为编号错了");
      return true;
    },
  );
});

test("T3 lifeos_review_comments：同号各 feature 的评论互不串", async () => {
  const anchor = { source: "lifeos", path: "a.md", side: "new", start: 1, end: 1 };
  await upsertComment(SAME_A, { taskId: "0057", author: { kind: "user", id: "xu-later" }, anchor, body: "默认侧的评论", marks: [], state: "open" });
  await upsertComment(SAME_B, { taskId: "0057", author: { kind: "user", id: "xu-later" }, anchor, body: "群聊侧的评论", marks: [], state: "open" });

  const read = byName("lifeos_review_comments");
  const a = await read.execute("c1", { taskId: "0057", featureId: "f-default" });
  assert.equal(a.details.comments.length, 1);
  assert.equal(a.details.comments[0].body, "默认侧的评论");
  const b = await read.execute("c2", { taskId: "0057", featureId: "f-5x5c34tk4m3g" });
  assert.equal(b.details.comments.length, 1);
  assert.equal(b.details.comments[0].body, "群聊侧的评论");
});

test("T4 reply/resolve 按 featureId 作用在正确的那条 Task 上", async () => {
  const [rootA] = await readComments(SAME_A);
  assert.ok(rootA?.id);
  const reply = byName("lifeos_review_comment_reply");
  const replied = await reply.execute("c3", { taskId: "0057", featureId: "f-default", id: rootA.id, body: "默认侧已改，见 a.md:1" });
  assert.equal(replied.details.comment.awaiting, "user");
  assert.equal((await readComments(SAME_A))[0].replies.length, 1);
  assert.equal((await readComments(SAME_B))[0].replies.length, 0, "回复串到了另一条同号 Task");

  const own = await upsertComment(SAME_B, {
    taskId: "0057", author: { kind: "agent", id: "coder" },
    anchor: { source: "lifeos", path: "b.md", side: "new", start: 2, end: 2 }, body: "我自己提的", marks: [], state: "open",
  });
  const resolve = byName("lifeos_review_comment_resolve");
  const closed = await resolve.execute("c4", { taskId: "0057", featureId: "f-5x5c34tk4m3g", id: own.id });
  assert.equal(closed.details.comment.state, "resolved");
  const stillOpen = (await readComments(SAME_A))[0];
  assert.equal(stillOpen.state, "open", "关闭串到了另一条同号 Task");
});

test("T5 comment_add / open 也走同一解析器；唯一编号不传 featureId 仍是旧行为", async () => {
  const open = byName("lifeos_review_open");
  const opened = await open.execute("o1", { taskId: "0057", featureId: "f-5x5c34tk4m3g" });
  assert.equal(opened.details.taskDir, SAME_B);
  assert.equal(opened.details.taskId, "0057");

  const add = byName("lifeos_review_comment_add");
  const added = await add.execute("c5", {
    taskId: "0057", featureId: "f-default", source: "lifeos", path: "b.md", side: "new", start: 3, end: 3, body: "写在默认侧",
  });
  assert.equal(added.details.comment.taskId, "0057");
  assert.equal((await readComments(SAME_A)).some((comment) => comment.body === "写在默认侧"), true);
  assert.equal((await readComments(SAME_B)).some((comment) => comment.body === "写在默认侧"), false);

  const state = byName("lifeos_review_state");
  const unique = await state.execute("s4", { taskId: "0061" });
  assert.equal(unique.details.overview.taskDir, UNIQUE);
});

test("T6 featureId 指错 → 明确找不到，不退化为命中同号另一条", async () => {
  const state = byName("lifeos_review_state");
  await assert.rejects(() => state.execute("s5", { taskId: "0057", featureId: "f-nope" }), /No task 0057 in feature f-nope/);
  await assert.rejects(
    () => state.execute("s6", { taskId: "0057-默认那条", featureId: "f-5x5c34tk4m3g" }),
    /No task 0057-默认那条 in feature f-5x5c34tk4m3g/,
  );
});

test.after(() => { rmSync(HOME, { recursive: true, force: true }); });
