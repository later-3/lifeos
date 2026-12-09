// 端到端回归：同号 Task 时 lifeos_task_enter 能进入（Task 0074）。
//
// 为什么要有这一条：Task 0066 只测了纯函数（taskEntryOf / resolveTaskDir），
// 而 bug 出在 **工具 → onEnterTask → setSessionTask** 这条链上——featureId 在中间被丢掉。
// 纯函数全绿，工具全坏。这条测试直接走工具，正是 0066 缺的那一层。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentTools } from "../src/agent-tools.ts";

const run = async (tool, params) => await tool.execute("test-call", params);

/** 两个 feature 各放一条 0034（真实数据就是这样：coder 的 f-default 与 f-5x5 都有 0034）。 */
async function homeWithDuplicates() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-enter-"));
  process.env.LIFEOS_HOME = home;
  const base = join(home, "agents", "coder", "projects", "lifeos", "features");
  for (const [fid, dirName] of [["f-alpha", "0034-甲的三十四"], ["f-beta", "0034-乙的三十四"]]) {
    const dir = join(base, fid, "tasks", dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "task.md"),
      `# ${dirName}\n\nID: 0034\n类型：development\n类别：A\n状态：进行中\nFeature: ${fid}\n`, "utf8");
    await writeFile(join(base, fid, "feature.json"),
      JSON.stringify({ schemaVersion: 1, id: fid, title: fid, projectId: "lifeos", members: [], tasks: [] }), "utf8");
  }
  return home;
}

const enterTool = (entered) => {
  const tool = createAgentTools({
    agentId: "coder", projectId: "lifeos",
    onEnterTask: (taskId, featureId) => { entered.push({ taskId, featureId: featureId ?? null }); },
  }).find((candidate) => candidate.name === "lifeos_task_enter");
  assert.ok(tool !== undefined, "lifeos_task_enter 必须注册");
  return tool;
};

test("E1 【核心】同号时带 featureId 能进入，且 featureId 真的传到 onEnterTask", async () => {
  const home = await homeWithDuplicates();
  try {
    const entered = [];
    await run(enterTool(entered), { taskId: "0034", featureId: "f-beta" });
    assert.deepEqual(entered, [{ taskId: "0034", featureId: "f-beta" }],
      "改前：onEnterTask 只收到 taskId，宿主再按 id 找 → task_ambiguous（连完整目录名都进不去）");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("E2 【核心·architect 报的那个现象】完整目录名（唯一）能进入——改前同样失败", async () => {
  const home = await homeWithDuplicates();
  try {
    const entered = [];
    await run(enterTool(entered), { taskId: "0034-甲的三十四" });
    assert.deepEqual(entered, [{ taskId: "0034", featureId: "f-alpha" }],
      "改前：找到 found 后只传 found.id，宿主按 id 再找 → 命中两条 → task_ambiguous（连完整目录名都进不去）");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("E2b 裸编号 + 不给 featureId → 报 ambiguous 并列出候选（不许静默取第一条）", async () => {
  const home = await homeWithDuplicates();
  try {
    const entered = [];
    await assert.rejects(
      run(enterTool(entered), { taskId: "0034" }),
      /task_ambiguous/,
      "同号且没给 featureId 时必须报 ambiguous（改前 find 取第一条 → 静默进错 feature）",
    );
    assert.deepEqual(entered, [], "报错时不许动指针");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("E3 唯一编号（不带 featureId）照常进入，featureId 仍然带下去", async () => {
  const home = await homeWithDuplicates();
  try {
    const entered = [];
    await run(enterTool(entered), { taskId: "0034", featureId: "f-alpha" });
    assert.equal(entered.length, 1);
    assert.equal(entered[0].featureId, "f-alpha", "唯一命中时也要把 featureId 传下去（宿主侧靠它消歧）");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("E4 不存在时文案要给出候选 featureId（改前只说 No task，用户不知道带什么）", async () => {
  const home = await homeWithDuplicates();
  try {
    const entered = [];
    await assert.rejects(
      run(enterTool(entered), { taskId: "0034", featureId: "f-nope" }),
      (error) => {
        const message = String(error?.message ?? "");
        assert.match(message, /f-alpha/, "要列出候选 featureId，才可行动");
        assert.match(message, /f-beta/);
        return true;
      },
    );
  } finally { await rm(home, { recursive: true, force: true }); }
});
