// 写入守卫（Task 0004 · P4 · L2）：Agent 的 `write` / `edit` / `bash` 只能落在**当前 Task 的工作区**里。
//
// 为什么需要（02-design §2.4b）：git 的 ort 策略对"主区未提交的改动"不设防——
// 两边改同一行、主区脏，`merge` 返回 0、零冲突零提示，改动被**静默冲掉**。
// 所以"只写 Task worktree"的价值不只是整洁：它把"发现不了的丢失"变成"一定在某个分支里、git 一定看得见"。
//
// 为什么不能靠"目录不存在"（e2e 实测）：Pi 的 `write` 工具会 `mkdir -p` 父目录
// （`pi/packages/coding-agent/src/core/tools/write.ts:63-66`），收窄后写别的 Task **不会**自然报错，
// 目录会被自动创建；越界写还会把 sparse 的 `S` 标记降级成 `H`（此后工作区看起来"文件都在"）。
// 所以守卫必须落**工具层**（`tool_call` 钩子），拦的是工具调用不是文件系统——
// `git merge` 不经过工具层，因此"合并写入主区"自动合法，条文能落地。
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";
import {
  createdSymlinksOf, decideEntryPath, expandCreatedSymlinks, isExistingDirectory, resolveEntryPathOf, shellLandingPathOf,
  type CreatedSymlink, type EntrySemantics,
} from "./entry-path.ts";
import { isSymlink, realPathOf, type RealPath } from "./real-path.ts";
import { existingUserId } from "./profile.ts";
import { taskDocRootOf } from "./task-doc-path.ts";
import { HOME_DIR, isRegisteredWorktree, MARKER_FILE, REPO_DIR } from "./task-worktree.ts";
import { worktreeMountOf, type WorktreeMountKind } from "./worktree-mount.ts";
import { resolveTaskDir } from "./tasks.ts";
import { pathSubjectOfActor, writableAreaOf, type PathSubject } from "./authorize/path.ts";
import { currentOriginOf, reduceTurnOrigin, type BranchEntry } from "./turn-actor.ts";

const run = promisify(execFile);

export type GuardScope = { agentId: string; projectId: string;
  /**
   * 当前会话的 feature（Task 0066）：**同号 Task 消歧**必须靠它。
   * 缺失时 `resolveTaskDir` 遇到同号多条会返回 undefined（不猜）。
   */
  featureId?: string };

/** 路径维度（0063）：受保护目录**只在 `authorize/path.ts` 的 `PATH_RULES` 出现一次**。
 *  本文件不再维护第二张清单：判据③直接问 `pathPolicy`（与工具读、`/api/fs` 同源）。
 *  原 `PROGRAM_ONLY` 的四类（config / sessions / memory 运行时 / worktree marker）已逐条搬进声明表；
 *  迁移时的语义保持：`memory` 运行时仍是"写也拒"（表里 `memory-runtime` 对 agent 是 none）。 */

export type WriteVerdict = { allow: true } | { allow: false; reason: string };

/**
 * 目标落在某个工作区挂载点之下时，那个挂载点必须**真的是**注册过的工作区。
 *
 * 三个放行点（①docRoot ②repo ④工作区挂载点）都要过这一道，所以只写一份
 * （`specs/code/api/api.md` 2.7：一个事实一处实现）。命中"假挂载点"返回拒绝理由。
 * `target` 是用来判定的**真实落点**，`display` 是文案里给人看的原始路径（coder 0007）。
 */
async function fakeWorktreeOf(home: string, scope: GuardScope, taskId: string | undefined, target: string, display: string = target): Promise<string | undefined> {
  const mount = worktreeMountOf(target);
  if (mount === undefined) return undefined;                 // 不在任何挂载点下：与本案无关
  if (await isRegisteredWorktree(mount.path)) return undefined;
  return fakeWorktreeReason(home, scope, taskId, display, mount.path);
}

/**
 * 工作区**内部的范围**：一个 Task 的 home 工作区里，哪些路径是它该有的。
 *
 * 为什么要这一条（e2e 2026-11-19 抓出的 P0）：`fakeWorktreeOf` 只判"目标落在某个挂载点下、
 * 那个挂载点是否注册过"——但 **"挂载点是真的" ≠ "路径在该挂载点允许的范围内"**。
 * `…/tasks/<A>/home/agents/…/tasks/<B>/01-background.md` 找到的挂载点是 `<A>/home`（确实注册过），
 * 于是被判"不是假工作区"而放行。可它在 A 的 fork 里给 B 造主区文档：
 * 不进任何检视源，`git add -A` 还会因 sparse 拒绝 → **用户以为写进去了，其实丢了**。
 *
 * 判据（只看 home 工作区；`repo/` 与历史 `worktree/` 是完整检出，内部不做范围限制）：
 * 目标在 `<taskDir>/home` 之下时，把相对段与**这个工作区自己的 Task 镜像**比：
 *
 * | 相对路径 | 允许？ | 为什么 |
 * |---|---|---|
 * | `agents/<owner>/…`（身份/工具/记忆、Agent×project 层） | ✅ | 收窄白名单里的层，实测会被改 |
 * | `agents/<owner>/projects/<ownerPid>/tasks/<ownerDir>/…` | ✅ | 本 Task 自己的镜像 |
 * | `agents/<owner>/projects/<ownerPid>/tasks/<别的 dir>/…` | ❌ | 给别的 Task 造文件（本 Task 的工作区不含它） |
 * | `agents/<别的 agent>/…` | ❌ | 别的 Agent 的身份/任务不在本工作区 |
 * | `projects/<共享>/…`、`interaction-harness/…` | ✅ | 共享层与根上的协议层 |
 * | `users/<uid>/`、`users/<uid>/projects/<本 pid>/…` | ✅ | 用户实体本身 + 本 Task 那个项目的用户空间（协议 §4.2.1） |
 * | `users/<uid>/projects/<别的 pid>/…` | ❌ | 本 Task 的工作区不含别的项目的用户空间（写进去 git 也不 stage） |
 * | `users/<别的 uid>/…` | ❌ | 一个家目录一个使用者；别的 uid 不在本工作区 |
 *
 * owner 从**挂载点路径本身**反推（`<taskDir>/home` 的 taskDir 就是 `agents/<a>/projects/<p>/tasks/<dir>`），
 * 不读 marker、不查仓：这样对 4 个只有 `.git` 的存量工作区同样成立。
 */
