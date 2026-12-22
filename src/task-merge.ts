// Task 的合并（协议 §3.7：合并只由用户触发）。
//
// 一个 Task 最多两个工作区，各自属于**不同的仓**，所以合并要跑两遍：
//
//   <taskDir>/home/  → 家目录仓 `~/.lifeos` 的 main
//   <taskDir>/repo/  → 被开发项目仓的 main
//
// 四条纪律（都在实测里踩过）：
// 1. **两侧都必须干净**才合并（含 untracked）：main 有未提交改动时 git 会拒绝，硬合会把没提交的东西卷进去。
// 2. **冲突就回滚并报出来**，不替用户解：`git merge --abort` 把仓恢复原样，再把冲突文件列出来。
//    留下一个冲突中的仓，用户下一次操作全是坑。
// 3. **先合、后删工作区**：合完再 `worktree remove --force` + `prune`；反过来会把还没合的东西删掉。
// 4. 一个源失败**不影响另一个源**：两个仓互不相干，把各自结果原样报出来，不隐瞒。
// 5. **`agent.json` 的 `tools` 变了就不合**（护栏，2026-12-09）：改工具权限的正道是 `lifeos_agent_grant`
//    （直接落主区），不是绕经工作区合并；命中时这一源 blocked、不 merge、不删工作区，交给用户决定下一步。
//
// **不再「合入前存档」**（2026-12-22 · feature f-b75pwn5nnrer · P1′）：旧实现在 merge 前跑
// `git add -A` + 自动 commit，把工作区里**所有** untracked 一起合进主区——2026-12-21 一次合并因此把
// `.probe.md` 与一份 `projects/` 副本（提交 `43e0a946`，3 文件 +97 行）收进 main。
// 为什么不是「缩小 add 范围」（`git add -u`）：新 Task 的**整个目录都是 untracked**，`add -u` 暂存为空
// → 提交无事 → `merge` 返回 0 → `worktree remove --force` → **文档消失还报成功**。
// 所以现在：不干净就**拒**（`worktree-dirty` / `main-dirty` + `dirtyFiles`），并在文案里写清谁该在
// 哪个目录提交——Life Agent 写不进别人的工作区（`src/sandbox/profile.ts:208-236`）。
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { MARKER_FILE, HOME_DIR, REPO_DIR, removeWorktree } from "./task-worktree.ts";
import { resolveHome } from "./home.ts";
import { resetWriteGuardCaches } from "./write-guard.ts";

const run = promisify(execFile);

export type MergeStep = {
  kind: "project" | "home";
  /** 工作区目录；没有这个工作区时为 undefined。 */
  worktree?: string;
  /** 分支名。 */
  branch?: string;
  /**
   * merged = 已合入并删除工作区；skipped = 本来就没有；conflict = 冲突已回滚；
   * main-dirty = 主区有未提交改动；worktree-dirty = 工作区有未提交改动（**含 untracked**）；
   * blocked = 差异改过 `agent.json` 的 `tools`（护栏；不 merge、不删工作区）；failed = 其他错误。
   *
   * `dirty` 已拆成两个（2026-12-22 · P1′）：一个词同时表示「主区脏」与「工作区脏」，
   * 用户看到 `dirty` 不知道该去哪提交。拆分是**删掉旧词**，不是加别名。
   */
  status: "merged" | "skipped" | "conflict" | "main-dirty" | "worktree-dirty" | "blocked" | "failed";
  /** 给人看的一段话：哪些文件、谁该提交、怎么提交（拒绝时三样都要有）。 */
  message: string;
  /** conflict 时的冲突文件（相对路径）。 */
  conflicts?: string[];
  /** main-dirty / worktree-dirty 时的脏文件（相对路径，按 `git status` 的输出顺序；rename 两侧都列）。 */
  dirtyFiles?: string[];
};

export type MergeResult = { ok: boolean; steps: MergeStep[] };

/** `agent.json` 里与工具权限有关的那两个数组（规范化后的集合）。 */
type ToolSet = { granted: string[]; denied: string[] };

/** 一次 `agent.json` 的 `tools` 变化：`before` / `after` 分别是基线与分支那一版（新增/删除时一侧为 undefined）。 */
export type AgentToolsChange = {
  /** 相对仓根的路径（`agents/<id>/agent.json` 或 `.lifeos/agents/<id>/agent.json`）。 */
  path: string;
  before?: ToolSet;
  after?: ToolSet;
};

