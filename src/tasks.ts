// 任务（协议 §3.7 / §6）：把 Task 的结构落成目录，并维护默认 Task 的按天分片。
//
// - 落点：`agents/<agent>/projects/<project>/tasks/<NNNN>-<标题>/`；编号在本层内连续、四位、不复用；
//   标题可改，ID（NNNN）不变；`task.md` 写 `ID: NNNN` 与唯一状态。
// - 类型（`task.md` 的 `类型` 字段，英文取值）：daily（默认 Task，日常对话）/ development（开发）/ general（普通）。
// - 默认 Task：每个 Agent × 项目一个，目录 `NNNN-default`，类型 daily；按天分片写进 `daily/<日期>.md`。
// - 模板选择（协议 §3.7）：Agent × 项目 → 共享项目 → 协议默认；找到第一份就用，不合并。
// - 业务动作只在这里；Pi 工具（src/agent-tools.ts）与 HTTP 都调它。
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";
import { readProjectManifest, sanitizeSegment } from "./projects.ts";
import { ensureTaskSkeleton, skeletonText, ensureFeatureLayer, ensureFeatureRoot, ensureDefaultFeature } from "./project-skeleton.ts";
import { appendFeatureTaskEntry } from "./features.ts";
import { ensureTaskGroup } from "./group.ts";
import { commitMainPaths, createTaskWorktrees, isGitRepo } from "./task-worktree.ts";
import { taskDocRootOf } from "./task-doc-path.ts";
import {
  DEFAULT_FEATURE_ID,
  featureDirOf,
  featuresRootOf,
  isSafeFeatureId,
  legacyTasksRootOf,
  readSharedFeature,
  sharedFeatureDirOf,
  tasksRootOfFeature,
} from "./feature.ts";

/** 类型是开放集合：由 task-types/<类型>/ 下的模板定义；daily 为系统保留（默认 Task）。 */
export type TaskType = string;
export type TaskCategory = string;

export type TaskContext = { agentId: string; projectId: string };
export type TaskSummary = {
  /** Task ID（四位编号，协议 §3.7）；会话的 activeTaskId 存的就是它。 */
  id: string;
  /** 目录名：NNNN-标题 */
  dirName: string;
  number: number;
  title: string;
  type: string;
  category: string;
  status: string;
  goal: string;
  /**
   * Task 所属的 feature（协议 §3.7 四元组）。`f-default` = 没有需求归属。
   * 迁移窗口内旧位置的 Task 也在这里返回 `f-default`（它们没有登记在任何真实 feature 里）。
   */
  featureId: string;
  path: string;
  /**
   * 该 Task 的**文档**所在目录（协议 §3.7 读侧穿透）：有 `home/` 工作区就是工作区里那份，
   * 否则与 `path` 相同。`path` 是结构身份（两个工作区的挂载点），`docPath` 才是读文档的地方。
   */
  docPath: string;
  /** 普通 Task 的创建日期（YYYY-MM-DD，写在 task.md 字段里）。 */
  date?: string;
  /** 默认 Task（类型 daily）。 */
  isDefault?: boolean;
  /**
   * Task 参与者（T12）：owner 之外的人/Agent。owner 本身不在这里——它就是目录的 agentId。
   * 空数组 = 没有其他参与者（含"只有 Agent 自己"的场景，用户可以不参与）。
   */
  participants?: string[];
  /** 本任务生成/必需的文档（工具回执用） */
  docs?: string[];
};

export type TaskError = { code: string; message: string };

/** 任务模板的机器可读部分（`task-types/<type>/template.json`）；TEMPLATE.md 是给人读的说明。 */
type TaskDocTemplate = { file: string; title: string; sections: string[] };
type TaskCategoryTemplate = { label: string; docs: TaskDocTemplate[]; extraDirs?: string[] };
type TaskTemplate = { schemaVersion: 1; type: string; categories: Record<string, TaskCategoryTemplate> };

const projectDir = (ctx: TaskContext) => join(resolveHome(), "agents", ctx.agentId, "projects", ctx.projectId);

/**
 * 一个 Task 目录：在哪、叫什么、属于哪个 feature。
 * 读侧永远走 `taskDirsOf()`，不要自己拼路径（`api.md` 2.7）。
 */
export type TaskDirEntry = { dir: string; dirName: string; featureId: string };

/**
 * 列出该 Agent × Project 下**所有** Task 目录（协议 §6.5 + 迁移窗口兼容）。
 *
 * 扫两处：
 * - `feature/<fid>/tasks/<NNNN-*>` —— 协议 §6.5 的正式位置；
 * - `tasks/<NNNN-*>` —— **迁移窗口内的旧位置**。迁移完成后这个目录不存在，本分支自然失效。
 *
 * 为什么不缓存：`listTasks()` 一次调用已经要逐个读 `task.md`，多两次 `readdir` 可忽略；
 * 而缓存会引入"刚建的 Task 看不见"这类缺陷（`frontend/code.md` 2.18 同族）。
 */
export async function taskDirsOf(ctx: TaskContext): Promise<TaskDirEntry[]> {
  const out: TaskDirEntry[] = [];
  const TASK_DIR = /^\d{4}-/;

  // ① 正式位置：feature/<fid>/tasks/
  const featureRoot = featuresRootOf(ctx);
  const features = await readdir(featureRoot, { withFileTypes: true }).catch(() => []);
  for (const feature of features) {
    if (!feature.isDirectory()) continue;
    const root = tasksRootOfFeature(ctx, feature.name);
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !TASK_DIR.test(entry.name)) continue;
      out.push({ dir: join(root, entry.name), dirName: entry.name, featureId: feature.name });
    }
  }

  // ② 迁移窗口内的旧位置：tasks/（未搬走的存量 Task）
  const legacyRoot = legacyTasksRootOf(ctx);
  const legacy = await readdir(legacyRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of legacy) {
    if (!entry.isDirectory() || !TASK_DIR.test(entry.name)) continue;
    out.push({ dir: join(legacyRoot, entry.name), dirName: entry.name, featureId: DEFAULT_FEATURE_ID });
  }

  return out;
}

