// 访客消息与可见性（契约 §4，M2b）。
//
// 事实与纪律：
// - **会话文件是唯一事实源**；`guest_replies` 只是**可见性闸门/投影**（state=pending 的回复对访客不可见）。
// - 访客的 user 消息是**普通 user 消息**，身份靠 `lifeos_turn_origin = {kind:"guest",…}` 表达
//   （不另造消息类型，也不改写正文）。
// - 读侧只有一处投影 `visibleMessagesOf()`：自己的 user 消息 + **approved** 的 assistant 投影。
// - 202 的 `messageId` 用这一轮的 `turnId`：它与读侧 user 消息的 id 是同一个值（origin 里带着），
//   前端不必自己配对"我刚发的是哪条"。
import { displayMessagesOf, getSession, recordDeliveryUnread, reserveTurn, runTurn } from "../agent-host.ts";
import { agentKindOf } from "../agents.ts";
import { readAgent } from "../agents.ts";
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

/** 访客可见的一条**文本**消息（原 shape，字段与顺序不变）。 */
export type GuestTextMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: string;
  /** 只在"这一轮处理失败"的助手段上出现：访客不能一直停在"等待"，要看到通用失败文案。 */
  state?: "failed";
};

/**
 * 访客可见的一条**工具**条目（B3b：过程可回看）。
 *
 * 只给"调了什么、成没成"，**不给完整输出**（避免把环境细节整段交给访客）：
 * - `argsSummary`：命令前 80 字符 / 路径 basename / 其余 JSON 前 80 字符；
 * - `status`：`ok` | `error`（来自 `toolResult.isError`）。
 *
 * 它**没有** `role` 字段：与文本条目靠 `kind` 区分，既有断言（`role`/`text`）因此完全不受影响。
 */
export type GuestToolMessage = {
  kind: "tool";
  id: string;
  name: string;
  status: "ok" | "error";
  argsSummary?: string;
  at: string;
};

export type GuestMessage = GuestTextMessage | GuestToolMessage;

/** 摘要上限：一条参数最多给这么长。 */
const ARGS_SUMMARY_MAX = 80;

/**
 * 工具参数 → 一行摘要。
 *
 * 三类常见形态分别处理：`command`（bash）取前 80 字符；`path`/`file_path`/`pattern` 取 basename 或原文前 80；
 * 其余 `JSON.stringify` 后截断。截断加省略号，让"还有更多"这件事可见。
 */
