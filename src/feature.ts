// feature（需求）的路径与形状（协议 §3.7 / §6.4 / §6.5）。
//
// 为什么要单独一个模块（`specs/code/api/api.md` 2.7「一个事实一处实现」）：
// "Task 在哪"这个问题的答案散在 10 个模块里（tasks / task-doc-path / task-worktree /
// write-guard / worktree-profile / home-check / review-candidates / project-skeleton /
// review + 若干脚本）。每一次「再加一层目录」都要有人记得改全部 10 处，漏一处不会报错，
// 只会让某一条读路径静默读到空气。所以路径公式只在这里一份，其他模块调它。
//
// 结构（协议 §5.1）：
//   projects/<pid>/feature/<fid>/                       共享层：权威（feature.json + docs/ + log.md）
//   agents/<aid>/projects/<pid>/feature/<fid>/          Agent 层：指针（feature.json 只有 sharedPath）
//   agents/<aid>/projects/<pid>/feature/<fid>/tasks/    Agent 层：这个 Agent 在本需求下的 Task（§6.5）
//
// **旧形态兼容**：迁移窗口内 `agents/<aid>/projects/<pid>/tasks/` 仍然可读（迁移前建的 Task）。
// 迁移完成后那个目录消失，兼容分支自然失效——不需要第二套开关。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveHome } from "./home.ts";

/** 默认 feature：`f-default` 是手写常量，不参与生成（协议 §6.4）。 */
export const DEFAULT_FEATURE_ID = "f-default";

/**
 * 从**任意 Task 目录路径**反推它的 featureId；不是 `.../feature/<fid>/tasks/<dir>` 形状 → `undefined`。
 *
 * 为什么要反推而不是传参：同一条路径会被读侧三处消费（`task-doc-path` 拼工作区路径、
 * `write-guard` 判 owner、`review-candidates` 切归属）；如果每处各自去拿 featureId，
 * 拿到不同值时**不会报错**，只会让其中一处读写错地方。
 */
export function featureDirNameOf(taskDir: string): string | undefined {
  const parts = taskDir.split(/[\\/]/).filter((part) => part !== "");
  const n = parts.length;
  // .../feature/<fid>/tasks/<dirName>
  //   parts[n-1] = <dirName>　parts[n-2] = "tasks"　parts[n-3] = <fid>　parts[n-4] = "features"
  if (n < 4) return undefined;
  if (parts[n - 2] !== "tasks" || parts[n - 4] !== "features") return undefined;
  const fid = parts[n - 3];
  return fid === undefined || fid === "" ? undefined : fid;
}
/** 与 room 同一套写法：`f-` + z-base-32 12 字符（60 bit 熵）。 */
const ZBASE32 = "ybndrfg8ejkmcpqxot1uwisza345h769";
const FEATURE_ID_CHARS = 12;
/** 目录名安全：featureId 会进路径，必须过这一关（P7-a 的 P0 就是 `../` 穿越）。 */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isSafeFeatureId(value: string): boolean {
  return SAFE_SEGMENT.test(value) && !value.includes("..");
}

/** 生成一个新的 featureId（调用方不指定）。 */
export function newFeatureId(): string {
  const bytes = new Uint8Array(FEATURE_ID_CHARS);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += ZBASE32[byte % ZBASE32.length];
  return `f-${out}`;
}

export type FeatureScope = { agentId: string; projectId: string };

/** Agent × Project 层的 `feature/` 根（Agent 层）。 */
export function featuresRootOf(scope: FeatureScope): string {
  return join(resolveHome(), "agents", scope.agentId, "projects", scope.projectId, "features");
}

/** 共享 project 层的 `feature/` 根（权威那份）。 */
export function sharedFeaturesRootOf(projectId: string): string {
  return join(resolveHome(), "projects", projectId, "features");
}

/** 共享层某个 feature 的目录。 */
export function sharedFeatureDirOf(projectId: string, featureId: string): string {
  return join(sharedFeaturesRootOf(projectId), featureId);
}

/** Agent 层某个 feature 的目录（指针 + 本 Agent 的 tasks）。 */
export function featureDirOf(scope: FeatureScope, featureId: string): string {
  return join(featuresRootOf(scope), featureId);
}

