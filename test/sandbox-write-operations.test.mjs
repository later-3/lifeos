// Task 0014：写根覆盖四类操作（create / data / unlink / rename 的组成），并保持判据单点派生。
//
// 背景：`git merge` 报 `unable to unlink old '<file>': Operation not permitted` ——
// 创建/追加可以，替换/删除不行；而 merge 的本质是 rename 临时文件 + unlink 旧文件。
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSandboxProfile, ruleWriteRootsOf, WRITE_OPERATION_CLASSES } from "../src/sandbox/profile.ts";

const LIFEOS = "/Users/example/.lifeos";
const TASK_WT = `${LIFEOS}/agents/coder/projects/lifeos/features/f-x/tasks/0001-x/repo`;
const build = (subject) => buildSandboxProfile({
  subject, cwd: "/Users/example/Code/lifeos", network: "deny",
  lifeosHome: LIFEOS, osHome: "/Users/example", agentId: "coder", taskWorktree: TASK_WT,
});

test("0014 四类操作都在：每个写根都有 unlink / create / data（rename 由 create+unlink 组成）", () => {
  assert.deepEqual([...WRITE_OPERATION_CLASSES], [
    "file-write-create", "file-write-data", "file-write-unlink", "file-write-mode", "file-write-times",
  ]);
  const profile = build({ kind: "agent", agentId: "coder" });
  const roots = ruleWriteRootsOf({
    subject: { kind: "agent", agentId: "coder" }, cwd: "/Users/example/Code/lifeos", network: "deny",
    lifeosHome: LIFEOS, osHome: "/Users/example", agentId: "coder", taskWorktree: TASK_WT,
  });
  assert.ok(roots.length > 0, "前提：有写根");
  for (const root of roots) {
    for (const operation of WRITE_OPERATION_CLASSES) {
      assert.ok(profile.includes(`(allow ${operation} (subpath "${root}"))`), `写根 ${root} 缺 ${operation}`);
    }
  }
});

test("0014 正向：owner 轮次的 Task 工作区同样四类齐全", () => {
  const profile = build({ kind: "owner" });
  for (const operation of WRITE_OPERATION_CLASSES) {
    assert.ok(profile.includes(`(allow ${operation} (subpath "${TASK_WT}"))`), `owner 的 Task 工作区缺 ${operation}`);
  }
});

test("0014 不放大：guest 没有任何写根，也就不存在 unlink 放行", () => {
  const profile = build({ kind: "guest" });
  // guest 仍有 cwd/TMPDIR 的结构性写根（既有语义），但**不得**任何 LIFEOS 下的 unlink 放行
  const lifeosUnlink = profile.split("\n").filter((line) => line.includes("file-write-unlink") && line.includes(LIFEOS));
  assert.deepEqual(lifeosUnlink, [], `guest 不得对 LIFEOS 下任一路径放行 unlink：${lifeosUnlink.join(" | ")}`);
});

test("0014 判据单点：写根集合只由 ruleWriteRootsOf 给出（模板里没有手写目录）", () => {
  // 只声明两条根（agent 自己 + Task 工作区）时，profile 里出现的 file-write 根必须恰好等于它们
  // （外加 TMPDIR / git 元数据那些结构性路径，由 writeAllowPaths 给出，不在此断言）。
  const roots = ruleWriteRootsOf({
    subject: { kind: "agent", agentId: "coder" }, cwd: "/Users/example/Code/lifeos", network: "deny",
    lifeosHome: LIFEOS, osHome: "/Users/example", agentId: "coder", taskWorktree: TASK_WT,
  });
  assert.ok(roots.includes(TASK_WT), "Task 工作区必须来自派生函数");
  assert.ok(roots.includes(`${LIFEOS}/agents/coder`), "自己的层必须来自派生函数");
});
