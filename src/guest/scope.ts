// 访客 scope：`{agentId, projectId, featureId?, taskId?}`（契约 §1）。
//
// 两件事都在本文件：
// 1. **纯判定** `parseScope` / `isScopeAllowed` —— 可穷举测试，HTTP 层不写分支（backend 2.7）；
// 2. **存在性校验** `validateScopes` / 展示用标签 `describeScopes` —— 名称一律取现有唯一实现
//    （`listAgents` / `resolveProjectTarget` / `readSharedFeature` / `listTasks`），不自己拼。
//
// 语义（契约 §1）：
// - 无 feature/task → 该 Agent 在该 project 的**默认 task**（`f-default`）；
// - 有 feature → taskId 必填，且必须是该 Agent 在该 feature 下的已有 task；
// - Agent 必须 `agent.json.external.enabled === true`。
import { listEntities, type AgentDefinition } from "../agents.ts";
import { DEFAULT_FEATURE_ID, isSafeFeatureId, readFeatureTitle, readSharedFeature } from "../feature.ts";
import { resolveProjectTarget } from "../projects.ts";
import { isSafeSegment } from "../safe-segment.ts";
import { listTasks, type TaskSummary } from "../tasks.ts";
import { grantsOf, type Grant } from "../grants.ts";
import { guestError, type GuestError } from "./errors.ts";

export type InviteScope = {
  agentId: string;
  projectId: string;
  featureId?: string;
  taskId?: string;
};

