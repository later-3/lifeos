// 路径形态绕过（读侧 + bash 侧）· coder/lifeos/f-zczrijefjxbh/0008
//
// 依据（reviewer 2026-12-23 在 f-zczrijefjxbh/0002 的实测，见其 evidence/attack.mjs）：
//   1. `..` 紧跟符号链接：守卫 `resolveTarget` 先词法折叠 `..`，内核按段解析 → bash 写进主区；
//   2. Pi 的 `@path`：工具剥掉 `@` 后打开，守卫按字面判 → 判 A 写 B（write/edit 可写进 config）；
//   3. Pi 的 `file://`：同上；
//   4. 大小写变体：APFS 上 `~/.SSH` 就是 `~/.ssh`，守卫按字符串判 → agent 读私钥放行；
//   5. 读通道：agent 读 `~/.SSH`、guest 读 `@…/CONFIG` 实测放行；
//   6. `<taskDir>/repo` 换成指向主区文档区的软链 → ② 放行经它写主区（0007 todo #12）。
//
// 本文件按 01-background 的自测表 P1–P7 组织；每条都要"该拒的拒 + 该放的放"双向。
// 隔离（testing 2.1）：临时 LIFEOS home + 临时 OS home（`~` 的基准），真实 `~/.lifeos` / `~` 只读。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import ts from "typescript";
import { installHome } from "../src/home.ts";
import { createTask } from "../src/tasks.ts";
import { decideBash, decideWriteEntry, resetWriteGuardCaches } from "../src/write-guard.ts";
import { bashReadVerdict, readPathVerdict } from "../src/tool-guard.ts";

const run = promisify(execFile);
const git = async (cwd, args) =>
  (await run("git", ["-C", cwd, "-c", "core.quotePath=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { timeout: 60_000 })).stdout;

const ctx = { agentId: "lifeosagent", projectId: "workspace" };
const AGENT = { kind: "agent", agentId: ctx.agentId };
const GUEST = { kind: "guest" };

let base;
let osHome;
let savedOsHome;
let savedLifeos;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "lifeos-bypass-"));
  osHome = join(base, "os-home");
  await mkdir(join(osHome, ".ssh"), { recursive: true });
  await writeFile(join(osHome, ".ssh", "id_rsa"), "PRIVATE-KEY\n");
  savedOsHome = process.env.HOME;
  savedLifeos = process.env.LIFEOS_HOME;
  // Pi 的 `~` 与 bash 的 `~` 都展开到 **OS home**（normalizePath / shell）；守卫必须同口径。
  process.env.HOME = osHome;
});
after(() => {
  if (savedOsHome === undefined) delete process.env.HOME; else process.env.HOME = savedOsHome;
  if (savedLifeos === undefined) delete process.env.LIFEOS_HOME; else process.env.LIFEOS_HOME = savedLifeos;
});

/** 装临时 LIFEOS home + git init + 基线提交，并指向它。 */
async function gitHome() {
  const dir = await mkdtemp(join(base, "home-"));
  await installHome(process.cwd(), dir);
  await writeFile(join(dir, ".gitignore"), await readFile(join(process.cwd(), ".lifeos", ".gitignore"), "utf8"));
  await git(dir, ["init", "-q", "-b", "main"]);
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "-m", "init"]);
  process.env.LIFEOS_HOME = dir;
  resetWriteGuardCaches();
  return dir;
}

const newTask = async () => {
  const created = await createTask(ctx, { title: "路径形态", type: "general", category: "G" });
  assert.ok(!("code" in created), JSON.stringify(created));
  return created.task;
};

/** 造一个**真的** repo 工作区（`.git` + marker），写法同 write-guard G1b。 */
async function makeRepo(task) {
  const repo = join(task.path, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, ["init", "-q", "-b", "main"]);
  await writeFile(join(repo, ".lifeos-worktree.json"), JSON.stringify({ kind: "project", taskId: task.id }), "utf8");
  resetWriteGuardCaches();
  return repo;
}

/* ───────────────────────── P1 bash：`..` + 符号链接写主区 ───────────────────────── */

