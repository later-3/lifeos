// Task 目录内的窄删除（feature f-b75pwn5nnrer · P2′ · 设计见该 feature 的 `docs/02-方案.md` §2）。
//
// 它只做一件事：把**某个 Task 目录内**的若干路径从版本里移除，并把移除做成**一个提交**。
// 合并**不在它这里**——合并仍只有 `lifeos_merge` 一个入口。两个动作混在一起时，
// 任何一步失败都说不清是哪一步（P1′ 之前的实现把「删 + 合」串成一条链，才会出现
// “工作区被删、删除却没进 main”这种半截状态）。
//
// 五条纪律（每条都能指到实测或设计定稿）：
// 1. **作用域 = 一个 Task 目录**：越界 / 通配 / `..` / 空列表 / 空 reason 全拒，且**逐条报原因、
//    不做部分执行**（部分执行会让“哪几条生效了”只存在于回执里）。
// 2. **`realpath` 判据**：字符串看起来在根下不算数——中间任何一段是软链，真实落点就出去了。
//    所以每条路径都要 `realpath`，且必须在 Task 根之下（设计 §2 步骤 2）。
// 3. **分支复用**：`removeWorktree` 不删分支（`task-worktree.ts`），已合并关闭的 Task 再建工作区时
//    `-b` 硬建会 `branch already exists` → 缺省 `branchMode:"reuse"`（存在就 checkout）。
// 4. **只产生一个提交**；没有可删的就 `skipped`，**不产生空提交**（空提交会让合并看起来“做了事”）。
// 5. **不产生“第二处脏”**：工作区里除了本次 paths 以外的未提交改动 → 先拒（与 P1′ 同一道脏门、同一份文案），
//    否则提交会把这些改动一起带走，或者删完剩下一个更脏的工作区。
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import { recordAudit } from "./guest/audit.ts";
import { log } from "./logging.ts";
import { resolveHome } from "./home.ts";
import { dirtyMessageOf, dirtyPathsIn } from "./task-merge.ts";
import { failureDetailOf } from "./worktree-identity.ts";
import {
  HOME_DIR, boundProjectsOf, createHomeWorktree, homeWorktreeBranchOf, isRegisteredWorktree, withRepoLock,
} from "./task-worktree.ts";

const run = promisify(execFile);

/**
 * 三个 flag 与 `task-merge.ts` / `task-worktree.ts` 的同名包装一致：
 * - `core.quotePath=false`：否则中文路径在输出里是八进制转义，任何按路径的比对都永远不命中；
 * - `LC_ALL=C`：git 的报错与状态词不随机器语言变（本仓库其余 git 调用同一口径）。
 */
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", cwd, "-c", "core.quotePath=false", ...args], {
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, LC_ALL: "C" },
  });
  return stdout;
}

/** Task 在一个仓里的根：**仓内相对路径** + 它那条分支名（同一份事实，别处不再拼）。 */
export type TaskRoot = {
  /** `agents/<agentId>/projects/<projectId>/features/<featureId>/tasks/<目录名>` */
  rel: string;
  /** `task/<agentId>/<projectId>/<featureId>/<NNNN>`（与建工作区同一实现）。 */
  branch: string;
};

/**
 * 从 Task 坐标算出它在仓里的根与分支名（**纯函数，不碰盘**）。
 *
 * 为什么要它：作用域判定的输入、提交的身份、工作区回收的判据都来自这几个字符串；
 * 各调用点各拼一遍时，一处改了另一处不报错（只会把范围扩大或把工作区建到另一条分支上）。
 */
export function resolveTaskRoot(input: {
  agentId: string; projectId: string; featureId: string; taskId: string; taskDirName: string;
}): TaskRoot {
  const rel = ["agents", input.agentId, "projects", input.projectId, "features", input.featureId, "tasks", input.taskDirName].join("/");
  return { rel, branch: homeWorktreeBranchOf(input) };
}

/** 作用域判定结果：`ok` 时带**规范化后的**路径（去 `./`、去尾部 `/`、去掉被祖先覆盖的重复项）。 */
export type ScopeVerdict = { ok: true; paths: string[] } | { ok: false; issues: string[] };

/** git/glob 的通配元字符：交给 `git rm` 就是“删一片”，与本工具“删指定的这几条”语义相反。 */
const WILDCARD = /[*?[\]]/;
/** 不允许出现在 Task 目录路径里的目录名（设计 §2：`state/`、`sessions/`、`.git/`）。 */
const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set(["state", "sessions", ".git"]);

