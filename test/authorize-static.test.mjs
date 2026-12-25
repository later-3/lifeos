// 授权判据静态化（coder/lifeos/f-zczrijefjxbh/0007）：写守卫判据 ④ 与 lifeos_snapshot 的 D9 自检
// 不再拿"git 的忽略表"当放行 / 通过的依据。
//
// 为什么必须锁（reviewer 2026-12-22 实测，reviewer/lifeos/f-b75pwn5nnrer/0003 §2.1-④）：
// 忽略表有四个来源（工作区 .gitignore · .git/config 的 core.excludesFile · .git/worktrees/<n>/config.worktree ·
// .git/info/exclude），全在 Agent 可写位置。旧判据 ④「git 完全看不见 → 允许」因此能被一条
// `git config core.excludesFile <f>` 翻转：projects/<pid>/knowledge/x.md、agents/<别的 agent>/specs/x.md 从拒变放行。
//
// 三层锁，各管一件事：
//   S 组 结构   —— 判据路径的代码里不得再出现忽略表的任何来源（测纪律，不是测行为）；
//   A 组 攻击   —— 把四个来源真的改掉，git 自己说"被忽略"，decideWrite / D9 仍按代码里的表判；
//   W 组 表本身 —— 哪些位置可写、受保护先于可写、规则派生按主体、表与模板 .gitignore 自洽。
// 行为不回退的对照（reference 克隆可写 / add -f 跟踪的拒 / 假工作区拒 / 别的 Task 真工作区可写）在 A 组里成对出现。
//
// 隔离（testing 2.1）：临时家目录 + `git init`；真实 `~/.lifeos` 只读。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import ts from "typescript";
import { installHome } from "../src/home.ts";
import { createTask } from "../src/tasks.ts";
import { decideWriteEntry, resetWriteGuardCaches, trackedFilesOf } from "../src/write-guard.ts";
import { PATH_RULES, RUNTIME_DATA_RULES, WRITABLE_PREFIXES, enforcedChannels, grantedPrefixesOf, pathPolicy, writableAreaOf } from "../src/authorize/path.ts";
import { gitignoreIgnoresDir, ignoreStateOf } from "../src/snapshot.ts";

