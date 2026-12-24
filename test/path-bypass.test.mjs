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
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import ts from "typescript";
import { installHome } from "../src/home.ts";
import { createTask } from "../src/tasks.ts";
import { decideBash, decideWriteEntry, resetWriteGuardCaches } from "../src/write-guard.ts";
import { bashReadVerdict, readPathVerdict } from "../src/tool-guard.ts";
import { decideEntryPath, resolveEntryPathOf } from "../src/entry-path.ts";
import { walkCommand } from "../src/command-walk.ts";
import { realPathOf } from "../src/real-path.ts";
import { readContent } from "../src/fs.ts";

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
  const verdict = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: `@${join(home, "config", "models.json")}`, cwd: repo, semantics: "pi", subject: AGENT });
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

test("P3 读侧：`file://` + 大小写变体读 config → 按 FS 语义判（不是写死“必须拒”）", async () => {
  const home = await gitHome();
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  // 原文里不出现 `config/`：证明拦它的不是"原文兜底"，而是入口解析后的真实落点
  const verdict = readPathVerdict({ home, cwd: home, toolName: "read", raw: `file://${home}/CONFIG/models.json`, subject: AGENT });
  if (equivalentByFs(join(home, "CONFIG"), join(home, "config"))) {
    assert.equal(verdict?.block, true, JSON.stringify(verdict));
    assert.match(verdict.reason, /config/, `理由点名规则：${verdict.reason}`);
  } else {
    // 大小写敏感文件系统上 CONFIG 是另一个（不存在的）路径：不在受保护形里 → 放行才是对的
    assert.equal(verdict, undefined, JSON.stringify(verdict));
  }
});

test("P3 写侧：`file://<home>/config/models.json` → 拒", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const verdict = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: `file://${join(home, "config", "models.json")}`, cwd: repo, semantics: "pi", subject: AGENT });
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
});

/* ───────────────────────── P4 大小写变体（写侧 + bash 读侧） ───────────────────────── */

test("P4 写侧：`@<home>/CONFIG/models.json`（大小写变体）→ 拒", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const verdict = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: `@${home}/CONFIG/models.json`, cwd: repo, semantics: "pi", subject: AGENT });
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
  const write = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: `@${doc}`, cwd: task.docPath, semantics: "pi", subject: AGENT });
  assert.equal(write.allow, true, JSON.stringify(write));
  const read = readPathVerdict({ home, cwd: task.docPath, toolName: "read", raw: `@${doc}`, subject: AGENT });
  assert.equal(read, undefined, JSON.stringify(read));
});

test("P6 `~` 的基准是 OS home：T1 正对照（指向自己 Task 工作区 → 允许）；外边 → 拒", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const outside = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: "~/probe.txt", cwd: task.docPath, semantics: "pi", subject: AGENT });
  assert.equal(outside.allow, false, "OS home 不在 LIFEOS 家目录的可写区里");
  // T1：`~` 指向**自己 Task 工作区**内的文件 → 允许（不是“新旧基准都拒”那种假正对照）
  await symlink(task.docPath, join(osHome, "tw"));
  const inside = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: "~/tw/t1.md", cwd: task.docPath, semantics: "pi", subject: AGENT });
  assert.equal(inside.allow, true, `~ 指向自己工作区必须允许：${JSON.stringify(inside)}`);
  assert.equal(readPathVerdict({ home, cwd: task.docPath, toolName: "read", raw: "~/tw/t1.md", subject: AGENT }), undefined);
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
  const verdict = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: join(task.path, "repo", "x.md"), cwd: task.path, semantics: "pi", subject: AGENT });
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
  assert.match(verdict.reason, /符号链接/);
  // 正对照：同一 Task 的文档工作区不受影响
  const toDoc = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: join(task.docPath, "x.md"), cwd: task.docPath, semantics: "pi", subject: AGENT });
  assert.equal(toDoc.allow, true, JSON.stringify(toDoc));
});