/**
 * 逐条校验 `paths`，**一次报全**（不是遇到第一条就返回）——用户要一轮改完，而不是一条一条撞。
 *
 * 五种拒绝（设计 §3 的文案在下面各自的 `issues.push` 里）：
 * 绝对路径 / `..` / 通配 / 禁删目录 / 空输入；另外两条是实现细节但同样致命：
 * - **以 `:` 开头**：那是 git pathspec 魔法（`:(glob)**` 能匹配一切），与通配同性质；
 * - **就是根本身**：删根不是“删根内的路径”。
 *
 * `where` 决定“根”是哪一段（P2′ 作用域两段）：
 * - `task`（缺省）：`paths`，根 = 该 Task 目录；
 * - `worktree`：`worktreePaths`，根 = 该 Task 的 home 工作区根。
 * **注意**：单个列表只管“能不能写出来”；**tracked 能不能删**由解析后的位置决定（见 `runInTask`），
 * 不按列表分——否则同一个文件换个列表就换条规矩（不可预期）。
 *
 * `scope.root` 只用于文案（作用域写出来，调用方才知道正确形状），不做任何拼接。
 */
export function assertInScope(paths: unknown, scope: { taskId: string; root: string; where?: "task" | "worktree" }): ScopeVerdict {
  const where = scope.where ?? "task";
  /** 越界那句的唯一拼法：两种根只在“Task 目录内 / 工作区内”这几个字上不同。 */
  const outside = where === "task" ? `不在 Task ${scope.taskId} 目录内` : "不在该 Task 的工作区内";
  if (!Array.isArray(paths) || paths.length === 0) {
    return { ok: false, issues: [`${where === "task" ? "paths" : "worktreePaths"} 必填：至少给一条**相对${where === "task" ? " Task 目录" : "该 Task 工作区根"}**的路径（空数组不删任何东西）`] };
  }
  const issues: string[] = [];
  const accepted: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== "string") {
      issues.push(`路径里有一条不是字符串：${JSON.stringify(raw)}`);
      continue;
    }
    let value = raw.trim();
    if (value === "") {
      issues.push("路径里有一条空字符串");
      continue;
    }
    if (value.includes("\0")) {
      issues.push(`路径里含 NUL：${JSON.stringify(value)}`);
      continue;
    }
    if (value.startsWith("/")) {
      issues.push(`${value} 是绝对路径，${outside}（作用域：${scope.root}）`);
      continue;
    }
    if (value.startsWith(":")) {
      issues.push(`路径不接受 git pathspec 魔法（以 : 开头）：${value}`);
      continue;
    }
    if (WILDCARD.test(value)) {
      issues.push(`路径不接受通配符：${value}`);
      continue;
    }
    while (value.startsWith("./")) value = value.slice(2);
    value = value.replace(/\/+$/, "");
    if (value === "" || value === ".") {
      issues.push(where === "task"
        ? `${raw.trim()} 就是 Task ${scope.taskId} 的根目录；paths 必须指向它内部的路径`
        : `${raw.trim()} 就是该 Task 工作区的根目录（不能整个删；要删里面的路径就逐条写）`);
      continue;
    }
    const segments = value.split("/");
    const bad = segments.find((segment) => segment === "" || segment === "." || segment === "..");
    if (bad === "..") {
      issues.push(`${raw.trim()} ${outside}（含 ".."；作用域：${scope.root}）`);
      continue;
    }
    if (bad !== undefined) {
      issues.push(`${raw.trim()} 不是规范路径（多余的 / 或 . 段）：${value}`);
      continue;
    }
    const forbidden = segments.find((segment) => FORBIDDEN_SEGMENTS.has(segment));
    if (forbidden !== undefined) {
      issues.push(`${raw.trim()} 在禁删范围内（state/、sessions/、.git/）：${forbidden}`);
      continue;
    }
    accepted.push(value);
  }
  if (issues.length > 0) return { ok: false, issues };
  // 祖先已列时，子路径重复且顺序上会先删父再撞子（`git rm -r a` 之后 `a/b` 已不存在）→ 只留祖先。
  const set = [...new Set(accepted)];
  const normalized = set.filter((path) => !set.some((other) => other !== path && path.startsWith(`${other}/`)));
  return { ok: true, paths: normalized };
}

export type GitRmItem = {
  /** 规范化后的（相对列表基）路径（用户给的那条）。 */
  path: string;
  /** 它属于哪一段作用域：`task` = Task 目录内；`worktree` = 工作区根之下、Task 目录之外。 */
  base: "task" | "worktree";
  /** 绝对路径（在将被执行的那棵树里）。 */
  abs: string;
  exists: boolean;
  /** 索引里有没有它（有 → `git rm`，没有 → 删文件）。 */
  tracked: boolean;
  /** 落盘体积（目录递归求和，软链按链接本身计、不跟进去）。 */
  bytes: number;
};

export type GitRmStatus =
  | "planned"    // dry-run：清单已出，一个字节没动
  | "deleted"    // 删了（committed 说明有没有产生提交）
  | "skipped"    // 没有可删的东西（幂等重放 / 路径本就不存在）
  | "out-of-scope"
  | "wrong-segment"   // 路径写错了段（D3）：在另一段上存在 → 应写进另一个参数
  | "branch-mismatch" // 工作区 HEAD 不在它自己的分支上（D2）：提交会落到别的分支
  | "main-dirty"
  | "worktree-dirty"
  | "branch-exists"
  | "failed";

