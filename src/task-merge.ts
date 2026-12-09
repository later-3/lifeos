// Task 的合并（协议 §3.7：合并只由用户触发）。
//
// 一个 Task 最多两个工作区，各自属于**不同的仓**，所以合并要跑两遍：
//
//   <taskDir>/home/  → 家目录仓 `~/.lifeos` 的 main
//   <taskDir>/repo/  → 被开发项目仓的 main
//
// 四条纪律（都在实测里踩过）：
// 1. **主区必须干净**才合并：main 有未提交改动时 git 会拒绝，硬合会把没提交的东西卷进去。
// 2. **冲突就回滚并报出来**，不替用户解：`git merge --abort` 把仓恢复原样，再把冲突文件列出来。
//    留下一个冲突中的仓，用户下一次操作全是坑。
// 3. **先合、后删工作区**：合完再 `worktree remove --force` + `prune`；反过来会把还没合的东西删掉。
// 4. 一个源失败**不影响另一个源**：两个仓互不相干，把各自结果原样报出来，不隐瞒。
// 5. **`agent.json` 的 `tools` 变了就不合**（护栏，2026-12-09）：工作区里的 `agent.json` 是可编辑的，
//    「合入前存档」会把它提交，再合进主区就当场生效。改工具权限的正道是 `lifeos_agent_grant`（直接落主区），
//    不是绕经工作区合并；命中时这一源 blocked、不 merge、不删工作区，交给用户决定下一步。
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { HOME_DIR, REPO_DIR, removeWorktree } from "./task-worktree.ts";
import { resetWriteGuardCaches } from "./write-guard.ts";

const run = promisify(execFile);

export type MergeStep = {
  kind: "project" | "home";
  /** 工作区目录；没有这个工作区时为 undefined。 */
  worktree?: string;
  /** 分支名。 */
  branch?: string;
  /**
   * merged = 已合入并删除工作区；skipped = 本来就没有；conflict = 冲突已回滚；dirty = 主区不干净；
   * blocked = 差异改过 `agent.json` 的 `tools`（护栏；不 merge、不删工作区）；failed = 其他错误。
   */
  status: "merged" | "skipped" | "conflict" | "dirty" | "blocked" | "failed";
  /** 给人看的一句话。 */
  message: string;
  /** conflict 时的冲突文件（相对路径）。 */
  conflicts?: string[];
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

/** 合并一个工作区：主区干净 → merge --no-ff → 删工作区。冲突则回滚并报冲突文件。 */
export async function mergeWorktree(kind: "project" | "home", worktree: string): Promise<MergeStep> {
  const repo = await repoOf(worktree);
  if (repo === undefined) return { kind, worktree, status: "failed", message: "读不到这个工作区所属的仓" };
  const branch = (await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
  if (branch === "" || branch === "HEAD") return { kind, worktree, status: "failed", message: "工作区没有分支（detached HEAD），不知道该合什么" };

  // 先把工作区里未提交的改动存档：`git merge` 只认**提交**，而 Agent 平时不一定提交。
  // 不存档的后果有两个，且都很糟：合并“合了个空”，而 `worktree remove --force` 会把那些
  // 未提交的改动一起删掉——用户检视过、点过确认的内容就没了。
  const worktreeDirty = (await git(worktree, ["status", "--porcelain"]).catch(() => "")).trim();
  if (worktreeDirty !== "") {
    await git(worktree, ["add", "-A"]);
    await git(worktree, [
      "-c", "user.name=Life OS", "-c", "user.email=lifeos@localhost",
      "commit", "-q", "-m", "chore: 合入前存档（自动）",
    ]);
  }

  // 护栏（2026-12-09）：工作区里改过的 `agent.json` 已经在上面被存档成一个提交，现在比较
  // 「基线（merge-base）」与「分支 HEAD」两棵树。命中就这一源 blocked：不 merge、不删工作区。
  // 位置硬约束：在存档之后（未提交的改动也看得见）、`git merge` 之前（不能先把事情做了再报）。
  const base = (await git(repo, ["merge-base", "HEAD", branch]).catch(() => "")).trim();
  if (base !== "") {
    const changes = await agentToolsChangesOf(repo, base, branch);
    if (changes.length > 0) {
      return { kind, worktree, branch, status: "blocked", message: blockedMessageOf(changes) };
    }
  }

  const dirty = (await git(repo, ["status", "--porcelain"]).catch(() => "")).trim();
  if (dirty !== "") {
    return { kind, worktree, branch, status: "dirty", message: "主区有未提交的改动，先处理再合并（git 会拒绝，硬合会把它们卷进去）" };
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

  if (await isDir(project)) steps.push(await mergeWorktree("project", project));
  else steps.push({ kind: "project", status: "skipped", message: "这个 Task 没有项目工作区（repo/）" });

  if (await isDir(home)) steps.push(await mergeWorktree("home", home));
  else steps.push({ kind: "home", status: "skipped", message: "这个 Task 没有家目录工作区（home/）" });

  const ok = steps.every((step) => step.status === "merged" || step.status === "skipped");
  // 合并会改 tracked 集合（工作区里的提交进了 main）→ 写入守卫的缓存必须当场失效，
  // 否则 30 秒 TTL 内判据 ④ 用旧集合，可能把"刚被跟踪的文件"仍当 invisible 放行
  // （reviewer 2026-11-19 · 3-2）。失败路径也要清：合并失败也可能已经动过索引。
  resetWriteGuardCaches();
  return { ok, steps };
}