/**
 * Task 文档的读根（协议 §3.7「读侧能穿透」）：
 * 有家目录工作区时文档在工作区里，主区那份是**上次合并**的版本，不能拿来读。
 * 判定在 `task-doc-path.ts` 里一份（结构校验 `home-check.ts` 用同一个，否则两边会读到不同的东西）。
 */
export async function taskDocPathOf(ctx: TaskContext, dirName: string): Promise<string> {
  const entry = (await taskDirsOf(ctx)).find((item) => item.dirName === dirName);
  const taskDir = entry?.dir ?? join(tasksRootOfFeature(ctx, DEFAULT_FEATURE_ID), dirName);
  return taskDocRootOf(taskDir, ctx, dirName);
}

const isDoc = (value: unknown): value is TaskDocTemplate => {
  if (typeof value !== "object" || value === null) return false;
  const doc = value as Partial<TaskDocTemplate>;
  return typeof doc.file === "string" && doc.file !== ""
    && typeof doc.title === "string" && doc.title !== ""
    && Array.isArray(doc.sections) && doc.sections.every((section) => typeof section === "string");
};

const parseTemplate = (raw: string): TaskTemplate | undefined => {
  try {
    const data = JSON.parse(raw) as Partial<TaskTemplate>;
    if (data.schemaVersion !== 1 || typeof data.type !== "string" || typeof data.categories !== "object" || data.categories === null) return undefined;
    const categories: Record<string, TaskCategoryTemplate> = {};
    for (const [key, value] of Object.entries(data.categories as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) return undefined;
      const category = value as Partial<TaskCategoryTemplate>;
      if (typeof category.label !== "string" || !Array.isArray(category.docs) || !category.docs.every(isDoc)) return undefined;
      const extraDirs = Array.isArray(category.extraDirs) ? category.extraDirs.filter((dir): dir is string => typeof dir === "string" && dir !== "" && !dir.includes("/") && !dir.includes("..")) : [];
      categories[key] = { label: category.label, docs: category.docs, ...(extraDirs.length > 0 ? { extraDirs } : {}) };
    }
    return { schemaVersion: 1, type: data.type, categories };
  } catch { return undefined; }
};

/** 模板选择候选（协议 §3.7）：Agent × 项目 → 共享项目 → 协议默认。 */
function templateCandidates(ctx: TaskContext, type: string): string[] {
  const home = resolveHome();
  const paths = [
    join(home, "agents", ctx.agentId, "projects", ctx.projectId, "task-types", type),
    join(home, "projects", ctx.projectId, "task-types", type),
    join(home, "interaction-harness", "task-types", type),
  ];
  return [...new Set(paths)];
}

/** 选第一份存在的模板；不合并。模板损坏时明确失败，不静默降级。 */
async function resolveTaskTemplate(ctx: TaskContext, type: TaskType): Promise<{ template: TaskTemplate; source: string } | TaskError> {
  for (const dir of templateCandidates(ctx, type)) {
    const raw = await readFile(join(dir, "template.json"), "utf8").catch(() => undefined);
    if (raw === undefined) continue;
    const template = parseTemplate(raw);
    if (template === undefined) return { code: "invalid_template", message: `任务模板损坏：${join(dir, "template.json")}` };
    if (template.type !== type) return { code: "invalid_template", message: `任务模板类型不匹配：${join(dir, "template.json")}（应为 ${type}）` };
    return { template, source: dir };
  }
  return { code: "template_not_found", message: `找不到 ${type} 的任务模板` };
}

const docSkeleton = (title: string, sections: string[]): string =>
  [`# ${title}`, "", ...sections.flatMap((section) => [`## ${section}`, "", "（待填）", ""]),].join("\n");

/** 本地日期 YYYY-MM-DD（用户看到的那一天；不用 UTC 切日）。 */
export function localDate(now = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * ISO 时间戳 → 本地日期（与 `localDate()` 同口径；`/api/days` 把活动归日就靠它）。
 *
 * 无效时间戳返回 `undefined`——**不猜**成今天，也不编一个日期（契约 §3：宁可少，不猜）。
 * 会话 entry 的 `timestamp` 是 UTC ISO；归日必须落本地时区，否则晚 8 点的对话会被算到第二天。
 */
export function localDateOfIso(iso: string): string | undefined {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? undefined : localDate(at);
}

/** 现有任务目录 → 下一个编号（**同一 feature 内**连续；0001 起，协议 §6.5）。 */
export async function nextTaskNumber(ctx: TaskContext, featureId: string = DEFAULT_FEATURE_ID): Promise<number> {
  const entries = await readdir(tasksRootOfFeature(ctx, featureId), { withFileTypes: true }).catch(() => []);
  let max = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^(\d{4})-/.exec(entry.name);
    if (match !== null) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

/**
 * 建编号的串行锁。
 *
 * 为什么必须有：`nextTaskNumber()` 是 read-modify-write —— 两个并发调用
 * 都会读到同一份旧目录列表、拿到同一个编号。后果不是“报个小错”，而是三条：
 * ① 第二个的文档写不进（`task.md` 用 `flag:"wx"`，不存在才写 → 后建的那条**没有文档**）；
 * ② 共享层 `tasks[]` 两条都登记了**同一个 taskId**（清单看起来正常，实际指向同一条）；
 * ③ 家目录是 git 仓时 `git worktree add -b <branch>` 直接抛
 *    `fatal: a branch named 'task/…/0001' already exists`（reviewer 实测）。
 *
 * 锁的粒度：`agent × project × feature` —— 不同 feature 的编号互不相干（协议 §6.5），不排队。
 */
const numberLocks = new Map<string, Promise<void>>();

/** 锁键：**整个文件只有这一处拼**（reviewer P1-R2：两把锁不同键 = 互不排队）。 */
function numberLockKey(ctx: TaskContext, featureId: string): string {
  return `${ctx.agentId}\u0000${ctx.projectId}\u0000${featureId}`;
}

/** 在编号锁里跑一段工作（同一 `agent×project×feature` 串行）。 */
async function withNumberLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = numberLocks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  /*
   * 下一个等待者等的是「我这段跑完」，不是「结果值」：失败也要放行（否则后面永久卡住）。
   *
   * `next` **必须存下来**（reviewer P2-①）：上一版把 `prev.then(...)` 直接交给 `set()`，
   * 然后拿 `gate` 去和 Map 里的值比较 —— 两者永远不是同一对象，`delete` 是死代码
   * （实测 Map 跑完不归零）。注释承诺的“避免 Map 长成每 feature 一条常驻项”因此没生效。
   */
  const next = prev.then(() => gate, () => gate);
  numberLocks.set(key, next);
  await prev.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
    // `delete` 只在两种情况下可能被调用：自己仍是尾节点（`next`），或**已经是唯一持有者**
    // （初始时 Map 里没这一项，`next` 就是当前值，比较相等 → 删除；比之前那版多出的情形）。
    if (numberLocks.get(key) === next) numberLocks.delete(key);
  }
}