/** Agent 层某个 feature 下的 `tasks/` 根——**Task 目录的唯一公式**（协议 §6.5）。 */
export function tasksRootOfFeature(scope: FeatureScope, featureId: string): string {
  return join(featureDirOf(scope, featureId), "tasks");
}

/** 迁移窗口内的旧 Task 根（`agents/<a>/projects/<p>/tasks/`）：只在读侧兼容，写侧不再用它。 */
export function legacyTasksRootOf(scope: FeatureScope): string {
  return join(resolveHome(), "agents", scope.agentId, "projects", scope.projectId, "tasks");
}

/**
 * 共享层 `feature.json` 的形状（只有它需要的字段；坏行不猜）。
 *
 * `synthetic: true` 表示这是 `f-default`——成员是**算出来的**（没登记在别处的那些），
 * 不是 `tasks[]` 里列的那些（协议 §6.4）。
 */
export type SharedFeatureManifest = {
  schemaVersion: 1;
  id: string;
  title: string;
  projectId: string;
  synthetic?: boolean;
  members?: string[];
  docs?: string[];
  tasks?: Array<{ agentId: string; projectId: string; taskId: string; brief?: string; addedAt?: string }>;
  createdBy?: string;
  createdAt?: string;
};

/**
 * 一个 Task 登记在 `tasks[]` 里的**宽松形状**（写侧用：容忍老数据缺字段）。
 *
 * 为什么用宽松形状而不是 `SharedFeatureManifest["tasks"][number]`（严格三元组）：
 * 写侧要做的是"读出来 → 改 → 写回去"，读出来的东西必须能原样带回去；
 * 严格类型会把"缺 projectId 的老条目"变成编出来的值（那是猜）。
 * 严格形状留给读侧（`readSharedFeature` 已经过滤成严格三元组）。
 */
export type FeatureTaskEntry = {
  agentId?: string;
  projectId?: string;
  taskId?: string;
  brief?: string;
  addedAt?: string;
};

/**
 * 从 manifest 里取 `tasks[]`（**写侧唯一取法**）。
 *
 * 为什么抽出来（reviewer P2-④，上轮与这轮各提过一次）：`appendFeatureTaskEntry` 与
 * `addFeatureTask` 各自写了一遍 `Array.isArray(rawTasks) ? rawTasks as … : []` 与各自的匿名结构。
 * 两份实现不会报错，只会慢慢漂 —— 其中一处下次加字段（比如 `addedAt` 的格式）另一处就跟不上，
 * 而"登记"是一个跨两条路径的事实（建 Task / 事后补登记），漂了很难发现。
 */
export function tasksOf(manifest: { tasks?: unknown }): FeatureTaskEntry[] {
  const raw = manifest.tasks;
  return Array.isArray(raw) ? raw.filter((item): item is FeatureTaskEntry => typeof item === "object" && item !== null) : [];
}

/** 同一三元组（agent × project × task）是否已登记 —— 幂等判据只有这一处。 */
export function sameFeatureTask(entry: FeatureTaskEntry, wanted: { agentId: string; projectId: string; taskId: string }): boolean {
  return entry.agentId === wanted.agentId
    && entry.projectId === wanted.projectId
    && entry.taskId === wanted.taskId;
}

/** `tasks[]` 的**严格**形状（写回时用：`readSharedFeature` 读出来的就是它）。 */
type StrictFeatureTask = NonNullable<SharedFeatureManifest["tasks"]>[number];

/**
 * 在 `tasks[]` 里追加一条（调用方负责先判幂等；纯函数，不改入参）。
 *
 * 入参用宽松形状（`FeatureTaskEntry`）是为了能原样带回老条目；
 * 出口用严格形状是为了让 `SharedFeatureManifest` 的 `exactOptionalPropertyTypes` 成立 ——
 * 这不是强转，而是"老条目里缺的字段本来就不该被我们编出来"。
 */
