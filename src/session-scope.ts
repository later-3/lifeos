// 会话作用域（协议 §3.7 / §6.5）：一条 custom entry 装 {projectId, featureId, taskId}。
//
// 为什么是一条而不是两个指针：feature 与 task 是父子关系。拆成 active_feature +
// active_task 两个独立条目，就会出现"传了不匹配的组合 / 底层只写了一半"的错乱。
// 一条原子写入，从结构上不可能出现 feature 对、task 错的中间态。
//
// 作用：这条指针是"下一轮按什么装配"的开关（agent-host getParts → buildPromptParts）。
// 读侧兼容存量：没有 active_scope 的老会话读旧 active_task + 反查 Feature: 行，
// 查不到 → f-default，不写盘（协议 §6.4）。
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { DEFAULT_FEATURE_ID, isSafeFeatureId, readSharedFeature } from "./feature.ts";

export const ACTIVE_SCOPE_ENTRY = "lifeos_active_scope";
/** 存量会话的旧指针（只读兼容，写侧不再产生）。 */
const LEGACY_ACTIVE_TASK = "lifeos_active_task";

export type SessionScope = { projectId: string; featureId: string; taskId: string };
export type ScopeRead = SessionScope & { source: "scope" | "legacy" | "fallback" };

/** 校验 scope 合法：id 安全 + feature 存在 + task 属于该 feature（默认 task 豁免）。 */
export async function validateScope(scope: SessionScope, ownerAgentId: string): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  if (!isSafeFeatureId(scope.featureId)) return { ok: false, code: "invalid_feature_id", message: `featureId 非法：${scope.featureId}` };
  if (!/^\d{4}$/.test(scope.taskId)) return { ok: false, code: "invalid_request", message: `taskId 应为四位：${scope.taskId}` };
  if (scope.featureId === DEFAULT_FEATURE_ID) return { ok: true }; // f-default 成员是算出来的，不查 tasks[]
  const feature = await readSharedFeature(scope.projectId, scope.featureId);
  if (feature === undefined) return { ok: false, code: "feature_not_found", message: `找不到 feature ${scope.featureId}（project ${scope.projectId}）` };
  if (feature.projectId !== scope.projectId) {
    return { ok: false, code: "feature_project_mismatch", message: `feature ${scope.featureId} 属于 project ${feature.projectId}，不是 ${scope.projectId}` };
  }
  const inFeature = (feature.tasks ?? []).some((t) => t.taskId === scope.taskId && t.agentId === ownerAgentId);
  if (!inFeature) {
    /*
     * 错误信息要**可行动**（`specs/review/review.md` §4 交付四问：看到后能做什么）。
     *
     * 旧写法只说「或 owner 不是 ${ownerAgentId}」——那只是**把调用方传的值还给他**。
     * 实测（2026-12-02，B-3 用例）：把 reviewer 传成 owner 时，报错说"owner 不是 reviewer"，
     * 而真正拥有它的是 coder —— 用户/模型据此改不出正确参数，只能猜。
     *
     * 现在：task 在该 feature 里但属于别人 → **说出真正是谁**；
     * 完全不在 → 说清"没有登记在这个 feature 里"。
     */
    const holder = (feature.tasks ?? []).find((t) => t.taskId === scope.taskId);
    return {
      ok: false,
      code: "task_not_in_feature",
      message: holder !== undefined
        ? `task ${scope.taskId} 在 feature ${scope.featureId} 里属于 ${holder.agentId}，不是 ${ownerAgentId}`
        : `task ${scope.taskId} 没有登记在 feature ${scope.featureId} 里（该 feature 下的 task：${(feature.tasks ?? []).map((t) => `${t.agentId}/${t.taskId}`).join("、") || "无"}）`,
    };
  }
  return { ok: true };
}

/** 写作用域：校验通过后 **整条替换**（append 一条新 scope，读侧取最后一条）。 */
export async function setSessionScope(
  manager: ReturnType<typeof SessionManager.open>,
  scope: SessionScope,
  ownerAgentId: string,
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const verdict = await validateScope(scope, ownerAgentId);
  if (!verdict.ok) return verdict;
  manager.appendCustomEntry(ACTIVE_SCOPE_ENTRY, { ...scope, at: new Date().toISOString() });
  return { ok: true };
}

/** 读作用域：新 scope 优先；否则旧 active_task + Feature: 行；都没有 → f-default。只读，不写盘。 */
export function activeScopeOf(
  manager: { getBranch(): ReadonlyArray<{ type?: unknown; customType?: unknown; data?: unknown }> },
  projectId: string,
): ScopeRead {
  const branch = manager.getBranch();
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const e = branch[i];
    if (e?.type !== "custom" || e.customType !== ACTIVE_SCOPE_ENTRY) continue;
    const d = e.data as Partial<SessionScope> | undefined;
    if (d?.projectId && d.featureId && d.taskId) {
      return { projectId: d.projectId, featureId: d.featureId, taskId: d.taskId, source: "scope" };
    }
  }
  // 存量：旧 active_task（只有 taskId，没有 featureId）
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const e = branch[i];
    if (e?.type !== "custom" || e.customType !== LEGACY_ACTIVE_TASK) continue;
    const d = e.data as { taskId?: unknown } | undefined;
    if (typeof d?.taskId === "string" && d.taskId !== "") {
      // featureId 反查由调用方做（要读 task.md）；这里给占位，调用方覆写 source。
      return { projectId, featureId: DEFAULT_FEATURE_ID, taskId: d.taskId, source: "legacy" };
    }
  }
  return { projectId, featureId: DEFAULT_FEATURE_ID, taskId: "", source: "fallback" };
}

/**
 * 会话当前 Task 的**唯一读法**（T0 · 2026-12-11）：`activeScopeOf` 的空串归一。
 *
 * 为什么要有这一层：会话「当前 Task」曾经有两条腿——持久指针 `lifeos_active_scope` 与进程内
 * `state.taskId`。跨 Agent 派活只写指针（`agent-tools.ts` 的 `setSessionScope`），内存腿不写，
 * 于是守卫/装配/界面各拿一个值，**分叉时没有任何报错**（reviewer 2026-12-11 实测：指针 0003、守卫 0001）。
 * 现在四个读点（装配、写守卫、工具上下文、界面 meta）全部调这里，内存腿已删。
 *
 * 不要在这里加缓存或第二种来源：`activeScopeOf` 读的是会话自己的 branch（内存对象，不读 IO），
 * 实测 1000 条 entry ≈1µs、20000 条 ≈21µs（含 getBranch 重建 ≈455µs）——比一次写盘小三个数量级。
 */
export function activeTaskIdOf(manager: ReturnType<typeof SessionManager.open>, projectId: string): string | undefined {
  const { taskId } = activeScopeOf(manager, projectId);
  return taskId === "" ? undefined : taskId;
}