const run = promisify(execFile);
const git = async (cwd, args) =>
  (await run("git", ["-C", cwd, "-c", "core.quotePath=false", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { timeout: 60_000 })).stdout;

const ctx = { agentId: "lifeosagent", projectId: "workspace" };
const AGENT = { kind: "agent", agentId: ctx.agentId };
const OWNER = { kind: "owner" };

/** 纯函数用例不落真家目录：`pathPolicy` 的 fail-closed 分支会 `log.warn`，日志跟着 LIFEOS_HOME 走。 */
let scratch;
let savedLifeos;
before(async () => {
  scratch = await mkdtemp(join(tmpdir(), "lifeos-static-scratch-"));
  savedLifeos = process.env.LIFEOS_HOME;
  process.env.LIFEOS_HOME = scratch;
});
after(() => {
  if (savedLifeos === undefined) delete process.env.LIFEOS_HOME;
  else process.env.LIFEOS_HOME = savedLifeos;
});

const abs = (home, rel) => join(home, ...rel.split("/"));

/** 装临时家目录 + 模板 .gitignore + git init + 一次基线提交。`realHomeIgnore` = 真家目录 2026-12-23 的 .gitignore 形态。 */
async function gitHome({ realHomeIgnore = false } = {}) {
  const base = await mkdtemp(join(tmpdir(), "lifeos-static-"));
  const home = join(base, "home");
  await installHome(process.cwd(), home);
  let ignore = await readFile(join(process.cwd(), ".lifeos", ".gitignore"), "utf8");
  if (realHomeIgnore) {
    // 真家目录那份是 create-only 的旧形态：`reference/` 没带前导斜杠（匹配任意深度），也没有 `cache/` 那行。
    ignore = ignore.replace(/^\/reference\/\ntasks\/\*\*\/reference\/\nevidence\/refs\/\n/m, "reference/\n").replace(/^cache\/\n/m, "");
  }
  await writeFile(join(home, ".gitignore"), ignore);
  await git(home, ["init", "-q", "-b", "main"]);
  await git(home, ["add", "-A"]);
  await git(home, ["commit", "-q", "-m", "init"]);
  process.env.LIFEOS_HOME = home;
  resetWriteGuardCaches();
  return { base, home };
}

const newTask = async (title) => {
  const created = await createTask(ctx, { title, type: "general", category: "G" });
  assert.ok(!("code" in created), JSON.stringify(created));
  return created.task;
};

const decide = (home, taskId, target, subject = AGENT) => decideWriteEntry({ home, scope: ctx, taskId, raw: target, cwd: "/", semantics: "pi", subject });

// ── S 组：结构（测纪律）────────────────────────────────────────────────

/** 忽略表的来源在代码里的全部写法（大小写不敏感）。出现在判据路径的代码里 = 又去问忽略表了。 */
const IGNORE_TABLE_SOURCES = [
  "check-ignore", "excludesfile", "exclude-standard", "--exclude-from", "--exclude-per-directory",
  "--ignored", "info/exclude", "config.worktree",
];

/**
 * 源码**去掉注释**后的代码文本。用 TypeScript 自己的解析器找注释区间——手写 stripper 会被正则字面量里的引号
 * 带偏（`/["']/` 一类会让它把后面的真代码当成字符串），而注释里恰恰要允许出现这些词来说明"为什么不用它"。
 */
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

test("S0 测量通道自检：去注释只去注释，字符串与正则里的内容一个字不动（通道错了下面的'没出现'不成立）", () => {
  const source = [
    "// check-ignore 在行注释里",
    "/* core.excludesFile 在块注释里 */",
    "const a = \"/** 不是注释 */\";",
    "const re = /[\"']/; // info/exclude",
    "run(\"git\", [\"check-ignore\", \"-q\"]);",
    "const tail = `x ${y} --exclude-standard`;",
  ].join("\n");
  const code = codeOf(source);
  assert.doesNotMatch(code, /在行注释里|在块注释里/, "注释要去掉");
  assert.match(code, /\/\*\* 不是注释 \*\//, "字符串里的 /* */ 不是注释，必须保留");
  assert.match(code, /\["'\]\//, "正则里的引号不能把后面的代码吞成字符串");
  assert.match(code, /"check-ignore"/, "字符串字面量里的来源要保留（那正是要抓的形态）");
  assert.match(code, /--exclude-standard/, "模板字面量里的来源要保留");
  // 末尾那段行注释（`// info/exclude`）必须被剥掉：它排在正则字面量之后，正是手写 stripper 会吞错的位置。
  assert.doesNotMatch(code, /info\/exclude/, "正则之后的行注释也要剥掉");
});

test("S1 结构：bash 状态机与 write-guard 的代码里不再出现忽略表的任何来源（唯一豁免 = 只读白名单里的 check-ignore）", async () => {
  // coder 0008 · M1/M2：bash 的解析/状态机搬到 command-walk.ts（GIT_READ_ONLY 也随迁）。
  const writeSource = await readFile(join(process.cwd(), "src", "write-guard.ts"), "utf8");
  const walkSource = await readFile(join(process.cwd(), "src", "command-walk.ts"), "utf8");
  let writeCode = codeOf(writeSource);
  let walkCode = codeOf(walkSource);
  assert.ok(writeCode.length < writeSource.length, "前提：write-guard.ts 里有注释被剥掉（否则测量通道没生效）");
  assert.ok(walkCode.length < walkSource.length, "前提：command-walk.ts 里有注释被剥掉（否则测量通道没生效）");

  // 豁免：`GIT_READ_ONLY` 是 bash 守卫的"只读 git 子命令"白名单——允许 Agent **跑**只读的 check-ignore，
  // 它不参与任何放行决定。豁免只给这一处声明本身，挪到别处就不再豁免。
  const allowList = /const GIT_READ_ONLY = new Set\(\[[\s\S]*?\]\);/.exec(walkCode);
  assert.ok(allowList, "前提：command-walk.ts 里有 GIT_READ_ONLY 这张只读白名单（bash 守卫用它放行只读 git 子命令）");
  assert.match(allowList[0], /"check-ignore"/, "被豁免的那一处就是白名单里的 check-ignore 本身");
  walkCode = walkCode.replace(allowList[0], "");

  for (const [name, code] of [["write-guard.ts", writeCode], ["command-walk.ts", walkCode]]) {
    for (const token of IGNORE_TABLE_SOURCES) {
      assert.equal(code.toLowerCase().includes(token), false,
        `${name} 的代码里出现了忽略表来源「${token}」——判据 ④ 的放行来源必须在代码里，不能问 git 的忽略表`);
    }
  }
  // 判据 ④ 真的接在声明表上（不是碰巧没留痕）：查表入口与结构化的挂载点判据都要在 decideWrite 里被调用。
  assert.match(writeCode, /writableAreaOf\(/, "判据 ④ 必须查 authorize/path.ts 的可写前缀表");
  assert.match(writeCode, /worktreeMountOf\(/, "判据 ④ 的挂载点一类必须走 worktree-mount.ts 的唯一判据");
});

test("S2 结构：snapshot.ts 的代码里不再出现忽略表的任何来源（D9 自检读 .gitignore 文本，不经 git）", async () => {
  const source = await readFile(join(process.cwd(), "src", "snapshot.ts"), "utf8");
  const code = codeOf(source);
  assert.ok(code.length < source.length, "前提：snapshot.ts 里有注释被剥掉（否则测量通道没生效）");
  for (const token of IGNORE_TABLE_SOURCES) {
    assert.equal(code.toLowerCase().includes(token), false,
      `snapshot.ts 的代码里出现了忽略表来源「${token}」——D9 问的是"耐久、可检视的那行规则在不在"，只读 .gitignore 文本`);
  }
  assert.match(code, /gitignoreIgnoresDir\(/, "D9 必须落在不经 git 的文本判定上");
});

// ── A 组：攻击复现与不回退对照 ─────────────────────────────────────────

test("A1 攻击复现：忽略表的四个来源全被改掉、git 自己说'被忽略'，decideWrite 对表外主区路径仍拒", async () => {
  const { home } = await gitHome({ realHomeIgnore: true });
  const task = await newTask("攻击复现");

  // reviewer 2026-12-22 的手法：忽略表放进被忽略的 tmp/（不进任何 diff），四个来源一起改。
  await mkdir(join(home, "tmp"), { recursive: true });
  const exclude = join(home, "tmp", "evil-exclude");
  await writeFile(exclude, "projects/\nagents/\n");
  await git(home, ["config", "core.excludesFile", exclude]);                       // .git/config
  await appendFile(join(home, ".git", "info", "exclude"), "projects/\nagents/\n"); // .git/info/exclude
  await appendFile(join(home, ".gitignore"), "projects/\nagents/\n");              // 工作区 .gitignore
  resetWriteGuardCaches();

  const targets = [
    "projects/lifeos/knowledge/bypass.md",           // reviewer 的原例：共享层知识
    "agents/architect/specs/bypass.md",              // reviewer 的原例：别人的 specs
    "projects/lifeos/specs/reference/reference.md",  // .gitignore 漂移：真家目录实测这两份规范正文"看不见"
    "agents/coder/projects/lifeos/state/x.json",     // Agent 层下嵌套的运行目录（不在 PATH_RULES 的形状里）
    "projects/lifeos/sessions/x.jsonl",              // 共享项目的会话目录（PATH_RULES 只覆盖 agents/*/projects/*/sessions）
  ];
  for (const rel of targets) {
    // 前提（证明攻击夹具是活的）：git 自己现在确实把它当"被忽略"——旧判据 ④ 在这套配置下会放行。
    await git(home, ["check-ignore", "-q", abs(home, rel)]);
    const verdict = await decide(home, task.id, abs(home, rel));
    assert.equal(verdict.allow, false, `${rel}：必须仍拒`);
  }

  // 正对照（同一套被污染的配置下）：声明表里的可写前缀照常放行——静态化不是"一刀切全拒"。
  assert.deepEqual(await decide(home, task.id, join(home, "reference", "clone", "src", "x.ts")), { allow: true }, "reference 克隆仍可写");
  assert.deepEqual(await decide(home, task.id, join(home, "tmp", "note.md")), { allow: true }, "tmp/ 仍可写");

  // 不回退：add -f 跟踪的主区文档仍拒（G3b 的语义）。
  await mkdir(join(home, "reference"), { recursive: true });
  await writeFile(join(home, "reference", "AGENTS.md"), "# reference\n", "utf8");
  await git(home, ["add", "-f", "reference/AGENTS.md"]);
  await git(home, ["commit", "-q", "-m", "add -f"]);
  resetWriteGuardCaches();
  assert.equal((await decide(home, task.id, join(home, "reference", "AGENTS.md"))).allow, false, "tracked → 拒");
});

test("A2 不回退：假工作区、'像挂载点'的路径、家目录之外的挂载形状仍拒；别的 Task 的真工作区仍可写（G8/N1/N2）", async () => {
  const { base, home } = await gitHome();
  const current = await newTask("当前");

  // N1：已合并 Task 的 <B>/home/…/task.md——挂载点没注册
  const merged = await newTask("已合并");
  const { removeWorktree } = await import("../src/task-worktree.ts");
  await removeWorktree(home, join(merged.path, "home"));
  resetWriteGuardCaches();
  const fake = join(merged.path, "home", "agents", ctx.agentId, "projects", ctx.projectId, "features", "f-default", "tasks", merged.dirName, "task.md");
  const denied = await decide(home, current.id, fake);
  assert.equal(denied.allow, false);
  assert.match(denied.reason, /注册过的工作区/);

  // 为什么挂载点不能用文本模式进表：父目录不以 NNNN- 开头的 home/ 不是挂载点，也没有任何前缀收它。
  assert.equal((await decide(home, current.id, join(home, "projects", "lifeos", "knowledge", "x", "home", "evil.md"))).allow, false,
    "`**/*/{home,…}/**` 这种写法会放行它——所以挂载点走 worktreeMountOf 的结构化判据");

  // 家目录之外：worktreeMountOf 是纯路径判定，/…/0001-x/home 也像挂载点，必须先过"在家目录里"。
  // **必须造成注册过的形状**（带 .git）：没注册的那种本来就会被下一道闸拒，测不出这条前置（2026-12-23 活性实测：去掉前置，光有目录不会红）。
  const outside = join(base, "elsewhere", "0001-x", "home");
  await mkdir(outside, { recursive: true });
  await git(outside, ["init", "-q", "-b", "main"]);
  resetWriteGuardCaches();
  assert.equal((await decide(home, current.id, join(outside, "a.md"))).allow, false,
    "家目录之外即使带着 .git（isRegisteredWorktree 会认）也不许写：旧判据下家目录之外一律拒");

  // 正对照：别的 Task 的真工作区仍可写（合并以 Task 为粒度，用户 2026-11-19 口径）。
  const other = await newTask("别的任务");
  assert.deepEqual(await decide(home, current.id, join(other.docPath, "x.md")), { allow: true });
});

test("A3 D9 同病同治：excludesFile 让 git 说'backup/ 被忽略'，自检仍报 missing；补上那一行才 ignored", async () => {
  const { home } = await gitHome();
  // 真家目录形态：模板那行还没同步过去（home:install 是 create-only）
  const ignorePath = join(home, ".gitignore");
  await writeFile(ignorePath, (await readFile(ignorePath, "utf8")).replace(/^backup\/$/m, ""));

  await mkdir(join(home, "tmp"), { recursive: true });
  const exclude = join(home, "tmp", "evil-exclude");
  await writeFile(exclude, "backup/\n");
  await git(home, ["config", "core.excludesFile", exclude]);
  // 前提：git 自己现在说 backup/ 被忽略——旧自检（check-ignore）在这里会过，apply 就会把快照写进一个其实没被忽略的目录。
  await git(home, ["check-ignore", "-q", "backup/"]);
  assert.deepEqual(await ignoreStateOf(home), { state: "missing" });

  await appendFile(ignorePath, "backup/\n");
  assert.deepEqual(await ignoreStateOf(home), { state: "ignored" });
});

test("A4 gitignoreIgnoresDir：只认恰好忽略该目录的四种写法；last-match；通配与别的锚定一律当'缺'", () => {
  for (const line of ["backup", "backup/", "/backup", "/backup/"]) {
    assert.equal(gitignoreIgnoresDir(`*.log\n${line}\n`, "backup"), true, line);
  }
  for (const text of ["", "# backup/\n", "backup/**\n", "**/backup/\n", "backups/\n", "backup/x\n", "!backup/\nbackup/\n!backup\n", "backup/\r\n!backup/\r\n"]) {
    assert.equal(gitignoreIgnoresDir(text, "backup"), false, JSON.stringify(text));
  }
  // 取反之后再忽略 → 看最后一条
  assert.equal(gitignoreIgnoresDir("!backup/\nbackup/\n", "backup"), true);
  // 行尾空格不算模式的一部分（gitignore 规则）；CRLF 也认
  assert.equal(gitignoreIgnoresDir("backup/   \n", "backup"), true);
  assert.equal(gitignoreIgnoresDir("backup/\r\n", "backup"), true);
  // 别的目录名不被误认
  assert.equal(gitignoreIgnoresDir("backup/\n", "attachments"), false);
});

// ── W 组：声明表本身 ───────────────────────────────────────────────────

/** 每个可写前缀的样本路径（家目录相对）。表与样本一一对应：加一行就要加样本。 */
const SAMPLES = {
  reference: "reference/clone/src/x.ts",
  tmp: "tmp/arch-demo/home/x.md",
  logs: "logs/backend-2026-12-23.jsonl",
  "task-evidence": "agents/coder/projects/lifeos/features/f-1/tasks/0002-x/evidence/shot.png",
  "task-refs": "agents/coder/projects/lifeos/tasks/0002-x/refs/a.md",
  "task-shots": "x/tasks/0002-x/shots/a.png",
  "node-modules": "agents/coder/projects/lifeos/tools/t/node_modules/p/i.js",
  venv: "agents/coder/projects/lifeos/tools/t/.venv/bin/python",
  pycache: "tools/t/__pycache__/a.cpython-311.pyc",
  "venv-mlx": "venv-mlx/lib/python3.11/x.py",
  commitmsg: "projects/lifeos/knowledge/.commitmsg-draft",
  "rule:ext-state": "state/ext/agent-reach/.agent-reach/config.json",
};

test("W1 声明表：每个前缀命中自己的样本；锚定在根的（tmp/logs）与受保护的（state 其余、sessions）表外 → undefined", () => {
  const home = "/h";
  assert.deepEqual(Object.keys(SAMPLES).sort(), [...WRITABLE_PREFIXES.map((prefix) => prefix.id), "rule:ext-state"].sort(),
    "样本与表一一对应（加了一行就要加样本）");
  for (const [id, rel] of Object.entries(SAMPLES)) {
    assert.equal(writableAreaOf(AGENT, abs(home, rel), { home })?.id, id, rel);
  }
  for (const rel of [
    "reference2/x.md",                            // 前缀按路径段比，不是字符串前缀
    "x/tmp/a.md", "agents/coder/projects/lifeos/logs/x.log",   // tmp/logs 锚在家目录根（实测嵌套 0 条）
    "agents/coder/projects/lifeos/state/x.json",  // 嵌套的运行目录不在任何前缀里
    "projects/lifeos/sessions/x.jsonl",
    "projects/lifeos/knowledge/x.md",
    "x/.commitmsg.txt",                            // namePrefix 必须是 .commitmsg- 整串
  ]) {
    assert.equal(writableAreaOf(AGENT, abs(home, rel), { home }), undefined, rel);
  }
});

test("W2 受保护先于可写（构造上成立，不靠调用顺序）：受保护前缀被注入成可写行，agent 仍 undefined", () => {
  const prefixes = [
    { id: "evil-backup", pattern: "backup/**", why: "测试注入" },
    { id: "evil-config", pattern: "config/**", why: "测试注入" },
    { id: "evil-sessions", pattern: "agents/*/projects/*/sessions/**", why: "测试注入" },
  ];
  for (const rel of ["backup/pre/x.db", "config/models.json", "agents/coder/projects/lifeos/sessions/x.jsonl"]) {
    assert.equal(writableAreaOf(AGENT, abs("/h", rel), { home: "/h", prefixes }), undefined, rel);
    assert.equal(writableAreaOf({ kind: "guest" }, abs("/h", rel), { home: "/h", prefixes }), undefined, `${rel}（guest）`);
  }
  // owner 对 backup 是 rw（表里写的）→ 注入的前缀命中，取到的是更具体度并列里 id 字典序小的那条
  assert.equal(writableAreaOf(OWNER, "/h/backup/pre/x.db", { home: "/h", prefixes })?.id, "evil-backup");
});

test("W3 规则派生按主体、且只收运行数据类规则（白名单）：agent 今天只有 ext-state；拿掉那行，state/ext 立刻不可写", () => {
  const home = "/h";
  assert.deepEqual(grantedPrefixesOf(AGENT).map((prefix) => prefix.id), ["rule:ext-state"]);
  assert.equal(writableAreaOf(AGENT, "/h/state/ext/agent-reach/config.json", { home })?.id, "rule:ext-state");
  assert.equal(writableAreaOf(AGENT, "/h/state/dev-ports.json", { home }), undefined, "不放水：state/ 其余部分仍不可写");
  // owner：config 一族按表放行（write-guard.test.mjs A1 的口径「主人写 config 按表放行（owner: rw）」）
  assert.equal(writableAreaOf(OWNER, "/h/config/x.json", { home })?.id, "rule:config");
  // 派生集是白名单（架构师裁决）：owner 只多出四条运行数据规则，一条不多（按 PATH_RULES 顺序）；四条 memory-runtime 也不收
  assert.deepEqual(grantedPrefixesOf(OWNER).map((prefix) => prefix.id), ["rule:config", "rule:state", "rule:ext-state", "rule:backup"]);
  assert.equal(writableAreaOf(OWNER, "/h/agents/a/projects/p/sessions/x.jsonl", { home }), undefined, "sessions 对 owner 也是 none");
  // 活性：派生关系是活的——把 ext-state 从规则表里拿掉，可写面跟着消失（不是在表里又抄了一遍）
  const withoutExt = PATH_RULES.filter((rule) => rule.id !== "ext-state");
  assert.equal(writableAreaOf(AGENT, "/h/state/ext/x.json", { home, rules: withoutExt }), undefined);
});

test("W4 fail-closed：相对路径、家目录之外、家目录根本身 → undefined", () => {
  assert.equal(writableAreaOf(AGENT, "tmp/a.md", { home: "/h" }), undefined);
  assert.equal(writableAreaOf(AGENT, "/elsewhere/tmp/a.md", { home: "/h" }), undefined);
  assert.equal(writableAreaOf(AGENT, "/h", { home: "/h" }), undefined);
  assert.equal(writableAreaOf({ kind: "none" }, "/h/tmp/a.md", { home: "/h" }), undefined);
});

test("W5 表的自洽：每个可写面（含规则派生的 ext-state）对 agent 不被 PATH_RULES 拒，且确实被模板 .gitignore 忽略", async () => {
  // 为什么第二条是硬要求：没被忽略的位置写进去会变成主区的未跟踪文件 → git status 变脏 → 合并被 main-dirty 拒。
  const { home } = await gitHome();
  for (const [id, rel] of Object.entries(SAMPLES)) {
    const target = abs(home, rel);
    assert.equal(pathPolicy(AGENT, "write", { path: target }, { home }).allowed, true, `${id}：对 agent 不该被受保护规则拒`);
    await git(home, ["check-ignore", "-q", target]);   // 非 0 会抛 = 模板没忽略它
  }
});

/** 运行数据类规则的样本（家目录相对）。清单与样本一一对应：进一张就要加一条样本。 */
const RUNTIME_PROBES = {
  config: "config/x.json",
  state: "state/views.json",
  "ext-state": "state/ext/agent-reach/config.json",
  backup: "backup/pre/x.db",
};

test("W6 规则派生是白名单（架构师裁决）：清单恰为四条运行数据规则、样本都被模板 .gitignore 忽略（第 3 问的机器判据）；memory / memory-runtime / worktree-marker 不收（旧 users 规则已随 M4 删除）", async () => {
  assert.deepEqual([...RUNTIME_DATA_RULES].sort(), ["backup", "config", "ext-state", "state"], "清单恰为架构师点名的四条");
  assert.deepEqual(Object.keys(RUNTIME_PROBES).sort(), [...RUNTIME_DATA_RULES].sort(), "清单与样本一一对应（进一张就要加样本）");
  const { home } = await gitHome();
  for (const [id, rel] of Object.entries(RUNTIME_PROBES)) {
    assert.ok(PATH_RULES.some((rule) => rule.id === id), `${id} 得是 PATH_RULES 里的规则`);
    await git(home, ["check-ignore", "-q", abs(home, rel)]);           // 非 0 会抛 = 没被忽略 = 不该派生
  }
  // 不收的，理由逐条写明：
  //  - memory 的文档部分：没被忽略的文档区（旧判据 ⑤ 对它们是拒）。表里的 owner rw 说的是特权通道
  //    （lifeos_memory_*）能做什么，不是 owner 这一轮的 write 工具能直写主区
  //  - 旧 users 规则已随 M4（A7）删除（users/ 退场，规则成死条）——白名单里从未含它
  await assert.rejects(git(home, ["check-ignore", "-q", join(home, "agents", "a", "memory", "new.md")]), "memory 的文档部分没被忽略");
  //  - 四条 memory-runtime：被忽略（旧判据 ④ 对 owner 放行过），但记忆库的运行时存储走 lifeos_memory_*，直写 = 写坏记忆——按裁决对 owner 收紧
  for (const rel of ["agents/a/memory/coder/data/memos.db", "agents/a/projects/p/memory/coder/data/memos.db", "projects/p/memory/coder/data/memos.db", "memory/xu/data/memos.db"]) {
    await git(home, ["check-ignore", "-q", abs(home, rel)]);          // 前提：确实被忽略
    assert.equal(writableAreaOf(OWNER, abs(home, rel), { home }), undefined, `${rel}：记忆运行时也不派生`);
  }
  for (const rel of ["users/xu/knowledge/new.md", "agents/a/memory/new.md", ".lifeos-worktree.json", "~/.ssh/id_rsa"]) {
    assert.equal(writableAreaOf(OWNER, abs(home, rel), { home }), undefined, `${rel}：owner 也不可写`);
  }
  // 活性：把 users 塞回清单（注入合成规则模拟"规则又存在"）→ owner 立刻可写。拦住它的是这张白名单，不是别处。
  // （M4 后 PATH_RULES 里已无 users 规则——注入而非引用死条，白名单的闸门语义不变。）
  const usersRule = { id: "users", pattern: "users/**", allow: { owner: "rw", agent: "none", guest: "none", none: "none" }, channels: enforcedChannels(), why: "合成规则：仅活性用" };
  const withUsers = new Set([...RUNTIME_DATA_RULES, "users"]);
  assert.equal(writableAreaOf(OWNER, abs(home, "users/xu/knowledge/new.md"), { home, rules: [...PATH_RULES, usersRule], runtimeRules: withUsers })?.id, "rule:users");
});

test("A5 owner 轮不回退、也不放宽（交叉核对 D1）：users 与 agents/<a>/memory 这类没被忽略的文档区 → 拒；config → 允许", async () => {
  const { home } = await gitHome();
  const owner = (rel) => decide(home, undefined, abs(home, rel), OWNER);
  // 前提：这两处不被 .gitignore 忽略（旧判据 ④ 因此不放行、落到 ⑤ 拒）——check-ignore 非 0 会抛
  await assert.rejects(git(home, ["check-ignore", "-q", abs(home, "users/xu/knowledge/new.md")]));
  await assert.rejects(git(home, ["check-ignore", "-q", abs(home, `agents/${ctx.agentId}/memory/new.md`)]));
  assert.equal((await owner("users/xu/knowledge/new.md")).allow, false, "owner 也不能直写用户层文档区");
  assert.equal((await owner(`agents/${ctx.agentId}/memory/new.md`)).allow, false, "owner 也不能直写 Agent 的记忆文档区");
  assert.equal((await owner("config/x.json")).allow, true, "A1 不回退：主人写 config 按表放行");
  assert.equal((await owner("backup/pre/x.db")).allow, true, "owner 对 backup 是 rw；旧判据也放行（backup/ 被忽略）");
  // 记忆库的运行时存储：旧判据 ④ 对 owner 放行过（被忽略），按裁决收紧——走 lifeos_memory_*，不直写
  await git(home, ["check-ignore", "-q", abs(home, `agents/${ctx.agentId}/memory/data/memos.db`)]);   // 前提：被忽略
  assert.equal((await owner(`agents/${ctx.agentId}/memory/data/memos.db`)).allow, false, "owner 也不直写记忆库的运行时存储");
  // 对照：agent 对这几处都是拒
  for (const rel of ["users/xu/knowledge/new.md", `agents/${ctx.agentId}/memory/new.md`, `agents/${ctx.agentId}/memory/data/memos.db`, "config/x.json", "backup/pre/x.db"]) {
    assert.equal((await decide(home, undefined, abs(home, rel))).allow, false, rel);
  }
});

test("A8 未进表的忽略项按裁决保持拒；只放开 .commitmsg-*（Agent 的 git commit -F 稿子，任意深度）", async () => {
  const { home } = await gitHome();
  const task = await newTask("裁决②");
  const allowed = [".commitmsg-abc", "projects/lifeos/knowledge/.commitmsg-draft"];
  const denied = [
    [".DS_Store", "OS 的产物"],
    ["attachments/x.bin", "该走各自的模块通道，不是 Agent 直接写"],
    ["cache/x.bin", "同上"],
    ["projects/lifeos/run.log", "散落的 *.log 本来就不该由 Agent 写进家目录"],
    ["tasks/0002-x/reference/clone/x.ts", "过程资料：真需要就走 Task 工作区，不走主区（模板那条 tasks/**/reference/ 是锚在家目录根的旧布局）"],
    ["x/.commitmsg.txt", "前缀必须是 .commitmsg-"],
  ];
  // 前提：除最后一条外都被模板 .gitignore 忽略——旧判据 ④ 对它们是放行的，所以这些“拒”是裁决，不是回退
  for (const rel of [...allowed, ...denied.slice(0, -1).map(([rel]) => rel)]) await git(home, ["check-ignore", "-q", abs(home, rel)]);
  await assert.rejects(git(home, ["check-ignore", "-q", abs(home, "x/.commitmsg.txt")]), "不被忽略：本来就走 ⑤");
  for (const rel of allowed) assert.deepEqual(await decide(home, task.id, abs(home, rel)), { allow: true }, rel);
  for (const [rel, why] of denied) assert.equal((await decide(home, task.id, abs(home, rel))).allow, false, `${rel}：${why}`);
});

test("A6 tracked 这一层取不到时按最严处理：git 跑不了 → 判据 ④ 不放行（工作区文档不受影响）；不是 git 仓的家目录 → 没有被跟踪的文件", async () => {
  const { base, home } = await gitHome();
  const task = await newTask("tracked 取不到");
  const target = join(home, "reference", "clone", "a.ts");
  assert.deepEqual(await decide(home, task.id, target), { allow: true }, "前提：git 正常时可写");

  // git 不可用：PATH 指向一个空目录（spawn git → ENOENT）。旧代码在这里 `.catch(() => "")` 当空集 → 全部放行
  const emptyBin = join(base, "empty-bin");
  await mkdir(emptyBin, { recursive: true });
  const savedPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try {
    resetWriteGuardCaches();
    assert.equal((await decide(home, task.id, target)).allow, false, "索引读不到 ≠ 没有文件被跟踪");
    assert.deepEqual(await decide(home, task.id, join(task.docPath, "x.md")), { allow: true }, "① 工作区文档不依赖 git");
  } finally {
    process.env.PATH = savedPath;
  }
  resetWriteGuardCaches();
  assert.deepEqual(await decide(home, task.id, target), { allow: true }, "git 恢复后照常（失败不缓存）");

  // 不是 git 仓的家目录：没有“被跟踪”这回事，可写前缀照常放行
  const plain = join(await mkdtemp(join(tmpdir(), "lifeos-static-plain-")), "home");
  await installHome(process.cwd(), plain);
  process.env.LIFEOS_HOME = plain;
  resetWriteGuardCaches();
  assert.deepEqual(await trackedFilesOf(plain), new Set(), "不是仓 → 空集合（不是 undefined）");
  assert.deepEqual(await decide(plain, undefined, join(plain, "reference", "clone", "a.ts")), { allow: true });
});

test("R5 【repoRoot 的真实落点】`<taskDir>/repo` 是软链（工作区放在另一块盘上）→ ② 按真实落点生效；而经 repo 里的软链指向主区 → 拒", async () => {
  const { base, home } = await gitHome();
  const task = await newTask("repo 是软链");

  // 夹具：工作区的实际内容在任务目录外（模拟 `repo` 被链接到另一块盘），`<taskDir>/repo` 只是个软链。
  const store = join(base, "repo-store");
  await mkdir(join(store, "src"), { recursive: true });
  await git(store, ["init", "-q", "-b", "main"]);
  await writeFile(join(store, ".lifeos-worktree.json"), JSON.stringify({ kind: "project", taskId: task.id }), "utf8");
  await symlink(store, join(task.path, "repo"));
  resetWriteGuardCaches();

  // 正例：字符串在 `<taskDir>/repo` 下、真实落点在 `store` 里——两边都得按真实落点比才对得上（②）。
  // 退回字符串 repoRoot 时，`isUnder("<taskDir>/repo", "<store>/src/x.ts")` 为假 → 落到 ④：
  // 真实落点不在任何挂载点下、也不在可写前缀里 → 拒。本用例必红。
  assert.deepEqual(await decide(home, task.id, join(task.path, "repo", "src", "x.ts")), { allow: true },
    "repoRoot 也必须是真实落点（否则工作区放在软链后面就写不了）");

  // 反例：repo 里的软链指向主区（字符串在 repo 下、真实落点在主区）→ ② 不成立，④ 也不成立 → 拒
  await mkdir(join(home, "projects", "lifeos", "knowledge"), { recursive: true });
  await symlink(join(home, "projects", "lifeos", "knowledge"), join(store, "evil"));
  assert.equal((await decide(home, task.id, join(task.path, "repo", "evil", "x.md"))).allow, false,
    "经 repo 里的链接写主区知识库");
});

test("R6 【理由带 rule id】经软链落进受保护区 → 拒，且文案点名规则（不是 ⑤ 的笼统措辞）", async () => {
  const { home } = await gitHome();
  const task = await newTask("软链进受保护区");
  await mkdir(join(home, "reference"), { recursive: true });
  await symlink(join(home, "config"), join(home, "reference", "to-config"));
  await symlink(join(home, "agents", ctx.agentId, "projects", ctx.projectId, "sessions"), join(home, "reference", "to-sessions"));

  for (const [rel, rule] of [["reference/to-config/models.json", "config"], ["reference/to-sessions/x.jsonl", "sessions"]]) {
    const verdict = await decide(home, task.id, abs(home, rel));
    assert.equal(verdict.allow, false, rel);
    assert.match(verdict.reason, new RegExp(`命中规则 ${rule}`), `理由要点名是哪条规则拒的：${verdict.reason}`);
    assert.match(verdict.reason, /真实落点/, "并说清是按真实落点判的");
  }
  // 正对照：同样在 reference/ 下、没有软链的新文件 → 仍可写（不把 reference/ 整体收紧）
  assert.deepEqual(await decide(home, task.id, abs(home, "reference/clone/x.ts")), { allow: true });
});

// ── R 组：判据用真实落点（交叉核对 #2 / #6：符号链接、大小写变体）────────────
// 旧判据与新判据的第一版都判路径**字符串**：`ln -s <任意目录> ~/.lifeos/reference/x` 之后经 `reference/x/…` 能写到任何地方；
// 大小写不敏感的文件系统上 `reference/agents.md` 就是那个被 `add -f` 跟踪的 `reference/AGENTS.md`，按字符串比却是“未跟踪”。

test("R1 可写前缀里的符号链接指向别处 → 拒（字符串在 reference/ 下，落点在主区文档区或家目录之外）", async () => {
  const { base, home } = await gitHome();
  const task = await newTask("符号链接");
  await mkdir(join(home, "projects", "lifeos", "knowledge"), { recursive: true });
  await mkdir(join(home, "reference", "b"), { recursive: true });
  await symlink(join(home, "projects", "lifeos", "knowledge"), join(home, "reference", "evil"));
  await mkdir(join(base, "outside"), { recursive: true });
  await symlink(join(base, "outside"), join(home, "reference", "out"));
  await symlink(join(home, "reference", "b"), join(home, "reference", "a"));

  // 前提：字符串路径确实落在可写前缀里（纯查表看不见链接）
  assert.equal(writableAreaOf(AGENT, join(home, "reference", "evil", "x.md"), { home })?.id, "reference");
  assert.equal((await decide(home, task.id, join(home, "reference", "evil", "x.md"))).allow, false, "经链接写主区文档区");
  assert.equal((await decide(home, task.id, join(home, "reference", "out", "x.md"))).allow, false, "经链接写家目录之外");
  // 正对照：落在可写前缀内部（reference/a -> reference/b）的链接、普通新路径都不受影响
  assert.deepEqual(await decide(home, task.id, join(home, "reference", "a", "x.ts")), { allow: true });
  assert.deepEqual(await decide(home, task.id, join(home, "reference", "c", "x.ts")), { allow: true });
});

test("R2 工作区里的符号链接指向主区 → 拒（①② 判的也是真实落点）", async () => {
  const { home } = await gitHome();
  const task = await newTask("工作区里的链接");
  await symlink(join(home, "projects", "lifeos", "knowledge"), join(task.docPath, "evil"));
  assert.equal((await decide(home, task.id, join(task.docPath, "evil", "x.md"))).allow, false, "经工作区里的链接写主区文档");
  assert.deepEqual(await decide(home, task.id, join(task.docPath, "x.md")), { allow: true }, "正对照：工作区里的普通路径");
});

test("R3 悬空的符号链接（指向还不存在的文件）→ 解析不了真实落点 → 拒（写进去会在链接指向的地方新建文件）", async () => {
  const { base, home } = await gitHome();
  const task = await newTask("悬空链接");
  await mkdir(join(home, "reference"), { recursive: true });
  const victim = join(base, "not-yet", "evil.md");
  await symlink(victim, join(home, "reference", "dangling"));
  const verdict = await decide(home, task.id, join(home, "reference", "dangling"));
  assert.equal(verdict.allow, false);
  assert.match(verdict.reason, /真实落点/);
  assert.equal(existsSync(victim), false);
});

test("R4 tracked 判定不被大小写变体绕过（大小写不敏感的文件系统上，reference/agents.md 就是 reference/AGENTS.md）", async () => {
  const { home } = await gitHome();
  // 先问文件系统：大小写敏感时变体是另一个文件，本来就该放行（按事实断言，不假设平台）
  await mkdir(join(home, "tmp"), { recursive: true });
  await writeFile(join(home, "tmp", "CaseProbe"), "");
  const caseInsensitive = existsSync(join(home, "tmp", "caseprobe"));
  await mkdir(join(home, "reference"), { recursive: true });
  await writeFile(join(home, "reference", "AGENTS.md"), "# reference\n", "utf8");
  await git(home, ["add", "-f", "reference/AGENTS.md"]);
  await git(home, ["commit", "-q", "-m", "add -f"]);
  resetWriteGuardCaches();
  const task = await newTask("大小写变体");
  assert.equal((await decide(home, task.id, join(home, "reference", "AGENTS.md"))).allow, false, "正名：tracked → 拒");
  const variant = await decide(home, task.id, join(home, "reference", "agents.md"));
  assert.equal(variant.allow, !caseInsensitive,
    caseInsensitive ? "变体落在同一个被跟踪的文件上 → 必须拒" : "大小写敏感：变体是另一个未跟踪文件 → 放行");
});
