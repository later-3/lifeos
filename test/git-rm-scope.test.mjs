// `lifeos_git_rm` 的作用域判定（feature f-b75pwn5nnrer · P2′ · S1）：纯函数，不碰盘。
//
// 这一层守的是 G5/G6/G7（越界 / 通配 / 空输入）与 G11（中文路径）的**判定形态**：
// 集成用例（`git-rm.test.mjs`）证明“拒了之后什么都没动”，这里证明“哪些形状必须被拒、文案够不够用”。
// 为什么先写这一层：作用域是这把工具唯一的边界，边界判定错了，后面删得再对也没意义。
import { test } from "node:test";
import assert from "node:assert/strict";
import { assertInScope, assertScopes, bytesText, commitMessageOf, resolveTaskRoot } from "../src/task-git-rm.ts";

const SCOPE = {
  taskId: "0011",
  root: "agents/lifeosagent/projects/lifeos/features/f-default/tasks/0011-冒烟：合并拒脏工作区",
};

/** 断言被拒，并返回全部 issues（方便再断内容）。 */
function rejected(paths) {
  const verdict = assertInScope(paths, SCOPE);
  assert.equal(verdict.ok, false, `这条输入必须被拒：${JSON.stringify(paths)}`);
  return verdict.ok === false ? verdict.issues : [];
}

test("GR-S1 resolveTaskRoot：作用域与分支名来自同一组坐标（分支名与建工作区同一实现）", () => {
  const root = resolveTaskRoot({
    agentId: "lifeosagent", projectId: "lifeos", featureId: "f-ofskfnc9g73a",
    taskId: "0001", taskDirName: "0001-检视并合并-0001：迁移入口可执行-+---scope-两段式",
  });
  assert.equal(
    root.rel,
    "agents/lifeosagent/projects/lifeos/features/f-ofskfnc9g73a/tasks/0001-检视并合并-0001：迁移入口可执行-+---scope-两段式",
    "作用域就是 Task 目录本身（不是它的父目录，也不是 agents/ 根）",
  );
  assert.equal(root.branch, "task/lifeosagent/lifeos/f-ofskfnc9g73a/0001");
});

test("GR-S2 规范化：`./` 前缀、尾部 `/`、重复项都收掉；祖先已列时子路径不重复执行", () => {
  const verdict = assertInScope(
    ["./x.tmp", "x.tmp/", "projects/lifeos/features/f-old/todo/todo.md", "projects/", "projects/lifeos/"],
    SCOPE,
  );
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.paths, ["x.tmp", "projects"], "去重 + 只留祖先（先删父，子路径已不存在）");
});

test("GR-S3 越界：绝对路径 / `..` / Task 根自己 都拒，且文案带作用域", () => {
  const absolute = rejected(["/Users/xulater/.lifeos/state/guest.db"]);
  assert.match(absolute[0], /绝对路径/);
  assert.match(absolute[0], /agents\/lifeosagent\/projects\/lifeos\/features\/f-default\/tasks\/0011-/, "文案要写出作用域，调用方才知道正确形状");

  const escape = rejected(["../0002-别的任务/task.md"]);
  assert.match(escape[0], /不在 Task 0011 目录内/);
  assert.match(escape[0], /\.\./, "要说清是 `..` 越界，不是“路径不对”");

  const self = rejected([".", "./", "a/../b"]);
  assert.equal(self.length, 3, "三条各报一条（一次报全，不是遇到第一条就返回）");
  assert.match(self[0], /就是 Task 0011 的根目录/);
  assert.match(self[2], /不在 Task 0011 目录内/);
});

test("GR-S4 通配与 git pathspec 魔法一律拒（它们等于“删一片”，与本工具语义相反）", () => {
  for (const path of ["**/*.md", "*.tmp", "a?b", "[0-9].md", "a/b[", ":(glob)**"]) {
    const issues = rejected([path]);
    assert.equal(issues.length, 1, `${path} 应报一条`);
    assert.match(issues[0], /通配符|pathspec 魔法/, `${path} 的拒绝原因要可读：${issues[0]}`);
  }
});

test("GR-S5 空输入 / 非字符串 / 空串 / NUL / 空段 都拒", () => {
  assert.match(rejected([])[0], /paths 必填/);
  assert.match(rejected("x.tmp")[0], /paths 必填/, "不是数组也按“没给”处理，不隐式转型");
  assert.match(rejected([42])[0], /不是字符串/);
  assert.match(rejected(["   "])[0], /空字符串/);
  assert.match(rejected(["a\0b"])[0], /NUL/);
  assert.match(rejected(["a//b"])[0], /不是规范路径/);
});