/** 从 HTTP 输入解析一个 scope；任何一处不合法 → `undefined`（调用方转 400 invalid_request）。 */
export function parseScope(raw: unknown): InviteScope | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = raw as { agentId?: unknown; projectId?: unknown; featureId?: unknown; taskId?: unknown };
  if (typeof value.agentId !== "string" || !isSafeSegment(value.agentId)) return undefined;
  if (typeof value.projectId !== "string" || !isSafeSegment(value.projectId)) return undefined;
  const featureId = value.featureId === undefined || value.featureId === null || value.featureId === ""
    ? undefined
    : typeof value.featureId === "string" && isSafeFeatureId(value.featureId) ? value.featureId : undefined;
  if (value.featureId !== undefined && value.featureId !== null && value.featureId !== "" && featureId === undefined) return undefined;
  const taskId = value.taskId === undefined || value.taskId === null || value.taskId === ""
    ? undefined
    : typeof value.taskId === "string" && /^\d{4}$/.test(value.taskId) ? value.taskId : undefined;
  if (value.taskId !== undefined && value.taskId !== null && value.taskId !== "" && taskId === undefined) return undefined;
  return {
    agentId: value.agentId,
    projectId: value.projectId,
    ...(featureId !== undefined ? { featureId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
  };
}

/** 解析 `allowed` 数组；任一条不合法 → `undefined`（整体拒绝，不做"能解析几个算几个"）。 */
export function parseScopes(raw: unknown): InviteScope[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: InviteScope[] = [];
  for (const item of raw) {
    const scope = parseScope(item);
    if (scope === undefined) return undefined;
    out.push(scope);
  }
  return out;
}

/** 稳定键（去重与比较用；顺序无关）。 */
export function scopeKey(scope: InviteScope): string {
  return `${scope.agentId}\u0000${scope.projectId}\u0000${scope.featureId ?? ""}\u0000${scope.taskId ?? ""}`;
}

/**
 * `want` 是否落在 `allowed` 里（纯函数）。
 *
 * - 邀请码条目**没有** feature → 只放行默认 task 这一档（`want` 不带 feature，或显式 `f-default`）；
 * - 邀请码条目**有** feature → `want` 的 feature 必须相同；条目带 taskId 时 task 也必须相同。
 *
 * 这样判定的方向是"邀请码收窄、访客不能自己扩"，不会出现"用默认 task 的条目去开别的 feature"。
 */
export function isScopeAllowed(allowed: readonly InviteScope[], want: InviteScope): boolean {
  return allowed.some((entry) => {
    if (entry.agentId !== want.agentId || entry.projectId !== want.projectId) return false;
    if (entry.featureId === undefined) {
      return want.featureId === undefined || want.featureId === DEFAULT_FEATURE_ID;
    }
    if (want.featureId !== entry.featureId) return false;
    if (entry.taskId !== undefined && want.taskId !== entry.taskId) return false;
    return true;
  });
}

/** Agent 是否开放了外部访问（`agent.json.external.enabled`，契约 §1）。 */
export function agentIsExternal(agent: AgentDefinition): boolean {
  return agent.external?.enabled === true;
}

/**
 * 实体可被邀请码分享的**唯一判据**（T5a · 0074）：ai 与 human **同语义**——
 * 都只看对外开关（`agent.json.external.enabled`；human 的实体文件同样是 agent.json）。
 * 三个消费点（validateScopes / describeScopes / createGuestSession）都调它；routes 层不得出现第二个判据。
 */
export function entityIsShareable(entity: AgentDefinition): boolean {
  return agentIsExternal(entity);
}

/**
 * 建/改邀请码时校验 `allowed` 里每条都真实存在。
 *
 * 失败一律 400 `invalid_request`（参数问题），只有"Agent 存在但没开放"给专用码
 * `agent_not_external` —— 前端要能说清"先打开这个 Agent 的对外开关"，与"你填错了"分开。
 */
export async function validateScopes(scopes: readonly InviteScope[]): Promise<GuestError | undefined> {
  if (scopes.length === 0) {
    return guestError("invalid_request", "allowed 至少要有一条 {agentId, projectId}", 400);
  }
  // T5a · 0074：名册按**实体**查（ai + human），可分享判据只有 `entityIsShareable` 一处。
  const entities = new Map((await listEntities()).map((agent) => [agent.id, agent]));
  for (const scope of scopes) {
    const agent = entities.get(scope.agentId);
    if (agent === undefined) return guestError("invalid_request", `实体不存在：${scope.agentId}`, 400);
    if (!entityIsShareable(agent)) {
      return guestError("agent_not_external", `实体未开放外部访问：${scope.agentId}（先打开它的对外开关）`, 400);
    }
    const project = await resolveProjectTarget(scope.agentId, scope.projectId);
    if (project === undefined) {
      return guestError("invalid_request", `Agent ${scope.agentId} 没有项目：${scope.projectId}`, 400);
    }
    if (scope.featureId === undefined) {
      if (scope.taskId !== undefined) {
        return guestError("invalid_request", "没有 feature 时不能给 taskId（无 feature 即默认 task）", 400);
      }
      continue;
    }
    if (scope.taskId === undefined) {
      return guestError("invalid_request", "给了 feature 就必须给 taskId（契约 §1）", 400);
    }
    if (scope.featureId !== DEFAULT_FEATURE_ID) {
      const feature = await readSharedFeature(scope.projectId, scope.featureId);
      if (feature === undefined) return guestError("invalid_request", `feature 不存在：${scope.featureId}`, 400);
    }
    const tasks = await listTasks({ agentId: scope.agentId, projectId: scope.projectId });
    const found = tasks.some((task) => task.id === scope.taskId && task.featureId === scope.featureId);
    if (!found) {
      return guestError("invalid_request", `Task 不存在：${scope.featureId}/${scope.taskId}`, 400);
    }
  }
  return undefined;
}

/** `/api/guest/scopes` 的一行（前端只显示 allowed 的 Agent/Project）。 */
export type ScopeLabel = {
  agentId: string;
  agentName: string;
  projectId: string;
  projectName: string;
  featureId?: string;
  featureTitle?: string;
  taskId?: string;
  taskTitle?: string;
};

/** scope → 标签。名称读不到时回落 id（**不编名字**，与 `readFeatureTitle` 同一条纪律）。 */
export async function describeScopes(scopes: readonly InviteScope[]): Promise<ScopeLabel[]> {
  // T5a · 0074：标签也按实体（human 的 label = 实体显示名；"我"的语义留给前端）。
  const agents = new Map((await listEntities()).map((agent) => [agent.id, agent]));
  const projects = new Map<string, string>();
  const tasks = new Map<string, TaskSummary[]>();
  const out: ScopeLabel[] = [];
  for (const scope of scopes) {
    const agent = agents.get(scope.agentId);
    const projectKey = `${scope.agentId}\u0000${scope.projectId}`;
    if (!projects.has(projectKey)) {
      const project = await resolveProjectTarget(scope.agentId, scope.projectId);
      projects.set(projectKey, project?.name ?? scope.projectId);
    }
    let taskTitle: string | undefined;
    if (scope.featureId !== undefined) {
      if (!tasks.has(projectKey)) {
        tasks.set(projectKey, await listTasks({ agentId: scope.agentId, projectId: scope.projectId }));
      }
      taskTitle = tasks.get(projectKey)?.find((task) => task.id === scope.taskId && task.featureId === scope.featureId)?.title;
    }
    const featureTitle = scope.featureId === undefined ? undefined : await readFeatureTitle(scope.projectId, scope.featureId);
    out.push({
      agentId: scope.agentId,
      agentName: agent?.name ?? scope.agentId,
      projectId: scope.projectId,
      projectName: projects.get(projectKey) ?? scope.projectId,
      ...(scope.featureId !== undefined ? { featureId: scope.featureId } : {}),
      ...(featureTitle !== undefined ? { featureTitle } : {}),
      ...(scope.taskId !== undefined ? { taskId: scope.taskId } : {}),
      ...(taskTitle !== undefined && taskTitle !== "" ? { taskTitle } : {}),
    });
  }
  return out;
}

/* ───────────── 用户 grants → scopes（0073 · B1 唯一转换层） ───────────── */

/**
 * 用户 grants → `InviteScope[]`。**这是"授权事实"到"scope 形状"的唯一转换**——
 * 6 处读点（routes x4、sessions x2）都必须经它取授权，不允许再读 `invite.allowed`（双源教训）。
 *
 * 行形状（与 `registerGuestUser` / PATCH scopes 写入的一一对应）：
 * - `agent` 行（resourceId = agentId）→ `{agentId}`；
 * - `project` 行（resourceId = `agentId/projectId`）→ `{agentId, projectId}`；
 * - `feature` 行（resourceId = `agentId/projectId/featureId`）→ 三元组；
 * - `task` 行（resourceId = `agentId/projectId/featureId/taskId`）→ 四元组（细化行直接采用，不回退粗行）。
 */
export function scopesOfGrants(grants: readonly Grant[]): InviteScope[] {
  const detailed = new Map<string, InviteScope>();
  for (const grant of grants) {
    if (grant.resourceType === "agent") continue; // 粗行无 projectId，不是合法 InviteScope（细行存在才可表达）

    if (grant.resourceType !== "project" && grant.resourceType !== "feature" && grant.resourceType !== "task") continue;
    const parts = grant.resourceId.split("/");
    if (parts.length < 2 || parts.length > 4) continue; // 形状坏（不猜）：跳过
    const agentId = parts[0]!;
    const projectId = parts[1]!;
    const scope: InviteScope = { agentId, projectId };
    if (parts.length >= 3) scope.featureId = parts[2]!;
    if (parts.length === 4) scope.taskId = parts[3]!;
    detailed.set(JSON.stringify(scope), scope);
  }
  // 有任何细化行（project/feature/task）时，"只有 agentId"的粗行被它覆盖（同一 agent 的授权已细化）。
  // 没有细化行时：裸 agent 行不是合法 scope（InviteScope 需要 projectId）→ 返回空（fail-closed，不猜项目）。
  return [...detailed.values()];
}

/** 便捷入口（读点统一后 6 处都用它）：按 userId 取该用户的 scopes。 */
export async function userScopesOf(userId: string): Promise<InviteScope[]> {
  return scopesOfGrants(grantsOf("user", userId));
}