/**
 * **编号分配 + 落地**的唯一入口（reviewer P1-R2 / 架构师拍板：统一函数，不只改键名）。
 *
 * ## 为什么必须有它
 *
 * 上一版有**两把锁、两个键**：`createTask` 用 `numberLocks(agent×project×feature)`，
 * `ensureDefaultTask` 用 `defaultLocks(agent×project)`。它们**互不排队**，
 * 而 `f-default` 正是两条路径的共同目标 —— 于是“新项目第一次交互”时：
 * `ensureDefaultTask` 与 `createTask(f-default)` 同时取号，都拿到 `0001`。
 * 后者会写进 `0001-default/`（`flag:"wx"` 不覆盖，于是新建那条**没有文档**），
 * 而 `resolveTaskDir("0001")` 取到的是 `0001-default` —— **新建那条永远不可达**，
 * 写保护与文档读取全部落错对象（reviewer 探针 8/8 轮复现）。
 *
 * 只改键名不够（那样还是两份代码，下次谁先改一处就又分叉了）：
 * 分配与落地必须是**同一个函数**，`ensureDefaultTask` 只是它的一层特化。
 *
 * ## 调用方负责的
 *
 * `work` 里做**领域工作**（写 task.md / 建工作区 / 登记），编号由本函数给；
 * 它自己**不要**再取号，也不要再开一把锁。
 */
async function allocateAndMaterialize<T>(
  ctx: TaskContext,
  featureId: string,
  work: (allocated: { number: number; id: string }) => Promise<T>,
): Promise<T> {
  return await withNumberLock(numberLockKey(ctx, featureId), async () => {
    const number = await nextTaskNumber(ctx, featureId);
    const id = String(number).padStart(4, "0");
    return await work({ number, id });
  });
}

/**
 * 按编号找 Task 目录（Task 0066 / 0059）：**同号必须消歧，不猜**。
 *
 * 背景（协议 §3.7）：Task ID **只在 feature 内唯一**。实测 coder 有两条 `0034`
 * （`f-default` 与 `f-5x5c34tk4m3g`）、frontend-developer 有 `0001`–`0009` 两套。
 * 改前用 `find()` 取第一条 —— 谁先谁输，静默拿错那条的文档与归属。
 *
 * 规则：
 * - 给了 `featureId` → 只在该 feature 里找；
 * - 只给编号（`0057`）→ 全 project 里找同号的，命中多条交给 `locateTaskDir` 报候选；
 * - 给了**完整目录名**（`0057-标题`）→ 目录名是精确身份，只认同名目录，**不按编号回落**。
 *   任务 0059 的实测缺陷正是这条缺失：传完整目录名时 `startsWith("0057-")` 把同号的另一条也算命中。
 */
function matchTaskDirs(entries: TaskDirEntry[], idOrDirName: string, featureId?: string): TaskDirEntry[] {
  const parsed = /^(\d{4})(?:-(.+))?$/.exec(idOrDirName);
  if (parsed === null) return [];
  const number = parsed[1] ?? "";
  const scoped = featureId === undefined ? entries : entries.filter((entry) => entry.featureId === featureId);
  if (parsed[2] !== undefined) return scoped.filter((candidate) => candidate.dirName === idOrDirName);
  return scoped.filter((candidate) => candidate.dirName.startsWith(`${number}-`));
}

/**
 * Task 定位结果（Task 0059）：调用方要能区分「没有」与「同号多条」。
 * 只有 `found` 才带目录；`ambiguous` 带候选 —— review 工具据此报可行动的候选列表，而不是一句 No task。
 */
export type TaskLocation =
  | { kind: "found"; entry: TaskDirEntry }
  | { kind: "none" }
  | { kind: "ambiguous"; candidates: TaskDirEntry[] };

/** 按 Task ID（NNNN，也接受完整目录名）定位；同号多条返回候选，不静默取第一条。 */
export async function locateTaskDir(ctx: TaskContext, idOrDirName: string, featureId?: string): Promise<TaskLocation> {
  const hits = matchTaskDirs(await taskDirsOf(ctx), idOrDirName, featureId);
  if (hits.length === 1) {
    const entry = hits[0];
    if (entry !== undefined) return { kind: "found", entry };
  }
  return hits.length === 0 ? { kind: "none" } : { kind: "ambiguous", candidates: hits };
}

/** 按 Task ID（NNNN，也接受完整目录名）找到目录；找不到或**同号不消歧** → undefined。 */
export async function resolveTaskDir(ctx: TaskContext, idOrDirName: string, featureId?: string): Promise<string | undefined> {
  const located = await locateTaskDir(ctx, idOrDirName, featureId);
  return located.kind === "found" ? located.entry.dir : undefined;
}

/** 同号命中多条时的候选 feature（给报错文案用：告诉调用方该带哪个 featureId）。 */
export async function resolveTaskCandidates(ctx: TaskContext, idOrDirName: string): Promise<string[]> {
  return matchTaskDirs(await taskDirsOf(ctx), idOrDirName).map((entry) => entry.featureId);
}

/** `resolveTaskDir` 的读侧版本：返回该 Task 的**文档**目录（有工作区就是工作区里那份）。 */
export async function resolveTaskDocDir(ctx: TaskContext, idOrDirName: string, featureId?: string): Promise<string | undefined> {
  const located = await locateTaskDir(ctx, idOrDirName, featureId);
  if (located.kind !== "found") return undefined;
  return await taskDocRootOf(located.entry.dir, ctx, located.entry.dirName);
}