/**
 * 哪些路径算「Agent 的 agent.json」。
 *
 * 只认这两种形状，且 `*` 不跨 `/`：`agents/<id>/agent.json`（家目录）与 `.lifeos/agents/<id>/agent.json`
 * （项目仓模板）。嵌套更深的同名文件（例如 Task 工作区里的副本）**不算**——合并的是仓本身，不是工作区。
 */
const AGENT_JSON_PATHSPECS = [":(top,glob)agents/*/agent.json", ":(top,glob).lifeos/agents/*/agent.json"];

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", cwd, "-c", "core.quotePath=false", ...args], {
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout;
}

async function isDir(path: string): Promise<boolean> {
  const info = await fs.stat(path).catch(() => undefined);
  return info?.isDirectory() === true;
}

/** 工具名数组 → 集合：只留字符串、trim、去空、去重、排序（配置是数据，坏了按缺省处理）。 */
function toolNamesOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item !== "");
  return [...new Set(names)].sort();
}

/**
 * 一份 `agent.json` 原文 → `tools` 的两个集合。
 *
 * 不是合法 JSON / 没有 `tools` / 字段类型不对 → 空集：护栏只回答「这两个数组的内容变没变」，
 * 不校验配置本身（坏配置是另一回事，不该在这里变成「工具权限变了」）。
 */
function toolSetOf(raw: string): ToolSet {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { granted: [], denied: [] };
  }
  if (parsed === null || typeof parsed !== "object") return { granted: [], denied: [] };
  const tools = (parsed as { tools?: unknown }).tools;
  if (tools === null || typeof tools !== "object") return { granted: [], denied: [] };
  const record = tools as { granted?: unknown; denied?: unknown };
  return { granted: toolNamesOf(record.granted), denied: toolNamesOf(record.denied) };
}

function sameToolNames(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function isEmptyToolSet(set: ToolSet): boolean {
  return set.granted.length === 0 && set.denied.length === 0;
}

/** 两版的 `tools` 是否变了（集合比较；新增/删除只在带非空 tools 时算变）。 */
function toolsChangedOf(before: ToolSet | undefined, after: ToolSet | undefined): boolean {
  if (before === undefined) return after !== undefined && !isEmptyToolSet(after);
  if (after === undefined) return !isEmptyToolSet(before);
  return !sameToolNames(before.granted, after.granted) || !sameToolNames(before.denied, after.denied);
}

/**
 * 两棵树之间，哪些 `agent.json` 的 `tools` 变了（合并护栏的唯一判据函数）。
 *
 * - `repo`：仓的主工作树；`base` 通常是 `git merge-base HEAD <分支>`；`head` 是分支名或提交。
 * - 只返回**命中**的条目（`tools.granted` / `denied` 任一集合不同，或新增/删除带非空 `tools` 的文件）；
 * - `base` 取不到/无关历史 → 返回 `[]`，让后面的 `git merge` 自己报它的错。
 */
export async function agentToolsChangesOf(repo: string, base: string, head: string): Promise<AgentToolsChange[]> {
  let diff: string;
  try {
    diff = await git(repo, ["diff", "--name-status", "--no-renames", base, head, "--", ...AGENT_JSON_PATHSPECS]);
  } catch {
    return [];
  }
  const changes: AgentToolsChange[] = [];
  for (const line of diff.split("\n")) {
    if (line === "") continue;
    const [status, ...rest] = line.split("\t");
    const path = rest.join("\t");
    if (status === undefined || path === "") continue;
    // 新增没有基线那一版、删除没有分支那一版：另一侧按「空」比，带非空 tools 才算变。
    const before = status.startsWith("A") ? undefined : toolSetOf(await git(repo, ["show", `${base}:${path}`]));
    const after = status.startsWith("D") ? undefined : toolSetOf(await git(repo, ["show", `${head}:${path}`]));
    if (!toolsChangedOf(before, after)) continue;
    changes.push({ path, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after } : {}) });
  }
  return changes;
}