export type GitRmResult = {
  ok: boolean;
  status: GitRmStatus;
  /** 给人看的一段话：发生了什么、下一步是什么（拒绝时还要说清谁该做什么）。 */
  message: string;
  /** 目标 Task 的完整坐标（跨 Agent 时**指向目标**，不是调用者）。 */
  task: { agentId: string; projectId: string; featureId: string; taskId: string };
  worktree?: string;
  branch?: string;
  /** 这次是工作区建的（apply 时才会建）。 */
  worktreeCreated?: boolean;
  /** 工作区 HEAD 实际所在的分支（`branch-mismatch` 时给出来源；detached 时是 `HEAD`）。 */
  currentBranch?: string;
  /** 清单是在哪棵树上量的：工作区，还是（工作区不存在时）主区。 */
  inspectedIn?: "worktree" | "main";
  items?: GitRmItem[];
  /** 提交的短 sha（`committed === true` 时必有）。 */
  commit?: string;
  committed?: boolean;
  dirtyFiles?: string[];
};

const homeOf = (): string => resolveHome();

/** 体积：目录递归求和；软链按链接本身（`lstat`）计，不跟进去（否则链接指向外面时会把别人算进来）。 */
async function sizeOf(path: string): Promise<number> {
  const info = await fs.lstat(path).catch(() => undefined);
  if (info === undefined) return 0;
  if (!info.isDirectory()) return info.size;
  let total = 0;
  for (const entry of await fs.readdir(path, { withFileTypes: true }).catch(() => [])) {
    total += await sizeOf(join(path, entry.name));
  }
  return total;
}

/** 一条路径在索引里有没有东西（目录：下面任一文件被跟踪即算）。 */
async function trackedOf(cwd: string, repoRel: string): Promise<boolean> {
  const out = await git(cwd, ["ls-files", "-z", "--", repoRel]).catch(() => "");
  return out.split("\0").some((entry) => entry !== "");
}

/**
 * 真实落点（设计 §2 步骤 2）：从目标往上找**第一个存在**的祖先做 `realpath`，再把剩下的段接回去。
 *
 * 目标本身不存在时也必须算——它的父目录完全可能是软链，落点照样在作用域外；
 * 只对存在的路径做 `realpath` 会漏掉“新建路径穿过软链”这一整类。
 * 一路到根都没有（理论上不会）→ `undefined`，由调用方当“拒”处理。
 */
async function realResolveOf(abs: string): Promise<string | undefined> {
  let probe = abs;
  const rest: string[] = [];
  for (;;) {
    const real = await fs.realpath(probe).catch(() => undefined);
    if (real !== undefined) return rest.length === 0 ? real : join(real, ...rest);
    const parent = dirname(probe);
    if (parent === probe) return undefined;
    rest.unshift(basename(probe));
    probe = parent;
  }
}

/** 真实落点是否在 `realRoot` 之下（严格子路径：根本身不算）。 */
function isUnder(realRoot: string, resolved: string): boolean {
  return resolved !== realRoot && resolved.startsWith(realRoot + sep);
}

/** 量一份清单（只读）：存在 / 被跟踪 / 体积。dry-run 的输出就是它。 */
async function planItems(input: {
  cwd: string; base: string; paths: string[]; baseOf: "task" | "worktree"; repoRelOf: (path: string) => string;
}): Promise<GitRmItem[]> {
  const items: GitRmItem[] = [];
  for (const path of input.paths) {
    const abs = join(input.base, ...path.split("/"));
    const exists = await fs.lstat(abs).then(() => true, () => false);
    items.push({
      path, base: input.baseOf, abs, exists,
      tracked: await trackedOf(input.cwd, input.repoRelOf(path)),
      bytes: await sizeOf(abs),
    });
  }
  return items;
}

/** 提交信息：标题带调用者与 reason 首行，正文列删除项与 Task trailer（协议 §3.7 的署名约定）。 */
export function commitMessageOf(input: {
  callerId: string; reason: string; paths: string[];
  coords: { agentId: string; projectId: string; featureId: string; taskId: string };
}): string {
  const subjectHead = input.reason.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "删除 Task 目录内的路径";
  const subject = `git_rm(${input.callerId}): ${subjectHead.length > 72 ? `${subjectHead.slice(0, 71)}…` : subjectHead}`;
  return [
    subject,
    "",
    ...input.paths.map((path) => `- ${path}`),
    "",
    `Task: ${input.coords.agentId}/${input.coords.projectId}/${input.coords.featureId}/${input.coords.taskId}`,
  ].join("\n");
}

/** 一条路径是否落在本次的删除目标里（用于把“本来就该脏”的目标从脏门里排掉）。 */
function withinTargets(repoRel: string, targets: string[]): boolean {
  return targets.some((target) => repoRel === target || repoRel.startsWith(`${target}/`));
}

