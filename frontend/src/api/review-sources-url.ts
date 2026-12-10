/**
 * 「检视当前 Task 的改动」那一条请求的 URL（Task 0001 · 定时任务，2026-12-09）。
 *
 * ## 为什么单独成模块
 *
 * 这条 URL 原来在 `App.tsx` 里**写了两遍**（桌面头部按钮与手机动作层各一份 `fetch`），
 * 两份都漏了 featureId，于是同一个缺陷存在于两处、并且只能改一处（改成一处就永久分叉）。
 * 现在：URL 只在这里拼一次，两处都调它（api 2.7「一个形状一处实现」）。
 *
 * ## 为什么必须带 featureId
 *
 * Task 编号**只在 feature 内唯一**（协议 §3.7）。这条请求原来只发四位编号，后端
 * `resolveTaskDir` 遇到同号返回 undefined → 404 `task_not_found`：
 * 实测 architect 有 5 个 `0001`、coder 有 14 组同号，点按钮直接"找不到"，
 * 而同一个 Task 用完整目录名请求是 200。
 *
 * ## 为什么每段都 encodeURIComponent
 *
 * `taskId` 可以是完整目录名（`0001-定时任务：设计与实施计划`），里面有中文、冒号、加号，
 * 甚至历史数据里有 URL 编码过的目录名（`0034-Agent-%E4%BA%A4...`）。拼接不编码时，
 * `?` `#` `&` 会被当成 URL 结构，`+` 在某些解码器里会变成空格。
 * 编码一次是安全的：浏览器不会对 `%XX` 再编码一次。
 */
export type ReviewSourcesTarget = {
  agentId: string;
  projectId: string;
  /** 四位编号或完整目录名，都接受（与后端 `locateTaskDir` 同一口径）。 */
  taskId: string;
  /** 省略 = 不带该参数（后端唯一命中仍然 200；同号则回 409 + 候选，不猜）。 */
  featureId?: string;
};

export function reviewSourcesPath(target: ReviewSourcesTarget): string {
  const segment = (value: string) => encodeURIComponent(value);
  const base = `/api/agents/${segment(target.agentId)}`
    + `/projects/${segment(target.projectId)}`
    + `/tasks/${segment(target.taskId)}`
    + "/review-sources";
  const featureId = target.featureId?.trim();
  return featureId === undefined || featureId === "" ? base : `${base}?featureId=${segment(featureId)}`;
}

/**
 * 「已解析的检视 taskDir」缓存的键（Task 0001 · 2026-12-10 检视 D1）。
 *
 * 为什么不能沿用 `taskTitleKey(agent, project, taskId)`：Task 编号**只在 feature 内唯一**
 * （协议 §3.7）。同一个 Agent × project 下跨 feature 同号时（architect 名下就有 5 个 `0001`），
 * 先开会话①（feature A）再开会话②（feature B），旧键会让②命中①的缓存、打开①的面板
 * —— 静默错内容，恰好是这条修复要解决的场景。键必须与请求身份同源：
 * agent + project + featureId + taskId。
 *
 * 没给 featureId 的老会话单独一档（空串），与任何真实 featureId 都不相等；
 * 后端在唯一命中时仍返回 200，同号时回 409（不猜）。
 */
export function reviewCacheKey(target: ReviewSourcesTarget): string {
  return `${target.agentId}\u0000${target.projectId}\u0000${target.featureId?.trim() ?? ""}\u0000${target.taskId}`;
}

/** 命中快路径：key 与请求身份同源，避免同号跨 feature 串味。 */
export function reviewPathFromCache(
  cache: Readonly<Record<string, string>>,
  target: ReviewSourcesTarget,
): string | undefined {
  return cache[reviewCacheKey(target)];
}

/** 写入一条已解析的 taskDir（不可变更新，React state 友好）。 */
export function withReviewPath(
  cache: Readonly<Record<string, string>>,
  target: ReviewSourcesTarget,
  taskDir: string,
): Record<string, string> {
  return { ...cache, [reviewCacheKey(target)]: taskDir };
}