/** `blocked` 的 message：哪个文件、哪个数组从什么变成什么、下一步怎么办。 */
function blockedMessageOf(changes: AgentToolsChange[]): string {
  const show = (set: ToolSet | undefined, key: "granted" | "denied"): string =>
    set === undefined ? "（文件不存在）" : JSON.stringify(set[key]);
  const lines = changes.map((change) => {
    const parts: string[] = [];
    for (const key of ["granted", "denied"] as const) {
      if (sameToolNames(change.before?.[key] ?? [], change.after?.[key] ?? [])) continue;
      parts.push(`${key} 从 ${show(change.before, key)} 变成 ${show(change.after, key)}`);
    }
    return `- ${change.path}：${parts.join("；")}`;
  });
  return [
    "agent.json 的工具权限变了，拒绝合入（没有改动任何东西）：",
    ...lines,
    "下一步：改工具权限走 lifeos_agent_grant；要合入请先在工作区里把该文件还原成与 main 一致。",
  ].join("\n");
}

/** 工作区所属的仓：`git rev-parse --git-common-dir` 的上一级就是主工作树。 */
async function repoOf(worktree: string): Promise<string | undefined> {
  try {
    const common = (await git(worktree, ["rev-parse", "--git-common-dir"])).trim();
    const abs = common.startsWith("/") ? common : join(worktree, common);
    return join(abs, "..");
  } catch {
    return undefined;
  }
}

/**
 * `git status --porcelain -z -uall` 的输出 → 脏文件清单（相对路径，保持 git 给的顺序）。
 *
 * 为什么用 `-z` 而不是按行切：**路径里可以有空格、中文、引号、制表符、换行**。非 `-z` 的格式
 * 会给这类路径加双引号 + C 转义（实测 `?? "探针 文件.md"`、`"has\"quote.md"`），要拿回原名
 * 就得自己实现一遍 unquote；`-z` 是 git 官方给机器用的格式：字段用 NUL 分隔、**不做任何引号与转义**。
 *
 * 三个细节都是实测的：
 * - 每项是「两个状态字节 + 一个空格 + 路径」：不能 `trim()` 后按空格切（` M` 的前导空格是信息）。
 * - rename / copy 的项后面**紧跟**一个裸字段，是被改前的路径（`-z` 把顺序倒成 `to` 先、`from` 后）；
 *   两侧都列——`old` 的删除与 `new` 的新增都是待提交内容（一条 `git add -- <old> <new>` 收干净）。
 * - 调用方必须带 `-uall`：默认 `-unormal` 把整个未跟踪目录折成一项，清单里就没有文件名可 add。
 */
export function dirtyPathsOf(porcelainZ: string): string[] {
  const paths: string[] = [];
  const fields = porcelainZ.split("\0");
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (field === undefined || field.length < 4) continue;   // 末尾 NUL 后的空串、字段残缺的残行
    const status = field.slice(0, 2);
    const path = field.slice(3);
    if (!status.startsWith("R") && !status.startsWith("C")) {
      paths.push(path);
      continue;
    }
    const from = fields[index + 1] ?? "";
    index += 1;
    if (from !== "") paths.push(from);
    paths.push(path);
  }
  return paths;
}

/**
 * 一个目录当前是否干净：`git status --porcelain -z -uall` 的脏路径。
 * 读不到状态时返回 `undefined`（**不当干净**）——“不知道”与“没有改动”必须是两回事。
 */
async function dirtyPathsIn(dir: string): Promise<string[] | undefined> {
  try {
    return dirtyPathsOf(await git(dir, ["status", "--porcelain", "-z", "-uall"]));
  } catch {
    return undefined;
  }
}