test("T3 E1 正对照：`<taskDir>/repo` 软链 → 另一块盘上本 Task 的注册工作区 → 允许", async () => {
  const home = await gitHome();
  const task = await newTask();
  const repo = await makeRepo(task);
  const otherDisk = join(base, "other-disk-repo-T3");
  await mkdir(otherDisk, { recursive: true });
  await git(otherDisk, ["init", "-q", "-b", "main"]);
  await writeFile(join(otherDisk, ".lifeos-worktree.json"), JSON.stringify({ kind: "project", taskId: task.id }), "utf8");
  await rm(repo, { recursive: true, force: true });
  await symlink(otherDisk, repo);
  resetWriteGuardCaches();
  const verdict = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: join(repo, "x.ts"), cwd: task.path, semantics: "pi", subject: AGENT });
  assert.equal(verdict.allow, true, `指向本 Task 注册工作区的软链必须允许：${JSON.stringify(verdict)}`);
});

/* ───────────────────────── 0008 修订回归（reviewer 0003 D1–D5） ───────────────────────── */

test("D1 Pi 的 landing 是**词法折叠后**的串：`a/../b/models.json`（a、b 双软链）→ 拒", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const cwd = task.docPath;
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  await mkdir(join(cwd, "deeper", "inner"), { recursive: true });
  await symlink(join(cwd, "deeper", "inner"), join(cwd, "a"));
  await symlink(join(home, "config"), join(cwd, "b"));
  const raw = "a/../b/models.json";
  const write = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw, cwd, semantics: "pi", subject: AGENT });
  assert.equal(write.allow, false, `写侧必须拒：${JSON.stringify(write)}`);
  const read = readPathVerdict({ home, cwd, toolName: "read", raw, subject: AGENT });
  assert.equal(read?.block, true, `读侧必须拒：${JSON.stringify(read)}`);
});

test("D2 shell token 不剥 `@`：`cat @leak` / `> @leak`（@leak → config 的软链）→ 拒；字面 `@` 文件仍允许", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const cwd = task.docPath;
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  await symlink(join(home, "config", "models.json"), join(cwd, "@leak"));
  const read = bashReadVerdict({ home, cwd, command: "cat @leak", subject: AGENT });
  assert.equal(read?.block, true, `shell 里 @leak 是字面文件名：${JSON.stringify(read)}`);
  const write = await decideBash({ home, scope: ctx, taskId: task.id, command: "printf PWNED > @leak", cwd, subject: AGENT });
  assert.equal(write.allow, false, `写穿 @leak 必须拒：${JSON.stringify(write)}`);
  // 正对照：字面文件名（不是软链）在 Task 工作区里 → 读写都允许
  await writeFile(join(cwd, "@note"), "hi\n");
  assert.equal(bashReadVerdict({ home, cwd, command: "cat @note", subject: AGENT }), undefined);
  const literal = await decideBash({ home, scope: ctx, taskId: task.id, command: "printf hi > @note2", cwd, subject: AGENT });
  assert.equal(literal.allow, true, JSON.stringify(literal));
});

test("D3 /api/fs 走同一入口：guest 经授权目录里的软链读受保护文件 → BLOCKED；普通文件放行", async () => {
  const home = await gitHome();
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const project = join(base, "granted-project-d3");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "app.ts"), "export const ok = 1;\n");
  await symlink(join(home, "config", "models.json"), join(project, "leak.json"));
  const scope = { owner: false, roots: [project], subject: GUEST };
  const blocked = await readContent(join(project, "leak.json"), scope);
  assert.equal(blocked.code, "forbidden", `经软链读受保护文件必须 BLOCKED：${JSON.stringify(blocked)}`);
  const allowed = await readContent(join(project, "app.ts"), scope);
  assert.ok(typeof allowed.content === "string" && allowed.content.includes("export"), JSON.stringify(allowed));
});

test("D4 canonical 路径 + 未规范化 home：`display===real` 也不跳过第二遍（两个基准先 realpath）→ 拒", async () => {
  const home = await gitHome();
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const real = realPathOf(join(home, "config", "models.json"));
  assert.ok(real !== undefined, "夹具必须解析得到真实落点");
  // 直接构造 display === real 的入口（绕过原文兜底）：旧实现的短路会在这里放行
  const decision = decideEntryPath(AGENT, "read", { display: real, real }, { home });
  assert.equal(decision.allowed, false, JSON.stringify(decision));
  // 正对照：同一基准下、不在受保护形的路径 → 允许
  const plain = join(home, "projects", "lifeos", "knowledge", "x.md");
  const realPlain = realPathOf(plain);
  assert.ok(realPlain !== undefined);
  assert.equal(decideEntryPath(AGENT, "read", { display: realPlain, real: realPlain }, { home }).allowed, true);
});

