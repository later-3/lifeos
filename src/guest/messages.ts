// 访客消息与可见性（契约 §4，M2b）。
//
// 事实与纪律：
// - **会话文件是唯一事实源**；`guest_replies` 只是**可见性闸门/投影**（state=pending 的回复对访客不可见）。
// - 访客的 user 消息是**普通 user 消息**，身份靠 `lifeos_turn_origin = {kind:"guest",…}` 表达
//   （不另造消息类型，也不改写正文）。
// - 读侧只有一处投影 `visibleMessagesOf()`：自己的 user 消息 + **approved** 的 assistant 投影。
// - 202 的 `messageId` 用这一轮的 `turnId`：它与读侧 user 消息的 id 是同一个值（origin 里带着），
//   前端不必自己配对"我刚发的是哪条"。
import { displayMessagesOf, getSession, reserveTurn, runTurn } from "../agent-host.ts";
import { log } from "../logging.ts";
import { nowIso, openGuestDb, text } from "./db.ts";
import { guestError, type GuestError } from "./errors.ts";
import { touchGuestSession, type GuestSessionLink } from "./sessions.ts";
import type { TokenSession } from "./tokens.ts";

export type GuestReplyState = "pending" | "approved" | "rejected" | "failed";

export type GuestReply = {
  id: string;
  sessionId: string;
  entryId: string;
  text: string;
  state: GuestReplyState;
  createdAt: string;
  approvedAt?: string;
  approvedBy?: string;
};

/** 访客可见的一条消息（契约 §4 的 shape，前端 M2c 直接用）。 */
export type GuestMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: string;
  /** 只在"这一轮处理失败"的助手段上出现：访客不能一直停在"等待"，要看到通用失败文案。 */
  state?: "failed";
};

const stateOf = (value: string | undefined): GuestReplyState =>
  value === "approved" || value === "rejected" || value === "failed" ? value : "pending";

function toReply(row: Record<string, unknown>): GuestReply | undefined {
  const id = text(row, "id");
  const sessionId = text(row, "session_id");
  const createdAt = text(row, "created_at");
  const state = stateOf(text(row, "state"));
  if (id === undefined || sessionId === undefined || createdAt === undefined) return undefined;
  const approvedAt = text(row, "approved_at");
  const approvedBy = text(row, "approved_by");
  return {
    id,
    sessionId,
    entryId: text(row, "entry_id") ?? "",
    text: text(row, "text") ?? "",
    state,
    createdAt,
    ...(approvedAt !== undefined ? { approvedAt } : {}),
    ...(approvedBy !== undefined ? { approvedBy } : {}),
  };
}

export function listReplies(sessionId: string, states?: readonly GuestReplyState[]): GuestReply[] {
  const rows = states === undefined || states.length === 0
    ? openGuestDb().prepare("SELECT * FROM guest_replies WHERE session_id = ? ORDER BY created_at").all(sessionId)
    : openGuestDb()
      .prepare(`SELECT * FROM guest_replies WHERE session_id = ? AND state IN (${states.map(() => "?").join(",")}) ORDER BY created_at`)
      .all(sessionId, ...states);
  return rows.flatMap((row) => {
    const reply = toReply(row);
    return reply === undefined ? [] : [reply];
  });
}