/** 本 Task 遵守的规范与类型规则路径（只写真实存在的路径；不写死不存在的东西）。 */

/** 开发类 Task 的"本任务遵守"里逐文件点名（仅列当前项目实际存在的那些，不跨项目泄漏路径）。 */
const CODE_SPECS: Array<[string, string]> = [
  ["frontend", "specs/code/frontend/code.md"],
  ["backend", "specs/code/backend/code.md"],
  ["testing", "specs/code/testing/testing.md"],
  ["api", "specs/code/api/api.md"],
  ["architecture", "specs/code/architecture/architecture.md"],
];
const PROJECT_RULES: Array<[string, string]> = [
  ["开发落点", "specs/development-harness/development-harness.md"],
  ["检视流程", "specs/review/review.md"],
  ["参考基线", "knowledge/reference-baseline.md"],
];

async function codeSpecLines(home: string, pid: string, taskType?: string): Promise<string[]> {
  // 涉及代码改动的类型才带 code specs；daily/general 不带（按任务类型过滤）
  const codeTypes = new Set<string>(["development", "troubleshooting"]);
  if (taskType !== undefined && !codeTypes.has(taskType)) return [];
  const projBase = join(home, "projects", pid);
  const files: string[] = [];
  for (const [, rel] of CODE_SPECS) {
    const exists = await stat(join(projBase, rel)).then(() => true, () => false);
    if (exists) files.push(rel);
  }
  if (files.length === 0) return [];
  return [`- 代码规范（按环节逐个对照）：${files.map((rel) => join(projBase, rel)).join(" · ")}`];
}

async function projectRuleLines(home: string, pid: string): Promise<string[]> {
  const projBase = join(home, "projects", pid);
  const found = await Promise.all(PROJECT_RULES.map(async ([label, rel]) => {
    const path = join(projBase, rel);
    return (await stat(path).then(() => true, () => false)) ? { label, path } : undefined;
  }));
  const present = found.filter((x) => x !== undefined);
  if (present.length === 0) return [];
  const labels = present.map((x) => (x as { label: string }).label).join(" / ");
  const paths = present.map((x) => (x as { path: string }).path).join(" · ");
  return [`- 本项目规范与流程（${labels}）：${paths}`];
}

async function referenceBlock(ctx: TaskContext, typeRulesDir: string, type: TaskType): Promise<string[]> {
  const home = resolveHome();
  const lines = [
    "## 本任务遵守",
    "",
    `- 协议：${join(home, "interaction-harness", "protocol.md")}`,
    `- 类型规则：${join(typeRulesDir, "AGENTS.md")}`,
    `- 共享 workspace 规范：${join(home, "projects", "workspace", "specs")}/`,
    ...(await codeSpecLines(home, ctx.projectId, type)),
    ...(await projectRuleLines(home, ctx.projectId)),  ];
  if (ctx.projectId !== "workspace") lines.push(`- 项目共享规范：${join(home, "projects", ctx.projectId, "specs")}/`);
  lines.push(`- Agent × 项目规范：${join(projectDir(ctx), "specs")}/`);
  const manifest = await readProjectManifest(ctx.agentId, ctx.projectId);
  if (manifest !== undefined) {
    const repoGuide = join(manifest.path, "AGENTS.md");
    if (await readFile(repoGuide, "utf8").then(() => true, () => false)) lines.push(`- 项目仓库约定：${repoGuide}`);
  }
  lines.push("");
  return lines;
}

/** 写 task.md + 类型文档 + 额外目录（共同结构由 ensureTaskSkeleton 负责）。 */
async function materialize(ctx: TaskContext, input: {
  number: number; title: string; type: TaskType; categoryLabel: string; goal: string;
  dirName: string; date?: string; requiredDocs: string[]; extraDirs: string[];
  /** 这个 Task 属于哪个 feature（协议 §3.7）；缺省 `f-default`。 */
  featureId?: string;
  /** Task 参与者（T12）：其他 Agent 的 id 与/或用户 id；空 = `参与者：—`。 */
  participants?: string[];
  docs: TaskDocTemplate[]; typeRulesDir: string; pointer: string;
}, docDir?: string): Promise<TaskSummary> {
  const id = String(input.number).padStart(4, "0");
  const featureId = input.featureId ?? DEFAULT_FEATURE_ID;
  const dir = join(tasksRootOfFeature(ctx, featureId), input.dirName);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // 文档写到哪（协议 §3.7）：有家目录工作区就写工作区里那份，否则写主区目录。
  const doc = docDir ?? dir;
  if (doc !== dir) await mkdir(doc, { recursive: true, mode: 0o700 });
  await ensureTaskSkeleton(doc);
  for (const extra of input.extraDirs) {
    const sub = join(doc, extra);
    await mkdir(sub, { recursive: true, mode: 0o700 });
    await writeFile(join(sub, "AGENTS.md"), await skeletonText(extra), { encoding: "utf8", mode: 0o600, flag: "wx" })
      .catch(() => { /* 已存在：不覆盖 */ });
  }
  const taskMd = [
    `# ${input.title}`,
    "",
    `ID: ${id}`,
    `类型：${input.type}`,
    `类别：${input.categoryLabel}`,
    "状态：进行中",
    // Task 0015 · T12：`负责人/记录者` 替掉。两者原来是**同一个变量的两份拷贝**（永远相等），
    // 且代码从不读它们（只有一条正则断言），而人已经手改过 8 个 task.md 表达"谁参与"。
    // 现在：归属 = owner（可校验，必须等于目录的 agentId）+ 参与者（≥0，含其他 Agent 与用户，**可不含用户**）。
    `归属：${ctx.agentId}/${ctx.projectId}/${id}`,
    `Feature: ${featureId}`,
    `参与者：${(input.participants ?? []).length > 0 ? input.participants!.join(", ") : "—"}`,
    ...(input.date !== undefined ? [`日期：${input.date}`] : []),
    `目标：${input.goal}`,
    `必需文档：${input.requiredDocs.join(" · ")}`,
    `当前指针：${input.pointer}`,
    "",
    ...(await referenceBlock(ctx, input.typeRulesDir, input.type)),
  ].join("\n");
  await writeFile(join(doc, "task.md"), taskMd, { encoding: "utf8", mode: 0o600, flag: "wx" }).catch(() => { /* 已存在：不覆盖 */ });
  for (const docTemplate of input.docs) {
    await writeFile(join(doc, docTemplate.file), docSkeleton(docTemplate.title, docTemplate.sections), { encoding: "utf8", mode: 0o600, flag: "wx" })
      .catch(() => { /* 已存在：不覆盖 */ });
  }
  /*
   * 小组（协议 §3.15 · Task 0006a）：每个新建 Task 自带 group.json（单成员、owner 就是组长）。
   * - 写**文档根**（工作区里那份，与 task.md 同目录）；
   * - 幂等：已存在就不动——用户改过的组不能被重建冲掉（G2）。
   */
  await ensureTaskGroup({ taskDocDir: doc, ownerAgentId: ctx.agentId, name: input.title });
  return {
    id, dirName: input.dirName, number: input.number, title: input.title,
    type: input.type, category: input.categoryLabel, status: "进行中", goal: input.goal, featureId, path: dir, docPath: doc,
    ...(input.date !== undefined ? { date: input.date } : {}),
    isDefault: input.type === "daily",
    participants: input.participants ?? [],
    docs: input.requiredDocs,
  };
}

