// 审计（契约 §8）：谁（user）在哪个码/agent/project/session 做了什么。
//
// 纪律（backend 2.10 + 契约 §8）：
// - **只记 ID 与动作名**，不写正文、邮箱、邀请码明文、token、登录码；
// - 动作名是闭集（`AuditAction`）：写库前由类型保证，不出现"随手写个字符串"；
// - 审计失败**不得**让主流程回滚（审计是旁路事实），但必须记日志（backend 2.9 不静默吞）。
import { randomUUID } from "node:crypto";
import { nowIso, openGuestDb, text } from "./db.ts";
import { log } from "../logging.ts";

// 动作名闭集（Task 0006 · S4'）：**字面清单只此一份**——type 与读侧 Set 都由它派生，
// 两份清单会导致「写进库、读侧静默丢弃」（audit.ts 旧况：union 与 Set 各抄一遍 24 个字面）。
export const AUDIT_ACTIONS = [
  "invite_created",
  "invite_updated",
  "invite_rotated",
  "invite_revoked",
  "invite_unrevoked",
  "user_register",
  "user_created",
  "human_bridge_reply",
  "human_bridge_reply_denied",
  "user_scopes_updated",
  "user_rooms_updated",
  "user_login",
  "user_login_failed",
  "user_logout",
  "user_disabled",
  "user_enabled",
  "user_approved",
  "login_code_issued",
  "email_updated",
  "token_extended",
  "rate_limited",
  "agent_external_changed",
  "session_created",
  "reply_approved",
  "reply_rejected",
  "agent_renamed",
  // Task 0085：外部工具包装层的每一次调用（actor=执行 agent；detail 只记 action/规模，不记正文）
  "ext_tool_run",
  // P2′（feature f-b75pwn5nnrer）：Task 目录内的窄删除（actor=执行 agent；detail 是结构化的
  // {featureId,taskId,apply,status,paths,reason,committed,commit}，不记正文）
  "git_rm",
  // P3′（feature f-b75pwn5nnrer）：运行数据快照（actor=执行 agent；detail 是结构化的
  // {purpose,apply,replace,status,ts,files,bytes,drifted,skips,spaceOk,reasons}，不记路径之外的正文）
  "snapshot",
  // P4′+P5′（feature f-b75pwn5nnrer）：产物回收（actor=执行 agent；detail 是结构化的
  // {mode,scopes,olderThanDays?,keep?,status,deletable,deleted,bytes,failed,skipped,reasons?}）
  "reclaim",
  // Task 0015：家目录同步（模板 → 家目录）落地时记一条（谁/何时/写了哪些文件）
  "home_sync_applied",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export type AuditEntry = {
  id: string;
  action: AuditAction;
  /** 执行者（Task 0006）：工具路径 = 执行 agentId；owner 路径 = "owner"。存量行 NULL。 */
  actor?: string;
  createdAt: string;
  /**
   * 这次动作的**可读细节**（B1）。只放"变了什么"这类结构化短串（如 `enabled=true`、`role=runner`），
   * **不写正文/凭据**——与"审计不写邮箱与邀请码明文"同一条纪律。
   */
  detail?: string;
  userId?: string;
  inviteId?: string;
  agentId?: string;
  projectId?: string;
  sessionId?: string;
};

export type AuditInput = {
  action: AuditAction;
  /** 变更摘要（如 `enabled=true`、`old=…,new=…`）；不传则不写。 */
  detail?: string;
  /** 执行者（Task 0006）：工具路径 = 执行 agentId；owner 路径 = "owner"。不传则不写（存量行 NULL）。 */
  actor?: string;
  userId?: string;
  inviteId?: string;
  agentId?: string;
  projectId?: string;
  sessionId?: string;
};

export const ACTIONS: ReadonlySet<string> = new Set<string>(AUDIT_ACTIONS);

export function recordAudit(input: AuditInput): void {
  const createdAt = nowIso();
  try {
    openGuestDb().prepare(
      `INSERT INTO guest_audit(id, user_id, invite_id, action, actor, agent_id, project_id, session_id, created_at, detail)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `ga-${randomUUID()}`, input.userId ?? null, input.inviteId ?? null, input.action,
      input.actor ?? null, input.agentId ?? null, input.projectId ?? null, input.sessionId ?? null, createdAt,
      input.detail ?? null,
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

export type AuditFilter = {
  userId?: string;
  inviteId?: string;
  action?: string;
  /** 只按 agent 过滤（B2 的 `--agent` 用；`/api/guest/audit` 也支持）。 */
  agentId?: string;
  limit?: number;
  offset?: number;
};

/**
 * 过滤条件 → SQL 片段（**唯一实现**，`listAudit` / `countAudit` / CLI 共用）。
 *
 * 为什么单独抽出来：CLI 要"和接口同一套过滤"，各写一份 `WHERE` 一定会漂
 * （例如接口支持 `?invite=` 而脚本只按 code 查 —— 两个看起来都"对"的口径）。
 */
export function auditWhereOf(filter: Omit<AuditFilter, "limit" | "offset">): { where: string; args: Array<string | number> } {
  const clauses: string[] = [];
  const args: Array<string | number> = [];
  if (filter.userId !== undefined) { clauses.push("user_id = ?"); args.push(filter.userId); }
  if (filter.inviteId !== undefined) { clauses.push("invite_id = ?"); args.push(filter.inviteId); }
  if (filter.action !== undefined) { clauses.push("action = ?"); args.push(filter.action); }
  if (filter.agentId !== undefined) { clauses.push("agent_id = ?"); args.push(filter.agentId); }
  return { where: clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "", args };
}

/** 读审计（主人段）。`limit` 默认 200、上限 1000（避免一次拉爆整库）。 */
export function listAudit(filter: AuditFilter = {}): AuditEntry[] {
  const { where, args } = auditWhereOf(filter);
  const limit = Math.min(Math.max(1, filter.limit ?? 200), 1000);
  const offset = Math.max(0, filter.offset ?? 0);
  const sql = `SELECT * FROM guest_audit${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  const rows = openGuestDb().prepare(sql).all(...args, limit, offset);
  return rows.flatMap((row) => {
    const id = text(row, "id");
    const action = text(row, "action");
    const createdAt = text(row, "created_at");
    if (id === undefined || action === undefined || createdAt === undefined) return [];
    if (!ACTIONS.has(action)) return [];
    const userId = text(row, "user_id");
    const actor = text(row, "actor");
    const inviteId = text(row, "invite_id");
    const agentId = text(row, "agent_id");
    const projectId = text(row, "project_id");
    const sessionId = text(row, "session_id");
    const detail = text(row, "detail");
    return [{
      id, action: action as AuditAction, createdAt,
      ...(detail !== undefined ? { detail } : {}),
      ...(actor !== undefined ? { actor } : {}),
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
  const { where, args } = auditWhereOf(filter);
  const sql = `SELECT COUNT(*) AS n FROM guest_audit${where}`;
  const row = openGuestDb().prepare(sql).get(...args);
  return Number((row as { n?: unknown } | undefined)?.n ?? 0);
}