/** 写一条投影（`entry_id` 为空的表示"这一轮没产出文本"）。 */
export function recordReply(input: {
  sessionId: string;
  entryId: string;
  text: string;
  state: GuestReplyState;
}): GuestReply {
  const reply: GuestReply = {
    id: `gr-${crypto.randomUUID()}`,
    sessionId: input.sessionId,
    entryId: input.entryId,
    text: input.text,
    state: input.state,
    createdAt: nowIso(),
    ...(input.state === "approved" ? { approvedAt: nowIso(), approvedBy: "auto" } : {}),
  };
  openGuestDb().prepare(
    `INSERT INTO guest_replies(id, session_id, entry_id, text, state, created_at, approved_at, approved_by)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    reply.id, reply.sessionId, reply.entryId, reply.text, reply.state, reply.createdAt,
    reply.approvedAt ?? null, reply.approvedBy ?? null,
  );
  return reply;
}

/**
 * 主人待办/历史列表（M3）：按状态查投影，可按 session / user / invite 收窄。
 *
 * `user` / `invite` 不是投影上的列 —— 它们从 `guest_sessions` 索引 join 出来（投影只记 sessionId）。
 * 这一层 join 放在这里而不是路由里：同一个"投影 + 归属"的组装只该有一处（api 2.7）。
 */
export function listRepliesForOwner(
  filter: { state?: GuestReplyState; sessionId?: string; userId?: string; inviteId?: string; limit?: number } = {},
): GuestReply[] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.state !== undefined) { where.push("r.state = ?"); args.push(filter.state); }
  if (filter.sessionId !== undefined) { where.push("r.session_id = ?"); args.push(filter.sessionId); }
  if (filter.userId !== undefined) { where.push("s.user_id = ?"); args.push(filter.userId); }
  if (filter.inviteId !== undefined) { where.push("s.invite_id = ?"); args.push(filter.inviteId); }
  const limit = Math.min(Math.max(1, filter.limit ?? 200), 1000);
  const sql = `SELECT r.* FROM guest_replies r LEFT JOIN guest_sessions s ON s.session_id = r.session_id`
    + `${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY r.created_at DESC LIMIT ?`;
  return openGuestDb().prepare(sql).all(...args, limit).flatMap((row) => {
    const reply = toReply(row);
    return reply === undefined ? [] : [reply];
  });
}

/**
 * 审批：把一条 pending 投影转成终态（owner 段唯一写入口）。
 *
 * 三条纪律：
 * - 只有 `pending` 能转（重复批准/批准已拒绝的 → `reply_not_pending`，让界面能说清"已经处理过了"）；
 * - `text` 只改**投影**（契约 §4：改稿不回写 session 文件，会话文件仍是唯一事实源）；
 * - 状态与 `approved_at/approved_by` 同一条 UPDATE，不留"半批准"的中间态。
 */
export function decideReply(
  id: string,
  decision: "approved" | "rejected",
  options: { text?: string; by?: string } = {},
): GuestReply | GuestError {
  const row = openGuestDb().prepare("SELECT * FROM guest_replies WHERE id = ?").get(id);
  if (row === undefined) return guestError("reply_not_found", "找不到这条回复", 404);
  const current = toReply(row);
  if (current === undefined) return guestError("reply_not_found", "找不到这条回复", 404);
  if (current.state !== "pending") {
    return guestError("reply_not_pending", `这条回复已经处理过（当前 ${current.state}），不能重复处理`, 409);
  }
  const text = options.text === undefined ? current.text : options.text.trim();
  if (text === "") return guestError("invalid_request", "改稿后的正文不能为空", 400);
  const at = nowIso();
  openGuestDb().prepare(
    "UPDATE guest_replies SET text = ?, state = ?, approved_at = ?, approved_by = ? WHERE id = ? AND state = 'pending'",
  ).run(text, decision, at, options.by ?? "owner", id);
  return { ...current, text, state: decision, approvedAt: at, approvedBy: options.by ?? "owner" };
}

/** 处理失败时给访客看的通用文案（**不**透出模型/工具的原始错误）。 */
export const GUEST_FAILURE_TEXT = "处理失败，请稍后再试";

/**
 * 读侧投影（**唯一一处**）：访客自己的 user 消息 + 已批准的回复 + **失败的通用提示**。
 *
 * pending / rejected 不出现（契约 §4：未审批的内容对访客不存在）。
 * `failed` **要出现**：它是"消息可见性"而不是"审批态"——否则访客会一直停在"等待主人处理"，
 * 而主人根本没收到可批准的东西。
 */
export function visibleMessagesOf(state: Awaited<ReturnType<typeof getSession>>, userId: string): GuestMessage[] {
  if (state === undefined) return [];
  const sessionId = state.session.sessionManager.getSessionId();
  const approved = new Map(
    listReplies(sessionId, ["approved"]).map((reply) => [reply.entryId, reply] as const),
  );
  const out: GuestMessage[] = [];
  for (const message of displayMessagesOf(state)) {
    if (message.role === "user") {
      // 只放**这个访客**发的：主人自己在这条会话里说的话不该出现在访客的窗口里。
      const speaker = message.speaker;
      if (speaker === undefined || speaker.kind !== "guest" || speaker.userId !== userId) continue;
      out.push({
        id: speaker.turnId ?? message.id,
        role: "user",
        text: message.text,
        at: new Date(message.at ?? Date.now()).toISOString(),
      });
      continue;
    }
    if (message.role !== "assistant") continue;
    const reply = approved.get(message.id);
    if (reply === undefined) continue;   // 未批准的回复对访客不存在（不是"空"，是不出现）
    out.push({
      id: message.id,
      role: "assistant",
      // 文本取投影（M3 改稿后以投影为准），不是原 assistant 文本 —— 一份事实源，两个视图。
      text: reply.text,
      at: reply.approvedAt ?? reply.createdAt,
    });
  }
  // 失败的那几轮没有 assistant 条目可配对（entry_id 为空），按投影自己的时间插进去。
  for (const reply of listReplies(sessionId, ["failed"])) {
    out.push({
      id: reply.id,
      role: "assistant",
      text: GUEST_FAILURE_TEXT,
      at: reply.createdAt,
      state: "failed",
    });
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

export type GuestSendResult = { messageId: string; state: GuestReplyState };

/**
 * 发一条访客消息：占位 → 后台跑一轮（origin=guest）→ 结束后把最后一段 assistant 文本写进投影。
 *
 * 202 立刻返回：`messageId` = 这一轮的 turnId（读侧 user 消息的 id 就是它），
 * `state` = 这条回复**将要**处于的可见性（`autoReply` ? approved : pending）。
 * 回合失败 → 落一条 `failed` 投影（访客看不到；M3 的错误展示与主人排障读它）。
 */
export async function sendGuestMessage(
  session: TokenSession,
  link: GuestSessionLink,
  body: string,
): Promise<GuestSendResult | GuestError> {
  const state = await getSession(link.agentId, link.sessionId);
  if (state === undefined) return guestError("session_not_found", "找不到这个会话", 404);
  const slot = reserveTurn(link.agentId, link.sessionId);
  if (slot === undefined) {
    // 与普通会话同一条并发纪律（backend 2.18）：同一会话同时只跑一轮。
    return guestError("session_running", "这条会话正在回复，等它跑完再发", 409);
  }
  const intended: GuestReplyState = session.invite.autoReply ? "approved" : "pending";
  const turn = runTurn(link.agentId, link.sessionId, body, {
    reserved: slot,
    origin: {
      kind: "guest",
      userId: session.user.id,
      inviteId: session.invite.id,
      username: session.user.username,
      turnId: slot.turnId,
    },
  });
  void turn.then(async (result) => {
    try {
      if (!result.ok) {
        recordReply({ sessionId: link.sessionId, entryId: "", text: "", state: "failed" });
        void log.warn("guest", "sendGuestMessage", "访客这一轮没起来", {
          details: { sessionId: link.sessionId, reason: result.reason },
        });
        return;
      }
      const after = await getSession(link.agentId, link.sessionId);
      const messages = after === undefined ? [] : displayMessagesOf(after);
      const last = [...messages].reverse().find((message) => message.role === "assistant");
      recordReply({
        sessionId: link.sessionId,
        entryId: last?.id ?? "",
        text: last?.text ?? "",
        state: last === undefined || last.text.trim() === "" ? "failed" : intended,
      });
      touchGuestSession(link.sessionId);
    } catch (error) {
      // 投影写失败：会话文件里的事实仍然完整（主人侧照旧可看），但访客看不到这条回复。
      recordReply({ sessionId: link.sessionId, entryId: "", text: "", state: "failed" });
      void log.error("guest", "sendGuestMessage", "写访客回复投影失败", {
        details: { sessionId: link.sessionId, message: error instanceof Error ? error.message : String(error) },
      });
    }
  });
  return { messageId: slot.turnId, state: intended };
}
