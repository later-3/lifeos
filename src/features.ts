// feature 的业务动作：建 feature / 加成员 / 加 task（协议 §3.7 / §6.0 / §6.4）。
//
// 为什么单独成模块而不是写在工具外壳里（`backend/code.md` 2.6）：
// HTTP 与 Pi 工具都可能调这些动作；业务只在这里一份，外壳只做参数解析。
//
// 关键约定（协议 §6.4）：
// - **共享层 feature.json 是权威**：members[] 与 tasks[] 都写在它里面；
// - Agent 层 feature.json 只是指针（id / projectId / sharedPath）；
// - **不写 f-default.tasks[] 的"完整列表"**：f-default 的成员是算出来的（没登记在别处的那些）。
//
// 权限由调用方（工具外壳）判，本模块只做"存得下、读得回、幂等、原子写"。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeTextAtomic } from "./atomic-file.ts";
import { resolveHome } from "./home.ts";
import { readProjectManifest } from "./projects.ts";
import { ensureFeatureLayer, ensureFeatureRoot } from "./project-skeleton.ts";
import {
  DEFAULT_FEATURE_ID,
  featureDirOf,
  featuresRootOf,
  isSafeFeatureId,
  newFeatureId,
  readSharedFeature,
  sameFeatureTask,
  sharedFeatureDirOf,
  sharedFeaturesRootOf,
  tasksOf,
  withTask,
  type FeatureTaskEntry,
  type SharedFeatureManifest,
} from "./feature.ts";
import { listTasks } from "./tasks.ts";

export type FeatureError = { code: string; message: string };

/** 建 feature：两层目录 + feature.json（骨架 create-only + 一次 manifest 写）。 */
export async function createFeature(input: {
  title: string;
  projectId: string;
  createdBy: string;
  docs?: string[];
}): Promise<{ featureId: string; sharedPath: string; agentPath: string; created: true } | FeatureError> {
  const title = input.title.trim();
  if (title === "") return { code: "invalid_request", message: "title 不能为空" };
  const projectId = input.projectId.trim();
  if (projectId === "") return { code: "invalid_request", message: "projectId 不能为空" };
  const manifest = await readProjectManifest(input.createdBy, projectId).catch(() => undefined);
  if (manifest === undefined && projectId !== "workspace") {
    return { code: "project_not_found", message: `找不到项目 ${projectId}` };
  }

  const featureId = newFeatureId();
  const sharedRoot = join(resolveHome(), "projects", projectId, "features");
  const sharedDir = join(sharedRoot, featureId);
  await ensureFeatureRoot(sharedRoot);
  await ensureFeatureLayer({
    dir: sharedDir,
    kind: "shared",
    manifest: {
      schemaVersion: 1,
      id: featureId,
      title,
      projectId,
      members: [input.createdBy],
      tasks: [],
      ...(input.docs !== undefined && input.docs.length > 0 ? { docs: input.docs } : {}),
      createdBy: input.createdBy,
      createdAt: new Date().toISOString(),
    } satisfies SharedFeatureManifest,
  });

  // 创建者的 Agent 层指针（其他 Agent 由 add_member 显式拉进来）
  const agentRoot = featuresRootOf({ agentId: input.createdBy, projectId });
  await ensureFeatureRoot(agentRoot);
  const agentDir = featureDirOf({ agentId: input.createdBy, projectId }, featureId);
  await ensureFeatureLayer({
    dir: agentDir,
    kind: "agent",
    manifest: { schemaVersion: 1, id: featureId, projectId, sharedPath: sharedDir },
  });

  return { featureId, sharedPath: sharedDir, agentPath: agentDir, created: true };
}

/**
 * 同一份 `feature.json` 的读改写必须串行（与 `review-comments.ts:301-310` 同一手法）。
 *
 * 为什么必须有：`mutateManifest` 是 read-modify-write，两个并发调用（并发建两条 Task、
 * 或 createTask 与 `lifeos_feature_add_task` 撞在一起）会各自读到同一份旧值，后写的那个
 * **静默覆盖**前一个 —— 不报错、没有日志，只表现为"另一条登记不见了"。
 * 键到 feature（projectId + featureId）：不同 feature 的文件互不相干，不互相排队。
 */