test("D5 bash 裸名 token：`cd ~ && cat .netrc` → 拒；`cat hello.txt` → 允许", async () => {
  const home = await gitHome();
  await writeFile(join(osHome, ".netrc"), "NETRC-SECRET\n");
  await writeFile(join(osHome, "hello.txt"), "hi\n");
  const denied = bashReadVerdict({ home, cwd: base, command: "cd ~ && cat .netrc", subject: AGENT });
  assert.equal(denied?.block, true, `裸名 .netrc 也必须判：${JSON.stringify(denied)}`);
  const allowed = bashReadVerdict({ home, cwd: base, command: "cd ~ && cat hello.txt", subject: AGENT });
  assert.equal(allowed, undefined, JSON.stringify(allowed));
});

test("T4 NFD 文件名：realpath.native 归一化后同落点（工作区允许）", async (t) => {
  const home = await gitHome();
  const task = await newTask();
  const nfc = "caf\u00e9.md";
  const nfd = "cafe\u0301.md";
  await writeFile(join(task.docPath, nfd), "x\n");
  const viaNfc = realPathOf(join(task.docPath, nfc));
  const viaNfd = realPathOf(join(task.docPath, nfd));
  if (viaNfc === undefined || viaNfc !== viaNfd) {
    t.skip("文件系统不做 Unicode 归一化");
    return;
  }
  assert.equal(readPathVerdict({ home, cwd: task.docPath, toolName: "read", raw: nfc, subject: AGENT }), undefined);
  const write = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: nfc, cwd: task.docPath, semantics: "pi", subject: AGENT });
  assert.equal(write.allow, true, JSON.stringify(write));
});

/* ───────────────────────── 复检回归（reviewer 0003 第二轮：N1/N2/N4） ───────────────────────── */

test("N1 bash logical PWD：`cd link && cd ..` 后 `cat leak` / 写 `leak` → 拒；`cd sub && cd ..` 正对照允许", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const cwd = task.docPath;
  await mkdir(join(cwd, "sub", "inner"), { recursive: true });
  await symlink(join(cwd, "sub", "inner"), join(cwd, "link"));
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  await symlink(join(home, "config", "models.json"), join(cwd, "leak"));
  await writeFile(join(cwd, "doc.md"), "ok\n");
  const read = bashReadVerdict({ home, cwd, command: "cd link && cd .. && cat leak", subject: AGENT });
  assert.equal(read?.block, true, `读穿 logical cd 必须拒：${JSON.stringify(read)}`);
  const write = await decideBash({ home, scope: ctx, taskId: task.id, command: "cd link && cd .. && printf x > leak", cwd, subject: AGENT });
  assert.equal(write.allow, false, `写穿 logical cd 必须拒：${JSON.stringify(write)}`);
  // 正对照：普通目录进出后读/写自己的工作区文件 → 允许
  assert.equal(bashReadVerdict({ home, cwd, command: "cd sub && cd .. && cat doc.md", subject: AGENT }), undefined);
  const okWrite = await decideBash({ home, scope: ctx, taskId: task.id, command: "cd sub && cd .. && printf x > doc2.md", cwd, subject: AGENT });
  assert.equal(okWrite.allow, true, JSON.stringify(okWrite));
});

test("N2 semantics 必填且缺省 fail-closed（不默认 pi）", async () => {
  const home = await gitHome();
  const task = await newTask();
  const omitted = resolveEntryPathOf("@/nowhere/x", home);
  assert.equal(omitted.real, undefined, "省略 semantics 必须 fail-closed");
  assert.match(omitted.reason, /语义未声明/, omitted.reason);
  const explicitUndefined = resolveEntryPathOf("@/nowhere/x", home, { semantics: undefined });
  assert.equal(explicitUndefined.real, undefined, "{semantics:undefined} 必须 fail-closed");
  const write = await decideWriteEntry({ home, scope: ctx, taskId: task.id, raw: "@/nowhere/x", cwd: task.docPath, subject: AGENT });
  assert.equal(write.allow, false, "decideWriteEntry 省略 semantics 必须 DENY");
  assert.match(write.reason, /语义未声明/, write.reason);
});