/** 用户下达的普通 Task（development / general）。 */
export async function createTask(ctx: TaskContext, input: {
  title: string; type?: TaskType; category: TaskCategory; goal?: string; date?: string;
  /** 这个 Task 属于哪个 feature（协议 §6.0）。缺省 `f-default`（还没有建 feature 工具的那段时间）。 */
  featureId?: string;
}): Promise<{ task: TaskSummary; skipped?: string[] } | TaskError> {
  const title = (input.title ?? "").trim();
  if (title === "") return { code: "invalid_title", message: "title 不能为空" };
  const type: TaskType = (input.type ?? "development").trim();
  if (type === "daily") {
    return { code: "reserved_type", message: "daily 是系统保留的类型（默认 Task 由系统维护），不能手动新建" };
  }
  if (!/^[a-z][a-z0-9-]*$/.test(type)) {
    return { code: "invalid_type", message: "type 用小写英文与连字符，如 development、general、backend-api" };
  }
  const resolved = await resolveTaskTemplate(ctx, type);
  if ("code" in resolved) {
    return { code: resolved.code, message: `${resolved.message}。没有合适的类型时，先和用户讨论，再在 task-types/${type}/ 下建 template.json 与 AGENTS.md` };
  }
  const categoryTemplate = resolved.template.categories[input.category];
  if (categoryTemplate === undefined) {
    const allowed = Object.keys(resolved.template.categories).join(" / ");
    return { code: "invalid_category", message: `类型 ${type} 的 category 必须是 ${allowed}（模板 ${resolved.source}）` };
  }
  const manifest = await readProjectManifest(ctx.agentId, ctx.projectId);
  if (manifest === undefined && ctx.projectId !== "workspace") {
    const info = await stat(projectDir(ctx)).catch(() => undefined);
    if (info === undefined || !info.isDirectory()) return { code: "project_not_found", message: `找不到项目 ${ctx.projectId}` };
  }
  const featureId = input.featureId ?? DEFAULT_FEATURE_ID;
  if (!isSafeFeatureId(featureId)) {
    return { code: "invalid_feature_id", message: `featureId 不能用作目录名：${featureId}` };
  }
  /*
   * 协议 §6.0「必须先有 feature 才有 Task」：非 f-default 的 feature 必须真存在。
   *
   * 为什么现在才补：旧代码会在 `features/<不存在的 fid>/tasks/` 下把 Task 建出来——
   * 目录建成功、task.md 写成功、什么也不报，而 `pnpm home:check` 会把它报成
   * 「feature 缺少 feature.json」（home-check.ts:281），派发也会 `task_not_in_feature`。
   * 措辞要可行动：告诉调用方先用 `lifeos_feature_create`（或显式 `f-default`）。
   */
  if (featureId !== DEFAULT_FEATURE_ID) {
    const feature = await readSharedFeature(ctx.projectId, featureId);
    if (feature === undefined) {
      return {
        code: "feature_not_found",
        message: `找不到 feature ${featureId}（project ${ctx.projectId}）：先用 lifeos_feature_create 建它，或者不传 featureId 归到 f-default`,
      };
    }
    if (feature.projectId !== ctx.projectId) {
      return {
        code: "feature_project_mismatch",
        message: `feature ${featureId} 属于 project ${feature.projectId}，不是 ${ctx.projectId}`,
      };
    }
  }
  /*
   * 编号分配 + 建目录 + 建工作区 + 登记 必须**成段串行**（reviewer P1-2）。
   *
   * 只串行 `nextTaskNumber()` 不够：拿到号到真正 `mkdir` 之间还有 await（建工作区要跑 git），
   * 两个并发请求会都拿着同一个号跑完各自的路。实测（真 git 家目录）：第二条直接抛
   * `fatal: a branch named 'task/…/0001' already exists`；非 git 家目录则更糟——不报错，
   * 两条写进同一目录（`task.md` 用 `flag:"wx"` 不覆盖，后建的那条**没有文档**）。
   */
  return await allocateAndMaterialize(ctx, featureId, async ({ number, id }) => {
    const dirName = `${id}-${sanitizeSegment(title)}`;
    const taskDir = join(tasksRootOfFeature(ctx, featureId), dirName);
    /*
     * Agent 层指针（协议 §5.1/§5.3）：`agents/<aid>/projects/<pid>/features/<fid>/feature.json`
     * 是"**这个 Agent 参与了哪些需求**"的物理索引；权威在共享层，这一份只是指针。
     *
     * 为什么必须在这里建（reviewer P1-1）：旧代码把 Task 建在 `features/<fid>/tasks/` 里，
     * 而 Agent 层 feature 目录**只**由 `createFeature` / `addFeatureMember` 建 ——
     * 于是跨 Agent 建 Task 时得到“只有 tasks/ 没有 feature.json”的目录，
     * `pnpm home:check` 会报【feature 缺少 feature.json】（实测：真实家目录 3 条）。
     * 建 Task 就是“这个 Agent 参与了这个需求”的事实，指针必须跟着建（create-only、已有不覆盖）。
     *
     * 跳过 `f-default`：它的两层目录由 `ensureDefaultTask` 统一保证（这里再建一次是冗余写）。
     * 失败不阻断建 Task（与登记同一原则：文档已建好，报错会让模型重试造两份）：
     * 但**必须**进 `skipped` 让人看得见——它是 home:check 的真错，不是旖旎。
     */
    const pointerWarnings: string[] = [];
    if (featureId !== DEFAULT_FEATURE_ID) {
      try {
        const agentFeatureDir = featureDirOf(ctx, featureId);
        await ensureFeatureRoot(featuresRootOf(ctx));
        await ensureFeatureLayer({
          dir: agentFeatureDir,
          kind: "agent",
          // 指针只写 id / projectId / sharedPath（协议 §5.3：存副本必然漂）
          manifest: {
            schemaVersion: 1, id: featureId, projectId: ctx.projectId,
            sharedPath: sharedFeatureDirOf(ctx.projectId, featureId),
          },
        });
      } catch (error) {
        pointerWarnings.push(`Agent 层 feature 指针没建上（${error instanceof Error ? error.message : String(error)}）—— pnpm home:check 会报「feature 缺少 feature.json」；Task 本身已建好`);
      }
    }
    // 工作区先于文档：骨架要写进工作区里那份（协议 §3.7）。
    const worktrees = await createTaskWorktrees({
      taskDir, taskId: id, agentId: ctx.agentId, projectId: ctx.projectId,
      ...(manifest?.path !== undefined ? { projectPath: manifest.path } : {}),
    });
    const goalInput = (input.goal ?? "").trim();
    const task = await materialize(ctx, {
      number,
      title,
      type,
      categoryLabel: categoryTemplate.label,
      goal: goalInput === "" ? title : goalInput,
      dirName,
      featureId,
      date: input.date ?? localDate(),
      requiredDocs: [...categoryTemplate.docs.map((doc) => doc.file), ...(categoryTemplate.extraDirs ?? []).map((dir) => `${dir}/`)],
      extraDirs: categoryTemplate.extraDirs ?? [],
      docs: categoryTemplate.docs,
      typeRulesDir: resolved.source,
      pointer: "（下一步做什么 / 卡在哪——状态只写在这里）",
    }, worktrees.docRoot);
    /*
     * 协议 §6.0「必须同时写两处」的后半：`feature.json.tasks[]`（权威）。
     *
     * `f-default` 跳过：它是 synthetic，成员是**算出来的**（没登记在别处的那些，§6.4），
     * 给它写 `tasks[]` 等于把一条可算的规则固态化成需要维护的数据。
     *
     * 登记失败**不能**把建 Task 说成失败（文档与工作区已经建好了）：走 `skipped` 通道告知调用方，
     * 因为它不报错的后果是“转身 lifeos_send 就 task_not_in_feature”，很难联想到是登记没写成。
     */
    const skipped: string[] = [...worktrees.skipped, ...pointerWarnings];
    if (featureId !== DEFAULT_FEATURE_ID) {
      const registered = await appendFeatureTaskEntry({
        projectId: ctx.projectId, featureId, agentId: ctx.agentId, taskId: id,
      });
      if ("code" in registered) {
        skipped.push(`feature.json.tasks[] 没登记上（${registered.code}: ${registered.message}）—— Task 已建好，但派发会报 task_not_in_feature；用 lifeos_feature_add_task 补登记`);
      } else if (worktrees.created.home !== undefined) {
        /*
         * 登记写的是**主区**的共享 `feature.json`，而「建工作区前存档」已经在它之前跑完
         * ⇒ 这一笔写入没人收，主区就脏着；紧接着的 `lifeos_merge` 家目录源必报 dirty
         *（2026-12-09 · 01-background 三次实测；本 Task 修的就是它）。
         * 所以当场以系统身份提交**这一条路径**（不是 `-A`：主区的其它改动不归建 Task 管）。
         *
         * 只在真建了家目录工作区时做：没有 git 主区就没有「主区干净」这回事（兼容路径）。
         * 失败不阻断建 Task（文档已建好），原因进 skipped 通道（backend 2.9：不静默）。
         */
        const home = resolveHome();
        const featureFile = relative(home, join(sharedFeatureDirOf(ctx.projectId, featureId), "feature.json"));
        const committed = await commitMainPaths(home, [featureFile], "chore: 建 Task 后登记（自动）");
        if (committed.skipped !== undefined) {
          skipped.push(`feature.json 已登记，但自动提交没完成（${committed.skipped}）—— 主区会留一条未提交改动，合并前手动提交一次`);
        }
      }
    }
    // 工作区没建出来 / 提交身份没写进去的原因一并交上去：都是**不报错但会默默变坏**的情况，
    // 静默跳过会让 Agent 以为自己在工作区里提交、实际落成用户的全局身份（协议 §3.7 提交与署名）。
    return { task, ...(skipped.length === 0 ? {} : { skipped }) };
  });
}