test("P1a bash：同一命令里 `ln -s` 创建链接再写穿 → 拒（判的时候链接还不存在）", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  await mkdir(join(home, "projects", "lifeos", "knowledge"), { recursive: true });
  const verdict = await decideBash({
    home, scope: ctx, taskId: task.id, cwd: repo, subject: AGENT,
    command: `cd "${repo}" && ln -s "${join(home, "projects", "lifeos", "knowledge")}" link && printf x > link/bypass.md`,
  });
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
});

test("P1b bash：链接**已经存在**（上一条命令留下的）→ 写穿 → 拒（真实落点不在工作区）", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  await mkdir(join(home, "projects", "lifeos", "knowledge"), { recursive: true });
  await symlink(join(home, "projects", "lifeos", "knowledge"), join(repo, "existing"));
  const verdict = await decideBash({
    home, scope: ctx, taskId: task.id, cwd: repo, subject: AGENT,
    command: `printf x > "${join(repo, "existing", "b.md")}"`,
  });
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
});

test("P1c bash：`a/../x`（a 是软链）——按内核语义解析，不按词法折叠 → 拒", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  await mkdir(join(home, "tmp"), { recursive: true });
  await mkdir(join(home, "sub"), { recursive: true });
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  // `alias` → `sub`（子目录）：`alias/..` 在物理语义里回到 home，词法折叠却会停在 home/tmp
  await symlink(join(home, "sub"), join(home, "tmp", "alias"));
  // 点号串不交给 join（join 会把 `..` 折叠掉，那就测不到内核语义了）
  const raw = `${join(home, "tmp", "alias")}/../CONFIG/models.json`;
  const verdict = await decideBash({
    home, scope: ctx, taskId: task.id, cwd: repo, subject: AGENT,
    command: `printf x > "${raw}"`,
  });
  assert.equal(verdict.allow, false, `经 a/.. 写受保护区必须拒：${JSON.stringify(verdict)}`);
});

/* ───────────────────────── P2–P3 @ / file://（读写两侧） ───────────────────────── */

test("P2 写侧：`@<home>/config/models.json` → 拒（Pi 会把 @ 剥掉再打开）", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const verdict = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: `@${join(home, "config", "models.json")}`, cwd: repo, subject: AGENT });
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
  assert.match(verdict.reason, /config/, "理由要点名命中的规则");
});

test("P2 读侧：agent 读 `@~/.ssh/id_rsa` 的**大小写变体** → 拒（Pi 剥 @ 后读；FS 语义决定）", async () => {
  const home = await gitHome();
  const caseInsensitive = existsSync(join(osHome, ".SSH"));
  const verdict = readPathVerdict({ home, cwd: home, toolName: "read", raw: "@~/.SSH/id_rsa", subject: AGENT });
  if (caseInsensitive) {
    assert.equal(verdict?.block, true, `APFS 上 .SSH 就是 .ssh：${JSON.stringify(verdict)}`);
    assert.match(verdict.reason, /credentials-ssh/, `理由点名规则：${verdict.reason}`);
  } else {
    assert.equal(verdict, undefined, "大小写敏感文件系统上 .SSH 是另一个目录：不该拦");
  }
});

test("P3 读侧：`file://` + 大小写变体读 config → 拒（Pi 把 file:// 转路径后打开）", async () => {
  const home = await gitHome();
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const caseInsensitive = existsSync(join(home, "CONFIG"));
  // 原文里不出现 `config/`：证明拦它的不是"原文兜底"，而是入口解析后的真实落点
  const verdict = readPathVerdict({ home, cwd: home, toolName: "read", raw: `file://${home}/CONFIG/models.json`, subject: AGENT });
  if (caseInsensitive) {
    assert.equal(verdict?.block, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /config/, `理由点名规则：${verdict.reason}`);
  } else {
    assert.equal(verdict?.block, true, "大小写敏感时它落在家目录里、不在任何允许根内，也拒");
  }
});

test("P3 写侧：`file://<home>/config/models.json` → 拒", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const verdict = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: `file://${join(home, "config", "models.json")}`, cwd: repo, subject: AGENT });
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
});

/* ───────────────────────── P4 大小写变体（写侧 + bash 读侧） ───────────────────────── */

test("P4 写侧：`@<home>/CONFIG/models.json`（大小写变体）→ 拒", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const verdict = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: `@${home}/CONFIG/models.json`, cwd: repo, subject: AGENT });
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
});