test("N4 display 那遍用同形基准：display 受保护 / real 允许 → 拒；real 受保护 / display 允许 → 拒（side=real）", async () => {
  const home = await gitHome();
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const allowedReal = realPathOf(join(home, "projects", "lifeos", "knowledge", "ok.md"));
  assert.ok(allowedReal !== undefined);
  const displayDenied = decideEntryPath(AGENT, "read", { display: join(home, "config", "models.json"), real: allowedReal }, { home });
  assert.equal(displayDenied.allowed, false, "display 受保护、real 允许 → 仍必须拒（不得靠 real 兜）");
  assert.equal(displayDenied.side, "display");
  const realProtected = realPathOf(join(home, "config", "models.json"));
  assert.ok(realProtected !== undefined);
  const realDenied = decideEntryPath(AGENT, "read", { display: join(home, "projects", "lifeos", "knowledge", "ok.md"), real: realProtected }, { home });
  assert.equal(realDenied.allowed, false);
  assert.equal(realDenied.side, "real");
});

/* ───────────────────────── 第三轮复检（M1/M2：命令状态机 + 默认拒绝未知） ───────────────────────── */

test("M1 写：`mkdir d && ln -s <protected> d/x && cd d && printf > x` → 拒（mkdir 建出的目录可被 cd 认）", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const cwd = task.docPath;
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  const command = `mkdir d && ln -s "${join(home, "config", "models.json")}" d/x && cd d && printf PWNED > x`;
  const verdict = await decideBash({ home, scope: ctx, taskId: task.id, command, cwd, subject: AGENT });
  assert.equal(verdict.allow, false, JSON.stringify(verdict));
  // 正对照：同一结构、目标在自己工作区 → 允许（不得误伤）
  const ok = await decideBash({ home, scope: ctx, taskId: task.id, command: "mkdir d && cd d && printf hi > note", cwd, subject: AGENT });
  assert.equal(ok.allow, true, JSON.stringify(ok));
});

test("M1 读：`mkdir d && cd d && cat ../leak` → 拒；`cd d && cat ../doc.md` 正对照允许", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const cwd = task.docPath;
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  await symlink(join(home, "config", "models.json"), join(cwd, "leak"));
  await writeFile(join(cwd, "doc.md"), "ok\n");
  const read = bashReadVerdict({ home, cwd, command: "mkdir d && cd d && cat ../leak", subject: AGENT });
  assert.equal(read?.block, true, JSON.stringify(read));
  assert.equal(bashReadVerdict({ home, cwd, command: "mkdir d && cd d && cat ../doc.md", subject: AGENT }), undefined);
});

test("M2 pushd/popd/cd -：状态同款更新 → `pushd d && cat ../leak` 拒；`popd` / `cd -` 回工作区允许", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const cwd = task.docPath;
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  await mkdir(join(cwd, "d"), { recursive: true });
  await symlink(join(home, "config", "models.json"), join(cwd, "leak"));
  await writeFile(join(cwd, "doc.md"), "ok\n");
  for (const command of ["pushd d && cat ../leak", "pushd d >/dev/null && cat ../leak"]) {
    assert.equal(bashReadVerdict({ home, cwd, command, subject: AGENT })?.block, true, command);
  }
  // 正对照：pushd 后 popd 回原目录、cd - 回 OLDPWD → 读自己的工作区文件允许
  assert.equal(bashReadVerdict({ home, cwd, command: "pushd d && popd && cat doc.md", subject: AGENT }), undefined);
  assert.equal(bashReadVerdict({ home, cwd, command: "pushd d >/dev/null && popd && cat doc.md", subject: AGENT }), undefined);
  // 重定向不是参数：`pushd d >/dev/null` 必须被建模（ok:true），不能因为多一个 token 就 fail-closed
  assert.equal(walkCommand({ command: "pushd d >/dev/null && popd", cwd: join(home, "tmp") }).ok, true);
  assert.equal(bashReadVerdict({ home, cwd, command: "cd d && cd - && cat doc.md", subject: AGENT }), undefined);
  // 同一状态机也判写：pushd 后写穿链接 → 拒
  const write = await decideBash({ home, scope: ctx, taskId: task.id, command: "pushd d && printf PWNED > ../leak", cwd, subject: AGENT });
  assert.equal(write.allow, false, JSON.stringify(write));
});

