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
// 哪个目录提交。为什么要点名到 agentId 而不是"替它写好"：工作区是它的私有上下文，
// 替它提交会把署名算到别人名下（`<agentId> <agentId>@lifeos.local`）。注意事实边界——
// **bash** 写不进别人的工作区（`src/sandbox/profile.ts:208-236` 的写允许集只管 bash），
// 而编辑类工具能写；所以这里的理由是"不该替它写"，不是"技术上说不了"（2026-12-22 检视 O-3）。
// （O-1 · 2026-12-22 检视）**先预检后动手**：两侧（项目仓 + 家目录）先各跑一道只读预检，
// 有一侧不能合就**一个源都不动**（`held`）——合并不是原子的，先合一侧再发现另一侧不能合，
// 会留下"main 已变但这一侧没合"的半合状态。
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
   * blocked = 差异改过 `agent.json` 的 `tools`（护栏；不 merge、不删工作区）；failed = 其他错误；
   * held = **本侧没动**：另一侧预检没通过，所以一个源都没合（见文件头 O-1）。
   *
   * `dirty` 已拆成两个（2026-12-22 · P1′）：一个词同时表示「主区脏」与「工作区脏」，
   * 用户看到 `dirty` 不知道该去哪提交。拆分是**删掉旧词**，不是加别名。
   */
  status: "merged" | "skipped" | "conflict" | "main-dirty" | "worktree-dirty" | "blocked" | "failed" | "held";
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
    "下一步：改工具权限走 lifeos_agent_grant；要合入请先在工作区里把该文件还原成与 main 一致**并提交**",
    "（合入只认**提交**：只还原不提交，下一次合并会先撞 `worktree-dirty`，比这次更难懂）。",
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
 *
 * 导出给 `task-git-rm.ts`（P2′）：同一道“脏门”只能有一处实现（删 + 提交与合并必须同一口径，
 * 否则同一份工作区在两入口下判不同）。
 */