export type GitRmInput = {
  coords: { agentId: string; projectId: string; featureId: string; taskId: string; taskDirName: string; taskDir: string };
  /** 用户给的原始值（校验在 `assertInScope` 里，所以这里故意是 unknown）。 */
  paths: unknown;
  /**
   * 第二段作用域（P2′ 用户拍板）：相对**该 Task 的 home 工作区根**。
   * 这一段里**只收未跟踪/被忽略的残留**（工作区里剩下的东西本来就是它的残留）；
   * 被跟踪的内容一律拒——Task 目录之外可能落着别的 Task / 共享层的正文。
   * 解析后落回 Task 目录内的路径按第一段规则（tracked 也可删），不按“它在哪个列表”分。
   */
  worktreePaths?: unknown;
  reason: unknown;
  apply: boolean;
  branchMode: "reuse" | "create";
  /** 执行者（提交署名与审计 actor）：谁在这件事上动手。 */
  callerId: string;
};

/**
 * 「定位工作区 → 校验 → 清单/删除 → 一个提交」的全链（**不含合并**）。
 *
 * 拒绝的前后顺序是有理由的：**先参数、再作用域、再工作区状态**——
 * 参数或作用域不合法时根本不碰 git（也不建工作区），这样“被拒”等于“一个字节都没动”。
 */
/**
 * 两段作用域的合校（P2′ 用户拍板）：任一不合法就**整批拒**（不做部分执行）。
 *
 * 两段的基不同，所以分开校验：
 * - `paths` → 相对 **Task 目录**（沿用原契约）；
 * - `worktreePaths` → 相对 **该 Task 的 home 工作区根**（用来清工作区根上的残留，如 `x.tmp`、`.probe-*`）。
 *
 * **tracked 能不能删不在这里判**：它由解析后的**位置**决定（见 `runInTask`），
 * 不能按“写在哪个列表”分——同一个文件换个列表就换条规矩，是最难解释的行为。
 */
export function assertScopes(
  paths: unknown,
  worktreePaths: unknown,
  scope: { taskId: string; root: string },
): { ok: true; paths: string[]; worktreePaths: string[] } | { ok: false; issues: string[] } {
  const empty = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.length === 0);
  const taskEmpty = empty(paths);
  const worktreeEmpty = empty(worktreePaths);
  if (taskEmpty && worktreeEmpty) {
    return {
      ok: false,
      issues: ["paths / worktreePaths 必填：至少给一条（`paths` 相对 Task 目录，`worktreePaths` 相对该 Task 的工作区根）"],
    };
  }
  const issues: string[] = [];
  const taskVerdict = taskEmpty ? undefined : assertInScope(paths, { taskId: scope.taskId, root: scope.root });
  if (taskVerdict !== undefined && !taskVerdict.ok) issues.push(...taskVerdict.issues);
  const worktreeVerdict = worktreeEmpty
    ? undefined
    : assertInScope(worktreePaths, { taskId: scope.taskId, root: "该 Task 的 home 工作区根", where: "worktree" });
  if (worktreeVerdict !== undefined && !worktreeVerdict.ok) issues.push(...worktreeVerdict.issues);
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    paths: taskVerdict !== undefined && taskVerdict.ok ? taskVerdict.paths : [],
    worktreePaths: worktreeVerdict !== undefined && worktreeVerdict.ok ? worktreeVerdict.paths : [],
  };
}

/**
 * 两段一起量清单（只读）：存在 / 被跟踪 / 体积，并顺带做**落点校验**。
 *
 * 落点校验的根是 `realpath` 出来的（不是字符串前缀）：`paths` 必须落在 Task 目录之下，
 * `worktreePaths` 必须落在工作区根之下——两边都不许穿过软链溜出去。
 */
async function planScoped(input: {
  cwd: string; container: string; taskBase: string; rootRel: string;
  paths: string[]; worktreePaths: string[];
}): Promise<{
  items: GitRmItem[];
  escapes: string[];
  /** 实参里的“放错段”（D3）：在本段里不存在、却在另一段上存在——直接说清应该写进哪个参数。 */
  misplaced: { path: string; should: "paths" | "worktreePaths" }[];
  realTaskRoot: string;
}> {
  const realContainer = await fs.realpath(input.container).catch(() => undefined);
  const realTaskRoot = await fs.realpath(input.taskBase).catch(() => undefined);
  if (realContainer === undefined || realTaskRoot === undefined) {
    throw new Error(`读不到作用域根的真实路径：${input.taskBase}`);
  }
  const items: GitRmItem[] = [];
  const escapes: string[] = [];
  const misplaced: { path: string; should: "paths" | "worktreePaths" }[] = [];
  const existsAt = (base: string, path: string): Promise<boolean> =>
    fs.lstat(join(base, ...path.split("/"))).then(() => true, () => false);

  for (const path of input.paths) {
    const abs = join(input.taskBase, ...path.split("/"));
    const resolved = await realResolveOf(abs);
    if (resolved === undefined || !isUnder(realTaskRoot, resolved)) {
      escapes.push(`${path} 的真实落点不在 Task 目录内（realpath：${resolved ?? "解析不到"}）`);
      continue;
    }
    const exists = await fs.lstat(abs).then(() => true, () => false);
    // 放错段：Task 目录里没有它，工作区根上却有 → 它属于 `worktreePaths`。
    if (!exists && await existsAt(input.container, path)) {
      misplaced.push({ path, should: "worktreePaths" });
      continue;
    }
    items.push({
      path, base: "task", abs, exists,
      tracked: await trackedOf(input.cwd, `${input.rootRel}/${path}`),
      bytes: await sizeOf(abs),
    });
  }

  for (const path of input.worktreePaths) {
    const abs = join(input.container, ...path.split("/"));
    const resolved = await realResolveOf(abs);
    if (resolved === undefined || !isUnder(realContainer, resolved)) {
      escapes.push(`${path} 的真实落点不在该 Task 的工作区内（realpath：${resolved ?? "解析不到"}）`);
      continue;
    }
    const exists = await fs.lstat(abs).then(() => true, () => false);
    // 反向的放错段：工作区根上没有它，Task 目录里却有 → 它属于 `paths`。
    if (!exists && await existsAt(input.taskBase, path)) {
      misplaced.push({ path, should: "paths" });
      continue;
    }
    items.push({
      path, base: "worktree", abs, exists,
      tracked: await trackedOf(input.cwd, path),
      bytes: await sizeOf(abs),
    });
  }

  return { items, escapes, misplaced, realTaskRoot };
}