/** 一格能直接粘进终端的壳参数（含空格/中文/`$` 都加引号）。 */
function shellPath(path: string): string {
  return /^[A-Za-z0-9_./@+=:,-]+$/.test(path) ? path : `"${path.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** 文案里最多列多少个文件（`dirtyFiles` 本身不截断；这里只控消息长度）。 */
const MESSAGE_FILE_LIMIT = 30;

/**
 * 拒绝文案（`worktree-dirty` / `main-dirty` 共用骨构）：**哪些文件 / 谁该提交 / 怎么提交**。
 *
 * 三样缺一，用户就得再问一轮；而 Life Agent 写不进别人的工作区（`src/sandbox/profile.ts:208-236`），
 * 不点名到具体 agentId，它只能回一句“提不了”。
 *
 * 导出是为了让文案可**穷举单测**（backend 2.7：纯函数出独立模块、可测），
 * 而不是让每个入口各自拼一遍（那样改一处忘一处）。
 */
export function dirtyMessageOf(
  scope: "worktree" | "main",
  dir: string,
  files: string[],
  owner: string | undefined,
): string {
  const shown = files.slice(0, MESSAGE_FILE_LIMIT).map((file) => `  ${file}`);
  if (files.length > MESSAGE_FILE_LIMIT) shown.push(`  …另有 ${files.length - MESSAGE_FILE_LIMIT} 个（完整清单见 dirtyFiles）`);
  const added = files.map(shellPath).join(" ");
  const who = owner === undefined ? "该 Task 的属主 Agent" : owner;
  const sign = owner === undefined ? "" : ` -c user.name=${owner} -c user.email=${owner}@lifeos.local`;
  const where = scope === "worktree" ? "自己的工作区" : "主区（或该 Task 所属项目的仓）";
  const head = scope === "worktree"
    ? "工作区有未提交的改动（含未跟踪文件），拒绝合并——`git merge` 只认**提交**；\n"
      + "而删工作区会把未提交的内容一起删掉，所以这里什么都不做。"
    : "主区有未提交的改动，拒绝合并——`git merge` 会拒绝，硬合会把它们卷进去。";
  return [
    head,
    `未提交的文件（${String(files.length)}）：`,
    ...shown,
    `下一步：请 ${who} 在${where} \`git add … && git commit\`（Life Agent 写不进别人的工作区）：`,
    `  cd ${shellPath(dir)}`,
    `  git add -- ${added}`,
    `  git${sign} commit -m "…"`,
  ].join("\n");
}

/** 工作区的属主：marker（建工作区的动作写的机器可读事实）优先，不为旧形态猜路径名。 */
async function ownerOfWorktree(worktree: string): Promise<string | undefined> {
  const raw = await fs.readFile(join(worktree, MARKER_FILE), "utf8").catch(() => undefined);
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return undefined;
    const agentId = (parsed as { agentId?: unknown }).agentId;
    return typeof agentId === "string" && agentId.trim() !== "" ? agentId.trim() : undefined;
  } catch {
    return undefined;   // marker 坏了就当作没有：文案退成“该 Task 的属主 Agent”，不报错
  }
}

/** `taskDir`（`<home>/agents/<agentId>/projects/<pid>/features/<fid>/tasks/<dir>`）→ agentId。 */
function ownerOfTaskDir(taskDir: string): string | undefined {
  const prefix = join(resolveHome(), "agents") + sep;
  if (!taskDir.startsWith(prefix)) return undefined;
  const [agentId] = taskDir.slice(prefix.length).split(sep);
  return agentId === undefined || agentId === "" ? undefined : agentId;
}

/**
 * 合并一个工作区：两侧干净 → merge --no-ff → 删工作区。冲突则回滚并报冲突文件。
 *
 * 顺序是硬约束：**先拒脏（工作区 → 主区）→ 再实体护栏（`agent.json`）→ 才 merge**。
 * 先护栏再拒脏的话，脏工作区会得到“工具权限变了”这个错误提示——而用户真正要做的是提交
 *（M7 守着这个顺序）。
 *
 * @param ownerHint 工作区没 marker 时的属主候选（`mergeTask` 从 taskDir 算出来）。
 */