export type HomeScopeOptions = {
  /**
   * 当前使用者的 uid（协议 §4.2.1 · Task 0035）。
   *
   * **唯一来源**是调用方从 `profile.ts` 的 `existingUserId(home)` 取（**建**只看真存在的实体；
   * `currentUserId` 是读路径的派生兜底，不用于范围判定）；本函数纯函数、**不读盘**。
   * 不传 = 不做"别的 uid"这层判定（存量调用点与不认识用户层的场景，行为与改动前一致）。
   */
  userId?: string;
};

export function worktreeScopeOf(target: string, options: HomeScopeOptions = {}): { mount: string; reason?: string } | { mount: undefined } {
  const mount = worktreeMountOf(target);
  if (mount === undefined) return { mount: undefined };
  if (mount.kind !== HOME_DIR) return { mount: mount.path };       // repo/ 与历史 worktree/ 是完整检出

  const paths = ownerOfHomeMount(mount.path);
  if (paths === undefined) return { mount: mount.path };           // 路径形状不认识：不额外限制
  const owner = { ...paths, userId: options.userId };

  const rel = target.slice(mount.path.length).split(sep).filter((part) => part !== "");
  if (rel.length === 0) return { mount: mount.path };

  if (rel[0] === "users") {
    // 用户层（协议 §4.2.1 · Task 0035）：与 `agents/` 同形的范围判定。
    //
    // 为什么需要：`** /tasks/*/home/` 是工作区挂载点 → 走到判据 ④ 被放行，
    // 于是"在 A 的 fork 里写 B 项目的用户空间"会**成功**但 git 不 stage —— 正是下面
    // `scopeReasonOf` 说的"看起来写进去了，合并后却是旧值"（architect 2026-11-24 实测）。
    const uid = rel[1];
    if (uid === undefined) return { mount: mount.path };
    if (owner.userId !== undefined && uid !== owner.userId) {
      return { mount: mount.path, reason: `这里只检出用户「${owner.userId}」的空间，不含「${uid}」` };
    }
    // users/<uid>/projects/<pid>/…
    if (rel[2] === "projects") {
      const pid = rel[3];
      // 本 Task 所在的那个 pid + workspace（用户层默认项目）放行；其余一律拒。
      if (pid !== undefined && pid !== owner.projectId && pid !== "workspace") {
        return { mount: mount.path, reason: `本 Task 的工作区只检出「${owner.projectId}」的用户空间，不含「${pid}」` };
      }
    }
    return { mount: mount.path };
  }

  if (rel[0] === "agents") {
    const agent = rel[1];
    if (agent === undefined) return { mount: mount.path };
    if (agent !== owner.agentId) {
      return { mount: mount.path, reason: `这里是「${owner.agentId}」的工作区，不含 Agent「${agent}」的文件` };
    }
    // 两种形状都判：agents/<owner>/projects/<pid>/[feature/<fid>/]tasks/<dir>/…
    const tasksAt = rel.indexOf("tasks");
    if (rel[2] === "projects" && tasksAt !== -1) {
      const pid = rel[3];
      const dir = rel[tasksAt + 1];
      // feature 段：tasks 前面紧邻 feature/<fid> 时，那个 fid 也必须对得上
      const featureAt = tasksAt >= 2 && rel[tasksAt - 2] === "features" ? tasksAt - 1 : -1;
      if (pid !== undefined && pid !== owner.projectId) {
        return { mount: mount.path, reason: `这里只检出「${owner.projectId}」的 Task，不含其它 project` };
      }
      if (featureAt !== -1 && owner.featureId !== undefined && rel[featureAt] !== owner.featureId) {
        return { mount: mount.path, reason: `这里只检出 feature「${owner.featureId}」的 Task，不含「${rel[featureAt]}」` };
      }
      if (dir !== undefined && dir !== owner.dirName) {
        return { mount: mount.path, reason: `本 Task 的工作区不含其他 Task（「${dir}」）；要改它请在该 Task 里做` };
      }
    }
  }
  return { mount: mount.path };
}

/** ①.5 的拒绝文案：说清"哪个工作区、不含什么"，并给出该往哪写。 */
function scopeReasonOf(target: string, reason: string): string {
  return `拒绝写入 ${target}\n原因：${reason}。\n`
    + `在这种位置写文件不会进任何检视源（工作区是 sparse 检出，git add -A 也会拒绝），\n`
    + `看起来写成功了，合并后却是旧值。要改别的 Task，请在那个 Task 里做。`;
}

/**
 * 从 `<taskDir>/home` 反推 owner。两种形状都认（协议 §6.5 + 迁移窗口）：
 * `agents/<a>/projects/<p>/feature/<fid>/tasks/<dir>` 与 `agents/<a>/projects/<p>/tasks/<dir>`。
 *
 * `userId` 不在这里反推（路径里没有它）：由调用方从 `profile.existingUserId(home)` 取后
 * 经 `HomeScopeOptions` 传入。**纯函数不读盘**（与 `worktree-profile.ts` 同一条纪律）。
 */
function ownerOfHomeMount(mount: string): { agentId: string; projectId: string; dirName: string; featureId?: string } | undefined {
  const parts = dirname(mount).split(sep);
  const n = parts.length;
  if (n < 5) return undefined;
  if (parts[n - 2] !== "tasks") return undefined;
  const dirName = parts[n - 1] ?? "";
  // 正式位置：.../feature/<fid>/tasks/<dir>
  if (n >= 8 && parts[n - 4] === "features" && parts[n - 6] === "projects") {
    const featureId = parts[n - 3] ?? "";
    const projectId = parts[n - 5] ?? "";
    const agentId = parts[n - 7] ?? "";
    if (dirName === "" || featureId === "" || projectId === "" || agentId === "") return undefined;
    return { agentId, projectId, dirName, featureId };
  }
  // 迁移窗口的旧位置：.../projects/<pid>/tasks/<dir>
  if (parts[n - 4] !== "projects") return undefined;
  const projectId = parts[n - 3] ?? "";
  const agentId = parts[n - 5] ?? "";
  if (dirName === "" || projectId === "" || agentId === "") return undefined;
  return { agentId, projectId, dirName };
}

/** `parent` 是不是 `child` 的祖先（含相等）；按路径分隔符判，避免 `/a/bc` 误判 `/a/b`。 */
export function isUnder(parent: string, child: string): boolean {
  if (child === parent) return true;
  const withSep = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return child.startsWith(withSep);
}

/** 去掉 shell 参数外层的引号（`"a b"` → `a b`）：引号是语法，不是路径的一部分。
 *  这一步不能省：`bash "${script}"` 与 `git -C "…" add` 里路径是带引号的，
 *  不去引号会让 `readFile`/`isInsideWorktree` 全部落空 → 守卫静默失效（实测踩到）。 */
