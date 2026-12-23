// `lifeos_git_rm`（feature f-b75pwn5nnrer · P2′）：Task 目录内的窄删除 + 一个提交。
//
// 覆盖需求文档 `03-测试场景.md` 的 G 组（G1–G12）与本任务 `04-plan.md` 的 S2–S4：
//   G1 dry-run 不改盘 · G2 删已跟踪只产生一个提交 · G3 删未跟踪不产生空提交
//   G4/G12 工作区已被删、分支还在 → 复用分支（不 `-b` 硬建）
//   G5/G6/G7 越界/通配/空输入被拒且什么都没动 · G8 非 admin 不在有效集
//   G9 幂等 · G10 审计 · G11 中文路径
// 另外三条是本实现自己的边界（也应被守）：脏门、`realpath` 逃逸、主区脏、dry-run 不建工作区。
//
// 隔离（testing 2.1）：临时家目录 + 临时 git 仓；真实 `~/.lifeos` 只读。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { installHome } from "../src/home.ts";
import { HOME_DIR, removeWorktree } from "../src/task-worktree.ts";
import { resolveTaskRoot } from "../src/task-git-rm.ts";

const REPO = process.cwd();
const run = promisify(execFile);

async function git(cwd, args) {
  // `core.quotePath=false`：中文路径默认是八进制转义，任何按路径内容的断言都会永远为假。
  return (await run("git", ["-C", cwd, "-c", "core.quotePath=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { timeout: 60_000 })).stdout;
}

const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

/**
 * 夹具：临时家目录（git 仓）+ Life Agent + 一条 general Task（带家目录工作区），
 * 并把该 Task 的文档**提交**进工作区——P1′ 之后“工作区干净”是能动手的前提。
 */
async function fixture(title = "冒烟：删残留") {
  const base = await mkdtemp(join(tmpdir(), "lifeos-git-rm-"));
  const home = join(base, "home");
  await installHome(REPO, home);
  await git(home, ["init", "-q", "-b", "main"]);
  await writeFile(join(home, ".gitignore"), await readFile(join(REPO, ".lifeos", ".gitignore"), "utf8"));
  await git(home, ["add", "-A"]);
  await git(home, ["commit", "-q", "-m", "init"]);

  process.env.LIFEOS_HOME = home;
  const { createAgent } = await import("../src/agents.ts");
  await createAgent({ id: "lifeosagent", name: "Life Agent" });
  const { createTask } = await import("../src/tasks.ts");
  const ctx = { agentId: "lifeosagent", projectId: "workspace" };
  const created = await createTask(ctx, { title, type: "general", category: "G" });
  assert.ok(!("code" in created), `前置：Task 建失败 ${JSON.stringify(created)}`);
  const task = created.task;

  const worktree = join(task.path, HOME_DIR);
  await git(worktree, ["add", "-A"]);
  await git(worktree, ["commit", "-q", "-m", "task docs"]);

  const coords = {
    agentId: "lifeosagent", projectId: "workspace", featureId: task.featureId,
    taskId: task.id, taskDirName: task.dirName, taskDir: task.path,
  };
  const root = resolveTaskRoot(coords);
  const docRoot = join(worktree, ...root.rel.split("/"));
  return { home, task, worktree, docRoot, coords, root };
}

/** 调一次工具（业务入口）：默认 apply=false。 */
async function rm(coords, paths, extra = {}) {
  const { gitRm } = await import("../src/task-git-rm.ts");
  return await gitRm({
    coords, paths, reason: extra.reason ?? "测试：删残留", apply: extra.apply === true,
    branchMode: extra.branchMode ?? "reuse", callerId: extra.callerId ?? "lifeosagent",
    ...(extra.worktreePaths !== undefined ? { worktreePaths: extra.worktreePaths } : {}),
  });
}

const head = async (cwd) => (await git(cwd, ["rev-parse", "HEAD"])).trim();

test("G1 dry-run：列出存在/被跟踪/体积，文件仍在、HEAD 不动、工作区仍干净", async () => {
  const { worktree, docRoot, coords, root } = await fixture();
  assert.equal(docRoot, join(worktree, ...root.rel.split("/")), "作用域根就是文档所在的那个 Task 目录");
  await writeFile(join(docRoot, "x.tmp"), "probe\n");
  await writeFile(join(docRoot, "tracked.md"), "会被删的已跟踪文件\n");
  await git(worktree, ["add", "--", `${root.rel}/tracked.md`]);
  await git(worktree, ["commit", "-q", "-m", "add tracked"]);
  const before = await head(worktree);

  const result = await rm(coords, ["x.tmp", "tracked.md"], { apply: false });
  assert.equal(result.status, "planned");
  assert.equal(result.inspectedIn, "worktree");
  const byPath = new Map(result.items.map((item) => [item.path, item]));
  assert.equal(byPath.get("x.tmp")?.exists, true);
  assert.equal(byPath.get("x.tmp")?.tracked, false, "x.tmp 是未跟踪的");
  assert.equal(byPath.get("tracked.md")?.tracked, true, "tracked.md 已进索引");
  assert.ok((byPath.get("tracked.md")?.bytes ?? 0) > 0, "体积要量出来（给人看的那一列）");

  assert.equal(await exists(join(docRoot, "x.tmp")), true, "dry-run 一个字节都不能动");
  assert.equal(await exists(join(docRoot, "tracked.md")), true);
  assert.equal(await head(worktree), before, "dry-run 不产生提交");
});

test("G2 删已跟踪：文件消失、只有一个提交、git show 可见删除", async () => {
  const { worktree, docRoot, coords, root } = await fixture();
  await writeFile(join(docRoot, "keep.md"), "留着\n");
  await writeFile(join(docRoot, "gone.md"), "删掉\n");
  await git(worktree, ["add", "--", `${root.rel}/keep.md`, `${root.rel}/gone.md`]);
  await git(worktree, ["commit", "-q", "-m", "add two"]);
  const before = await head(worktree);

  const result = await rm(coords, ["gone.md"], { apply: true });
  assert.equal(result.status, "deleted");
  assert.equal(result.committed, true);
  assert.ok(typeof result.commit === "string" && result.commit.length >= 7, "回执要给提交号");
  assert.equal(await exists(join(docRoot, "gone.md")), false, "文件必须真的没了");
  assert.equal(await exists(join(docRoot, "keep.md")), true, "没点名的不能动");

  assert.equal(await git(worktree, ["rev-list", "--count", `${before}..HEAD`]).then((out) => out.trim()), "1", "只产生一个提交");
  const names = await git(worktree, ["show", "--name-only", "--format=", "HEAD"]);
  assert.match(names, new RegExp(`${root.rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/gone\\.md`), "提交里能看到这条删除");
  assert.doesNotMatch(names, /keep\.md/, "一个提交只包含本次 paths");
  const author = (await git(worktree, ["log", "-1", "--format=%an <%ae>"])).trim();
  assert.equal(author, "lifeosagent <lifeosagent@lifeos.local>", "提交署名调用者（协议 §3.7 的署名约定）");
});

test("G3 删未跟踪：删掉但不产生提交（不制造空提交）", async () => {
  const { worktree, docRoot, coords } = await fixture();
  await writeFile(join(docRoot, ".probe.md"), "垃圾\n");
  const before = await head(worktree);

  const result = await rm(coords, [".probe.md"], { apply: true });
  assert.equal(result.status, "deleted");
  assert.equal(result.committed, false, "索引没变化 → 不提交");
  assert.equal(await exists(join(docRoot, ".probe.md")), false);
  assert.equal(await head(worktree), before, "HEAD 不能动");
  assert.equal((await git(worktree, ["status", "--porcelain"])).trim(), "", "删完之后工作区回到干净");
});

test("G4/G12 工作区已被删、分支还在：缺省 branchMode=reuse 复用分支，删 + 提交成功", async () => {
  const { home, worktree, docRoot, coords, root } = await fixture();
  await writeFile(join(docRoot, "residue.md"), "残留\n");
  await git(worktree, ["add", "--", `${root.rel}/residue.md`]);
  await git(worktree, ["commit", "-q", "-m", "add residue"]);
  // 合并会删工作区但**不删分支**（`removeWorktree`）——这正是 `-b` 硬建会炸的那个形态。
  await removeWorktree(home, worktree);
  assert.equal(await exists(worktree), false);
  assert.equal((await git(home, ["rev-parse", "--verify", "--quiet", root.branch])).trim().length, 40, "前置：分支还在");

  const result = await rm(coords, ["residue.md"], { apply: true });
  assert.equal(result.status, "deleted", `不许报 branch already exists：${result.message}`);
  assert.equal(result.committed, true);
  assert.equal(result.worktreeCreated, true);
  assert.equal(result.branch, root.branch);
  assert.equal(await exists(worktree), true, "工作区被重建出来了");
  assert.equal((await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), root.branch, "检出的是原来那条分支");
  assert.equal(await exists(join(worktree, ...root.rel.split("/"), "residue.md")), false, "删除落在该分支上");
});

test("branchMode:\"create\" + 分支已存在 → 明确拒绝，不硬建、不删", async () => {
  const { home, worktree, coords, root } = await fixture();
  await removeWorktree(home, worktree);
  const result = await rm(coords, ["whatever.md"], { apply: true, branchMode: "create" });
  assert.equal(result.status, "branch-exists");
  assert.match(result.message, /branchMode:"create" 不覆盖/);
  assert.match(result.message, /reuse/, "文案要给下一步（缺省就是 reuse）");
  assert.equal(await exists(worktree), false, "拒绝时不建工作区");
});

test("G5/G6/G7 越界/通配/空输入被拒，且工作区与 HEAD 完全不变", async () => {
  const { home, worktree, docRoot, coords } = await fixture();
  await writeFile(join(docRoot, "keep.md"), "留着\n");
  await git(worktree, ["add", "-A"]);
  await git(worktree, ["commit", "-q", "-m", "add keep"]);
  const before = await head(worktree);
  const stateBefore = (await git(home, ["status", "--porcelain"])).trim();

  const outside = await rm(coords, ["/Users/xulater/.lifeos/state/guest.db", "../0002-别的任务/task.md"], { apply: true });
  assert.equal(outside.status, "out-of-scope");
  assert.match(outside.message, /绝对路径/);
  assert.match(outside.message, /不在 Task .* 目录内/);

  const wildcard = await rm(coords, ["**/*.md"], { apply: true });
  assert.equal(wildcard.status, "out-of-scope");
  assert.match(wildcard.message, /通配符/);

  const empty = await rm(coords, [], { apply: true });
  assert.equal(empty.status, "out-of-scope");
  assert.match(empty.message, /paths \/ worktreePaths 必填/);

  const noReason = await rm(coords, ["keep.md"], { apply: true, reason: "  " });
  assert.equal(noReason.status, "out-of-scope");
  assert.match(noReason.message, /reason 必填/);

  assert.equal(await exists(join(docRoot, "keep.md")), true, "被拒之后文件必须还在");
  assert.equal(await head(worktree), before, "被拒之后不产生提交");
  assert.equal((await git(home, ["status", "--porcelain"])).trim(), stateBefore, "被拒时连工作区都不该建/动");
});

test("G15 工作区根（Task 目录外）：untracked 残留可删、不产生提交 —— `x.tmp` / `.probe-*` 的形态", async () => {
  const { worktree, coords } = await fixture();
  await writeFile(join(worktree, "x.tmp"), "probe\n");
  await writeFile(join(worktree, ".probe-write-tool"), "probe\n");
  const before = await head(worktree);

  const planned = await rm(coords, undefined, { worktreePaths: ["x.tmp", ".probe-write-tool"], apply: false });
  assert.equal(planned.status, "planned", "只给 worktreePaths 也要能干活（paths 可省）");
  assert.deepEqual(
    planned.items.map((item) => [item.path, item.base, item.exists, item.tracked]),
    [["x.tmp", "worktree", true, false], [".probe-write-tool", "worktree", true, false]],
    "清单里标明哪一段（base）与是否存在/被跟踪",
  );

  const applied = await rm(coords, undefined, { worktreePaths: ["x.tmp", ".probe-write-tool"], apply: true });
  assert.equal(applied.status, "deleted");
  assert.equal(applied.committed, false, "未跟踪删除不进索引 → 不提交");
  assert.equal(await exists(join(worktree, "x.tmp")), false);
  assert.equal(await exists(join(worktree, ".probe-write-tool")), false);
  assert.equal(await head(worktree), before, "HEAD 不能动");
});

// **新边界的反例**（用户 2026-12-22 拍板）：工作区根之下、Task 目录之外，tracked 一律拒。
// 那里可能落着别的 Task 或共享层的正文；允许删它 = 把“清理残留”偷成“改别人的内容”。
test("G16 【反例】Task 目录之外删 **tracked** 文件必须被拒（一个字节不动、不提交）", async () => {
  const { worktree, coords } = await fixture();
  await writeFile(join(worktree, "tracked-at-root.md"), "可能是别人的正文\n");
  await git(worktree, ["add", "--", "tracked-at-root.md"]);
  await git(worktree, ["commit", "-q", "-m", "add tracked at root"]);
  const before = await head(worktree);

  const result = await rm(coords, undefined, { worktreePaths: ["tracked-at-root.md"], apply: true });
  assert.equal(result.status, "out-of-scope");
  assert.match(result.message, /Task 目录之外只允许删/, "文案要直接说出这条规矩");
  assert.match(result.message, /已被 git 跟踪/);
  assert.match(result.message, /写进 `paths`/, "要给下一步：要删已跟踪内容就写进 paths（相对 Task 目录）");
  assert.equal(await exists(join(worktree, "tracked-at-root.md")), true, "被拒时文件必须还在");
  assert.equal(await head(worktree), before, "被拒时不能产生提交");
});

test("G17 工作区根那一段同样拒绝对路径 / `..` / 通配（且不动任何东西）", async () => {
  const { worktree, coords } = await fixture();
  await writeFile(join(worktree, "x.tmp"), "probe\n");
  const before = await head(worktree);
  for (const path of ["/etc/passwd", "../x.tmp", "*.tmp", ":(glob)**"]) {
    const result = await rm(coords, undefined, { worktreePaths: [path], apply: true });
    assert.equal(result.status, "out-of-scope", `${path} 必须被拒：${result.message}`);
  }
  assert.equal(await exists(join(worktree, "x.tmp")), true);
  assert.equal(await head(worktree), before);
});

test("G18 dry-run 两段一起列（base 标明哪一段），一个字节不动", async () => {
  const { worktree, docRoot, coords } = await fixture();
  await writeFile(join(docRoot, "inside.md"), "task dir\n");
  await writeFile(join(worktree, "root.tmp"), "worktree root\n");
  const before = await head(worktree);

  const planned = await rm(coords, ["inside.md"], { worktreePaths: ["root.tmp"], apply: false });
  assert.equal(planned.status, "planned");
  assert.deepEqual(
    planned.items.map((item) => [item.path, item.base]),
    [["inside.md", "task"], ["root.tmp", "worktree"]],
  );
  assert.equal(await exists(join(docRoot, "inside.md")), true);
  assert.equal(await exists(join(worktree, "root.tmp")), true);
  assert.equal(await head(worktree), before);
});

test("G9 幂等：同一批再跑一次 → skipped，不报错、不产生提交", async () => {
  const { worktree, docRoot, coords, root } = await fixture();
  await writeFile(join(docRoot, "gone.md"), "删掉\n");
  await git(worktree, ["add", "--", `${root.rel}/gone.md`]);
  await git(worktree, ["commit", "-q", "-m", "add"]);
  const first = await rm(coords, ["gone.md"], { apply: true });
  assert.equal(first.status, "deleted");
  const after = await head(worktree);

  const second = await rm(coords, ["gone.md"], { apply: true });
  assert.equal(second.status, "skipped");
  assert.equal(second.committed, false);
  assert.equal(await head(worktree), after, "第二次不能产生空提交");
});

test("G10 审计：dry-run 与 apply 各一行 git_rm，detail 是结构化 JSON（不写正文）", async () => {
  const { worktree, docRoot, coords } = await fixture();
  await writeFile(join(docRoot, "x.tmp"), "probe\n");
  await rm(coords, ["x.tmp"], { apply: false, reason: "预演一下" });
  const applied = await rm(coords, ["x.tmp"], { apply: true, reason: "删探针" });
  assert.equal(applied.status, "deleted");

  const { listAudit } = await import("../src/guest/audit.ts");
  const rows = listAudit({ action: "git_rm", limit: 10 });
  assert.equal(rows.length, 2, "预演与执行都留痕（特权动作的第一条纪律）");
  const latest = rows[0];
  assert.equal(latest.actor, "lifeosagent");
  assert.equal(latest.agentId, "lifeosagent");
  const detail = JSON.parse(latest.detail);
  assert.equal(detail.taskId, coords.taskId);
  assert.equal(detail.featureId, coords.featureId);
  assert.deepEqual(detail.paths, ["x.tmp"]);
  assert.equal(detail.reason, "删探针");
  assert.equal(detail.apply, true);
  assert.equal(detail.status, "deleted");
  assert.equal(detail.committed, false);
  assert.deepEqual(detail.worktreePaths, [], "两段都要进 detail（第二段空也要是可预期的空数组）");
  assert.equal(rows[1].detail.includes("预演一下"), true, "dry-run 那一行也记 reason（谁看谁知道为什么）");
  assert.equal(await exists(join(worktree, ".git")), true, "前置：工作区仍是 git 检出");
});

test("G11 中文 Task 目录 + 中文文件名：dry-run 与 apply 都正常", async () => {
  const { worktree, docRoot, coords, root } = await fixture("冒烟：中文路径下的窄删除");
  await writeFile(join(docRoot, "探针 文件.md"), "中文\n");
  await writeFile(join(docRoot, "已跟踪.md"), "已跟踪\n");
  await git(worktree, ["add", "--", `${root.rel}/已跟踪.md`]);
  await git(worktree, ["commit", "-q", "-m", "add 中文"]);

  const planned = await rm(coords, ["探针 文件.md", "已跟踪.md"], { apply: false });
  assert.equal(planned.status, "planned");
  assert.deepEqual(planned.items.map((item) => item.path), ["探针 文件.md", "已跟踪.md"], "中文路径原样进出");

  const applied = await rm(coords, ["探针 文件.md", "已跟踪.md"], { apply: true });
  assert.equal(applied.status, "deleted");
  assert.equal(applied.committed, true);
  assert.equal(await exists(join(docRoot, "探针 文件.md")), false);
  const names = await git(worktree, ["show", "--name-only", "--format=", "HEAD"]);
  assert.match(names, /已跟踪\.md/, "中文路径在提交里也能读到（core.quotePath=false）");
});

test("脏门：工作区里有 paths 以外的未提交改动 → 拒，并列出那些文件", async () => {
  const { worktree, docRoot, coords } = await fixture();
  await writeFile(join(docRoot, "x.tmp"), "要删的\n");
  await writeFile(join(docRoot, "别人的活儿.md"), "不是本次要删的\n");
  const before = await head(worktree);

  const result = await rm(coords, ["x.tmp"], { apply: true });
  assert.equal(result.status, "worktree-dirty");
  assert.deepEqual(result.dirtyFiles, [`agents/lifeosagent/projects/workspace/features/f-default/tasks/${coords.taskDirName}/别人的活儿.md`]);
  assert.match(result.message, /请 lifeosagent 在自己的工作区/, "文案要点名谁该提交（与 P1′ 同一份）");
  assert.equal(await exists(join(docRoot, "x.tmp")), true, "被拒时目标也不能动");
  assert.equal(await head(worktree), before);
});

test("软链逃逸：Task 目录里的软链指向外部 → 拒（realpath 判据，不是字符串判据）", async () => {
  const { worktree, docRoot, coords } = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "lifeos-git-rm-outside-"));
  await mkdir(join(outside, "secret"), { recursive: true });
  await writeFile(join(outside, "secret", "data.md"), "别人的文件\n");
  await symlink(join(outside, "secret"), join(docRoot, "escape"));

  const result = await rm(coords, ["escape/data.md"], { apply: true });
  assert.equal(result.status, "out-of-scope");
  assert.match(result.message, /真实落点不在 Task 目录内/);
  assert.equal(await exists(join(outside, "secret", "data.md")), true, "作用域外的文件一个字节都不能动");
  assert.equal((await git(worktree, ["status", "--porcelain"])).trim().includes("escape"), true, "前置：软链确实在工作区里（否则这条用例没测到东西）");
});

test("dry-run 不建工作区；主区脏时 apply 直接拒（main-dirty），不建工作区", async () => {
  const { home, worktree, coords } = await fixture();
  await removeWorktree(home, worktree);
  assert.equal(await exists(worktree), false);

  // ① dry-run：工作区不存在时清单在主区上量，且**不建**工作区（“一个字节都不动”）。
  const planned = await rm(coords, ["x.tmp"], { apply: false });
  assert.equal(planned.status, "planned");
  assert.equal(planned.inspectedIn, "main");
  assert.equal(await exists(worktree), false, "dry-run 不许建工作区");

  // ② 主区脏：`git worktree add` 只从 commit 检出，脏主区里“要删的东西”在工作区里看不见
  //    → 先拒（报事实 + 缺口，不把命令塞给用户），并且不建工作区。
  await writeFile(join(home, "uncommitted.md"), "主区的未提交改动\n");
  const refused = await rm(coords, ["x.tmp"], { apply: true });
  assert.equal(refused.status, "main-dirty");
  assert.deepEqual(refused.dirtyFiles, ["uncommitted.md"]);
  assert.match(refused.message, /主区的提交只有两个来源/);
  assert.equal(await exists(worktree), false, "主区脏时也不建工作区");
});

test("G8 非 admin 不在有效集；工具已注册，描述写明 dry-run、只删、不合并", async () => {
  const { effectiveToolsOf, policyOf } = await import("../src/tool-policy.ts");
  assert.equal(policyOf("lifeos_git_rm")?.access, "admin", "删版本内容属特权动作 → admin 档");
  assert.ok(!effectiveToolsOf({ id: "reviewer" }).includes("lifeos_git_rm"), "普通 Agent 默认没有");
  assert.ok(effectiveToolsOf({ id: "lifeosagent" }).includes("lifeos_git_rm"), "出厂 Life Agent 有");
  assert.ok(
    effectiveToolsOf({ id: "reviewer", tools: { granted: ["lifeos_git_rm"] } }).includes("lifeos_git_rm"),
    "可以授予（与 lifeos_merge 同形）；但作用域不随授权放宽",
  );

  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" })
    .find((candidate) => candidate.name === "lifeos_git_rm");
  assert.ok(tool !== undefined, "工具必须注册（能不能用由 active set 决定）");
  assert.match(tool.description, /Dry-run by default/i, "描述必须写明缺省 dry-run");
  assert.match(tool.description, /never merges/i, "描述必须写明不合并");
  assert.match(tool.description, /inside one task's scope/i, "描述必须写明作用域");
  assert.match(tool.description, /home worktree root/i, "描述必须写明第二段（工作区根）");
  assert.match(tool.description, /untracked/i, "描述必须写明那段只收 untracked");
  assert.equal(tool.annotations?.destructiveHint, true, "删除类工具要带 destructive 标注");
});

test("工具外壳：按 Task 定位（三态）并回报目标坐标", async () => {
  const { worktree, docRoot, task } = await fixture();
  await writeFile(join(docRoot, "x.tmp"), "probe\n");
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" })
    .find((candidate) => candidate.name === "lifeos_git_rm");
  assert.ok(tool !== undefined);

  const ok = await tool.execute("t1", { taskId: task.id, paths: ["x.tmp"], reason: "外壳用例", apply: false, featureId: task.featureId });
  assert.equal(ok.details.status, "planned");
  assert.deepEqual(ok.details.task, {
    agentId: "lifeosagent", projectId: "workspace", featureId: task.featureId, taskId: task.id,
  }, "details 指向目标 Task 的完整坐标");

  await assert.rejects(
    () => tool.execute("t2", { taskId: "9999", paths: ["x.tmp"], reason: "外壳用例" }),
    /task_not_found/,
    "找不到就报 task_not_found，不静默取第一条",
  );
  // 前置：工作区仍是那条 Task 的工作区（上面 dry-run 没动它）。
  assert.equal(await exists(worktree), true);
});

// ── 检视后的三条修订（D1 / D2 / D3）────────────────────────────────────────

test("D1 dry-run 与 apply 同参数结论必须一致（工作区不存在时也跑同一套判据）", async () => {
  const { home, worktree, docRoot, coords, root } = await fixture();
  // 夹具形态 = E1：文件在**分支**与**主区**两边都已被跟踪（两份树内容一致，才能比结论）。
  await writeFile(join(worktree, "root-tracked.md"), "别人的正文\n");
  await git(worktree, ["add", "--", "root-tracked.md"]);
  await git(worktree, ["commit", "-q", "-m", "tracked at worktree root (branch)"]);
  await writeFile(join(home, "root-tracked.md"), "别人的正文\n");
  await git(home, ["add", "--", "root-tracked.md"]);
  await git(home, ["commit", "-q", "-m", "same file at home root (main)"]);
  // 关掉工作区（已合并关闭的 Task 形态）→ dry-run 只能在主区上量。
  await removeWorktree(home, worktree);
  assert.equal(await exists(worktree), false);

  const dry = await rm(coords, undefined, { worktreePaths: ["root-tracked.md"], apply: false });
  const applied = await rm(coords, undefined, { worktreePaths: ["root-tracked.md"], apply: true });
  assert.equal(dry.status, "out-of-scope", "dry-run 也必须跑“目录外 tracked 必拒”这条（D1 的缺陷点）");
  assert.equal(applied.status, dry.status, "同参数下 dry-run 与 apply 的结论必须一致");
  assert.match(dry.message, /只允许删/, "两个回执说的是同一条规矩");
  assert.match(applied.message, /只允许删/);
  assert.equal(await exists(join(home, "root-tracked.md")), true, "两边都不许动它");
});

test("D2 工作区 HEAD 不在它自己的分支上 → 拒（不是“提交到别处还报成功”）", async () => {
  const { worktree, docRoot, coords, root } = await fixture();
  await writeFile(join(docRoot, "gone.md"), "删掉\n");
  await git(worktree, ["add", "--", `${root.rel}/gone.md`]);
  await git(worktree, ["commit", "-q", "-m", "add gone"]);
  await git(worktree, ["checkout", "-q", "-b", "side-branch"]);
  const before = await head(worktree);

  const refused = await rm(coords, ["gone.md"], { apply: true });
  assert.equal(refused.status, "branch-mismatch");
  assert.equal(refused.currentBranch, "side-branch");
  assert.equal(refused.branch, root.branch, "回执里的“期望分支”是 Task 的那条（与建工作区同一实现）");
  assert.match(refused.message, /当前分支：side-branch/);
  assert.match(refused.message, new RegExp(`期望分支：${root.branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(refused.message, /checkout/, "要给出怎么切回来");
  assert.equal(await exists(join(docRoot, "gone.md")), true, "被拒时一个字节不动");
  assert.equal(await head(worktree), before, "被拒时不产生提交");

  // 切回来之后同一批能删——证明拒的是“分支不对”，不是别的。
  await git(worktree, ["checkout", "-q", root.branch]);
  const applied = await rm(coords, ["gone.md"], { apply: true });
  assert.equal(applied.status, "deleted");
  assert.equal(applied.branch, root.branch);
  assert.equal(await exists(join(docRoot, "gone.md")), false);
});

test("D3 放错段 → 明说该写进哪个参数，且**不给** commit 建议（那会让人把错的段提交掉）", async () => {
  const { worktree, coords } = await fixture();
  await writeFile(join(worktree, "x.tmp"), "probe\n");   // 工作区根上的 untracked 残留
  const before = await head(worktree);

  const wrong = await rm(coords, ["x.tmp"], { apply: true });   // 写进了 paths（相对 Task 目录）
  assert.equal(wrong.status, "wrong-segment");
  assert.match(wrong.message, /应写进 `worktreePaths`/, "要指出它属于另一段");
  assert.match(wrong.message, /工作区根/, "要说明另一段的基是什么");
  assert.doesNotMatch(wrong.message, /git add|git commit|&& commit/, "不能给 commit 建议");
  assert.equal(await exists(join(worktree, "x.tmp")), true, "被拒时一个字节不动");
  assert.equal(await head(worktree), before);

  // 放对段就能删——证明拒的是“段”，不是这个路径本身。
  const applied = await rm(coords, undefined, { worktreePaths: ["x.tmp"], apply: true });
  assert.equal(applied.status, "deleted");
  assert.equal(await exists(join(worktree, "x.tmp")), false);
});

// ── 同族核对（coder/lifeos/f-zczrijefjxbh/0007 S4）：tracked 判定不受忽略表影响 ──
//
// 写守卫判据 ④ 与 lifeos_snapshot 的 D9 都曾拿"git 的忽略表"当判据，而忽略表全在 Agent 可写位置。这里是第三处的核对：
// `trackedOf` 跑的是 `git ls-files -z -- <路径>`（只读索引），不是 `--others --exclude-standard`（那才读忽略表）。
// 所以"该 git rm 还是该删文件"不会因为一条 `core.excludesFile` 而判反——否则已跟踪的文件会被当残留直接删掉、不留提交。
test("X1 tracked 判定不受忽略表影响：core.excludesFile 匹配到已跟踪文件后，仍判 tracked、仍走 git rm 并留下提交", async () => {
  const { worktree, docRoot, coords, root } = await fixture("同族核对");
  await writeFile(join(docRoot, "tracked.md"), "会被删的已跟踪文件\n");
  await git(worktree, ["add", "--", `${root.rel}/tracked.md`]);
  await git(worktree, ["commit", "-q", "-m", "add tracked"]);

  // 攻击夹具：忽略表放在系统临时目录（不进家目录，免得弄脏工作区/主区的脏门）
  const scratch = await mkdtemp(join(tmpdir(), "lifeos-git-rm-exclude-"));
  await writeFile(join(scratch, "exclude"), "tracked.md\n");
  await git(worktree, ["config", "core.excludesFile", join(scratch, "exclude")]);
  // 前提：git 的忽略解析现在确实"看见"它（对已跟踪文件要 --no-index 才会报忽略）——非 0 会抛
  await git(worktree, ["check-ignore", "-q", "--no-index", join(docRoot, "tracked.md")]);

  const dry = await rm(coords, ["tracked.md"]);
  assert.equal(dry.status, "planned");
  assert.equal(dry.items?.find((item) => item.path === "tracked.md")?.tracked, true, "必须仍判为已跟踪");

  const applied = await rm(coords, ["tracked.md"], { apply: true });
  assert.equal(applied.status, "deleted", applied.message);
  assert.equal(applied.committed, true, "已跟踪的文件走 git rm，留下一个提交");
  assert.equal(await exists(join(docRoot, "tracked.md")), false);
  assert.match(await git(worktree, ["show", "--stat", "--format=", "HEAD"]), /tracked\.md/, "提交里记录了这次删除");
});
