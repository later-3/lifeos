// 审计（契约 §8）：谁（user）在哪个码/agent/project/session 做了什么。
//
// 纪律（backend 2.10 + 契约 §8）：
// - **只记 ID 与动作名**，不写正文、邮箱、邀请码明文、token、登录码；
// - 动作名是闭集（`AuditAction`）：写库前由类型保证，不出现"随手写个字符串"；
// - 审计失败**不得**让主流程回滚（审计是旁路事实），但必须记日志（backend 2.9 不静默吞）。
import { randomUUID } from "node:crypto";
import { nowIso, openGuestDb, text } from "./db.ts";
import { log } from "../logging.ts";

export type AuditAction =
  | "invite_created"
  | "invite_updated"
  | "invite_rotated"
  | "invite_revoked"
  | "invite_unrevoked"
  | "user_register"
  | "user_login"
  | "user_login_failed"
  | "user_logout"
  | "user_disabled"
  | "user_enabled"
  | "user_approved"
  | "login_code_issued"
  | "email_updated"
  | "rate_limited"
  | "agent_external_changed"
  | "session_created"
  | "reply_approved"
  | "reply_rejected";

export type AuditEntry = {
  id: string;
  action: AuditAction;
  createdAt: string;
  userId?: string;
  inviteId?: string;
  agentId?: string;
  projectId?: string;
  sessionId?: string;
};

export type AuditInput = {
  action: AuditAction;
  userId?: string;
  inviteId?: string;
  agentId?: string;
  projectId?: string;
  sessionId?: string;
};

const ACTIONS: ReadonlySet<string> = new Set<AuditAction>([
  "invite_created", "invite_updated", "invite_rotated", "invite_revoked", "invite_unrevoked",
  "user_register", "user_login", "user_login_failed", "user_logout",
  "user_disabled", "user_enabled", "user_approved", "login_code_issued", "email_updated",
  "rate_limited", "agent_external_changed", "session_created", "reply_approved", "reply_rejected",
]);

export function recordAudit(input: AuditInput): void {
  const createdAt = nowIso();
  try {
    openGuestDb().prepare(
      `INSERT INTO guest_audit(id, user_id, invite_id, action, agent_id, project_id, session_id, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `ga-${randomUUID()}`, input.userId ?? null, input.inviteId ?? null, input.action,
      input.agentId ?? null, input.projectId ?? null, input.sessionId ?? null, createdAt,
    );
  } catch (error) {
    // 审计写失败不影响业务结果，但必须可见（否则"审计缺行"永远不会有人发现）。
    void log.error("guest", "recordAudit", "写审计失败", {
      details: {
        action: input.action,
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

export type AuditFilter = { userId?: string; inviteId?: string; action?: string; limit?: number; offset?: number };

/** 读审计（主人段）。`limit` 默认 200、上限 1000（避免一次拉爆整库）。 */
export function listAudit(filter: AuditFilter = {}): AuditEntry[] {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (filter.userId !== undefined) { where.push("user_id = ?"); args.push(filter.userId); }
  if (filter.inviteId !== undefined) { where.push("invite_id = ?"); args.push(filter.inviteId); }
  if (filter.action !== undefined) { where.push("action = ?"); args.push(filter.action); }
  const limit = Math.min(Math.max(1, filter.limit ?? 200), 1000);
  const offset = Math.max(0, filter.offset ?? 0);
  const sql = `SELECT * FROM guest_audit${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  const rows = openGuestDb().prepare(sql).all(...args, limit, offset);
  return rows.flatMap((row) => {
    const id = text(row, "id");
    const action = text(row, "action");
    const createdAt = text(row, "created_at");
    if (id === undefined || action === undefined || createdAt === undefined) return [];
    if (!ACTIONS.has(action)) return [];
    const userId = text(row, "user_id");
    const inviteId = text(row, "invite_id");
    const agentId = text(row, "agent_id");
    const projectId = text(row, "project_id");
    const sessionId = text(row, "session_id");
    return [{
      id, action: action as AuditAction, createdAt,
      ...(userId !== undefined ? { userId } : {}),
      ...(inviteId !== undefined ? { inviteId } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
    }];
  });
}

/** 同一组过滤条件命中的总数（前端分页要 `total`）。 */
export function countAudit(filter: Omit<AuditFilter, "limit" | "offset"> = {}): number {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.userId !== undefined) { where.push("user_id = ?"); args.push(filter.userId); }
  if (filter.inviteId !== undefined) { where.push("invite_id = ?"); args.push(filter.inviteId); }
  if (filter.action !== undefined) { where.push("action = ?"); args.push(filter.action); }
  const sql = `SELECT COUNT(*) AS n FROM guest_audit${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""}`;
  const row = openGuestDb().prepare(sql).get(...args);
  return Number((row as { n?: unknown } | undefined)?.n ?? 0);
}