export function cleanArg(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}


// ── 主区索引（第 4 条判据的**收紧方向**输入）──────────────────────────────
//
// 判据 ④ 的放行来源已经静态化（coder 0007）：目标落在"代码里声明过的可写区域"才允许，不再问 git 的忽略表
// （为什么，见 `authorize/path.ts` 的「可写前缀」一节）。这里只剩一个**收紧方向**的输入：目标在主区索引里
// （tracked）→ 仍拒。
//
// 为什么留它：`reference/AGENTS.md`（`.gitignore` 的 `reference/` 忽略它，但它被 `add -f` 跟踪）是主区文档；
// `**/tasks/*/evidence/` 下也有 `add -f` 跟踪的 .md（2026-12-23 真家目录实测 20 个）。判据是「tracked → 拒」，
// 不是"在 .gitignore 里"。
// 为什么它是安全的输入：读的是索引（`git ls-files`），忽略表的四个来源都影响不到它（reviewer 实测：excludes
// 只影响未跟踪文件）；而且它只会让结论更严——被守卫方最多能让自己少一项权利，换不到新权利。

type Tracked = { state: "ok"; set: Set<string> } | { state: "not-repo" };
type Cache = { at: number; value: Tracked };
const TRACKED_TTL_MS = 30_000;
const trackedCache = new Map<string, Cache>();
/** 不是 git 仓的家目录：没有“被跟踪”这回事（协议允许的兼容形态）。 */
const NO_TRACKED: Set<string> = new Set();

/** 缓存失效次数（诊断/测试用：`mergeTask` 收尾必须清一次，否则 30 秒内按旧的 tracked 集合判）。 */
export const writeGuardStats = { cacheResets: 0 };

/** 清空缓存（测试用；也用于合并后立刻失效）。 */
export function resetWriteGuardCaches(): void {
  trackedCache.clear();
  writeGuardStats.cacheResets += 1;
}

