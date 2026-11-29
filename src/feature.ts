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
  tasks?: Array<{ agentId: string; projectId: string; taskId: string; brief?: string }>;
  createdBy?: string;
  createdAt?: string;
};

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