export function withTask(
  manifest: SharedFeatureManifest,
  entry: FeatureTaskEntry & { agentId: string; projectId: string; taskId: string },
): SharedFeatureManifest {
  const kept: StrictFeatureTask[] = tasksOf(manifest)
    .filter((item): item is FeatureTaskEntry & { agentId: string; projectId: string; taskId: string } =>
      typeof item.agentId === "string" && typeof item.projectId === "string" && typeof item.taskId === "string")
    .map((item) => ({
      agentId: item.agentId,
      projectId: item.projectId,
      taskId: item.taskId,
      // 每个已知字段都要原样带回：漏一个就是"改一条、悄悄清掉另一条上的字段"（reviewer P2-①）
      ...(item.brief !== undefined ? { brief: item.brief } : {}),
      ...(item.addedAt !== undefined ? { addedAt: item.addedAt } : {}),
    }));
  return {
    ...manifest,
    tasks: [...kept, {
      agentId: entry.agentId,
      projectId: entry.projectId,
      taskId: entry.taskId,
      ...(entry.brief !== undefined ? { brief: entry.brief } : {}),
      ...(entry.addedAt !== undefined ? { addedAt: entry.addedAt } : {}),
    }],
  };
}

/** 读共享层 `feature.json`；读不到或形状不对 → `undefined`（由调用方决定报什么错）。 */
export async function readSharedFeature(projectId: string, featureId: string): Promise<SharedFeatureManifest | undefined> {
  if (!isSafeFeatureId(featureId)) return undefined;
  const raw = await readFile(join(sharedFeatureDirOf(projectId, featureId), "feature.json"), "utf8").catch(() => undefined);
  if (raw === undefined) return undefined;
  try {
    const data = JSON.parse(raw) as Partial<SharedFeatureManifest>;
    if (data.schemaVersion !== 1 || typeof data.id !== "string" || typeof data.projectId !== "string") return undefined;
    return {
      schemaVersion: 1,
      id: data.id,
      title: typeof data.title === "string" ? data.title : "",
      projectId: data.projectId,
      ...(data.synthetic === true ? { synthetic: true } : {}),
      ...(Array.isArray(data.members) ? { members: data.members.filter((m): m is string => typeof m === "string") } : {}),
      ...(Array.isArray(data.docs) ? { docs: data.docs.filter((doc): doc is string => typeof doc === "string") } : {}),
      ...(Array.isArray(data.tasks)
        ? {
          tasks: data.tasks.filter((task): task is { agentId: string; projectId: string; taskId: string } =>
            typeof task === "object" && task !== null
            && typeof (task as { agentId?: unknown }).agentId === "string"
            && typeof (task as { projectId?: unknown }).projectId === "string"
            && typeof (task as { taskId?: unknown }).taskId === "string"),
        }
        : {}),
      ...(typeof data.createdBy === "string" ? { createdBy: data.createdBy } : {}),
      ...(typeof data.createdAt === "string" ? { createdAt: data.createdAt } : {}),
    };
  } catch { return undefined; }
}

/**
 * 读某个 feature 的**人读标题**（共享层 `feature.json` 的 `title`）。
 *
 * 规则（Task 0009 · 用户拍板）：
 * - 读不到 / 坏文件 / 标题为空 → `undefined`（调用方回落 id，**不编名字**）；
 * - `f-default` 恒为 `undefined`：它的显示名是前端的常量「默认」，后端不读、也不为它造 title。
 */
export async function readFeatureTitle(projectId: string, featureId: string): Promise<string | undefined> {
  if (featureId === DEFAULT_FEATURE_ID) return undefined;
  const manifest = await readSharedFeature(projectId, featureId);
  const title = manifest?.title.trim() ?? "";
  return title !== "" ? title : undefined;
}

/**
 * 一次列表组装内的 feature 标题读取器：同一个 `(projectId, featureId)` **只读一次**。
 *
 * 为什么必须缓存：一次列表里同一个 feature 可能占几十行（实测 coder 的项目列表里
 * `f-default` 67 条、`f-5x5c34tk4m3g` 22 条）—— 逐行读就是几十次 `feature.json`，
 * 而它们回答的是同一个问题。
 *
 * 导出是为了让测试用注入的 reader 证明"同 feature 只读一次"（不必造几十个文件）。
 */
export function createFeatureTitleReader(
  read: (projectId: string, featureId: string) => Promise<string | undefined> = readFeatureTitle,
): (projectId: string, featureId: string) => Promise<string | undefined> {
  const cache = new Map<string, Promise<string | undefined>>();
  return (projectId, featureId) => {
    const key = `${projectId}\u0000${featureId}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    // 存 Promise：并发的两个消费者共享同一次读；失败一律按"读不到"处理（不编名字）。
    const pending = read(projectId, featureId).catch(() => undefined);
    cache.set(key, pending);
    return pending;
  };
}