/** 目标层判定的两种结局：可继续 / 拒（带状态与一段话）。 */
type TargetVerdict =
  | { ok: true; items: GitRmItem[] }
  | { ok: false; status: "out-of-scope" | "wrong-segment"; message: string };

/**
 * **同一套判据**（D1）：dry-run 与 apply 都只走这一个函数，两边结论必须一致。
 *
 * 判据顺序（全部在**动盘之前**，所以“被拒”等于“一个字节都没动”）：
 * 落点（realpath）→ 放错段（D3）→ 段内 tracked 规矩。
 */
async function evaluateTargets(input: {
  cwd: string; container: string; taskBase: string; rootRel: string;
  paths: string[]; worktreePaths: string[];
}): Promise<TargetVerdict> {
  const planned = await planScoped(input);
  if (planned.escapes.length > 0) {
    return {
      ok: false, status: "out-of-scope",
      message: ["这些路径会落出作用域（一个都没删）：", ...planned.escapes.map((issue) => `- ${issue}`)].join("\n"),
    };
  }
  if (planned.misplaced.length > 0) {
    return {
      ok: false, status: "wrong-segment",
      message: [
        "这些路径写错了段（一个都没删）：",
        ...planned.misplaced.map((item) => `- ${item.path}：它在${item.should === "paths" ? ` Task 目录（${input.rootRel}）` : `该 Task 的工作区根（${input.container}）`}上，`
          + `应写进 \`${item.should}\`（${item.should === "paths" ? "相对 Task 目录" : "相对工作区根"}）`),
      ].join("\n"),
    };
  }
  /*
   * **tracked 的规矩按位置定**（用户拍板）：Task 目录内 tracked 可删；目录之外只收 untracked/ignored——
   * 那里可能落着别的 Task 或共享层的正文。位置用 **realpath 解析后的落点**判（软链会把落点搬走）。
   */
  const trackedOutside: string[] = [];
  for (const item of planned.items) {
    if (!item.tracked) continue;
    const resolved = await realResolveOf(item.abs);
    if (resolved === undefined || !isUnder(planned.realTaskRoot, resolved)) trackedOutside.push(item.path);
  }
  if (trackedOutside.length > 0) {
    return {
      ok: false, status: "out-of-scope",
      message: [
        "Task 目录之外只允许删**未跟踪/被忽略**的残留（一个都没删）：",
        ...trackedOutside.map((path) => `- ${path}：已被 git 跟踪；那个位置可能落着别的 Task 或共享层的正文`),
        "要删已跟踪内容，把它写进 `paths`（相对 Task 目录）——那属于该 Task 自己的改动。",
      ].join("\n"),
    };
  }
  return { ok: true, items: planned.items };
}