/**
 * 取/建该 Agent × 项目的默认 Task（协议 §6.1）：每个 Agent × 项目一个，长期存在。
 *
 * **它是 `allocateAndMaterialize` 的特化**（架构师拍板 · reviewer P1-R2）：
 * 上一版它自己有一把锁（`defaultLocks`，键 `agent\0project`），与 `createTask` 的
 * `numberLocks`（键多带一个 featureId）**互不排队**，而 `f-default` 正是两者的共同目标 ——
 * 新项目第一次交互时 `ensureDefaultTask` 与 `createTask(f-default)` 同时取号，都拿到 0001，
 * 于是 `0001-default` 与用户新建的那条撞在同一编号，后者按 ID 不可达（reviewer 8/8 轮复现）。
 *
 * 现在两条路径共用同一把键、同一个“取号 + 落地”函数，从结构上不可能再分叉。
 * “已经存在就返回”这层短路放在**锁内**：锁外先查会让两个并发都看到“不存在”，
 * 然后各自排队进去再各建一个（那正是原来的撞号路径之一）。
 */
export async function ensureDefaultTask(ctx: TaskContext): Promise<TaskSummary> {
  return await allocateAndMaterialize(ctx, DEFAULT_FEATURE_ID, async ({ number, id }) => {
    const existing = (await listTasks(ctx)).find((task) => task.isDefault === true);
    if (existing !== undefined) return existing;
    // feature 两层目录要先在（`f-default` 也是 feature，协议 §6.4）：
    // 否则 Task 会建在一个没有 feature.json 的目录里，`home:check` 报“feature 缺少 feature.json”。
    await ensureDefaultFeature({
      agentId: ctx.agentId,
      projectId: ctx.projectId,
      sharedManifest: {
        schemaVersion: 1, id: DEFAULT_FEATURE_ID, title: "默认", projectId: ctx.projectId,
        synthetic: true, tasks: [], createdBy: "system", createdAt: new Date().toISOString(),
      },
      agentManifest: {
        schemaVersion: 1, id: DEFAULT_FEATURE_ID, projectId: ctx.projectId,
        sharedPath: join(resolveHome(), "projects", ctx.projectId, "features", DEFAULT_FEATURE_ID),
      },
    });
    const resolved = await resolveTaskTemplate(ctx, "daily");
    if ("code" in resolved) throw new Error(resolved.message);
    const categoryTemplate = resolved.template.categories.D;
    if (categoryTemplate === undefined) throw new Error("daily 模板缺少 D 类别");
    const dirName = `${id}-default`;
    const manifest = await readProjectManifest(ctx.agentId, ctx.projectId);
    const worktrees = await createTaskWorktrees({
      taskDir: join(tasksRootOfFeature(ctx, DEFAULT_FEATURE_ID), dirName), taskId: id, agentId: ctx.agentId, projectId: ctx.projectId,
      ...(manifest?.path !== undefined ? { projectPath: manifest.path } : {}),
    });
    return await materialize(ctx, {
      number,
      title: "默认",
      type: "daily",
      categoryLabel: categoryTemplate.label,
      goal: "日常对话的入口：没有明确 Task 时的交互都归到这里；按本地日期记入 daily/<日期>.md，只有发生交互的日子才有分片",
      dirName,
      featureId: DEFAULT_FEATURE_ID,
      requiredDocs: ["daily/（按天分片）"],
      extraDirs: categoryTemplate.extraDirs ?? [],
      docs: categoryTemplate.docs,
      typeRulesDir: resolved.source,
      pointer: "按日期分片：发起对话的那一天建 daily/<日期>.md；没有交互的日子没有分片",
    }, worktrees.docRoot);
  });
}