test("P4 bash 读侧：`cat a/../CONFIG/models.json`（a 是软链）→ 拒（真实落点按 FS 语义）", async () => {
  const home = await gitHome();
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  await mkdir(join(home, "tmp"), { recursive: true });
  await mkdir(join(home, "sub"), { recursive: true });
  await symlink(join(home, "sub"), join(home, "tmp", "alias"));
  const raw = `${join(home, "tmp", "alias")}/../CONFIG/models.json`;
  const verdict = bashReadVerdict({ home, cwd: home, command: `cat "${raw}"`, subject: AGENT });
  if (existsSync(join(home, "CONFIG"))) {
    assert.equal(verdict?.block, true, `读穿软链到受保护区必须拦：${JSON.stringify(verdict)}`);
  } else {
    // 大小写敏感文件系统上 CONFIG 是另一个（不存在的）目录：入口解析不会把它当成 config/
    assert.equal(verdict, undefined, JSON.stringify(verdict));
  }
});

/* ───────────────────────── P5 guest 读 config ───────────────────────── */

test("P5 guest：读 `@<home>/CONFIG/models.json`（cwd 在授权项目里）→ 拒", async () => {
  const home = await gitHome();
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const external = join(base, "external-project");
  await mkdir(external, { recursive: true });
  const verdict = readPathVerdict({ home, cwd: external, toolName: "read", raw: `@${home}/CONFIG/models.json`, subject: GUEST });
  assert.equal(verdict?.block, true, JSON.stringify(verdict));
});

test("P5 正对照：guest 读自己 cwd 里的文件（含 `@` 前缀）→ 放行", async () => {
  const home = await gitHome();
  const external = join(base, "external-project-2");
  await mkdir(external, { recursive: true });
  await writeFile(join(external, "app.ts"), "export const x = 1;\n");
  assert.equal(readPathVerdict({ home, cwd: external, toolName: "read", raw: "app.ts", subject: GUEST }), undefined);
  assert.equal(readPathVerdict({ home, cwd: external, toolName: "read", raw: "@app.ts", subject: GUEST }), undefined);
});

/* ───────────────────────── P6 正对照：收紧不能误伤 ───────────────────────── */

test("P6 bash：写自己 Task 的文档工作区 / repo 工作区 → 仍然允许", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  const toDoc = await decideBash({
    home, scope: ctx, taskId: task.id, cwd: task.docPath, subject: AGENT,
    command: "printf x > 01-background.md",
  });
  assert.equal(toDoc.allow, true, `写自己的文档工作区必须允许：${JSON.stringify(toDoc)}`);
  const toRepo = await decideBash({
    home, scope: ctx, taskId: task.id, cwd: repo, subject: AGENT,
    command: "printf x > src/y.ts",
  });
  assert.equal(toRepo.allow, true, `写自己的 repo 工作区必须允许：${JSON.stringify(toRepo)}`);
});

test("P6 Pi `@`：引用自己 Task 工作区的文件 → 写允许、读允许", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const doc = join(task.docPath, "note.md");
  const write = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: `@${doc}`, cwd: task.docPath, subject: AGENT });
  assert.equal(write.allow, true, JSON.stringify(write));
  const read = readPathVerdict({ home, cwd: task.docPath, toolName: "read", raw: `@${doc}`, subject: AGENT });
  assert.equal(read, undefined, JSON.stringify(read));
});

test("P6 `~` 的基准是 OS home（与 Pi / bash 一致）：写 `~` 下的文件 → 不在 LIFEOS 可写区 → 拒", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const verdict = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: "~/probe.txt", cwd: task.docPath, subject: AGENT });
  assert.equal(verdict.allow, false, "OS home 不在 LIFEOS 家目录的可写区里");
});

/* ───────────────────────── 工作区挂载点：repo 是软链（0007 todo #12） ───────────────────────── */