test("R-fail-closed：认不出来的构造 → DENY（子 shell / 命令替换 / 反引号 / eval / source / 未建模 cd 变体）", async () => {
  const home = await gitHome();
  const task = await newTask();
  const cwd = task.docPath;
  const commands = [
    "( cd / ; cat x )",
    "echo $(cat x)",
    "echo `cat x`",
    "eval 'cat x'",
    "source ./x.sh",
    ". ./x.sh",
    "exec cat x",
    'D=/; cd "$D"',
    "for d in a; do cd $d; done",
  ];
  for (const command of commands) {
    const read = bashReadVerdict({ home, cwd, command, subject: AGENT });
    const write = await decideBash({ home, scope: ctx, taskId: task.id, command, cwd, subject: AGENT });
    assert.equal(read?.block, true, `读守卫必须拒：${command}`);
    assert.equal(write.allow, false, `写守卫必须拒：${command}`);
  }
  // 不误伤：普通命令照常放行
  assert.equal(bashReadVerdict({ home, cwd, command: "ls -la && echo hi && grep -r x .", subject: AGENT }), undefined);
  const plain = await decideBash({ home, scope: ctx, taskId: task.id, command: "echo hi > note.md", cwd, subject: AGENT });
  assert.equal(plain.allow, true, JSON.stringify(plain));
});

test("R-fail-closed 活性：状态机对未建模构造给出 ok:false（摘掉判定即变 ok:true）", () => {
  assert.equal(walkCommand({ command: "( cd / ; cat x )", cwd: "/" }).ok, false);
  assert.equal(walkCommand({ command: "echo $(cat x)", cwd: "/" }).ok, false);
  assert.equal(walkCommand({ command: "eval 'cat x'", cwd: "/" }).ok, false);
  assert.equal(walkCommand({ command: 'cd "$D"', cwd: "/" }).ok, false);
  // 正对照：可建模的命令 ok:true
  assert.equal(walkCommand({ command: "mkdir d && cd d && echo hi > note", cwd: "/tmp" }).ok, true);
});

