// Task 的文档读根（协议 §3.7「Task 的工作区」「读侧能穿透」）。
//
// 为什么单独一个模块：这条判定有两个消费者——业务层（`tasks.ts` 的 `taskDocPathOf`、装配、
// review）与结构校验（`home-check.ts` 的 `checkTask`）。两处各写一份就会出现"业务读到工作区版、
// 校验读主区版"，而且**不会报错**（2026-11-19 实测：`home:check` 因此报了 42 条假阳性）。
// 所以路径公式只在这里一份（`specs/code/api/api.md` 2.7：一个事实一处实现）。
//
// 判据是「工作区里那份 `task.md` 在不在」，**不看目录是否存在**：工作区可能建了一半
// （`git worktree add` 之后 sparse-checkout 失败），那时目录在、文档不在，读它等于读空。
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { HOME_DIR } from "./task-worktree.ts";
import { featureDirNameOf } from "./feature.ts";

export type TaskScope = { agentId: string; projectId: string };

/**
 * 家目录工作区里这份 Task 文档的目录（**只算路径，不看存在**）。
 *
 * 形状：`<taskDir>/home/agents/<agentId>/projects/<projectId>/feature/<fid>/tasks/<NNNN-标题>/`
 * —— 工作区是整份家目录的检出，所以 Task 在里面的相对位置与主区一致（协议 §6.5）。
 *
 * `featureId` 从 `<taskDir>` 自己反推（`.../feature/<fid>/tasks/<dirName>`），
 * 不另传：传两份就会出现"主区读 A feature、工作区读 B feature"这种不会报错的错位。
 *
 * 返回**候选路径**（按优先级）：
 * 1. 新形状（`feature/<fid>/tasks/<dir>`）—— 迁移后新建的工作区；
 * 2. 旧形状（`tasks/<dir>`）—— **迁移前建的工作区**：它的稀疏检出写的是旧模式，
 *    里面的文件就实实在在地在旧路径上（主区地址变了，工作区内容没跟着变）。
 *
 * 为什么不能只给一个：只算新路径 → 迁移后 40 个“文档只在工作区”的 Task 一下子读不到；
 * 只算旧路径 → 新建的工作区又找不到。两者都是真的，所以按顺序试。
 */
function taskWorktreeDocPathsOf(taskDir: string, scope: TaskScope, dirName: string): string[] {
  const featureId = featureDirNameOf(taskDir);
  const base = [taskDir, HOME_DIR, "agents", scope.agentId, "projects", scope.projectId];
  const legacy = join(...base, "tasks", dirName);
  return featureId === undefined
    ? [legacy]
    : [join(...base, "features", featureId, "tasks", dirName), legacy];
}

/** 文档读根：工作区里有 `task.md` 就是工作区里那份，否则退回主区（`taskDir` 本身）。 */
export async function taskDocRootOf(taskDir: string, scope: TaskScope, dirName: string): Promise<string> {
  for (const candidate of taskWorktreeDocPathsOf(taskDir, scope, dirName)) {
    const info = await stat(join(candidate, "task.md")).catch(() => undefined);
    if (info?.isFile() === true) return candidate;
  }
  return taskDir;
}
