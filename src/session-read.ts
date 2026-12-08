// `lifeos_session_read`（协议 §3.7 场景一第 6 步 / 04 §2.6）：
// 读另一条会话的最后 N 条消息，**只读**、不往里发消息。
//
// ## 为什么必须存在
//
// 阶段 C 的唤醒通知**故意不带回复正文**（用户 2026-11-29：「如果整体回复拿到 session 里面来，
// 我感觉观感不好，还是得让 agent 自己去读取下」）。所以发起方被叫醒后，必须有手段把答复读回来。
//
// ## 三个设计决定（都有实测依据）
//
// 1. **`tail` 默认 1，不设上限。**
//    默认 1：实测 95 条 peer 会话的最后一条消息**全是 assistant**，所以"读最后一条"就是"读它的答复"。
//    不设上限：会话 jsonl 一块 entry 一行、正文全在那行（**单行最长 558,247 字符**）；设上限属于
//    "自创限制"（协议 §3.13），而静默夹取会让调用方以为拿全了（C020 同族）。
// 2. **不做 `before` 游标。**
//    它是给**前端滚动**设计的（`server.ts:591` 注释："用户往上滚到 200 条就撞墙"）；
//    Agent 不滚屏、不该维护游标（C024）。要更多历史就用更大的 `tail`。
// 3. **做 `query`。**
//    会话搜索走不了通用 `grep`：Pi 的 grep 把长行截到**行首 500 字符**（`truncate.js:209`），
//    实测 6 条 assistant 消息搜同一个词 **5/6 看不到匹配点**。所以这里自己做过滤。
//
// ## 与 HTTP 详情接口的关系
//
// **同源**：都走 `messagesOf()`（唯一投影），分页语义与 `GET …/sessions/:sid?tail=` 一致
// （`server.ts:609-621`）。差别只在这里多一个 `query` 与 `chars`。
// 不新写读盘逻辑 —— 一旦有两套读法，两边迟早给出不同结果（`api.md` 2.7）。
import { findSessionFile, getSession, displayMessagesOf, sessionExists } from "./agent-host.ts";
import { stat } from "node:fs/promises";
import { isSafeSegment } from "./safe-segment.ts";
import { log } from "./logging.ts";

export type SessionReadMessage = { id: string; role: string; at?: string; text: string; chars: number };

export type SessionReadResult =
  | {
    ok: true;
    messages: SessionReadMessage[];
    total: number;
    range: { from: number; to: number };
    file: string;
    bytes: number;
    /** `query` 既没命中任何东西时的说明（避免调用方把"零命中"读成"读失败"）。 */
    note?: string;
  }
  | { ok: false; code: string; message: string };

/** 读一条会话（只读）。`tail` 是"最后几条"，`query` 是"整条会话里搜关键词"。 */
export async function readPeerSession(input: {
  agentId: string;
  sessionId: string;
  tail?: number;
  query?: string;
}): Promise<SessionReadResult> {
  const { agentId, sessionId } = input;
  // 路径边界：两个 id 都会进文件系统路径，必须先过白名单（P7-a 的 P0 就是 ../ 穿越）。
  if (!isSafeSegment(agentId) || !isSafeSegment(sessionId)) {
    return { ok: false, code: "invalid_request", message: `agentId/sessionId 不是合法的 id` };
  }
  const exists = await sessionExists(agentId, sessionId).catch(() => false);
  if (!exists) {
    return { ok: false, code: "session_not_found", message: `没有这条会话：${agentId}/${sessionId}` };
  }
  const state = await getSession(agentId, sessionId).catch(() => undefined);
  if (state === undefined) {
    return { ok: false, code: "session_not_found", message: `会话文件读不到：${agentId}/${sessionId}` };
  }

  const all = displayMessagesOf(state);
  const query = input.query?.trim() ?? "";
  if (query !== "") {
    // 整条会话里搜（不只看最后 N 条）：找词的人要的是"哪一条提到了它"。
    const hits: Array<{ index: number; message: (typeof all)[number] }> = [];
    all.forEach((message, index) => { if (message.text.includes(query)) hits.push({ index, message }); });
    if (hits.length === 0) {
      return {
        ok: true, messages: [], total: all.length, range: { from: 0, to: 0 },
        file: (await findSessionFile(agentId, sessionId))?.path ?? "", bytes: 0,
        note: `整条会话（${all.length} 条）里没有出现「${query}」。换个词试试，或去掉 query 直接看最后几条。`,
      };
    }
    const file = await findSessionFile(agentId, sessionId);
    const bytesP = file === undefined ? Promise.resolve(0) : stat(file.path).then((s) => s.size, () => 0);
    return {
      ok: true,
      messages: hits.map((hit) => toReadMessage(hit.message)),
      total: all.length,
      range: { from: hits[0]?.index ?? 0, to: hits[hits.length - 1]?.index ?? 0 },
      file: file?.path ?? "",
      bytes: await bytesP,
    };
  }

  // 默认 tail=1（最后一条）；调用方给多少就用多少，**不夹**。
  const tail = input.tail !== undefined && input.tail > 0 ? Math.floor(input.tail) : 1;
  const from = Math.max(0, all.length - tail);
  const slice = all.slice(from);
  const file = await findSessionFile(agentId, sessionId);
  const bytes = file === undefined ? 0 : await stat(file.path).then((s) => s.size, () => 0);
  void log.info("session-read", "readPeerSession", "读取对端会话", {
    agentId, sessionId, details: { tail, total: all.length, returned: slice.length },
  });
  return {
    ok: true,
    messages: slice.map((message) => toReadMessage(message)),
    total: all.length,
    // `range` 是 1-based 的"第 N 条到第 M 条"，与人类数数一致（含两端）。
    range: { from: all.length === 0 ? 0 : from + 1, to: all.length },
    file: file?.path ?? "",
    bytes,
  };
}

function toReadMessage(message: { id?: string; role: string; text: string; at?: number }): SessionReadMessage {
  return {
    id: message.id ?? "",
    role: message.role,
    ...(message.at !== undefined ? { at: new Date(message.at).toISOString() } : {}),
    text: message.text,
    chars: message.text.length,
  };
}