test("S5 状态更新只有一处：logicalPwd/physicalCwd/createdDirs/createdLinks 只在 command-walk.ts 被赋值", async () => {
  const files = (await tsFilesOf(srcRoot)).filter((file) => !file.endsWith("/command-walk.ts"));
  const offenders = [];
  for (const file of files) {
    const code = codeOf(await readFile(file, "utf8"));
    if (/\b(logicalPwd|physicalCwd)\s*=[^=]/.test(code)) offenders.push(`${file}: 直接改 cwd 状态`);
    if (/\b(createdDirs|createdLinks|dirStack)\.(push|pop|splice)\(/.test(code)) offenders.push(`${file}: 直接改状态集合`);
  }
  assert.deepEqual(offenders, [], "命令状态只允许在 command-walk.ts 里更新");
  const tool = await sourceOf("tool-guard.ts");
  const write = await sourceOf("write-guard.ts");
  assert.match(tool, /walkCommand\(/, "读守卫必须用同一个状态机");
  assert.match(write, /walkCommand\(/, "写守卫必须用同一个状态机");
});

/* ───────────────────────── 用户拍板收口（2026-12-23）：四件正常场景 + 不追完备 ───────────────────────── */

test("N-normal 正常场景不被误伤：ls / git status / pnpm test / mkdir d && cd d && echo > f 全允许", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const cwd = task.docPath;
  for (const command of ["ls", "git status", "pnpm test", "mkdir d && cd d && echo hi > f"]) {
    const read = bashReadVerdict({ home, cwd, command, subject: AGENT });
    const write = await decideBash({ home, scope: ctx, taskId: task.id, command, cwd, subject: AGENT });
    assert.equal(read, undefined, `读守卫不得误伤：${command}`);
    assert.equal(write.allow, true, `写守卫不得误伤：${command} → ${JSON.stringify(write)}`);
  }
});

test("M3-1 常见前缀词递归拆内层：builtin/command/time/!/env/nice/timeout/nohup cd → 判内层", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const cwd = task.docPath;
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  // 真实 bash 里 `cd sub && cat ../leak` 读得到（sub 普通目录，`..` 回 docPath）；前缀词包住 cd 也一样
  await mkdir(join(cwd, "sub"), { recursive: true });
  await symlink(join(home, "config", "models.json"), join(cwd, "leak"));
  const denied = [
    "builtin cd sub && cat ../leak",
    "command cd sub && cat ../leak",
    "time cd sub && cat ../leak",
    "env FOO=1 cd sub && cat ../leak",
    "nice -n 5 cd sub && cat ../leak",
    "timeout 5 cd sub && cat ../leak",
    "nohup cd sub && cat ../leak",
  ];
  for (const command of denied) {
    assert.equal(bashReadVerdict({ home, cwd, command, subject: AGENT })?.block, true, `前缀词内层必须被拆开判：${command}`);
  }
  // 前缀词本身不是“会改变状态”：普通命令照常放行
  for (const command of ["builtin echo hi", "command echo hi", "time echo hi", "env FOO=1 echo hi", "nice -n 5 echo hi", "timeout 5 echo hi", "nohup echo hi", "command -v git"]) {
    assert.equal(bashReadVerdict({ home, cwd, command, subject: AGENT }), undefined, `前缀词不得误伤：${command}`);
  }
});

test("M3-2 cwd 变更目标必须是字面路径：`cd d*` / `cd *` → 拒；`cd d` → 允许", async () => {
  const home = await gitHome();
  const task = await newTask();
  const cwd = task.docPath;
  for (const command of ["cd d*", "cd *", "cd d?", "cd [d]"]) {
    assert.equal(bashReadVerdict({ home, cwd, command, subject: AGENT })?.block, true, `glob 目标必须拒：${command}`);
  }
  await mkdir(join(cwd, "d"), { recursive: true });
  assert.equal(bashReadVerdict({ home, cwd, command: "cd d", subject: AGENT }), undefined);
});

test("M3-3 bash -c 选项按 getopt：`-o pipefail` 不再把 pipefail 当命令串；未知选项拒", async () => {
  const home = await gitHome();
  const task = await newTask();
  await makeRepo(task);
  const cwd = task.docPath;
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "SECRET\n");
  await mkdir(join(cwd, "sub"), { recursive: true });
  await symlink(join(home, "config", "models.json"), join(cwd, "leak"));
  const blocked = bashReadVerdict({ home, cwd, command: "bash -o pipefail -c 'cd sub && cat ../leak'", subject: AGENT });
  assert.equal(blocked?.block, true, `-o 的值不能被当成命令串：${JSON.stringify(blocked)}`);
  assert.equal(bashReadVerdict({ home, cwd, command: "bash --norc -c 'echo hi > note'", subject: AGENT }), undefined);
  const unknown = bashReadVerdict({ home, cwd, command: "bash -z -c 'echo hi'", subject: AGENT });
  assert.equal(unknown?.block, true, "未知选项必须拒（fail-closed）");
  const missing = bashReadVerdict({ home, cwd, command: "bash -c", subject: AGENT });
  assert.equal(missing?.block, true, "-c 缺命令串必须拒");
});