export async function dirtyPathsIn(dir: string): Promise<string[] | undefined> {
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

/**
 * 拒绝文案：**哪些文件 / 谁处理 / 怎么做**。两个场景分开写，因为“谁该动手”不同：
 * - `worktree-dirty`：工作区是**属主 Agent 自己的**，所以点名请它自己提交（并给可直接粘贴的命令）；
 * - `main-dirty`：主区的提交只有两个来源（用户的合并、系统自动存档，协议 §3.7），
 *   **既不给 Agent 侧命令、也不把执行交给用户**——系统目前没有“代改主区”的通道（这是缺口，文案里明说），
 *   照抄命令会把用户的改动署成 Agent 的署名（2026-12-22 检视 P2-2 / privileged-actions §4 §7）。
 *
 * 三样缺一，用户就得再问一轮。为什么工作区那侧要点名到 agentId：`bash` 写不进别人的工作区
 * （`src/sandbox/profile.ts:208-236` 的写允许集只管 bash；编辑类工具能写），但**不该替它写**——
 * 那是它的私有上下文，替它提交会把署名算到别人名下（2026-12-22 检视 O-3）。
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
  // 清单就是动作输入（`git add --` 那行用的就是它），所以**不截断**：
  // 只截清单、不截命令，等于既没控长度、又让人看不到全部文件（2026-12-22 检视 P3-1）。
  const shown = files.map((file) => `  ${file}`);
  const who = owner === undefined ? "该 Task 的属主 Agent" : owner;
  const header = [`未提交的文件（${String(files.length)}）：`, ...shown];
  if (scope === "main") {
    // A 版文案（复审定稿）：报事实 + 明说缺口 + **不把执行交给用户**。
    // “等下次自动存档”不能写：`archiveIfDirty` 只在建工作区前跑一次，写成“等”就是条件性承诺。
    return [
      "主区有未提交的改动，拒绝合并——`git merge` 会拒绝，硬合会把它们卷进去。",
      ...header,
      `主区在 ${shellPath(dir)}。`,
      "主区的提交只有两个来源：用户的合并、系统的自动存档（协议 §3.7）；系统**没有**让 Agent 在主区提交或还原的通道，",
      "也不该让用户去敲命令——这是缺口，已登记 todo（主区提交/还原走特权工具：admin 档、默认 dry-run、只动清单里的路径、每次留痕）。",
      "主区干净之后重试合并即可。",
    ].join("\n");
  }
  const added = files.map(shellPath).join(" ");
  const sign = owner === undefined ? "" : ` -c user.name=${owner} -c user.email=${owner}@lifeos.local`;
  return [
    "工作区有未提交的改动（含未跟踪文件），拒绝合并——`git merge` 只认**提交**；",
    "而删工作区会把未提交的内容一起删掉，所以这里什么都不做。",
    ...header,
    `下一步：请 ${who} 在自己的工作区 \`git add … && git commit\`（由它自己提交：那是它的私有上下文，替它提交会把署名算到别人名下）：`,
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

/** 预检通过的一个源：合并阶段只需要这些字段（预检已经验过脏与护栏）。 */
type PreparedMerge = { kind: "project" | "home"; worktree: string; repo: string; branch: string };

/**
 * 预检一个源（**只读**，不动任何东西）：仓/分支可解析 → 工作区干净 → 主区干净 → `agent.json` 护栏未命中。
 *
 * 返回 `{ ready }` 或 `{ step }`（后者就是要原样展示的拒绝/失败结果）。
 *
 * 顺序是硬约束：**先拒脏（工作区 → 主区）→ 再实体护栏**。先护栏再拒脏的话，脏工作区会得到
 * “工具权限变了”这个错误提示——而用户真正要做的是提交（M7 守着这个顺序）。
 *
 * 为什么把预检独立出来（O-1 · 2026-12-22 检视）：`mergeTask` 逐源合并，如果每个源都是“检查完就合”，
 * 会出现**半合**——项目仓已合入并删了工作区，家目录源才发现有未提交文件被拒，`ok:false` 但 main 已经变了。
 * 合并不是原子的（没有跨仓事务），能做的是**把发现问题的时点放到动手之前**：两侧全部预检通过才逐个合。
 *
 * @param ownerHint 工作区没 marker 时的属主候选（`mergeTask` 从 taskDir 算出来）。
 */
/**
 * 预检的两种结果：`ready`（可合）或 `step`（要展示的拒绝/失败）+ **一句中文短语**。
 *
 * 为什么要带短语：`held` 的文案得告诉用户“另一侧到底哪里不行”，而直接拼 `worktree-dirty` 这种
 * 英文枚举对用户没用。短语就写**产生拒绝的那个点**（不另建一张“状态→中文”表——那份表在前端
 * `mergeStatusLabel` 里，后端再拄一份就是两处实现）。
 */
type PrecheckResult = { ready: PreparedMerge } | { step: MergeStep; phrase: string };

async function precheckWorktree(
  kind: "project" | "home",
  worktree: string,
  ownerHint?: string,
): Promise<PrecheckResult> {
  const repo = await repoOf(worktree);
  if (repo === undefined) return { step: { kind, worktree, status: "failed", message: "读不到这个工作区所属的仓" }, phrase: "读不到它所属的仓" };
  const branch = (await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
  if (branch === "" || branch === "HEAD") {
    return { step: { kind, worktree, status: "failed", message: "工作区没有分支（detached HEAD），不知道该合什么" }, phrase: "工作区没有分支" };
  }
  const owner = (await ownerOfWorktree(worktree)) ?? ownerHint;

  /*
   * 脏门（2026-12-22 · P1′）：`git merge` 只认**提交**。旧实现在这里跑 `git add -A` 自动存档，
   * 于是工作区里的 untracked 垃圾一起进主区（提交 `43e0a946`）；而“少存档”（`add -u`）更糟：
   * 新 Task 整个目录 untracked → 暂存为空 → 提交无事 → merge 返回 0 → `worktree remove --force`
   * → **文档消失还报成功**。所以两侧都必须**完全干净**（含 untracked）：不干净就拒，且什么都不动。
   */
  const worktreeDirty = await dirtyPathsIn(worktree);
  if (worktreeDirty === undefined) {
    return { step: { kind, worktree, branch, status: "failed", message: "读不到工作区的 git 状态（它还是个合法的检出吗？）" }, phrase: "读不到工作区状态" };
  }
  if (worktreeDirty.length > 0) {
    return {
      step: {
        kind, worktree, branch, status: "worktree-dirty",
        message: dirtyMessageOf("worktree", worktree, worktreeDirty, owner),
        dirtyFiles: worktreeDirty,
      },
      phrase: "工作区有未提交的改动",
    };
  }

  const mainDirty = await dirtyPathsIn(repo);
  if (mainDirty === undefined) {
    return { step: { kind, worktree, branch, status: "failed", message: "读不到主区的 git 状态（仓还完整吗？）" }, phrase: "读不到主区状态" };
  }
  if (mainDirty.length > 0) {
    return {
      step: {
        kind, worktree, branch, status: "main-dirty",
        message: dirtyMessageOf("main", repo, mainDirty, owner),
        dirtyFiles: mainDirty,
      },
      phrase: "主区有未提交的改动",
    };
  }

  // 护栏（2026-12-09）：比较「基线（merge-base）」与「分支 HEAD」两棵树。命中就这一源 blocked：
  // 不 merge、不删工作区。位置硬约束：在脏门**之后**（到这里的改动全部已提交，两棵树就是全部事实）、
  // `git merge` 之前（不能先把事情做了再报）。
  const base = (await git(repo, ["merge-base", "HEAD", branch]).catch(() => "")).trim();
  if (base !== "") {
    const changes = await agentToolsChangesOf(repo, base, branch);
    if (changes.length > 0) {
      return { step: { kind, worktree, branch, status: "blocked", message: blockedMessageOf(changes) }, phrase: "改过 agent.json 的工具权限" };
    }
  }

  return { ready: { kind, worktree, repo, branch } };
}

/** 真正动手（预检已过）：`merge --no-ff` → 删工作区。冲突回滚并列出冲突文件。 */
async function mergePrepared(prepared: PreparedMerge): Promise<MergeStep> {
  const { kind, worktree, repo, branch } = prepared;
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
 * 合并**一个**工作区（单源入口：预检 + 动手）。`mergeTask` 走的是“先全部预检、再逐个动手”的批形态；
 * 这个导出版本保留给“只关心一个源”的调用方与单源用例（write-guard 的合并前置判据）。
 */
export async function mergeWorktree(kind: "project" | "home", worktree: string, ownerHint?: string): Promise<MergeStep> {
  const prechecked = await precheckWorktree(kind, worktree, ownerHint);
  if ("step" in prechecked) return prechecked.step;
  return await mergePrepared(prechecked.ready);
}

/**
 * 合并一个 Task 的所有工作区（用户触发，协议 §3.7）。
 *
 * **先预检、后动手**（O-1 · 2026-12-22 检视）：两侧各跑一遍只读预检，有一侧不能合就**一个源都不动**
 * （另一侧报 `held`）——否则会出现“项目仓已合入 + 家目录源被拒”的半合状态（`ok:false` 但 main 已变）。
 * 预检通过之后才逐源 merge；merge 阶段的失败（冲突/其他错误）仍然**互不影响**：
 * 那是运行期事实，不是“还能不能开始”的判断。
 */
export async function mergeTask(taskDir: string): Promise<MergeResult> {
  const owner = ownerOfTaskDir(taskDir);
  const candidates: { kind: "project" | "home"; dir: string; missing: string }[] = [
    { kind: "project", dir: join(taskDir, REPO_DIR), missing: "这个 Task 没有项目工作区（repo/）" },
    { kind: "home", dir: join(taskDir, HOME_DIR), missing: "这个 Task 没有家目录工作区（home/）" },
  ];

  const byKind = new Map<"project" | "home", MergeStep>();
  const present: { kind: "project" | "home"; dir: string }[] = [];
  for (const candidate of candidates) {
    if (await isDir(candidate.dir)) present.push({ kind: candidate.kind, dir: candidate.dir });
    else byKind.set(candidate.kind, { kind: candidate.kind, status: "skipped", message: candidate.missing });
  }

  // ① 预检（只读）：全部源都跑一遍，不因为第一个不通过就跳过后面的——
  //    用户一次就能看到“两侧各是什么状态”，而不是修好一个再撞一个。
  const refusals: { step: MergeStep; phrase: string }[] = [];
  const ready: PreparedMerge[] = [];
  for (const source of present) {
    const prechecked = await precheckWorktree(source.kind, source.dir, owner);
    if ("step" in prechecked) {
      refusals.push({ step: prechecked.step, phrase: prechecked.phrase });
      byKind.set(source.kind, prechecked.step);
    } else {
      ready.push(prechecked.ready);
    }
  }

  if (refusals.length > 0) {
    // ② 有一侧不能合 → 一个源都不动；能合的那侧报 `held`（不是 `merged`、也不是 `skipped`）。
    // 理由用**中文短语**拼（“项目仓：工作区有未提交的改动”），不拼英文枚举——那个词对用户没用。
    const reason = refusals
      .map((item) => `${item.step.kind === "project" ? "项目仓" : "家目录仓"}：${item.phrase}`)
      .join("、");
    for (const prepared of ready) {
      byKind.set(prepared.kind, {
        kind: prepared.kind,
        worktree: prepared.worktree,
        branch: prepared.branch,
        status: "held",
        message: `没有合并：预检没通过（${reason}），所以**一个源都没动**——合并不是原子的，`
          + "先合一侧再发现另一侧不能合，会留下“main 已变但这一侧没合”的半合状态。清干净后重试。",
      });
    }
  } else {
    // ③ 全部预检通过 → 逐源 merge（运行期失败仍互不影响）。
    for (const prepared of ready) byKind.set(prepared.kind, await mergePrepared(prepared));
  }

  // 逐源输出（顺序固定：项目仓 → 家目录仓）；每个 kind 到这里一定已经有结果。
  const steps: MergeStep[] = [];
  for (const candidate of candidates) {
    const step = byKind.get(candidate.kind);
    if (step !== undefined) steps.push(step);
  }

  const ok = steps.every((step) => step.status === "merged" || step.status === "skipped");
  // 合并会改 tracked 集合（工作区里的提交进了 main）→ 写入守卫的缓存必须当场失效，
  // 否则 30 秒 TTL 内判据 ④ 用旧集合，可能把"刚被跟踪的文件"仍当 invisible 放行
  // （reviewer 2026-11-19 · 3-2）。失败路径也要清：合并失败也可能已经动过索引。
  resetWriteGuardCaches();
  return { ok, steps };
}
