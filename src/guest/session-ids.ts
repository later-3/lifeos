/**
 * 访客拥有的会话 id 集合（D10 / R2.2-136）。
 *
 * 为什么独立成模块：`session-rows.ts` 的全量分支要**默认**排除访客会话（R2.2-136：
 * `sessionsByTask` 曾因漏传集合让访客会话进了 Task 分组树），但 `session-rows` 不能
 * import `./sessions.ts` —— 后者顶层 import session-rows（依赖方向 guest → session-rows），
 * 反向 import 会成环。本函数只依赖 `./db.ts`（它只 import node 内建 + home/logging），
 * 所以把它单独放在这里：`session-rows → session-ids → db`，与
 * `guest/sessions → session-rows` 两条箭头不相交，环不存在。
 *
 * **依赖边界（必须守住）**：本模块只准 import `./db.ts`（及 node 内建）；
 * 一旦需要 import 上层（sessions/agent-host/session-rows…），说明边界画错了，停下来重新设计。
 */
import { openGuestDb, text } from "./db.ts";

export function guestOwnedSessionIds(): Set<string> {
  const rows = openGuestDb().prepare("SELECT session_id FROM guest_sessions").all();
  const out = new Set<string>();
  for (const row of rows as Array<Record<string, unknown>>) {
    const id = text(row, "session_id");
    if (id !== undefined) out.add(id);
  }
  return out;
}

/**
 * 访客会话 -> 归属主体（`owner_principal`；缺列/空串 -> `undefined`）。
 *
 * R3-P2（Task 0050）新增：`agent-host.markSessionViewed` 要在**写侧**判「调用者是不是这个会话的 owner」
 * （房主读别人的私聊不得清掉 A 的未读，§13.1）。`agent-host` 不能 import `guest/sessions.ts`
 *（后者依赖前者，会成环）；本模块只依赖 `db.ts`，是两边都能安全引用的那个点。
 */
export function guestOwnerPrincipals(): Map<string, string | undefined> {
  const rows = openGuestDb().prepare("SELECT session_id, owner_principal FROM guest_sessions").all();
  const out = new Map<string, string | undefined>();
  for (const row of rows as Array<Record<string, unknown>>) {
    const id = text(row, "session_id");
    if (id !== undefined) out.set(id, text(row, "owner_principal"));
  }
  return out;
}