/** 只在主区仓上跑 `git`。`LC_ALL=C`：下面靠 git 的报错原文分辨“不是仓”与别的失败，不能随系统语言变。 */
const git = async (home: string, args: string[]): Promise<string> =>
  (await run("git", ["-C", home, "-c", "core.quotePath=false", ...args], { timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", LANG: "C" } })).stdout;

function gitErrorMessageOf(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const stderr = (error as { stderr?: unknown }).stderr;
  return typeof stderr === "string" && stderr.trim() !== "" ? stderr : error.message;
}

/**
 * 家目录仓的 tracked 文件集合（内存 Set，实测 3,155 条约 0.27 MB、加载 12 ms、查询 0.03 ms）。
 *
 * 它现在是**正确性层**（判据 ④ 的收紧方向输入），所以“取不到”必须分两种（后端规范 2.9：不得静默吞错；
 * 2026-12-23 交叉核对 #3：`.catch(() => "")` 是旧代码留下的，那时 tracked 只是性能层，取不到最多多跑一次 git）：
 * - 家目录不是 git 仓：协议允许的兼容形态，没有“被跟踪”这回事 → 空集合，不报警；
 * - 别的失败（git 不在 PATH、索引读不了、dubious ownership…）：记一条 warn 并返回 `undefined`，调用方按“取不到就不放行”处理。
 *   取不到就当空集 = 判据 ④ 全部放行，等于把收紧方向的输入静默翻成了放行。失败不缓存，下一次重试。
 */
export async function trackedFilesOf(home: string): Promise<Set<string> | undefined> {
  const cached = trackedCache.get(home);
  if (cached !== undefined && Date.now() - cached.at < TRACKED_TTL_MS) return cached.value.state === "ok" ? cached.value.set : NO_TRACKED;
  let out: string;
  try {
    out = await git(home, ["ls-files", "-z"]);
  } catch (error) {
    const message = gitErrorMessageOf(error);
    if (/not a git repository/i.test(message)) {
      trackedCache.set(home, { at: Date.now(), value: { state: "not-repo" } });
      return NO_TRACKED;
    }
    void log.warn("write-guard", "trackedFilesOf", "读家目录仓的索引失败：判据 ④ 这一轮不放行（取不到就当空集 = 全部放行）", {
      details: { home, message: message.slice(0, 300) },
    });
    return undefined;
  }
  const set = new Set(out.split("\0").filter((path) => path !== ""));
  trackedCache.set(home, { at: Date.now(), value: { state: "ok", set } });
  return set;
}

/**
 * 相对于家目录仓根的路径（不在仓内返回 undefined）；统一成 POSIX 分隔符，
 * 因为可写前缀（`authorize/path.ts`）与主区索引的键都按 `/` 写。
 */
export function repoRelative(home: string, target: string): string | undefined {
  if (!isUnder(home, target)) return undefined;
  return target.slice(home.length).replace(/^[\\/]/, "").split(sep).join("/");
}

// ── 当前 Task 的文档根（第 1 条判据）──────────────────────────────────────

export type TaskDocContext = { taskDir: string; docRoot: string };

const taskContextCache = new Map<string, { at: number; value: TaskDocContext | undefined }>();

/** 按 (agentId, projectId, taskId) 解析出 Task 目录与它的文档根；找不到返回 undefined（不猜）。 */
export async function taskDocContextOf(home: string, scope: GuardScope, taskId: string): Promise<TaskDocContext | undefined> {
  const key = `${home}\0${scope.agentId}\0${scope.projectId}\0${scope.featureId ?? ""}\0${taskId}`;
  const cached = taskContextCache.get(key);
  if (cached !== undefined && Date.now() - cached.at < TRACKED_TTL_MS) return cached.value;
  const taskDir = await resolveTaskDir({ agentId: scope.agentId, projectId: scope.projectId }, taskId, scope.featureId);
  const value = taskDir === undefined
    ? undefined
    : { taskDir, docRoot: await taskDocRootOf(taskDir, scope, basename(taskDir)) };
  taskContextCache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * 五条判据（02-design §2.4，**顺序不能乱**）。前命中即返回。
 *
 * 顺序的要害：第 1 条必须在第 4 条之前——**工作区也在 `~/.lifeos` 下**
 *（`<taskDir>/home/agents/…`），先判主区会把工作区一起拒掉。
 */
export async function decideWrite(input: {
  home: string; scope: GuardScope; taskId: string | undefined;
  /** 入口给的**展示路径**（词法折叠后）：拒绝文案与判据 ③ 的点名用。 */
  target: string;
  /**
   * 入口解析出的**真实落点**（`resolveEntryPathOf` / `realPathOf`）。类型是 brand：
   * 只有 `real-path.ts` 能产出——入口想不解析就把路径塞进判据 = 编译错误（coder 0008）。
   */
  real: RealPath;
  /**
   * **这一轮的真实主体**（0067 · A1）。必填、无默认值：漏传 = 类型错（fail-closed）。
   * 之前写死 `{kind:"agent"}`，导致 `PATH_RULES` 的 guest 列在写方向从未生效（访客能往 config/ 写）。
   * 归约在 `turn-actor.ts`（`reduceTurnOrigin`）+ `pathSubjectOfActor`（唯一映射）——别在这里再写一份。
   */
  subject: PathSubject;
  /** 当前使用者的 uid（协议 §4.2.1 · Task 0035）：只用于"别的 uid / 别的 pid 的用户空间"判定。
   *  由调用方从 `existingUserId(home)` 取；不传则跳过这一层（与改动前行为一致）。 */
  userId?: string;
}): Promise<WriteVerdict> {
  const { home, scope, taskId, target, real, subject, userId } = input;

  // 比较的基准也用真实落点（家目录）：只解析一侧，`/var` 与 `/private/var` 这种会把合法路径判成"不在家目录里"。
  const realHome = realPathOf(home) ?? home;

  // **工作区挂载点不能是符号链接**（coder 0008 · 0007 todo #12）：`<taskDir>/repo`（与 `home`）若是软链，
  // ① / ② / ④ 都会把"挂载点指向的地方"当成工作区——指向主区未受保护文档区时就会放行经它写主区。
  // 挂载点是真目录时行为不变（P6：bash / Pi 写自己的真工作区仍然成功）。
  const displayMount = worktreeMountOf(target);
  if (displayMount !== undefined && isSymlink(displayMount.path)) {
    const denied = await symlinkMountDenied(target, displayMount, taskId);
    if (denied !== undefined) return { allow: false, reason: denied };
  }

  // ① 当前 Task 的文档根（有工作区 = 工作区那份；默认 Task / 旧 Task = 主区 Task 目录）
  if (taskId !== undefined) {
    const context = await taskDocContextOf(home, scope, taskId);
    if (context !== undefined) {
      const docRoot = realPathOf(context.docRoot) ?? context.docRoot;
      if (isUnder(docRoot, real)) {
        // **docRoot 是主区时，`<taskDir>/home|repo|worktree/…` 也在它之下**——
        // 而工作区已被摘除的 Task 主区里不该有这些挂载点。放行它们等于允许"自己给自己造一份假树"
        // （reviewer 2026-11-19 的 N2）。所以命中挂载点就要求它真是注册过的工作区。
        const fake = await fakeWorktreeOf(home, scope, taskId, real, target);
        if (fake !== undefined) return { allow: false, reason: fake };
        return { allow: true };
      }
      // ② 当前 Task 的项目代码工作区（不收窄、完整检出）
      const repoRoot = realPathOf(join(context.taskDir, REPO_DIR)) ?? join(context.taskDir, REPO_DIR);
      if (isUnder(repoRoot, real)) {
        // 同一条前置：`repo/` 目录存在但没建成工作区（非 git 项目）时不许往里写。
        const fake = await fakeWorktreeOf(home, scope, taskId, real, target);
        if (fake !== undefined) return { allow: false, reason: fake };
        return { allow: true };
      }
    }
  }

  // ③ 路径维度（0063 + coder 0008）：**display 与 real 各判一次**（`decideEntryPath`）。
  //    - display：绝对规则（`~/.ssh/**`）按原写法点名 rule id（拒绝理由要能指出哪条规则）；
  //    - real：符号链接 / 大小写与 Unicode 归一化变体无处可躲（这是“入口解析”在写侧的落点）；
  //    两次基准不同（`realPathOf(home)` / 真实 OS home），由 `decideEntryPath` 内部处理。
  //    受保护目录只在那里出现一次；本判据先于判据 ④。
  const pathDecision = decideEntryPath(subject, "write", { display: target, real }, { home });
  if (!pathDecision.allowed) {
    // 真实落点那一遍拒的，要说清"按真实落点判"（R6）：只报 pathPolicy 的文案会让人以为是原始路径被拒。
    const why = pathDecision.side === "real"
      ? `它的真实落点（${real}）命中受保护规则——${pathDecision.reason}。\n软链接会把落点搬走，守卫按真实落点评。`
      : `${pathDecision.reason}。`;
    return { allow: false, reason: `拒绝写入 ${target}\n原因：${why}` };
  }

  // ④ 非主区内容，且未 tracked → 允许。**放行来源全部在代码里**（coder 0007 · 授权判据静态化）：
  //    不再 spawn `git check-ignore`——"git 看不看得见"由忽略表决定，而忽略表的四个来源全在 Agent 可写位置，
  //    一条 `git config core.excludesFile <f>` 就能让本判据对 `projects/<pid>/knowledge/x.md` 从拒变放行
  //    （为什么与怎么加行，见 `authorize/path.ts` 的「可写前缀」）。
  //    两类来源：(a) **工作区挂载点内部**（`worktreeMountOf`，`worktree-mount.ts` 的唯一判据）；
  //    (b) **声明表的可写前缀**（`writableAreaOf`）。例：`reference/<clone>/src/x.ts` 允许；
  //    `reference/AGENTS.md`（add -f 跟踪了）拒绝。
  //
  //    (a) 为什么不用文本模式进声明表：模式语言表达不了"父目录名以 NNNN- 开头"，写成 `**/*/{home,repo,worktree}/**`
  //    会比 `worktreeMountOf` 宽——`knowledge/x/home/evil.md` 这种假挂载点就绕过下面两道闸。
  //    家目录之外一律不算（`worktreeMountOf` 是纯路径判定，`/anywhere/0001-x/home/…` 也像挂载点）。
  //
  //    挂载点内部的两道闸，不变——
  //    **但有一个前置**（reviewer 2026-11-19 核出的阻塞级缺陷）：`.lifeos/.gitignore:16-17`
  //    忽略 `** /tasks/<NNNN>/home/` 与 `** /tasks/<NNNN>/repo/`，所以这里会把**伪造的工作区**也放行——
  //    Pi 的 `write` 会 `mkdir -p` 父目录（`tools/write.ts:63-66`），主区里真会长出一份假树；
  //    随后 `taskDocRootOf`（只看 `task.md` 在不在，`task-doc-path.ts:27-31`）就把装配读根切过去，
  //    而那份假树没有分支、没有检视源 → 该 Task 从此"看起来在工作区形态"，改动绕过一切检视。
  //    所以：目标落在某个 `<taskDir>/home|repo|worktree` 之下时，那个挂载点必须是**真的**
  //    （`.lifeos-worktree.json` marker 或 `.git`，与 `home-check.ts` 的判定同一件事，
  //    实现复用 `task-worktree.ts` 的 `isRegisteredWorktree`）。
  const insideHome = isUnder(realHome, real);
  const mount = insideHome ? worktreeMountOf(real) : undefined;
  const area = insideHome ? writableAreaOf(subject, real, { home: realHome }) : undefined;
  // 索引读不到（`trackedFilesOf` 返回 `undefined`）→ 按“不可判定”处理：不走 ④，落到 ⑤ 拒。
  let tracked = false;
  if (insideHome) {
    const trackedRelative = repoRelative(realHome, real);
    const trackedSet = trackedRelative === undefined ? NO_TRACKED : await trackedFilesOf(realHome);
    tracked = trackedRelative !== undefined && (trackedSet === undefined || trackedSet.has(trackedRelative));
  }
  if ((mount !== undefined || area !== undefined) && !tracked) {
    const fake = await fakeWorktreeOf(home, scope, taskId, real, target);
    if (fake !== undefined) return { allow: false, reason: fake };
    // **①.5 范围判定**（e2e 2026-11-19 抓出的 P0）：挂载点是真的还不够，
    // 目标必须落在该挂载点**允许的范围**内。区分两种"写别的 Task"：
    //   ① `<B>/home/…/tasks/<B>/x.md`（B 的真工作区）→ 放行：改动进 B 的分支，B 的检视看得见（G8）；
    //   ② `<A>/home/…/tasks/<B>/x.md`（A 的 fork 里给 B 造主区文档）→ 拒：不进任何检视源，
    //      且 `git add -A` 会因 sparse 拒绝 → 用户以为写进去了，其实丢了。
    const scoped = worktreeScopeOf(real, { ...(userId !== undefined ? { userId } : {}) });
    if (scoped.mount !== undefined && scoped.reason !== undefined) {
      return { allow: false, reason: `${scopeReasonOf(target, scoped.reason)}` };
    }
    return { allow: true };
  }

  // ⑤ 其余一律拒：主区 Task 文档、主区共享层、项目主区…
  //    （经软链落进受保护区时，③ 的 real 那一遍已经带 `rule id` 拒了，不再在这里补文案。）
  return {
    allow: false,
    reason: await denyReason(home, scope, taskId, target),
  };
}

/** 假工作区的拒绝文案：说清"缺什么"，并给出本 Task 的 docPath（完成标准 7：错误可行动）。 */
async function fakeWorktreeReason(home: string, scope: GuardScope, taskId: string | undefined, target: string, mount: string): Promise<string> {
  const hint = taskId === undefined ? undefined : await taskDocContextOf(home, scope, taskId);
  return `拒绝写入 ${target}\n`
    + `原因：${mount} 不是一个注册过的工作区（缺 .lifeos-worktree.json 或 .git）。\n`
    + `在工作区路径下写文件会造出一份"假工作区"——没有分支、没有检视源，\n`
    + `而装配器只判 task.md 在不在，会静默把读根切过去，从此这个 Task 的改动绕过检视。\n`
    + (hint === undefined ? "当前会话没有 Task 指针。" : `本 Task 的文档请写在：${hint.docRoot}`);
}

/**
 * 写拒时的“那该写到哪里”提示（Task 0069）。纯函数，可穷举。
 *
 * `evidence/` 的落点与其它文档**相反**：它在家目录仓里被 `.lifeos/.gitignore`
 * 的 tasks 子目录 evidence 规则挡掉 → 写在家目录**工作区**里合并后就没了
 * （Task 0008 就丢过一次证据）。而 `log.md` 这类文档在工作区里合并会带过来。
 * 改前不论路径一律说“请写在工作区”，正好把人往会丢的那一边引。
 */
export function denyHintOf(hint: TaskDocContext, target: string): string {
  if (isUnder(join(hint.taskDir, "evidence"), target)) {
    return `**证据不要写工作区**：evidence/ 不在版本控制里，写在工作区里合并后会丢。\n`
      + `请直接写到主区：${join(hint.taskDir, "evidence")}`;
  }
  return `本 Task 的文档请写在工作区：${hint.docRoot}`;
}

async function denyReason(home: string, scope: GuardScope, taskId: string | undefined, target: string): Promise<string> {
  const hint = taskId === undefined ? undefined : await taskDocContextOf(home, scope, taskId);
  const where = hint === undefined ? "当前会话没有 Task 指针" : denyHintOf(hint, target);
  return `拒绝写入 ${target}\n原因：Task 的文档与共享层只由**合并**写入主区；直接写会绕过检视，\n`
    + `而且与工作区分支并发时会被 git 静默冲掉（主区未提交的改动 merge 不设防）。\n${where}`;
}

/**
 * 工作区挂载点是符号链接时的判定（coder 0008 · 0007 todo #12）。
 *
 * 允许的唯一形态 = 链接指向**本 Task** 的注册工作区（marker 的 `taskId` 与挂载点种类都对得上，
 * 例如“工作区放在另一块盘上”，R5 的夹具）；指向主区文档目录 / 别的 Task / 没有 marker → 拒。
 * 为什么不能只看"是不是注册过的工作区"：软链指到**别的 Task 的 repo** 也是注册过的，经它写会进别人的分支。
 */
async function symlinkMountDenied(
  target: string, mount: { path: string; kind: WorktreeMountKind }, taskId: string | undefined,
): Promise<string | undefined> {
  if (taskId !== undefined) {
    const marker = await readFile(join(mount.path, MARKER_FILE), "utf8").catch(() => undefined);
    if (marker !== undefined) {
      try {
        const parsed = JSON.parse(marker) as { kind?: unknown; taskId?: unknown };
        const wantKind = mount.kind === HOME_DIR ? "home" : "project";
        if (parsed.taskId === taskId && parsed.kind === wantKind) return undefined;
      } catch {
        // 坏 marker → 落到下面的拒（fail-closed）
      }
    }
  }
  return `拒绝写入 ${target}\n原因：工作区挂载点 ${mount.path} 是**符号链接**，且没有指向本 Task 的注册工作区。\n`
    + `挂载点必须是真实目录（git worktree 的检出）——软链会把“工作区”指向别处，\n`
    + `经它写主区的改动不进任何检视源。\n请恢复成真目录（git worktree add），不要用 ln -s。`;
}

/**
 * `write`/`edit` 等路径写入工具的**入口**（coder 0008）：先按执行者的口径解析，再交给五条判据。
 *
 * `semantics` **必填**（0008 修订 D2）：Pi 工具（`@`/`file://`/词法折 `..`）与 shell token
 *（不剥 `@`、不折 `..`）是两套规范化，混用就是把字面文件 `@leak` 当成 `/leak`。
 */
export async function decideWriteEntry(input: {
  home: string; scope: GuardScope; taskId: string | undefined; raw: string; cwd: string;
  /** 由调用方声明入口属于哪个执行者：Pi 工具用 `pi`，bash 写目标用 `shell`。 */
  semantics: EntrySemantics;
  subject: PathSubject; userId?: string;
}): Promise<WriteVerdict> {
  // **N2：不给默认值**。调用点必须声明语义；JS 调用点漏传 → resolveEntryPathOf fail-closed（DENY）。
  const entry = resolveEntryPathOf(input.raw, input.cwd, { semantics: input.semantics });
  if (entry.real === undefined) {
    return { allow: false, reason: entry.reason ?? "拒绝写入：入口路径解析不了真实落点。" };
  }
  return decideWrite({
    home: input.home, scope: input.scope, taskId: input.taskId,
    target: entry.display, real: entry.real, subject: input.subject,
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
  });
}

// ── bash 旁路（尽力而为，**不是安全边界**）────────────────────────────────
//
// 协议要明写：bash 守卫是尽力而为，真正的边界是检视——改动要么在某个 Task 的 worktree 里
//（能被检视），要么被拒。8 类已知漏各配一条红测（`test/write-guard.test.mjs`）。

/** 只读的 git 子命令（放行）。写类子命令在主区一律拒，**在工作区里放行**（Agent 要在自己分支上提交）。 */
const GIT_READ_ONLY = new Set([
  "status", "log", "diff", "show", "ls-files", "ls-tree", "rev-parse", "rev-list", "merge-base",
  "cat-file", "describe", "blame", "for-each-ref", "show-ref", "shortlog", "name-rev", "symbolic-ref",
  "diff-tree", "diff-files", "diff-index", "help", "--version", "grep", "check-ignore", "var",
]);

const WRITE_COMMANDS = new Set([
  "rm", "rmdir", "mkdir", "touch", "mv", "cp", "ln", "install", "truncate", "dd", "tee", "chmod", "chown", "patch",
]);

/** 由命令的结果反推"可能会写哪个路径"的形态。 */
const INTERPRETER = /^(python3?|node|perl|ruby|php|deno|bun)$/;

/** 从一段命令里抠出像路径的字符串（引号内、含 `/` 或已知后缀）。 */
function quotedPaths(segment: string): string[] {
  const out: string[] = [];
  for (const match of segment.matchAll(/"([^"]+)"|'([^']+)'/g)) {
    const text = match[1] ?? match[2] ?? "";
    if (text.includes("/") || /\.(md|txt|json|ts|tsx|js|mjs|py|sh|yml|yaml)$/.test(text)) out.push(text);
  }
  return out;
}

/** 把 `VAR=value` 的**字面**赋值抽出来，供第二类（变量拼接）解析；值必须是纯路径。 */
export function literalAssignments(segment: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of segment.matchAll(/(?:^|[\s;])([A-Za-z_][A-Za-z0-9_]*)=("([^"]*)"|'([^']*)'|([^\s;|&]+))/g)) {
    const name = match[1];
    const value = match[3] ?? match[4] ?? match[5];
    if (name !== undefined && value !== undefined && (value.includes("/") || value.startsWith("~"))) out.set(name, value);
  }
  return out;
}

export function expandVariables(text: string, vars: Map<string, string>): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (whole, braced: string | undefined, bare: string | undefined) => vars.get(braced ?? bare ?? "") ?? whole);
}