const featureChains = new Map<string, Promise<void>>();
function serializeFeature<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = featureChains.get(key) ?? Promise.resolve();
  const next = prev.then(work, work);
  featureChains.set(key, next.then(() => undefined, () => undefined));
  return next;
}

/** 读+改共享层 manifest（原子写，失败不改盘）。同一 feature 的读写串行，避免并发丢改。 */
async function mutateManifest(
  projectId: string,
  featureId: string,
  mutate: (m: SharedFeatureManifest) => SharedFeatureManifest | FeatureError,
): Promise<SharedFeatureManifest | FeatureError> {
  if (!isSafeFeatureId(featureId)) return { code: "invalid_feature_id", message: `featureId 非法：${featureId}` };
  return await serializeFeature(`${projectId}\u0000${featureId}`, async () => {
    const current = await readSharedFeature(projectId, featureId);
    if (current === undefined) return { code: "feature_not_found", message: `找不到 feature ${featureId}（project ${projectId}）` };
    const next = mutate(current);
    if ("code" in next) return next;
    const file = join(sharedFeatureDirOf(projectId, featureId), "feature.json");
    await writeTextAtomic(file, JSON.stringify(next, null, 2) + "\n");
    return next;
  });
}

/**
 * 只登记 `tasks[]`：`createTask` 建完 Task 就调它（协议 §6.0「两处同时」）。
 *
 * 与 `addFeatureTask` 共用 `mutateManifest`（**同一份写实现**，api 2.7）；区别只有两处：
 * - **不校验 Task 是否存在**：调用方刚把它建出来，再 `listTasks()` 一遍是多余的读；
 * - `task.md` 的 `Feature:` 行由 `materialize` 直接写，这里不碰文档。
 */