/**
 * 分片落在主区时，以系统身份只提交这一条路径（架构规范 2.8：程序写进主区的数据当场收干净）。
 *
 * 只处理「文档读根就是主区」这一档：
 * - 有家目录工作区的默认 Task，分片写在工作区（`docPath !== path`），**不归这里管**：
 *   合并不再存档（2026-12-22 · P1′），那一份得由该 Agent 在合并前自己提交，否则会报 `worktree-dirty`；
 *   这里不碰（否则会拿主区里不存在的路径去 add，白报一次失败）。
 * - 家目录不是 git 仓时没有合并可谈（`mergeWorktree` 也无从进行），不产生提交。
 *
 * 每次都调，而不是只在「本次新建了文件」时调：`commitMainPaths` 无改动时是 no-op，
 * 而调用一次能顺手收掉存量 `??` 分片（缺陷发生前已经躺在主区里的那些）。
 */
async function commitShardInMain(
  ctx: TaskContext,
  task: TaskSummary,
  file: string,
  date: string,
): Promise<string | undefined> {
  if (task.docPath !== task.path) return undefined;
  const home = resolveHome();
  if (!await isGitRepo(home)) return undefined;
  const path = relative(home, file);
  if (path === "" || path === ".." || path.startsWith("../")) return undefined;
  const outcome = await commitMainPaths(home, [path], `chore: 当日分片（自动）\n\ndaily: ${ctx.agentId} ${date}`);
  if (outcome.skipped === undefined) return undefined;
  // 失败不抛：分片已经写下（内容优先），但原因必须可观察——日志 + 返回值两层。
  void log.warn("tasks", "ensureDailyShard", "当日分片已写入，但主区提交未完成（下一次建 Task 的自动存档会带走）", {
    agentId: ctx.agentId, projectId: ctx.projectId, details: { path, reason: outcome.skipped },
  });
  return outcome.skipped;
}

/**
 * 日期分片（协议 §6.1）：取/建默认 Task，并确保 `daily/<日期>.md` 存在（只放标题，create-only）。
 * 只在发起对话（每轮交互）时调用；没有交互的日子不建分片；跨天时会话仍指向默认 Task。
 *
 * **程序写主区 → 当场收干净**（架构规范 2.8）：默认 Task 没有家目录工作区时（存量形态，
 * 也是合并后工作区被删的稳态），`docPath` 就是主区；分片写完必须立刻以系统身份提交这一条路径，
 * 否则 `mergeWorktree` 的 `git status --porcelain` 会把它算脏，下一次合并直接报 `dirty`（缺陷 H6）。
 * 有工作区时写工作区、不在主区留痕，不归本函数提交（那一份由 Agent 在合并前自己提交：
 * 合并不再存档，P1′）。
 * 失败不阻断：内容已经写下，原因走 `commitSkipped` + 日志（backend 2.9）。
 */
export async function ensureDailyShard(
  ctx: TaskContext,
  date = localDate(),
): Promise<{ task: TaskSummary; file: string; commitSkipped?: string }> {
  const task = await ensureDefaultTask(ctx);
  // 文档落点（协议 §3.7）：有工作区就写工作区，不写主区。
  const file = join(task.docPath, "daily", `${date}.md`);
  await mkdir(join(task.docPath, "daily"), { recursive: true, mode: 0o700 });
  await writeFile(file, `# ${date}\n\n`, { encoding: "utf8", mode: 0o600, flag: "wx" }).catch(() => { /* 已存在：不覆盖 */ });
  const commitSkipped = await commitShardInMain(ctx, task, file, date);
  return { task, file, ...(commitSkipped !== undefined ? { commitSkipped } : {}) };
}