/** 工作区 HEAD 的分支名（detached 时是字面量 `HEAD`——那就是“不在任何分支上”，同样该拒）。 */
async function headBranchOf(worktree: string): Promise<string> {
  return (await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
}

/**
 * 「定位工作区 → 校验 → 清单/删除 → 一个提交」的全链（**不含合并**）。
 *
 * 拒绝的前后顺序是有理由的：**先参数、再作用域、再工作区状态**——
 * 参数或作用域不合法时根本不碰 git（也不建工作区），这样“被拒”等于“一个字节都没动”。
 */
export async function gitRmInTask(input: GitRmInput): Promise<GitRmResult> {
  const coords = input.coords;
  const task = { agentId: coords.agentId, projectId: coords.projectId, featureId: coords.featureId, taskId: coords.taskId };
  const root = resolveTaskRoot({
    agentId: coords.agentId, projectId: coords.projectId, featureId: coords.featureId,
    taskId: coords.taskId, taskDirName: coords.taskDirName,
  });
  const scope = assertScopes(input.paths, input.worktreePaths, { taskId: coords.taskId, root: root.rel });
  if (!scope.ok) {
    return {
      ok: false, status: "out-of-scope", task,
      message: ["这些路径不能删（一个都没动）：", ...scope.issues.map((issue) => `- ${issue}`)].join("\n"),
    };
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason === "") {
    return {
      ok: false, status: "out-of-scope", task,
      message: "reason 必填：写清为什么删（它进提交信息与审计；空 reason 等于没留痕）",
    };
  }

  const taskKey = `git-rm:${coords.taskDir}`;
  return await withRepoLock(taskKey, async () => {
    try {
      return await runInTask(input, task, root, scope.paths, scope.worktreePaths, reason);
    } catch (error) {
      // backend 2.24：失败原因带子进程的原生 stderr，不能只剩 `Command failed: …` 一行。
      const detail = failureDetailOf(error);
      void log.error("task-git-rm", "execute", "删除失败", {
        agentId: input.callerId,
        details: { task: `${task.agentId}/${task.featureId}/${task.taskId}`, reason: detail.slice(0, 200) },
      });
      return { ok: false, status: "failed", task, message: `删除没有完成：${detail}` };
    }
  });
}

/** `gitRmInTask` 的主体（锁内、异常已由外层兜住）。 */
async function runInTask(
  input: GitRmInput,
  task: GitRmResult["task"],
  root: TaskRoot,
  paths: string[],
  worktreePaths: string[],
  reason: string,
): Promise<GitRmResult> {
  const coords = input.coords;
  const worktree = join(coords.taskDir, HOME_DIR);
  let worktreeCreated = false;
  const present = await isRegisteredWorktree(worktree);

  /*
   * **D2：工作区在不在它自己的分支上**——必须在动任何东西之前校验。
   * 不同分支时提交会落在另一个分支（或 detached HEAD）上，而回执照写 Task 分支名：`lifeos_merge` 合的是分支 X、
   * 删除却在 Y 上——“静默成功”。
   * 期望分支名用 `homeWorktreeBranchOf`（与建工作区同一份实现），不另拼一份。
   */
  if (present) {
    const current = await headBranchOf(worktree);
    if (current !== root.branch) {
      return {
        ok: false, status: "branch-mismatch", task, worktree, branch: root.branch, currentBranch: current,
        message: [
          "工作区没在它自己的分支上，拒绝删除（一个字节都没动）：",
          `- 当前分支：${current === "" ? "（读不到）" : current}`,
          `- 期望分支：${root.branch}`,
          "删除的提交必须落在 Task 的那条分支上，否则 lifeos_merge 合的是分支 X、删除却在 Y——删除看起来“没生效”。",
          `切回来：git -C ${worktree} checkout ${root.branch}`,
        ].join("\n"),
      };
    }
  }

  if (!present) {
    /*
     * 建工作区之前**先看主区**（设计 §3）：
     * `git worktree add` 只从 commit 检出——主区里未提交的东西在工作区里不存在。
     * 于是“要删的文件其实在脏主区里”会表现为“工作区里没有它 → skipped”，
     * 而那是最会误导人的一种回答（用户以为删完了，下一个人又看见它）。
     * 所以主区脏就拒，文案与 P1′ 合并的 `main-dirty` 同一份（`dirtyMessageOf`）。
     */
    const dirty = await dirtyPathsIn(homeOf());
    if (dirty === undefined) {
      return { ok: false, status: "failed", task, message: "读不到主区（家目录仓）的 git 状态——它还是个合法的检出吗？" };
    }
    if (dirty.length > 0) {
      return {
        ok: false, status: "main-dirty", task, dirtyFiles: dirty,
        message: dirtyMessageOf("main", homeOf(), dirty, coords.agentId),
      };
    }
    if (input.branchMode === "create" && await branchExistsIn(homeOf(), root.branch)) {
      return {
        ok: false, status: "branch-exists", task, branch: root.branch,
        message: [
          `分支 ${root.branch} 已存在，branchMode:"create" 不覆盖它（一个字节都没动）。`,
          "删完的提交要落在**这条 Task 的分支**上，所以缺省是 branchMode:\"reuse\"（存在就 checkout 它）。",
          "确实要另开一条新分支时，先换一个 Task（Task 编号决定分支名），不要在这里硬建。",
        ].join("\n"),
      };
    }
    if (!input.apply) {
      /*
       * dry-run 不建工作区：`git worktree add` 会在仓里登记一条新工作区（并检出一整棵树），
       * 那已经不是“一个字节都不动”了。清单改在主区上量——同一套判据、只是树不同；
       * 回执里写明 `inspectedIn: "main"`，apply 时才建工作区。
       * 工作区根那一段在主区上就是**家目录仓根**（`worktreePaths` 的基与它同构）。
       */
      const container = homeOf();
      const mainBase = join(container, ...root.rel.split("/"));
      if (!await isDir(mainBase)) {
        return {
          ok: false, status: "failed", task,
          message: `主区里没有这个 Task 目录：${mainBase}（Task 定位到了，但它的目录不在家目录仓里）`,
        };
      }
      // D1：dry-run 与 apply 走**同一个** `evaluateTargets`（同一套判据），只是树不同。
      const verdict = await evaluateTargets({ cwd: container, container, taskBase: mainBase, rootRel: root.rel, paths, worktreePaths });
      if (!verdict.ok) return { ok: false, status: verdict.status, task, message: verdict.message };
      return {
        ok: true, status: "planned", task, branch: root.branch, inspectedIn: "main", items: verdict.items,
        message: planMessage(verdict.items, `主区 ${container}（工作区不存在：apply 时会先建，branchMode:${input.branchMode}）`),
      };
    }
    const made = await createHomeWorktree({
      taskDir: coords.taskDir, taskId: coords.taskId, agentId: coords.agentId, projectId: coords.projectId,
      boundProjects: await boundProjectsOf(coords.agentId), taskDirName: coords.taskDirName,
      branchMode: input.branchMode, archive: false,
    });
    if (made.path === undefined) {
      return {
        ok: false, status: "failed", task, branch: root.branch,
        message: `工作区没有建成：${made.skipped ?? "原因未知"}（什么都没删）`,
      };
    }
    worktreeCreated = true;
  }

  const taskBase = join(worktree, ...root.rel.split("/"));
  if (!await isDir(taskBase)) {
    return {
      ok: false, status: "failed", task, worktree, branch: root.branch, worktreeCreated,
      message: `工作区里没有这个 Task 目录：${taskBase}（工作区在分支 ${root.branch} 上；它的检出里缺这条 Task）`,
    };
  }
  // D1：与上面那条 dry-run 支路走**同一个**判据函数，只是树不同。
  const verdict = await evaluateTargets({ cwd: worktree, container: worktree, taskBase, rootRel: root.rel, paths, worktreePaths });
  if (!verdict.ok) {
    return { ok: false, status: verdict.status, task, worktree, branch: root.branch, worktreeCreated, message: verdict.message };
  }
  const items = verdict.items;

  if (!input.apply) {
    return {
      ok: true, status: "planned", task, worktree, branch: root.branch, worktreeCreated, inspectedIn: "worktree", items,
      message: planMessage(items, `工作区 ${worktree}`),
    };
  }

  /*
   * 脏门：工作区里**除了本次目标以外**的未提交改动（含 untracked）→ 拒（P1′ 同一道门、同一份文案）。
   * 目标自己当然可能是 untracked（正是这个工具的主场景），所以要把目标从脏清单里排掉；
   * 剩下的任何一条都说明“这个工作区里还有别人的活儿”，提交会把它连同删除一起带走。
   */
  const dirty = await dirtyPathsIn(worktree);
  if (dirty === undefined) {
    return {
      ok: false, status: "failed", task, worktree, branch: root.branch, worktreeCreated,
      message: "读不到工作区的 git 状态（它还是个合法的检出吗？）",
    };
  }
  const targets = items.map((item) => (item.base === "task" ? `${root.rel}/${item.path}` : item.path));
  const other = dirty.filter((path) => !withinTargets(path, targets));
  if (other.length > 0) {
    return {
      ok: false, status: "worktree-dirty", task, worktree, branch: root.branch, worktreeCreated,
      message: dirtyMessageOf("worktree", worktree, other, coords.agentId), dirtyFiles: other,
    };
  }

  // 到这里的 tracked 项一定落在 Task 目录内（上面刚筛过）→ 走 `git rm`；其余走文件删除。
  const trackedPaths = items
    .filter((item) => item.tracked)
    .map((item) => (item.base === "task" ? `${root.rel}/${item.path}` : item.path));
  if (trackedPaths.length > 0) {
    // `-f`：目标本身被改过也照删（调用方指名要删）；工作区里**其它**改动已在脏门拒掉了。
    await git(worktree, ["rm", "-r", "-f", "--", ...trackedPaths]);
  }
  for (const item of items) {
    if (!item.exists) continue;
    // `git rm` 只摘跟踪的；目录里混着的 untracked 文件、以及纯 untracked 路径都走这里。
    await fs.rm(item.abs, { recursive: true, force: true });
  }

  const staged = (await git(worktree, ["diff", "--cached", "--name-only", "-z"])).split("\0").filter((entry) => entry !== "");
  const outside = staged.filter((path) => !withinTargets(path, targets));
  if (outside.length > 0) {
    return {
      ok: false, status: "failed", task, worktree, branch: root.branch, worktreeCreated, inspectedIn: "worktree", items,
      message: `索引里有不属于本次目标的改动（不该发生，已停手未提交）：${outside.join(", ")}`,
    };
  }

  const deleted = items.filter((item) => item.exists || item.tracked);
  if (staged.length === 0) {
    // 只删掉了 untracked（或有路径本就不存在）：索引没变 → 不提交（不制造空提交）。
    if (deleted.length === 0) {
      return {
        ok: true, status: "skipped", committed: false, task, worktree, branch: root.branch, worktreeCreated, inspectedIn: "worktree", items,
        message: "没有可删的东西：这些路径在工作区里都不存在、也没有被跟踪（不产生提交，一个字节没动）。",
      };
    }
    return {
      ok: true, status: "deleted", committed: false, task, worktree, branch: root.branch, worktreeCreated, inspectedIn: "worktree", items,
      message: [
        `已删除 ${String(deleted.length)} 条路径的落盘内容；索引没有变化 → **不产生提交**（不制造空提交）。`,
        "合并仍由 lifeos_merge 做；未跟踪内容的删除不需要合并（它本来就不在版本里）。",
      ].join("\n"),
    };
  }

  const before = (await git(worktree, ["rev-parse", "--short", "HEAD"]).catch(() => "")).trim();
  await git(worktree, [
    "-c", `user.name=${input.callerId}`, "-c", `user.email=${input.callerId}@lifeos.local`,
    "commit", "-q", "-m", commitMessageOf({ callerId: input.callerId, reason, paths: deleted.map((item) => item.path), coords: task }),
  ]);
  const sha = (await git(worktree, ["rev-parse", "--short", "HEAD"])).trim();
  void log.info("task-git-rm", "commit", "删除并提交", {
    agentId: input.callerId,
    details: {
      task: `${task.agentId}/${task.featureId}/${task.taskId}`,
      before, sha, paths: paths.length + worktreePaths.length,
    },
  });
  return {
    ok: true, status: "deleted", committed: true, commit: sha, task, worktree, branch: root.branch, worktreeCreated, inspectedIn: "worktree", items,
    message: [
      `已删除 ${String(deleted.length)} 条路径并提交 ${sha}（分支 ${root.branch}）：`,
      ...deleted.map((item) => `- ${item.path}（${item.tracked ? "已跟踪" : "未跟踪"}，${bytesText(item.bytes)}${item.base === "worktree" ? "，工作区根" : ""}）`),
      "",
      "**没有合并**：要把这些删除带回 main，另调 lifeos_merge（它是合并的唯一入口）。",
    ].filter((line) => line !== "").join("\n"),
  };
}

/** 分支存在性（建工作区用的是同一判据；这里只是为了让 `branchMode:"create"` 报中文错）。 */
async function branchExistsIn(repo: string, branch: string): Promise<boolean> {
  try {
    await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

async function isDir(path: string): Promise<boolean> {
  return fs.stat(path).then((info) => info.isDirectory(), () => false);
}

/** 体积给人看：1024 进制，保留一位小数。 */
export function bytesText(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ["KiB", "MiB", "GiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit] ?? "GiB"}`;
}

/** dry-run 的清单（一个字节不动时给人看的那份）。 */
function planMessage(items: GitRmItem[], where: string): string {
  const lines = items.map((item) => {
    const state = item.tracked
      ? "已跟踪（git rm）"
      : item.exists ? "未跟踪（删文件）" : "不存在（跳过）";
    const base = item.base === "worktree" ? "，工作区根 / Task 目录外" : "";
    return `- ${item.path}：${state}，${bytesText(item.bytes)}${base}`;
  });
  return [
    `dry-run：${String(items.length)} 条路径，在 ${where} 上量（**未改动任何东西**）。`,
    ...lines,
    "apply:true 才会删 + 提交；本工具不合并（合并另调 lifeos_merge）。",
  ].join("\n");
}

/** 审计（旁路事实）：`action` 进闭集，`detail` 是结构化 JSON 短串（不写正文）。 */
export function auditOf(input: {
  callerId: string; task: GitRmResult["task"];
  paths: unknown; worktreePaths: unknown; reason: unknown; apply: boolean; result: GitRmResult;
}): { action: "git_rm"; actor: string; agentId: string; projectId: string; detail: string } {
  const listOf = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  const detail = {
    featureId: input.task.featureId,
    taskId: input.task.taskId,
    apply: input.apply,
    status: input.result.status,
    paths: listOf(input.paths),
    worktreePaths: listOf(input.worktreePaths),
    reason: typeof input.reason === "string" ? input.reason.slice(0, 200) : "",
    committed: input.result.committed === true,
    ...(input.result.commit !== undefined ? { commit: input.result.commit } : {}),
  };
  return { action: "git_rm", actor: input.callerId, agentId: input.task.agentId, projectId: input.task.projectId, detail: JSON.stringify(detail) };
}

/** `gitRmInTask` + 审计（工具外壳只调这一个；HTTP 将来接同一份）。 */
export async function gitRm(input: GitRmInput): Promise<GitRmResult> {
  const result = await gitRmInTask(input);
  const entry = auditOf({
    callerId: input.callerId, task: result.task,
    paths: input.paths, worktreePaths: input.worktreePaths, reason: input.reason, apply: input.apply, result,
  });
  recordAudit(entry);
  return result;
}
