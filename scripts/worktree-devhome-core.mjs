// worktree:devhome 的核心逻辑（优化 #117 · Task 0030）。
//
// 职责：给定一个 Task 工作区，反推归属（agent/project/feature/task），编排
// 「claim 端口 → 种隔离家目录（install + 会话 + 访客）→ 写幂等凭据」。
// 判定逻辑在这里（有测试、可打桩），`worktree-devhome.mjs` 只做命令行与真实副作用。
//
// 复用而不再造（同一样东西只有一个源头）：
// - install + 种子会话：`scripts/seed-dev-home.mjs --session`（空家目录自动 install；
//   固定 sessionId `5eed0000-…`，天然幂等）；
// - 端口分配：`scripts/dev-ports-core.mjs` 的 `claimPorts`（reuse 同号，幂等；池满 throw，不静默换号）；
// - 访客种子：`scripts/seed-guest-session.mts`（走 `createInvite`/`registerGuestUser`/`insertLink` 域函数）。
//
// 幂等凭据：devHome 里的 `.devhome-seeded.json`（有 → 跳过 install/seed/guest）。
// claim 不吃这个凭据——它自己幂等（reuse 同号），且先 claim 可以在端口池满时快速失败，不白等种子。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/** 防呆（与 seed-dev-home.mjs 同一约定）：devHome 必须在 `~/.lifeos-dev/` 下，写真实家目录没有意义。 */
export const DEV_ROOT_DEFAULT = join(process.env.HOME ?? "", ".lifeos-dev");

/**
 * 从 `--task` 输入反推归属与路径。输入两种形态都收：
 * Task 目录（`…/tasks/<NNNN>-标题/`）或其项目工作区（`…/tasks/<NNNN>-标题/repo`）。
 *
 * 归属来源：repo 里的 marker `.lifeos-worktree.json`（建仓时写，唯一来源）；
 * featureId 从路径反推（与 `src/feature.ts` 的 `featureDirNameOf` 同一形态）。
 * 反推不出就报错——不猜（协议 §0「同号不猜」）。
 */
export function planDevhome({ task, devRoot = DEV_ROOT_DEFAULT }) {
  const repoPath = basename(task) === "repo" ? task : join(task, "repo");
  const markerPath = join(repoPath, ".lifeos-worktree.json");
  if (!existsSync(markerPath)) {
    throw new Error(`找不到工作区标记 ${markerPath} —— --task 要指向 Task 工作区（…/tasks/<NNNN>-标题[/repo]）`);
  }
  const marker = JSON.parse(readFileSync(markerPath, "utf8"));
  // featureId 反推：`…/features/<fid>/tasks/<NNNN>-…` 里取 <fid>。旧位置（tasks/ 直连）→ 报错，不猜。
  const match = task.match(/[\\/]features[\\/]([^\\/]+)[\\/]tasks[\\/]/);
  if (match === null) {
    throw new Error(`从路径反推不出 feature（旧位置 tasks/<NNNN>/ 不带 feature）：${task} —— 请用带 features/<fid>/ 的新路径`);
  }
  const featureId = match[1];
  const devHome = join(devRoot, `${marker.agentId}-${marker.projectId}-${featureId}-${marker.taskId}`);
  return {
    repoPath, markerPath, marker, featureId, devHome,
    seedMarkerPath: join(devHome, ".devhome-seeded.json"),
    key: `${marker.agentId}/${marker.projectId}/${featureId}/${marker.taskId}`,
  };
}

/**
 * 编排一次预热。所有外部副作用从 `deps` 注入（测试打桩，本文件不 spawn）：
 * - `claim({ devHome })` → `{ key, backend, web }`（池满时 throw，原样透传给调用方）；
 * - `seedSessions(devHome)`：install + 会话种子（幂等 by 固定 sessionId）；
 * - `seedGuest(devHome)`：访客种子（幂等 by 固定 id）。
 *
 * 顺序：claim 先（快失败）→ 种子（`.devhome-seeded.json` 在则整体跳过）→ 写凭据。
 * claim 成功而种子失败：重跑时 claim 复用同号（幂等），种子重跑（固定 id 幂等）——每一步都安全。
 */
export async function ensureDevhome(plan, deps, seedMarkerPath = plan.seedMarkerPath) {
  const steps = {};
  const claimed = await deps.claim({ devHome: plan.devHome });
  steps.claim = `后端 ${claimed.backend} / 前端 ${claimed.web}（${claimed.key}）`;

  if (existsSync(seedMarkerPath)) {
    steps.seed = "已种子（.devhome-seeded.json 在），跳过";
  } else {
    await deps.seedSessions(plan.devHome);
    steps.seed = "install + 种子会话完成";
    await deps.seedGuest(plan.devHome);
    steps.guest = "访客会话种子完成";
    // 凭据的父目录不依赖种子步骤（打桩/快失败链路里 devHome 可能还没人建）：写入前自己保证。
    mkdirSync(plan.devHome, { recursive: true });
    writeFileSync(seedMarkerPath, JSON.stringify({ seededAt: new Date().toISOString(), key: plan.key }, null, 2));
  }
  return { ...claimed, devHome: plan.devHome, steps };
}

/** 测试用：构造带可编程 probe 的 claim（复用 dev-ports-core 的语义说明见其文件头）。 */
export function seedMarkerOf(plan) {
  if (!existsSync(plan.seedMarkerPath)) return undefined;
  return JSON.parse(readFileSync(plan.seedMarkerPath, "utf8"));
}