test("GR-S6 禁删目录：state/、sessions/、.git/ 出现在任何一段都拒", () => {
  for (const path of ["state/x.db", "sessions/a.jsonl", ".git/config", "deep/dir/sessions/x.jsonl"]) {
    const issues = rejected([path]);
    assert.equal(issues.length, 1, `${path} 应报一条`);
    assert.match(issues[0], /禁删范围/, `${path} 要说明是禁删目录：${issues[0]}`);
  }
});

test("GR-S7 中文路径可用：不因编码被拒，且原样返回（本次 3 个误收文件就在中文路径下）", () => {
  const verdict = assertInScope([".probe.md", "projects/lifeos/features/f-ofskfnc9g73a/todo/todo.md", "探针 文件.md"], SCOPE);
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.paths, [".probe.md", "projects/lifeos/features/f-ofskfnc9g73a/todo/todo.md", "探针 文件.md"]);
});

test("GR-S8 一次报全：多条坏路径各给一条原因（不做部分执行）", () => {
  const issues = rejected(["ok.md", "/etc/passwd", "**/*.md", "state/guest.db", "../x"]);
  assert.equal(issues.length, 4, "5 条里 4 条坏 → 4 条原因；好的那条不在这里报错");
});

test("GR-S9 提交信息：署名调用者 + reason 首行 + 逐条路径 + Task trailer", () => {
  const message = commitMessageOf({
    callerId: "lifeosagent",
    reason: "  合并误收了探针：删掉\n（附注：43e0a946 那次）  ",
    paths: [".probe.md", "projects/lifeos/features/f-old/todo/todo.md"],
    coords: { agentId: "lifeosagent", projectId: "lifeos", featureId: "f-ofskfnc9g73a", taskId: "0001" },
  });
  const lines = message.split("\n");
  assert.equal(lines[0], "git_rm(lifeosagent): 合并误收了探针：删掉", "首行 = 调用者 + reason 第一句（空行被跳过）");
  assert.ok(lines.includes("- .probe.md") && lines.includes("- projects/lifeos/features/f-old/todo/todo.md"), "逐条列出删除项");
  assert.ok(
    lines.includes("Task: lifeosagent/lifeos/f-ofskfnc9g73a/0001"),
    "trailer 回答“为哪个 Task”（协议 §3.7 的署名约定）",
  );
});

test("GR-S10 体积文案是给人看的（B / KiB / MiB 三档）", () => {
  assert.equal(bytesText(0), "0 B");
  assert.equal(bytesText(1023), "1023 B");
  assert.equal(bytesText(2048), "2.0 KiB");
  assert.equal(bytesText(5 * 1024 * 1024), "5.0 MiB");
});

test("GR-S11 第二段（工作区根）：根自己 / 绝对 / `..` / 通配 都拒，文案说的是“工作区”而不是“Task 目录”", () => {
  const wt = { taskId: "0011", root: "该 Task 的 home 工作区根", where: "worktree" };
  const issues = (paths) => {
    const verdict = assertInScope(paths, wt);
    assert.equal(verdict.ok, false, `这条必须被拒：${JSON.stringify(paths)}`);
    return verdict.ok === false ? verdict.issues : [];
  };
  assert.match(issues(["."])[0], /工作区的根目录（不能整个删/, "工作区根不能在第二段里被整个删");
  assert.match(issues(["/etc/passwd"])[0], /不在该 Task 的工作区内/);
  assert.match(issues(["../x.tmp"])[0], /不在该 Task 的工作区内（含 "\.\."/);
  assert.match(issues(["**/*.tmp"])[0], /通配符/);
  assert.match(issues([])[0], /worktreePaths 必填/, "第二段的空数组提示要点名 worktreePaths");
});

test("GR-S12 两段合校：都空必拒；一段不合法整批拒；只给第二段也行", () => {
  const both = assertScopes([], [], SCOPE);
  assert.equal(both.ok, false);
  assert.match(both.ok === false ? both.issues[0] : "", /paths \/ worktreePaths 必填/);

  const mixed = assertScopes(["x.tmp"], ["../escape"], SCOPE);
  assert.equal(mixed.ok, false, "一段坏就整批拒（不做部分执行）");
  assert.equal(mixed.ok === false ? mixed.issues.length : 0, 1);

  const onlyWorktree = assertScopes(undefined, ["x.tmp"], SCOPE);
  assert.equal(onlyWorktree.ok, true);
  assert.deepEqual(onlyWorktree.ok === true ? onlyWorktree.paths : null, [], "paths 可以不给（只清工作区根残留）");
  assert.deepEqual(onlyWorktree.ok === true ? onlyWorktree.worktreePaths : null, ["x.tmp"]);
});
