// 冲突标记门禁（Task 0005）：已提交内容里不得残留未解决的合并标记。
//
// 判据唯一实现：`src/conflict-markers.ts`（改判据只改那里）。
// 两个调用点各有一份入口测试：
//   - 本项目仓 → 本文件 MK-3（扫 `git ls-files`）；
//   - 家目录仓 → `src/home-check.ts`，本文件 MK-4 从真实入口 `checkHome()` 验。
//
// 为什么必须存在：2026-12-09 一次合并把「两边都留着」当成「冲突已解决」，三个标记行
// 连同两侧内容被 `git add -A` 提交进 main（`projects/lifeos/todo/todo.md:221-244`），
// 于是三条待办既没被删、也不可读。diff 里它和普通新增长得一样（案例 C168）。
//
// MK-4 的「修之前必红」证据不在这里跑（测试不读真实家目录，2.1 隔离）：
// 它在 `log.md` 里——`pnpm home:check` 对未修的主区实测报出那三行。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  conflictMarkerKindOf,
  findConflictMarkers,
  outsideConflictMarkerGate,
  scanConflictMarkers,
} from "../src/conflict-markers.ts";
import { checkHome } from "../src/home-check.ts";
import { installHome } from "../src/home.ts";

const repo = process.cwd();

// 三种标记行的真实形态（git 写出来的样子）。放在引号里，所以本文件自己不会被扫中。
const START = "<<<<<<< HEAD";
const BASE = "||||||| merged common ancestors";
const SEPARATOR = "=======";
const END = ">>>>>>> task/architect/lifeos/f-bhbk56tf7gmx/0003";

test("MK-1 夹具：三种标记行全部命中，报出行号与种类（含 diff3 的 base 行）", () => {
  const text = ["正常一行", START, "ours", BASE, "base", SEPARATOR, "theirs", END, "结尾"].join("\n");
  assert.deepEqual(
    findConflictMarkers("fixture.md", text).map(({ line, kind }) => [line, kind]),
    [[2, "start"], [4, "base"], [6, "separator"], [8, "end"]],
  );
});

test("MK-2 正常 markdown 不误报：表格 / 引用 / 围栏里的 <<、>> / setext 下划线 / 缩进的标记", () => {
  const normal = [
    "# 待实现（登记）",
    "",
    "| a | b |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "> 一行引用",
    "",
    "## 小标题",
    "",
    "====",
    "---",
    "",
    "```",
    "a << b，x >> y",
    "<<<<<<<<<< 十个尖括号（第 8 个不是空格）",
    "|||",
    "====",
    "```",
    "",
    "    <<<<<<< 缩进在行内，git 不会这样写",
    "文本里的 <<<<<<< 与 >>>>>>> 不在行首",
  ].join("\n");
  assert.deepEqual(findConflictMarkers("fixture.md", normal), []);
  // 逐条把边界写清：判据放宽一格就会在这里红。
  assert.equal(conflictMarkerKindOf("<<<<<<<< HEAD"), undefined);
  assert.equal(conflictMarkerKindOf("<<<<<<<"), "start");
  assert.equal(conflictMarkerKindOf("<<<<<<< HEAD"), "start");
  assert.equal(conflictMarkerKindOf("======="), "separator");
  assert.equal(conflictMarkerKindOf("========="), undefined);
  assert.equal(conflictMarkerKindOf("======= HEAD"), undefined);
  assert.equal(conflictMarkerKindOf("|||||||"), "base");
  assert.equal(conflictMarkerKindOf(">>>>>>> 分支名"), "end");
  assert.equal(conflictMarkerKindOf("<<<<<<< HEAD\r"), "start");
});

test("扫描范围：工作区副本、外部克隆、依赖与产物不进（那不是 main 的已提交内容）", () => {
  for (const skipped of [
    "reference/browser-use/README.md",
    "reference/AGENTS.md",
    "agents/coder/projects/lifeos/features/f-x/tasks/0012-y/home/projects/lifeos/todo/todo.md",
    "agents/coder/projects/lifeos/features/f-x/tasks/0012-y/repo/src/a.ts",
    "agents/coder/projects/lifeos/features/f-x/tasks/0012-y/worktree/src/a.ts",
    "node_modules/x/index.js",
    "frontend/dist/assets/index.js",
  ]) assert.equal(outsideConflictMarkerGate(skipped), true, `应跳过：${skipped}`);
  for (const kept of [
    "projects/lifeos/todo/todo.md",
    "agents/architect/projects/lifeos/features/f-x/tasks/0005-y/01-background.md",
    "agents/architect/projects/lifeos/features/f-x/tasks/0005-y/cases/2026-12-10.md",
    ".lifeos/projects/lifeos/specs/index.json",
  ]) assert.equal(outsideConflictMarkerGate(kept), false, `应扫：${kept}`);
});

test("MK-3 本项目已提交内容无冲突标记（扫描量有下限，防判据失效后恒绿）", async () => {
  const report = await scanConflictMarkers(repo);
  assert.equal(report.source, "git", "项目仓必须是 git 仓，否则扫的不是「已提交内容」");
  assert.ok(report.scanned >= 500, `扫描量过少（${report.scanned}），判据或清单可能已失效`);
  assert.deepEqual(
    report.hits.map((hit) => `${hit.path}:${hit.line}（${hit.kind}）`),
    [],
    "已提交内容里有未解决的冲突标记",
  );
});

test("MK-4 家目录闸接上了真实入口：造一份带标记的 todo → checkHome 报冲突标记与行号；改回即消失", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-markers-"));
  await installHome(repo, home);
  const todo = join(home, "projects", "lifeos", "todo", "todo.md");
  const clean = await readFile(todo, "utf8");
  const bad = `${clean.trimEnd()}\n\n${START}\n| 40 | … |\n${SEPARATOR}\n- [ ] #81 …\n${END}\n`;
  const lines = bad.split("\n");
  const lineOf = (needle) => lines.indexOf(needle) + 1;
  await writeFile(todo, bad, "utf8");

  const report = await checkHome(home);
  const hits = report.errors.filter((line) => line.includes("冲突标记"));
  assert.deepEqual(
    hits,
    [
      `冲突标记：projects/lifeos/todo/todo.md:${lineOf(START)}（${START}）`,
      `冲突标记：projects/lifeos/todo/todo.md:${lineOf(SEPARATOR)}（${SEPARATOR}）`,
      `冲突标记：projects/lifeos/todo/todo.md:${lineOf(END)}（${END}）`,
    ],
    "checkHome 没有把冲突标记报成结构错误",
  );

  await writeFile(todo, clean, "utf8");
  assert.deepEqual((await checkHome(home)).errors.filter((line) => line.includes("冲突标记")), []);
});