function summarizeArgs(args: unknown): string | undefined {
  const cut = (text: string): string => {
    const flat = text.replace(/\s+/g, " ").trim();
    if (flat === "") return "";
    return flat.length > ARGS_SUMMARY_MAX ? `${flat.slice(0, ARGS_SUMMARY_MAX)}…` : flat;
  };
  if (typeof args === "string") {
    const text = cut(args);
    return text === "" ? undefined : text;
  }
  if (typeof args !== "object" || args === null) return undefined;
  const record = args as Record<string, unknown>;
  const command = record.command ?? record.cmd;
  if (typeof command === "string" && command.trim() !== "") return cut(command) || undefined;
  for (const key of ["path", "file_path", "filePath", "pattern"]) {
    const value = record[key];
    if (typeof value !== "string" || value.trim() === "") continue;
    const base = value.split("/").filter(Boolean).at(-1) ?? value;
    return cut(base) || undefined;
  }
  if (Object.keys(record).length === 0) return undefined;
  try {
    const text = cut(JSON.stringify(record));
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
}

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
 * 会话当前是否有"Agent 已回、待主人批准"的回复（0058 · G3 三态之一的唯一判据）。
 *
 * `GET /api/guest/sessions/:id` 的三态：`activity.state === "running"` = Agent 还在跑；
 * 本函数 true = 回复已生成、在 `guest_replies` 里等审批；两者都不 = 已回可读（或还没问过）。
 * 判据复用读侧同一个投影（`listReplies`），不新增第二处状态判定。
 */
export function hasPendingReply(sessionId: string): boolean {
  return listReplies(sessionId, ["pending"]).length > 0;
}

/**
 * 读侧投影（**唯一一处**）：访客自己的 user 消息 + 已批准的回复 + **失败的通用提示**。
 *
 * pending / rejected 不出现（契约 §4：未审批的内容对访客不存在）。
 * `failed` **要出现**：它是"消息可见性"而不是"审批态"——否则访客会一直停在"等待主人处理"，
 * 而主人根本没收到可批准的东西。
 */
export async function visibleMessagesOf(state: Awaited<ReturnType<typeof getSession>>, userId: string, ownerAgentId: string): Promise<GuestMessage[]> {
  if (state === undefined) return [];
  const sessionId = state.session.sessionManager.getSessionId();
  const approved = new Map(
    listReplies(sessionId, ["approved"]).map((reply) => [reply.entryId, reply] as const),
  );
  const out: GuestMessage[] = [];
  /*
   * 当前这一轮累积的**工具条目**（B3b）。
   *
   * 为什么要缓冲：工具条目属于“回合”，而回合是否可见只有走到它的**最后一条 assistant** 才知道
   * （那一条才对应 `guest_replies.entry_id`）。先收集、遇到已批准的回复才 flush，
   * pending / rejected / failed 的那一轮工具就自然丢弃 —— 与文本用**同一个闸门**，不另立规则。
   */
  let buffered: GuestToolMessage[] = [];
  /*
   * T5a · 0074：属主是 **human** 的会话里，"其余 speaker"（user / agent / owner 投影）= 人的回复
   * 或 AI 的送达，**无条件可见**（人没有"待批准"，不进 guest_replies 闸门）——投影成 role:"assistant"。
   * ai 会话行为不变（见下方原判据）。
   */
  const ownerEntity = await readAgent(ownerAgentId).catch(() => undefined);
  const isHumanSession = ownerEntity !== undefined && agentKindOf(ownerEntity) === "human";
  for (const message of displayMessagesOf(state)) {
    if (message.role === "user") {
      const speaker = message.speaker;
      // 访客自己说的 → role:"user"（与 ai 会话同一判据）
      const guestSpeaker = speaker !== undefined && speaker.kind === "guest"
      ? speaker as typeof speaker & { turnId?: string }
      : undefined;
      if (guestSpeaker !== undefined && guestSpeaker.userId === userId) {
        buffered = [];
        out.push({
          id: guestSpeaker.turnId ?? message.id,
          role: "user",
          text: message.text,
          at: new Date(message.at ?? Date.now()).toISOString(),
        });
        continue;
      }
      // human 会话：其余 speaker = 人的回复 / AI 送达 → assistant 投影（无条件可见）
      if (isHumanSession) {
        buffered = [];
        out.push({
          id: message.id,
          role: "assistant",
          text: message.text,
          at: new Date(message.at ?? Date.now()).toISOString(),
        });
        continue;
      }
      // ai 会话：非本访客的 user 消息不出现（现状不变）
      continue;
    }
    if (message.role !== "assistant") continue;
    // 这一条 assistant 里带的工具调用：名字 + 摘要 + 成败（**不带** result 全文）。
    for (const block of message.blocks) {
      if (block.type !== "toolCall") continue;
      const argsSummary = summarizeArgs(block.arguments);
      buffered.push({
        kind: "tool",
        // toolCall id 缺失时用「条目 id + 序号」作稳定键（不编成随机值，刷新后仍是同一个）。
        id: block.id ?? `${message.id}:${buffered.length}`,
        name: block.name,
        status: block.isError === true ? "error" : "ok",
        ...(argsSummary !== undefined ? { argsSummary } : {}),
        at: new Date(block.resultAt ?? message.at ?? Date.now()).toISOString(),
      });
    }
    const reply = approved.get(message.id);
    if (reply === undefined) continue;   // 未批准的回复对访客不存在（不是"空"，是不出现）
    out.push(...buffered);               // 这一轮可见了：先放过程（按会话时间序），再放文本
    buffered = [];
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
  /*
   * T5a · 0074：会话属主是 **human** 时不跑模型——落 guest 消息（带 guest origin，否则 speaker
   * 投影成 user、自己的消息反而消失）+ 人侧未读（复用 T3 的 recordDeliveryUnread）+ touchGuestSession；
   * 不 reserveTurn / 不 runTurn / 不写 guest_replies 投影。响应与 ai 逐字段一致
   * （messageId = appendHumanMessage 的会话条目 id；human 无"待批准"，state 恒 approved）。
   */
  const ownerEntity = await readAgent(link.agentId).catch(() => undefined);
  if (ownerEntity !== undefined && agentKindOf(ownerEntity) === "human") {
    const { appendHumanMessage } = await import("../human-session.ts");
    const written = appendHumanMessage({
      agentId: link.agentId, sessionId: link.sessionId, text: body, session: state,
      origin: {
        kind: "guest", userId: session.user.id, inviteId: session.invite.id, username: session.user.username,
      },
    });
    recordDeliveryUnread(link.agentId, link.sessionId, link.projectId);
    touchGuestSession(link.sessionId);
    return { messageId: written.messageId, state: "approved" };
  }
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