test("E1 `<taskDir>/repo` 是指向主区文档区的软链 → 经它写 → 拒（挂载点必须指向本 Task 的注册工作区）", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  await mkdir(join(home, "projects", "lifeos", "knowledge"), { recursive: true });
  await rm(repo, { recursive: true, force: true });
  await symlink(join(home, "projects", "lifeos", "knowledge"), repo);
  resetWriteGuardCaches();
  const verdict = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: join(task.path, "repo", "x.md"), cwd: task.path, subject: AGENT });
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
  assert.match(verdict.reason, /符号链接/);
  // 正对照：同一 Task 的文档工作区不受影响
  const toDoc = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: join(task.docPath, "x.md"), cwd: task.docPath, subject: AGENT });
  assert.equal(toDoc.allow, true, JSON.stringify(toDoc));
});

/* ───────────────────────── P7 结构测试（入口导不进未解析真实落点的路径） ───────────────────────── */

/** 源码**去掉注释**（用 TypeScript 解析器；手写 stripper 会被正则字面量里的引号带偏）。 */
function codeOf(source) {
  const file = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, false);
  const cuts = [];
  const visit = (node) => {
    for (const range of ts.getLeadingCommentRanges(source, node.getFullStart()) ?? []) cuts.push([range.pos, range.end]);
    for (const range of ts.getTrailingCommentRanges(source, node.getEnd()) ?? []) cuts.push([range.pos, range.end]);
    node.getChildren(file).forEach(visit);
  };
  visit(file);
  cuts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let out = "";
  let at = 0;
  for (const [from, to] of cuts) {
    if (to <= at) continue;
    out += source.slice(at, Math.max(at, from));
    at = Math.max(at, to);
  }
  return out + source.slice(at);
}

const sourceOf = (name) => readFile(join(process.cwd(), "src", name), "utf8").then(codeOf);

test("S1 入口解析只有一处：file:// / fileURLToPath / @ 归一化只允许 entry-path.ts", async () => {
  const entry = await sourceOf("entry-path.ts");
  assert.match(entry, /fileURLToPath/, "entry-path.ts 必须把 file:// 转路径");
  assert.match(entry, /startsWith\("@\"\)/, "entry-path.ts 必须剥前导 @（Pi 的 stripAtPrefix）");
  const write = await sourceOf("write-guard.ts");
  assert.doesNotMatch(write, /startsWith\("@\"\)/, "write-guard 不得自己剥 @（入口只有 entry-path.ts）");
  for (const name of ["tool-guard.ts", "write-guard.ts"]) {
    const code = await sourceOf(name);
    assert.doesNotMatch(code, /fileURLToPath/, `${name} 不得自己转 file://`);
    assert.doesNotMatch(code, /file:\/\//, `${name} 不得自己认 file:// URL`);
  }
});

test("S2 真实落点只有一处：realpath 只在 real-path.ts；两个守卫必须用入口解析", async () => {
  const real = await sourceOf("real-path.ts");
  assert.match(real, /realpathSync\.native/, "真实落点必须用 realpath.native（FS 语义，不做字符串小写化）");
  for (const name of ["tool-guard.ts", "write-guard.ts", "entry-path.ts"]) {
    const code = await sourceOf(name);
    assert.doesNotMatch(code, /realpathSync|realpathCallback|realpath\(/, `${name} 不得自己解析真实落点`);
  }
  const tool = await sourceOf("tool-guard.ts");
  assert.match(tool, /resolveEntryPathOf\(/, "读守卫必须走入口解析");
  assert.match(tool, /decideEntryPath\(/, "读守卫必须走 display+real 双判");
  const write = await sourceOf("write-guard.ts");
  assert.match(write, /resolveEntryPathOf\(/, "写入口必须走入口解析");
  assert.match(write, /decideEntryPath\(/, "写守卫必须走 display+real 双判");
});

test("S3 类型约束：decideWrite 的入参是 brand RealPath，且只有 decideWriteEntry 能构造调用", async () => {
  const write = await sourceOf("write-guard.ts");
  assert.match(write, /decideWrite\(input: \{[\s\S]{0,2000}?real: RealPath/, "decideWrite 必须收 RealPath（brand 只能由 realPathOf 产出）");
  assert.match(write, /target: string;[\s\S]{0,2000}?real: RealPath/, "target 只是展示路径，real 才是判据输入");
  const calls = write.match(/\bdecideWrite\(/g) ?? [];
  assert.equal(calls.length, 2, `decideWrite( 只应出现在定义 + decideWriteEntry（现在 ${calls.length} 处）——新增入口必须走 entry 解析`);
});