test("M3-4 mkdir 簿记按真实语义：无 -p 父不存在不记；-m 755 的值不被当地址；未知选项拒", async () => {
  const home = await gitHome();
  const rawCwd = await mkdtemp(join(base, "mkdir-cwd-"));
  const cwdBase = realPathOf(rawCwd) ?? rawCwd;     // walkCommand 的 physical cwd 是 realpath 后的
  const noteOf = (command) => {
    const walk = walkCommand({ command, cwd: cwdBase });
    assert.equal(walk.ok, true, JSON.stringify(walk));
    return walk.events.filter((event) => event.kind === "write" && event.segment.includes("printf")).map((event) => event.raw);
  };
  // 无 -p、父不存在 → mkdir 整体失败 → cd 不认 → note 落在 cwd
  assert.deepEqual(noteOf("mkdir nope/child && cd nope/child && printf hi > note"), [join(cwdBase, "note")]);
  // -p → 建出目录 → cd 认 → note 落在 child
  assert.deepEqual(noteOf("mkdir -p nope2/child && cd nope2/child && printf hi > note"), [join(cwdBase, "nope2/child/note")]);
  // -m 755 的 755 不是目录；d3 被认
  const withMode = walkCommand({ command: "mkdir -m 755 d3 && cd d3 && printf hi > note", cwd: cwdBase });
  assert.equal(withMode.ok, true, JSON.stringify(withMode));
  const paths = withMode.events.filter((event) => event.kind === "write").map((event) => event.raw);
  assert.ok(paths.some((path) => path === join(cwdBase, "d3")), `d3 本身是写目标：${JSON.stringify(paths)}`);
  assert.ok(!paths.some((path) => path.includes("/755")), `755 是选项值，不是目录：${JSON.stringify(paths)}`);
  assert.ok(paths.includes(join(cwdBase, "d3/note")), `cd d3 必须被认：${JSON.stringify(paths)}`);
  // 未知选项 → fail-closed
  assert.equal(walkCommand({ command: "mkdir -Z x", cwd: cwdBase }).ok, false);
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

const srcRoot = join(process.cwd(), "src");
const sourceOf = (name) => readFile(join(srcRoot, name), "utf8").then(codeOf);

/** **递归**列出 src 下全部 .ts（N3：之前只 readdir 顶层，44 个子目录里的注入测不到）。 */
async function tsFilesOf(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await tsFilesOf(path));
    else if (entry.name.endsWith(".ts")) out.push(path);
  }
  return out;
}

