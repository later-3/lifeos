// 文件浏览（`/api/fs/*`）的授权：主人看全部根，其他人**只看 grants 覆盖的项目目录**。
//
// 为什么单开一份：`/api/fs` 的"根"本身就是读取面 —— 之前默认根是**整个 LIFEOS_HOME**，
// 于是任何过了身份闸的访客都能把 `agents/`、`state/`、`config/` 列出来（2026-12-10 实测的安全洞）。
// 这里回答"这个人能看到哪些根"，具体路径仍由 `src/fs.ts` 的守卫统一判定（含"家目录对非主人一律拒"）。
import { resolve } from "node:path";
import type { Principal } from "../identity.ts";
import { grantsOf } from "../grants.ts";
import { resolveProjectTarget } from "../projects.ts";
import { isOwnerPrincipal, principalKey } from "./types.ts";
import { pathSubjectOf, type PathSubject } from "./path.ts";

/** 路径判定的主体（0063）：`fs.ts` 的 guardPath 调 `pathPolicy(subject, "read", …)`。 */
export type FsScope = { owner: boolean; roots: string[]; subject: PathSubject };

/**
 * 根列表：
 * - 主人（本机 / 登录主人）→ `owner: true`，根 = `readRoots()`（既有行为，由调用方填）；
 * - 其他人 → 只把 `grant(project)` 里的 `agent/project` 解析成真实目录；解析不到就不给（不猜）。
 *
 * 注意：`workspace` 这类内置项目没有文件系统路径（`resolveProjectTarget` 不给 `path`），
 * 所以"只授了 workspace"的访客拿到的是**空数组** —— 这是正确结果：他没有可浏览的目录。
 */
export async function fsScopeFor(principal: Principal): Promise<FsScope> {
  if (isOwnerPrincipal(principal)) return { owner: true, roots: [], subject: { kind: "owner" } };   // roots 由调用方用 readRoots() 填
  const key = principalKey(principal);
  if (key === undefined) return { owner: false, roots: [], subject: pathSubjectOf(principal) };
  const roots = new Set<string>();
  for (const grant of grantsOf(key.principalType, key.principalId)) {
    if (grant.resourceType !== "project") continue;
    const [agentId, projectId] = grant.resourceId.split("/");
    if (agentId === undefined || projectId === undefined) continue;
    const target = await resolveProjectTarget(agentId, projectId).catch(() => undefined);
    if (target?.path === undefined) continue;     // 内置 workspace 没有路径：不给
    roots.add(resolve(target.path));
  }
  return { owner: false, roots: [...roots], subject: pathSubjectOf(principal) };
}
