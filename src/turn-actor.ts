// 「这一轮是谁发起的」——**唯一归约**（从 `tool-guard.ts` 抽出，0067）。
//
// 为什么单独成文件：`tool-guard`（工具集 + 路径读）与 `write-guard`（路径写）都要用同一套
// origin → Actor 归约；而 `tool-guard` 已经 import `write-guard` 的段解析（`segmentsOf`），
// 反向 import 会成环。抽到这一层：两个横切模块都只依赖它，依赖方向保持单向。
//
// 归约规则（改之前先读）：batch 取最弱、`schedule → owner`（定时任务只由服务端 runner 构造）、
// 损坏形状 → `none`（fail-closed）。理由写在 `reduceTurnOrigin` 的注释里，别在别处另写一套。
import { ROLE_RANK } from "./authorize/types.ts";
import { TURN_ORIGIN_ENTRY, parseOrigin, type StoredOrigin, type TurnOrigin } from "./turn-origin.ts";
import type { Role } from "./grants.ts";
import { inviteRoleOf } from "./guest/invites.ts";
import { userRoleOf } from "./guest/users.ts";

export type Actor =
  | { kind: "guest"; userId: string; inviteId: string }
  | { kind: "owner" }
  | { kind: "agent"; agentId: string }
  | { kind: "none" };

/** 会话分支里的条目（只要 custom 判据需要的两列）。 */
export type BranchEntry = { type?: string; customType?: string; data?: unknown };

/**
 * batch origin 归约（唯一实现；guard、write-guard、工具都用它）。
 *
 * - `hasUnresolvableGuest` → guest（最严；角色由调用方按 viewer 处理）；
 * - 含 guest → 对每个 guest 取角色后**取最小**，返回该 guest（"最弱"= `viewer < runner < editor < owner`）；
 * - 否则含 agent → agent；否则 → owner；
 * - 非 batch：guest / user→owner / agent 各归各位。
 *
 * `roleOf` 注入是为了保持纯逻辑（真实调用传 `inviteRoleOf`；测试传固定表）。
 */
export function reduceTurnOrigin(origin: TurnOrigin | undefined, roleOf: (inviteId: string) => Role = inviteRoleOf): Actor {
  if (origin === undefined) return { kind: "none" };
  if (origin.kind === "user") return { kind: "owner" };
  if (origin.kind === "guest") return { kind: "guest", userId: origin.userId, inviteId: origin.inviteId };
  if (origin.kind === "agent") return { kind: "agent", agentId: origin.agentId };
  /*
   * 定时任务（schedule）——**主体 = 调度定义的创建者**（Task 0086 · 修 C520 提权）：
   * - `createdBy.kind === "user"`：房主自己排的自动化 → owner（原语义，保留）；
   * - `createdBy.kind === "agent"`：Agent 给自己排的活 → **它自己的身份**（Agent 能自建 schedule，
   *   所以“定时任务 ⇒ 房主”是错的——那等于任何一个 Agent 都能通过排程拿到 owner 的文件权限）；
   * - **缺省（存量 origin 没这个字段）** → 调度**所属** Agent（`origin.agentId`）——fail-closed：
   *   不确定是谁排的，就给得少的那个（agent），绝不给 owner。
   */
  if (origin.kind === "schedule") {
    if (origin.createdBy?.kind === "user") return { kind: "owner" };
    const createdByAgent = origin.createdBy?.kind === "agent" ? origin.createdBy.agentId : undefined;
    const agentId = createdByAgent !== undefined && createdByAgent !== "" ? createdByAgent : origin.agentId;
    return { kind: "agent", agentId };
  }
  /*
   * 形状损坏（kind 不认识、batch 的 `origins` 不是数组）→ **最严**（none，落 viewer）。
   * 0065：这条是 fail-closed 的一部分——会话文件可被手工改坏，损坏值绝不能抛错、也不能放行。
   */
  const batchOrigins = Array.isArray(origin.origins) ? origin.origins : undefined;
  if (batchOrigins === undefined) return { kind: "none" };
  if (origin.hasUnresolvableGuest === true) {
    const guest = batchOrigins.find((inner): inner is Extract<TurnOrigin, { kind: "guest" }> => inner.kind === "guest");
    return { kind: "guest", userId: guest?.userId ?? "unknown", inviteId: guest?.inviteId ?? "unknown" };
  }
  const guests = batchOrigins.filter((inner): inner is Extract<TurnOrigin, { kind: "guest" }> => inner.kind === "guest");
  if (guests.length > 0) {
    // 0073 · B2：batch 取最弱比 **`userRoleOf(userId)`**（用户 grants 的最弱），不是按码——
    // 只改 roleOfActor 会让 batch 轮取到邀请码的旧角色 → 越权（reviewer 0013 的三条硬更正之一）。
    let weakest = guests[0]!;
    for (const guest of guests.slice(1)) {
      if (ROLE_RANK[userRoleOf(guest.userId)] < ROLE_RANK[userRoleOf(weakest.userId)]) weakest = guest;
    }
    return { kind: "guest", userId: weakest.userId, inviteId: weakest.inviteId };
  }
  const agent = batchOrigins.find((inner): inner is Extract<TurnOrigin, { kind: "agent" }> => inner.kind === "agent");
  if (agent !== undefined) return { kind: "agent", agentId: agent.agentId };
  return { kind: "owner" };
}

/** 当前轮 origin（从分支末尾往前找最后一条——与 `lastOriginOf` 同手法，这里只读**现读**）。 */
export function currentOriginOf(branch: ReadonlyArray<BranchEntry>): TurnOrigin | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== "custom" || entry.customType !== TURN_ORIGIN_ENTRY) continue;
    return parseOrigin(entry.data as StoredOrigin | undefined);
  }
  return undefined;
}