/** 把命令切成"段"：`&&` `||` `;` 换行 `|`。heredoc 会自然落到同一段里，由下方单独处理。 */
export function segmentsOf(command: string): string[] {
  return command.split(/&&|\|\||;|\n|\|/).map((part) => part.trim()).filter((part) => part !== "");
}

/** 从一段里取出重定向的目标（`> f`、`>> f`、`2> f`）。 */
function redirectTargets(segment: string): string[] {
  const out: string[] = [];
  for (const match of segment.matchAll(/\d?>>?\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g)) {
    const raw = match[1];
    if (raw === undefined) continue;
    const value = raw.replace(/^["']|["']$/g, "");
    if (value !== "" && value !== "/dev/null" && !value.startsWith("&")) out.push(value);
  }
  return out;
}

/** 判断某个 git 调用是不是"写"，以及它作用在哪个仓上。 */
function gitVerdict(segment: string): { writes: boolean; repo?: string } {
  const tokens = segment.trim().split(/\s+/);
  const at = tokens.indexOf("git");
  if (at === -1) return { writes: false };
  let index = at + 1;
  let repo: string | undefined;
  while (index < tokens.length) {
    const token = tokens[index];
    const next = tokens[index + 1];
    if (token === "-C" && next !== undefined) { repo = cleanArg(next); index += 2; continue; }
    if (token !== undefined && token.startsWith("-")) { index += 1; continue; }
    break;
  }
  const sub = tokens[index];
  if (sub === undefined) return { writes: false, ...(repo !== undefined ? { repo } : {}) };
  if (GIT_READ_ONLY.has(sub)) return { writes: false, ...(repo !== undefined ? { repo } : {}) };
  // `git config --get/--list/-l` 是读
  if (sub === "config") {
    const read = tokens.some((token) => token === "--get" || token === "--list" || token === "-l" || token === "--get-regexp");
    return { writes: !read, ...(repo !== undefined ? { repo } : {}) };
  }
  // `git worktree list` 是读
  if (sub === "worktree" && tokens.includes("list")) return { writes: false, ...(repo !== undefined ? { repo } : {}) };
  // `git stash list` 是读
  if (sub === "stash" && tokens[index + 1] === "list") return { writes: false, ...(repo !== undefined ? { repo } : {}) };
  // `git branch` 不带 -d/-D/-m/-M 是读；`git tag` 不带参数是读
  if (sub === "branch") {
    const write = tokens.some((token) => ["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy", "--set-upstream-to", "--unset-upstream"].includes(token));
    return { writes: write, ...(repo !== undefined ? { repo } : {}) };
  }
  if (sub === "tag") return { writes: false, ...(repo !== undefined ? { repo } : {}) };
  return { writes: true, ...(repo !== undefined ? { repo } : {}) };
}

/** 路径是否落在某个 Task 的工作区里（`tasks/<NNNN>/home|repo|worktree`）。 */
export function isInsideWorktree(target: string): boolean {
  const parts = resolve(target).split(sep);
  // 边界：`.../tasks/<NNNN-x>/home` 的 NNNN 段在倒数第二，所以条件是 `i + 1 < parts.length`。
  // 写成 `i + 2 <` 是差一（实测：工作区根目录本身判不出来 → 放行的反倒被拒）。
  for (let i = 0; i + 1 < parts.length; i += 1) {
    if (/^\d{4}-/.test(parts[i] ?? "") && [HOME_DIR, REPO_DIR, "worktree"].includes(parts[i + 1] ?? "")) return true;
  }
  return false;
}

export type BashVerdict = { allow: true } | { allow: false; reason: string };

/**
 * bash 守卫：从命令里抽出"可能会被写的路径"，逐个走五条判据。
 *
 * 覆盖 8 类已知漏（02-design §2.4）：① `cd` 后写 ② 变量拼接 ③ 脚本里写 ④ git 子命令（分读写）
 * ⑤ 重定向进中间程序（tee / sed -i / perl -i）⑥ heredoc 与多命令 ⑦ mv / cp ⑧ 解释器一行流。
 * **这不是安全边界**：真正的边界是检视（改动要么在某个 Task 的 worktree 里，要么被拒）。
 */
export async function decideBash(input: {
  home: string; scope: GuardScope; taskId: string | undefined; command: string; cwd: string; depth?: number;
  /** 这一轮的真实主体（与 `decideWrite` 同一来源；0067 · A1——bash 写目标也必须按身份判）。 */
  subject: PathSubject;
  /** 当前用户 uid（协议 §4.2.1）。**与 `decideWrite` 同形**：不传则跳过"别的 uid"那半条判定。
   *  少了它，`cat > users/other/x` 这类 bash 写不会被拒，而范围表宣称两条都拒（2026-11-24 复核 P2-1）。 */
  userId?: string;
}): Promise<BashVerdict> {
  const depth = input.depth ?? 0;
  if (depth > 3) return { allow: true };        // 递归读脚本的上限：不无限展开
  const vars = new Map<string, string>();
  // **N1：shell 的当前目录有两个值，两个都跟**。
  // - logicalPwd：bash 的 `$PWD`（字符串）；`cd` 的参数与 `..` 按它**词法折叠**（默认 logical 语义）。
  // - physicalCwd：`realpath(logicalPwd)`；后续相对 token 由内核按它打开。
  // 只跟 physical 会在 `cd link && cd ..` 后与 bash 错位（reviewer recheck-cd-logical 的实测）。
  let logicalPwd = input.cwd;
  let physicalCwd = realPathOf(input.cwd) ?? input.cwd;
  /** 本命令里 `ln -s` 创建的链接（P1：判的时候链接还不存在，执行时写穿）。 */
  const createdLinks: CreatedSymlink[] = [];

  for (const rawSegment of segmentsOf(input.command)) {
    const segment = expandVariables(rawSegment, vars);

    // ② 变量拼接：先吸收本段里的字面赋值
    for (const [name, value] of literalAssignments(segment)) vars.set(name, value);

    // ① `cd <path>`：复刻 bash 默认的 **logical** 语义——
    //    `landing` 按 logicalPwd 展开 → **词法折叠**（`cd link && cd ..` 回到原 cwd）→ 再 chdir（跟链接）得 physical。
    //    `cd` 失败（目标不存在 / 不是目录）时 bash 的 PWD 不变，守卫也不跟。
    const cd = /^cd\s+("[^"]+"|'[^']+'|\S+)\s*$/.exec(segment);
    if (cd !== null) {
      const landing = shellLandingPathOf((cd[1] ?? "").replace(/^["']|["']$/g, ""), logicalPwd);
      const newLogical = resolve(landing);
      const expanded = expandCreatedSymlinks(newLogical, createdLinks);
      if (isExistingDirectory(expanded)) {
        logicalPwd = newLogical;
        physicalCwd = realPathOf(expanded) ?? expanded;
      }
      continue;
    }

    // ④ git：写类子命令只在**工作区内**放行；主区的写（apply/checkout/reset/merge…）一律拒。
    //    repo 路径用**真实落点**判（0007 todo #5：工作区里 `ln -s ~/.lifeos alias` 后 `git -C alias config` 写的是主区仓）
    if (/(^|\s)git(\s|$)/.test(segment)) {
      const verdict = gitVerdict(segment);
      if (verdict.writes) {
        const landing = shellLandingPathOf(cleanArg(verdict.repo ?? "."), physicalCwd);
        const expanded = expandCreatedSymlinks(landing, createdLinks);
        const repo = realPathOf(expanded) ?? resolve(expanded);
        if (!isInsideWorktree(repo)) {
          return {
            allow: false,
            reason: `拒绝执行：${segment}\n原因：git 写操作会让主区偏离"只由合并写入"（主区未提交的改动 merge 时不设防，会被静默冲掉）。\n`
              + `要在 Task 的分支上做事，请先 \`cd\` 进该 Task 的 repo/ 或 home/ 工作区再执行。`,
          };
        }
      }
    }

    // ③ 脚本 / 解释器：能读就读进来递归分析（脚本路径与内层 cwd 都按真实落点）
    const firstToken = segment.split(/\s+/)[0] ?? "";
    if (["bash", "sh", "zsh", "source", "."].includes(firstToken)) {
      const scriptArg = segment.split(/\s+/).slice(1).map(cleanArg).find((token) => !token.startsWith("-"));
      if (scriptArg !== undefined) {
        const landing = shellLandingPathOf(scriptArg, physicalCwd);
        const expanded = expandCreatedSymlinks(landing, createdLinks);
        const scriptPath = realPathOf(expanded) ?? resolve(expanded);
        const body = await readFile(scriptPath, "utf8").catch(() => undefined);
        if (body !== undefined) {
          const inner = await decideBash({ ...input, command: body, cwd: dirname(scriptPath), depth: depth + 1 });
          if (!inner.allow) return inner;
        }
      }
      continue;
    }

    // ⑧ 解释器一行流：`python3 -c "…"` / `node -e "…"`——把引号里的路径也拿出来判
    const targets: string[] = [];
    if (INTERPRETER.test(firstToken) && segment.split(/\s+/).some((token) => token === "-c" || token === "-e" || token === "--eval")) {
      targets.push(...quotedPaths(segment));
    }

    // ⑤⑥⑦ 命令类：重定向、tee、sed -i、perl -i、mv/cp/ln/rm/mkdir/touch…
    targets.push(...redirectTargets(segment));
    if (WRITE_COMMANDS.has(firstToken)) {
      const args = segment.split(/\s+/).slice(1).filter((token) => !token.startsWith("-")).map((token) => cleanArg(token));
      if (["mv", "cp", "ln", "install"].includes(firstToken)) {
        const dest = args.at(-1);
        if (dest !== undefined) targets.push(dest);
      } else {
        targets.push(...args);
      }
    }
    if (/(^|\s)sed\s+(-[a-zA-Z]*i|--in-place)/.test(segment) || /(^|\s)perl\s+-[a-zA-Z]*i/.test(segment)) {
      const last = segment.split(/\s+/).at(-1);
      if (last !== undefined) targets.push(cleanArg(last));
    }
    // `dd of=…`
    for (const match of segment.matchAll(/of=("[^"]+"|'[^']+'|\S+)/g)) {
      const raw = match[1]?.replace(/^["']|["']$/g, "");
      if (raw !== undefined) targets.push(raw);
    }
    // `cat > f <<EOF`：重定向已覆盖 f；`<<EOF` 之后的内容由 heredoc 解析跳过（不解析成命令）
    const heredoc = /<<-?\s*'?([A-Za-z_][A-Za-z0-9_]*)'?/.exec(segment);

    for (const raw of targets) {
      if (raw === "" || raw.includes("$") || raw.startsWith("-")) continue;
      // shell token：不剥 `@`、不认 `file://`、不折 `..`（D2）；相对 token 由**内核按 physical cwd** 打开
      const landing = shellLandingPathOf(raw, physicalCwd);
      const expanded = expandCreatedSymlinks(landing, createdLinks);
      const verdict = await decideWriteEntry({
        home: input.home, scope: input.scope, taskId: input.taskId, raw: expanded, cwd: physicalCwd, semantics: "shell", subject: input.subject,
        ...(input.userId !== undefined ? { userId: input.userId } : {}),
      });
      if (!verdict.allow) {
        return {
          allow: false,
          reason: `拒绝执行：${segment}\n（它会写 ${expanded}）\n${verdict.reason}`,
        };
      }
    }
    // `ln -s` 创建的链接对**后续段**生效（同一条命令里执行时链接已存在）
    // `ln` 的目标由内核按 physical cwd 解析（不是 logical PWD）
    createdLinks.push(...createdSymlinksOf(segment, physicalCwd));
    void heredoc;
  }
  return { allow: true };
}

// ── 扩展到 Pi（tool_call 钩子）────────────────────────────────────────────

/** 与其它内联扩展用同一个类型（`assembly.ts` 同款导入）：不自定义形状，Pi 改接口时一处报错。 */
type RawExtension = InlineExtension;

/** 按路径写文件的工具（判据直接作用在 `input.path` 上）。**导出**：wiring 测试要盯住它（W4）。 */
export const WRITE_TOOLS: ReadonlySet<string> = new Set(["write", "edit"]);

/** 能间接写文件的命令执行工具（走 `decideBash`）。 */
export const BASH_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"]);

/**
 * 挂到会话上的写入守卫。`getTaskId` 每次调用现读（会话中途可切 Task，创建时取一次会永久滞后）。
 */
/**
 * 取当前用户 uid，**取不到返回 undefined**（不报错）。
 * 新装家目录在用户第一次改档案前没有 `users/<uid>/user.json` —— 那时"用户层不存在"是正常情形。
 */
async function getCurrentUserIdSafely(): Promise<string | undefined> {
  return existingUserId(resolveHome()).catch(() => undefined);
}

export function createLifeOsWriteGuardExtension(input: {
  agentId: string; projectId: string; getTaskId: () => string | undefined;
  /**
   * 当前会话的 feature（Task 0066）：**同号 Task 消歧**用。
   * 与 `getTaskId` 一样必须每次现读——会话可以中途切 Task/feature。
   */
  getFeatureId?: () => string | undefined;
  /**
   * 取当前用户 uid（协议 §4.2.1）。由调用方注入，默认走 `profile.existingUserId`。
   * 注入点存在是为了测试能固定 uid，且**纯逻辑不读盘**这条纪律仍然成立。
   */
  getUserId?: () => Promise<string | undefined>;
}): RawExtension {
  const baseScope: GuardScope = { agentId: input.agentId, projectId: input.projectId };
  /** 每次现读 scope：featureId 与会话指针一样会中途变，不能创建时取一次（Task 0066）。 */
  const scopeOf = (): GuardScope => {
    const featureId = input.getFeatureId?.();
    return featureId === undefined || featureId === "" ? baseScope : { ...baseScope, featureId };
  };
  return {
    name: "lifeos-write-guard",
    hidden: true,
    factory: (pi) => {
      pi.on("tool_call", async (event, ctx) => {
        const typed = event as { toolName?: unknown; input?: Record<string, unknown> };
        const toolName = typeof typed.toolName === "string" ? typed.toolName : "";
        const home = resolveHome();
        const taskId = input.getTaskId();
        // 0067 · A1：主体**每轮现读**（同一会话既可能被房主触发、也可能被访客触发）。
        // 归约只有一处：`turn-actor.ts` 的 `reduceTurnOrigin`；Actor→subject 只有一处：`pathSubjectOfActor`。
        const branch = (ctx.sessionManager?.getBranch?.() ?? []) as ReadonlyArray<BranchEntry>;
        const subject = pathSubjectOfActor(reduceTurnOrigin(currentOriginOf(branch)));

        if (WRITE_TOOLS.has(toolName)) {
          const raw = typed.input?.path;
          if (typeof raw !== "string" || raw.trim() === "") return;   // 参数不合法交给工具自己报
          const userId = await (input.getUserId ?? getCurrentUserIdSafely)();
          // **入口解析**（coder 0008）：Pi 会把 `@foo` 当 `foo`、把 `file://…` 转路径——守卫必须用同一个落点判。
          const verdict = await decideWriteEntry({
            home, scope: scopeOf(), taskId, raw, cwd: ctx.cwd, semantics: "pi", subject,
            ...(userId !== undefined ? { userId } : {}),
          });
          if (!verdict.allow) return { block: true, reason: verdict.reason };
          return;
        }

        if (BASH_TOOLS.has(toolName)) {
          const command = typed.input?.command;
          if (typeof command !== "string" || command.trim() === "") return;
          const userId = await (input.getUserId ?? getCurrentUserIdSafely)();
          const verdict = await decideBash({ home, scope: scopeOf(), taskId, command, cwd: ctx.cwd, subject, ...(userId !== undefined ? { userId } : {}) });
          if (!verdict.allow) return { block: true, reason: verdict.reason };
        }
      });
    },
  };
}