export async function mergeWorktree(kind: "project" | "home", worktree: string, ownerHint?: string): Promise<MergeStep> {
  const repo = await repoOf(worktree);
  if (repo === undefined) return { kind, worktree, status: "failed", message: "读不到这个工作区所属的仓" };
  const branch = (await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
  if (branch === "" || branch === "HEAD") return { kind, worktree, status: "failed", message: "工作区没有分支（detached HEAD），不知道该合什么" };
  const owner = (await ownerOfWorktree(worktree)) ?? ownerHint;

  /*
   * 脏门（2026-12-22 · P1′）：`git merge` 只认**提交**。旧实现在这里跑 `git add -A` 自动存档，
   * 于是工作区里的 untracked 垃圾一起进主区（提交 `43e0a946`）；而“少存档”（`add -u`）更糟：
   * 新 Task 整个目录 untracked → 暂存为空 → 提交无事 → merge 返回 0 → `worktree remove --force`
   * → **文档消失还报成功**。所以两侧都必须**完全干净**（含 untracked）：不干净就拒，且什么都不动。
   */
  const worktreeDirty = await dirtyPathsIn(worktree);
  if (worktreeDirty === undefined) {
    return { kind, worktree, branch, status: "failed", message: "读不到工作区的 git 状态（它还是个合法的检出吗？）" };
  }
  if (worktreeDirty.length > 0) {
    return {
      kind, worktree, branch, status: "worktree-dirty",
      message: dirtyMessageOf("worktree", worktree, worktreeDirty, owner),
      dirtyFiles: worktreeDirty,
    };
  }

  const mainDirty = await dirtyPathsIn(repo);
  if (mainDirty === undefined) {
    return { kind, worktree, branch, status: "failed", message: "读不到主区的 git 状态（仓还完整吗？）" };
  }
  if (mainDirty.length > 0) {
    return {
      kind, worktree, branch, status: "main-dirty",
      message: dirtyMessageOf("main", repo, mainDirty, owner),
      dirtyFiles: mainDirty,
    };
  }

  // 护栏（2026-12-09）：比较「基线（merge-base）」与「分支 HEAD」两棵树。命中就这一源 blocked：
  // 不 merge、不删工作区。位置硬约束：在脏门**之后**（到这里的改动全部已提交，两棵树就是全部事实）、
  // `git merge` 之前（不能先把事情做了再报）。
  const base = (await git(repo, ["merge-base", "HEAD", branch]).catch(() => "")).trim();
  if (base !== "") {
    const changes = await agentToolsChangesOf(repo, base, branch);
    if (changes.length > 0) {
      return { kind, worktree, branch, status: "blocked", message: blockedMessageOf(changes) };
    }
  }

  try {
    await git(repo, ["merge", "--no-ff", "--no-edit", branch]);
  } catch (error) {
    const conflicts = (await git(repo, ["diff", "--name-only", "--diff-filter=U"]).catch(() => ""))
      .split("\n").map((line) => line.trim()).filter((line) => line !== "");
    await git(repo, ["merge", "--abort"]).catch(() => undefined);
    const detail = error instanceof Error ? error.message.split("\n")[0] ?? "" : String(error);
    return {
      kind, worktree, branch,
      status: conflicts.length > 0 ? "conflict" : "failed",
      message: conflicts.length > 0
        ? `合并不成功：${conflicts.length} 个文件冲突，已回滚（仓恢复原样）；请人工解冲突后再合并`
        : `合并不成功：${detail.slice(0, 200)}`,
      ...(conflicts.length > 0 ? { conflicts } : {}),
    };
  }

  await removeWorktree(repo, worktree);
  return { kind, worktree, branch, status: "merged", message: "已合入 main 并删除工作区" };
}

/**
 * 合并一个 Task 的所有工作区（用户触发，协议 §3.7）。
 * 一个源失败不影响另一个：两个仓互不相干。
 */
export async function mergeTask(taskDir: string): Promise<MergeResult> {
  const steps: MergeStep[] = [];
  const home = join(taskDir, HOME_DIR);
  const project = join(taskDir, REPO_DIR);
  // 拒绝文案里要点名“请谁去提交”——Life Agent 写不进别人的工作区。
  const owner = ownerOfTaskDir(taskDir);

  if (await isDir(project)) steps.push(await mergeWorktree("project", project, owner));
  else steps.push({ kind: "project", status: "skipped", message: "这个 Task 没有项目工作区（repo/）" });

  if (await isDir(home)) steps.push(await mergeWorktree("home", home, owner));
  else steps.push({ kind: "home", status: "skipped", message: "这个 Task 没有家目录工作区（home/）" });

  const ok = steps.every((step) => step.status === "merged" || step.status === "skipped");
  // 合并会改 tracked 集合（工作区里的提交进了 main）→ 写入守卫的缓存必须当场失效，
  // 否则 30 秒 TTL 内判据 ④ 用旧集合，可能把"刚被跟踪的文件"仍当 invisible 放行
  // （reviewer 2026-11-19 · 3-2）。失败路径也要清：合并失败也可能已经动过索引。
  resetWriteGuardCaches();
  return { ok, steps };
}