export async function appendFeatureTaskEntry(input: {
  projectId: string;
  featureId: string;
  agentId: string;
  taskId: string;
}): Promise<{ added: boolean } | FeatureError> {
  const taskId = input.taskId.trim();
  if (!/^\d{4}$/.test(taskId)) return { code: "invalid_request", message: `taskId 应为四位编号：${taskId}` };
  let added = false;
  /*
   * 失败一律变成 `FeatureError` 返回，**不抛**（reviewer P2-1）。
   *
   * 为什么：调用方 `createTask` 的注释承诺“登记失败走 skipped 通道、不把建 Task 说成失败”，
   * 而 `mutateManifest` 里的 `readSharedFeature` / `writeTextAtomic` 会**抛**（实测：共享 feature
   * 目录只读 → `atomic-file.ts:34` 的 rename 抛 EACCES）——异常直接穿透 createTask，
   * 模型看到“建 Task 失败”就会重试，造出第二份 Task。
   * 所以两条路径（磁盘错误 / 形状错误）在这里归成同一个返回类型，注释才兑现得了。
   */
  try {
    const next = await mutateManifest(input.projectId, input.featureId, (m) => {
      // 取法与幂等判据都来自 feature.ts（一处实现，reviewer P2-④）
      const wanted = { agentId: input.agentId, projectId: input.projectId, taskId };
      if (tasksOf(m).some((entry) => sameFeatureTask(entry, wanted))) return m;   // 幂等（backend 2.3）
      added = true;
      return withTask(m, { ...wanted, addedAt: new Date().toISOString() });
    });
    if ("code" in next) return next;
    return { added };
  } catch (error) {
    return {
      code: "feature_write_failed",
      message: `写共享层 feature.json 失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}


/** 加成员：幂等；给该 Agent 建 Agent 层指针目录。 */
export async function addFeatureMember(input: {
  projectId: string;
  featureId: string;
  agentId: string;
}): Promise<{ featureId: string; members: string[]; added: boolean } | FeatureError> {
  const agentId = input.agentId.trim();
  if (agentId === "") return { code: "invalid_request", message: "agentId 不能为空" };
  const agentJson = join(resolveHome(), "agents", agentId, "agent.json");
  const raw = await readFile(agentJson, "utf8").catch(() => undefined);
  if (raw === undefined) return { code: "unknown_agent", message: `找不到 Agent ${agentId}` };
  try {
    const data = JSON.parse(raw) as { archivedAt?: unknown };
    if (typeof data.archivedAt === "string") return { code: "archived", message: `Agent ${agentId} 已归档` };
  } catch { return { code: "unknown_agent", message: `Agent ${agentId} 的 agent.json 损坏` }; }

  let added = false;
  const next = await mutateManifest(input.projectId, input.featureId, (m) => {
    const members = Array.isArray((m as unknown as { members?: unknown }).members)
      ? (m as unknown as { members: string[] }).members : [];
    if (members.includes(agentId)) return m;
    added = true;
    return { ...m, members: [...members, agentId] } as SharedFeatureManifest;
  });
  if ("code" in next) return next;

  const agentRoot = featuresRootOf({ agentId, projectId: input.projectId });
  await ensureFeatureRoot(agentRoot);
  const agentDir = featureDirOf({ agentId, projectId: input.projectId }, input.featureId);
  const sharedDir = sharedFeatureDirOf(input.projectId, input.featureId);
  await ensureFeatureLayer({
    dir: agentDir,
    kind: "agent",
    manifest: { schemaVersion: 1, id: input.featureId, projectId: input.projectId, sharedPath: sharedDir },
  });

  return { featureId: input.featureId, members: (next as unknown as { members?: string[] }).members ?? [], added };
}

/** 加 task 到 feature：写 tasks[] + task.md 的 Feature: 行（幂等）。 */
export async function addFeatureTask(input: {
  projectId: string;
  featureId: string;
  agentId: string;
  taskId: string;
  brief?: string;
}): Promise<{ featureId: string; task: { agentId: string; projectId: string; taskId: string; brief?: string }; added: boolean } | FeatureError> {
  const taskId = input.taskId.trim();
  if (!/^\d{4}$/.test(taskId)) return { code: "invalid_request", message: `taskId 应为四位编号：${taskId}` };
  const tasks = await listTasks({ agentId: input.agentId, projectId: input.projectId }).catch(() => []);
  const found = tasks.find((task) => task.id === taskId);
  if (found === undefined) return { code: "task_not_found", message: `${input.agentId}/${input.projectId} 下找不到 Task ${taskId}` };

  const brief = input.brief?.trim() ?? "";
  let added = false;
  const next = await mutateManifest(input.projectId, input.featureId, (m) => {
    // 同一份取法/判据（feature.ts）：这条路径与 appendFeatureTaskEntry 共用，不再各写一遍
    const wanted = { agentId: input.agentId, projectId: input.projectId, taskId };
    const existing = tasksOf(m).find((entry) => sameFeatureTask(entry, wanted));
    if (existing !== undefined) {
      if (brief === "") return m;   // 已登记且没给新 brief → 原样返回
      // 只更新那一条的 brief：用 withTask 会追加，所以这里显式重建整表但走同一份 tasksOf
      const kept = tasksOf(m)
        .filter((entry): entry is FeatureTaskEntry & { agentId: string; projectId: string; taskId: string } =>
          typeof entry.agentId === "string" && typeof entry.projectId === "string" && typeof entry.taskId === "string")
        .map((entry) => (sameFeatureTask(entry, wanted)
          ? { agentId: entry.agentId, projectId: entry.projectId, taskId: entry.taskId, brief }
          : {
            agentId: entry.agentId, projectId: entry.projectId, taskId: entry.taskId,
            ...(entry.brief !== undefined ? { brief: entry.brief } : {}),
          }));
      return { ...m, tasks: kept };
    }
    added = true;
    return withTask(m, { ...wanted, ...(brief !== "" ? { brief } : {}), addedAt: new Date().toISOString() });
  });
  if ("code" in next) return next;

  // 写 task.md 的 Feature: 行（缺失才补，不覆盖已有的别的值）
  const taskMdPath = join(found.docPath, "task.md");
  const text = await readFile(taskMdPath, "utf8").catch(() => undefined);
  if (text !== undefined && !/^Feature\s*:/m.test(text)) {
    const lines = text.split("\n");
    const at = lines.findIndex((line) => /^归属[：:]/.test(line));
    lines.splice(at >= 0 ? at + 1 : 1, 0, `Feature: ${input.featureId}`);
    await writeTextAtomic(taskMdPath, lines.join("\n")).catch(() => undefined);
  }

  return {
    featureId: input.featureId,
    task: { agentId: input.agentId, projectId: input.projectId, taskId, ...(brief !== "" ? { brief } : {}) },
    added,
  };
}