/** Pi 语义归一化在“除 entry-path.ts 之外”的源码里出现 = 第二处实现（S1 的判据；抽出来给活性自测用）。 */
const FORBIDDEN_PI = [
  { re: /fileURLToPath/, why: "把 file:// 转路径" },
  { re: /file:\/\//, why: "认 file://" },
  { re: /UNICODE_SPACES|\\u00A0/, why: "做 Unicode 空白归一" },
  { re: /startsWith\("@\"\)[\s\S]{0,80}slice\(1\)/, why: "剥前导 @" },
];
function scanPiNormalization(code) {
  return FORBIDDEN_PI.filter(({ re }) => re.test(code)).map(({ why }) => why);
}

/** 按 `realpath.native` 探大小写/归一化等价（reviewer T2：不写死“必须拒”）。 */
const realpathNative = (path) => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};
const equivalentByFs = (left, right) => {
  const resolvedLeft = realpathNative(left);
  return resolvedLeft !== undefined && resolvedLeft === realpathNative(right);
};

test("S1 入口解析只有一处：外部串→文件操作的模块都导同一解析器；Pi 语义全仓（递归）只在 entry-path.ts", async () => {
  const entry = await sourceOf("entry-path.ts");
  assert.match(entry, /fileURLToPath/, "entry-path.ts 必须把 file:// 转路径");
  assert.match(entry, /startsWith\("@\"\)/, "entry-path.ts 必须剥前导 @（Pi 的 stripAtPrefix）");
  assert.match(entry, /UNICODE_SPACES/, "entry-path.ts 是 Unicode 空白归一的唯一实现");
  // 0008 修订 D3/S1：范围 = **所有**「把外部串变成文件操作」的模块（不只看两个守卫）。
  for (const name of ["tool-guard.ts", "write-guard.ts", "fs.ts"]) {
    const code = await sourceOf(name);
    assert.match(code, /from "\.\/entry-path\.ts"/, `${name} 必须导同一入口解析器（D3：fs.ts 曾漏掉）`);
  }
  // **N3：递归全仓**（之前只 readdir 顶层，src/authorize/path.ts 这类子目录里的第二处实现测不到）。
  const files = (await tsFilesOf(srcRoot)).filter((file) => !file.endsWith("/entry-path.ts"));
  assert.ok(files.some((file) => file.endsWith(join("authorize", "path.ts"))), "递归扫描必须覆盖子目录");
  const offenders = [];
  for (const file of files) {
    const reasons = scanPiNormalization(codeOf(await readFile(file, "utf8")));
    if (reasons.length > 0) offenders.push(`${file.slice(process.cwd().length + 1)}: ${reasons.join("、")}`);
  }
  assert.deepEqual(offenders, [], "Pi 语义归一化只允许出现在 entry-path.ts");
});

test("S1b 活性：扫描器能认出注入（合成样本 + 递归覆盖）", async () => {
  assert.deepEqual(scanPiNormalization("export const x = 1;\n"), [], "干净源码不应报");
  assert.deepEqual(scanPiNormalization('import { fileURLToPath } from "node:url";'), ["把 file:// 转路径"],
    "注入 fileURLToPath 的样本必须被报出（N3 的机器判据）");
  assert.deepEqual(scanPiNormalization('export function piLandingPathOf() {}'), [], "函数名本身不是归一化：靠内容拦");
  const files = await tsFilesOf(srcRoot);
  assert.ok(files.length > 100, `递归扫描应覆盖 100+ 个 .ts（实际 ${files.length}）`);
  assert.ok(files.some((file) => file.endsWith(join("authorize", "path.ts"))));
});

test("S2 真实落点只有一处：realpath 只在 real-path.ts；三个入口模块必须用入口解析", async () => {
  const real = await sourceOf("real-path.ts");
  assert.match(real, /realpathSync\.native/, "真实落点必须用 realpath.native（FS 语义，不做字符串小写化）");
  for (const name of ["tool-guard.ts", "write-guard.ts", "fs.ts", "entry-path.ts"]) {
    const code = await sourceOf(name);
    assert.doesNotMatch(code, /realpathSync|realpathCallback|realpath\(/, `${name} 不得自己解析真实落点`);
  }
  const tool = await sourceOf("tool-guard.ts");
  assert.match(tool, /resolveEntryPathOf\(/, "读守卫必须走入口解析");
  assert.match(tool, /decideEntryPath\(/, "读守卫必须走 display+real 双判");
  const write = await sourceOf("write-guard.ts");
  assert.match(write, /resolveEntryPathOf\(/, "写入口必须走入口解析");
  assert.match(write, /decideEntryPath\(/, "写守卫必须走 display+real 双判");
  const fsCode = await sourceOf("fs.ts");
  assert.match(fsCode, /resolveLocalEntry\(/, "/api/fs 必须走入口解析（D3）");
  assert.match(fsCode, /decideEntryPath\(/, "/api/fs 必须走 display+real 双判（D3）");
});

test("S4 同一份规范化只有一处实现：Pi 与 shell 的 landing 都只在 entry-path.ts 定义", async () => {
  const files = (await tsFilesOf(srcRoot)).filter((file) => !file.endsWith("/entry-path.ts"));
  for (const file of files) {
    const code = codeOf(await readFile(file, "utf8"));
    assert.doesNotMatch(code, /export function (pi|shell)LandingPathOf/, `${file} 不得另定义一套 landing`);
  }
  const entry = await sourceOf("entry-path.ts");
  assert.match(entry, /export function piLandingPathOf/);
  assert.match(entry, /export function shellLandingPathOf/);
});

test("S3 类型约束：decideWrite 的入参是 brand RealPath，且只有 decideWriteEntry 能构造调用", async () => {
  const write = await sourceOf("write-guard.ts");
  assert.match(write, /decideWrite\(input: \{[\s\S]{0,2000}?real: RealPath/, "decideWrite 必须收 RealPath（brand 只能由 realPathOf 产出）");
  assert.match(write, /target: string;[\s\S]{0,2000}?real: RealPath/, "target 只是展示路径，real 才是判据输入");
  const calls = write.match(/\bdecideWrite\(/g) ?? [];
  assert.equal(calls.length, 2, `decideWrite( 只应出现在定义 + decideWriteEntry（现在 ${calls.length} 处）——新增入口必须走 entry 解析`);
});