/**
 * 解析 Task 的参与者（T12）。
 *
 * 三种来源，优先级从高到低：
 * 1. 新字段 `参与者：a, b`（显式写的）；
 * 2. 旧字段 `负责人：X ｜ 记录者：Y`——**Y 与 X 不同**时，Y 是人工标注的参与者
 *    （实测有 8 个 task.md 这么写过，例如 coder 的 0003 记录者写的是 lifeosagent）；
 * 3. 都没有 → 空数组。
 *
 * 排除 owner：owner 永远等于 `归属：<agentId>/<project>/<NNNN>` 里的 agentId；
 * 没有归属字段的老文件，用 `负责人` 的值当 owner 参照（那就是它自己）。
 */
function parseParticipants(text: string, participantsField: string, ownerField: string, recorderField: string, belongField: string): string[] {
  const split = (value: string): string[] =>
    value.split(/[,，、]/).map((item) => item.trim()).filter((item) => item !== "" && item !== "—");

  // 旧格式：`field("负责人")` 返回 `X ｜ 记录者：Y`（后面的 `记录者` 里还带着标签文字）。
  const legacyOwnerFromLine = (ownerField.split("｜")[0] ?? "").trim().replace(/^负责人：/, "");
  const owner = belongField !== ""
    ? belongField.split("/")[0]?.trim()
    : (legacyOwnerFromLine !== "" ? legacyOwnerFromLine : undefined);

  const explicit = participantsField !== "" ? split(participantsField) : [];
  const legacy: string[] = [];
  // 旧格式的真实形状是 `负责人：X ｜ 记录者：Y`（**两个字段粘在同一行**），所以 `field()` 读出来的
  // ownerField 会是整行。这里按 `｜` 拆开：左边是 owner，右边是记录者。
  const [ownerRaw, recorderRaw] = ownerField.split("｜");
  const legacyOwner = (ownerRaw ?? "").trim().replace(/^负责人：/, "");
  const legacyRecorder = (recorderRaw ?? recorderField).trim().replace(/^记录者：/, "");
  if (legacyRecorder !== "" && legacyRecorder !== legacyOwner) {
    legacy.push(legacyRecorder);
  }

  const merged = [...explicit, ...legacy].filter((item, index, all) => all.indexOf(item) === index);
  return owner !== undefined && owner !== "" ? merged.filter((item) => item !== owner) : merged;
}

/** 列出某项目下的任务（读 task.md 的关键字段；不投影、不猜）。 */
export async function listTasks(ctx: TaskContext): Promise<TaskSummary[]> {
  const out: TaskSummary[] = [];
  for (const entry of await taskDirsOf(ctx)) {
    const match = /^(\d{4})-(.+)$/.exec(entry.dirName);
    if (match === null) continue;
    // 协议 §3.7 读侧穿透：有家目录工作区时，文档在工作区里（主区那份是上次合并的版本）。
    const docPath = await taskDocRootOf(entry.dir, ctx, entry.dirName);
    const text = await readFile(join(docPath, "task.md"), "utf8").catch(() => undefined);
    if (text === undefined) continue;
    const field = (label: string): string => {
      const line = text.split("\n").find((candidate) => candidate.startsWith(`${label}：`) || candidate.startsWith(`${label}:`));
      if (line === undefined) return "";
      return line.slice(line.indexOf(label) + label.length + 1).trim();
    };
    const date = field("日期");
    const type = field("类型");
    // 参与者：新字段优先；旧 task.md 只有 `负责人：X ｜ 记录者：Y`（Y 常与 X 相同），
    // 解析成"除 owner 之外的人"——旧格式里记录者若与 owner 不同，那就是一个人工标注的参与者。
    const participants = parseParticipants(text, field("参与者"), field("负责人"), field("记录者"), field("归属"));
    out.push({
      id: match[1] ?? "",
      dirName: entry.dirName,
      number: Number(match[1]),
      title: (text.split("\n")[0] ?? "").replace(/^#\s*/, ""),
      type,
      category: field("类别"),
      status: field("状态"),
      goal: field("目标"),
      featureId: entry.featureId,
      path: entry.dir,
      docPath,
      ...(date !== "" ? { date } : {}),
      isDefault: type === "daily",
      participants,
    });
  }
  return out.sort((a, b) => a.number - b.number);
}

/**
 * 把一个人/Agent 追加进 Task 的参与者（Task 0015 · T13）。
 *
 * 幂等：已经在里面就什么都不改（不重写文件、不产生 diff）。
 * 只动 `参与者：` 那一行；找不到该行就**不写**（老 task.md 可能没有这个字段——由人决定要不要补）。
 *
 * @returns `added: true` 表示真的追加了；`already: true` 表示本来就有
 */
export async function addTaskParticipant(
  ctx: TaskContext,
  taskId: string,
  participant: string,
): Promise<{ ok: true; added: boolean; participants: string[] } | { ok: false; message: string }> {
  const name = participant.trim();
  if (name === "" || name === "—") return { ok: false, message: "参与者名字不能为空" };
  const task = (await listTasks(ctx)).find((item) => item.id === taskId);
  if (task === undefined) return { ok: false, message: `找不到 Task ${taskId}` };
  if ((task.participants ?? []).includes(name)) {
    return { ok: true, added: false, participants: task.participants ?? [] };
  }

  const file = join(task.docPath, "task.md");
  const text = await readFile(file, "utf8").catch(() => undefined);
  if (text === undefined) return { ok: false, message: `读不到 ${file}` };

  const next = task.participants !== undefined && task.participants.length > 0
    ? [...task.participants, name]
    : [name];
  const line = `参与者：${next.join(", ")}`;
  const lines = text.split("\n");
  const index = lines.findIndex((candidate) => /^参与者[：:]/.test(candidate));
  if (index === -1) {
    return { ok: false, message: "这个 task.md 没有 `参与者：` 行（老格式）：不自动改，等人工决定要不要补" };
  }
  lines[index] = line;
  // 原子写：tmp + rename（与其它持久层同规则）
  const tmp = `${file}.tmp`;
  await writeFile(tmp, lines.join("\n"), { encoding: "utf8", mode: 0o600 });
  await rename(tmp, file);
  return { ok: true, added: true, participants: next };
}
