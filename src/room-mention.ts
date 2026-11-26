// 房间里的 @ 路由：用户 @X → 消息落到 X 的某条会话（Task 0034 · P7-c）。
//
// ## 决策（用户 2026-11-26 拍板：按推荐走）
//
// - **Q-P7-c → C1**：自动选会话。取"该 Agent 在该 project 下最近活跃那条"，没有就新建。
//   依据是用户 2026-11-24 那句「无非就是 @ 一个 Agent，选一个 session，然后把用户的话发给那个 session」
//   —— 把"选"与"发"说成一个动作；而 R4「再 @ A 复用同一条」只在自动选时才是天然的。
// - **Q-P7-c-2 → D1**：不 @ 的消息落 `messages.jsonl`（见 `room-messages.ts` 头注）。
//
// ## 这个模块只做"选哪条会话"与"解析 @ 谁"，不做投递
//
// 投递复用 `src/server.ts` 里那条既有路径的同一段语义（`reserveTurn` + `runTurn`），
// 由 `room-routes.ts` 调用（backend 2.6：业务动作只在共享模块，不各写一份）。
import { sessionRowsOf } from "./session-rows.ts";
import { readRoom, type Room } from "./room.ts";
import { sessionExists } from "./agent-host.ts";

/** 选中的落点。 */
export type MentionTarget = {
  agentId: string;
  sessionId: string;
  via: "reuse" | "new";
};

export type MentionError = { ok: false; code: "room_not_found" | "invalid_request"; message: string };

/**
 * 给定房间 + 要 @ 的 Agent，决定这条消息落到哪条会话（**C1：自动选**）。
 *
 * ## 选择规则（只有一条，明确写出来）
 *
 * 1. 取该 Agent 在该 project 下**最近活跃**的一条会话（`sessionRowsOf` 已按 `lastActivityAt` 降序，
 *    就是会话列表用的那个函数 —— `specs/code/api/api.md` 2.7：同一个对象只有一个形状、一处实现）；
 * 2. 一条都没有 → `sessionId: ""` + `via: "new"`，由路由层建会话。
 *    **给空串而不是 undefined**：调用方必须显式处理"要建"这条分支，
 *    不能被 `undefined` 静默当成"没找到就跳过"。
 *
 * ## 为什么复用判据是"最近活跃"，而不是"只挑没有 peer 标记的会话"
 *
 * 目录结构里，用户↔X 与 A↔X 用的是**同一类会话文件**（只有 `peerMarkerOf` 能区分）。
 * 只挑"没有 peer 标记的"会漏掉一类：用户在 1:1 里接过 Agent 发起的对话继续聊。
 * 所以判据取"最近活跃"这一条物理事实，不做语义推断 —— 选错时用户在房间消息上能看见落点
 * （`mention.sessionId`），这是**可恢复**的。
 *
 * ## 不 @ 时**不调用**本函数
 *
 * 不 @ 的语义是"没有 Agent 被唤醒"（T-M2）。本函数一旦被调用就说明有人在 @ 人。
 */
export async function resolveMentionTarget(input: {
  room: Room;
  agentId: string;
}): Promise<{ ok: true; target: MentionTarget } | MentionError> {
  const agentId = input.agentId.trim();
  if (agentId === "") return { ok: false, code: "invalid_request", message: "agentId 不能为空" };

  const rows = await sessionRowsOf(agentId, input.room.projectId);
  // `sessionRowsOf` 已按 `lastActivityAt` 降序（`session-rows.ts` 末尾的 sort）
  const newest = rows[0];
  if (newest === undefined) return { ok: true, target: { agentId, sessionId: "", via: "new" } };
  return { ok: true, target: { agentId, sessionId: newest.sessionId, via: "reuse" } };
}

/**
 * 解析正文里的 `@<agentId>`。
 *
 * ## 只做一层最朴素的解析，这是刻意的
 *
 * - 只认 **agentId**，不认显示名：显示名可以改、可以重名，agentId 稳定
 *   （与 `testing.md` 2.15「认错标识符会让断言恒绿」同一族）；
 * - **必须是房间成员**：`@` 了非成员 → 返回 undefined（当普通文本，**不报错、不唤醒任何人**）。
 *   理由：用户可能就是想写一个 `@` 字符；把"写错名字"升级成发送失败是**错误的失败归因**（api 2.3）；
 * - 从**后往前**找第一个能命中的：用户写「@a 你说的 @b 那条」时，
 *   语义上更靠近他刚写完的那个名字；而且这一层不做多 @ 解析（P7-f 的多路同屏才需要）。
 */
export function parseMention(body: string, memberIds: readonly string[]): string | undefined {
  const hits = [...body.matchAll(/@([A-Za-z0-9][A-Za-z0-9._-]*)/g)];
  for (let i = hits.length - 1; i >= 0; i -= 1) {
    const candidate = hits[i]?.[1];
    if (candidate !== undefined && memberIds.includes(candidate)) return candidate;
  }
  return undefined;
}

/**
 * 房间存在（可选：目标 Agent 是成员）→ 返回房间；否则报错。
 *
 * 抽出来是因为两条入口（不 @ / @）都要过这一步，而"怎么判成员"不该各写一遍
 * （`api.md` 2.7：同一个判定只有一处）。
 */
export async function roomForMention(input: {
  projectId: string;
  roomId: string;
  agentId?: string;
}): Promise<{ ok: true; room: Room } | MentionError> {
  const room = await readRoom(input.projectId, input.roomId);
  if (room === undefined) {
    return { ok: false, code: "room_not_found", message: `找不到房间 "${input.roomId}"（project "${input.projectId}"）` };
  }
  if (input.agentId !== undefined && !room.members.some((member) => member.agentId === input.agentId)) {
    return {
      ok: false,
      code: "invalid_request",
      // 这条在 `parseMention` 里已经先筛过一遍（非成员不认），走到这里说明是**显式传参**的场景
      // （例如前端点了成员头像但那个成员刚被移除）—— 报错要说清是哪个、房间里有谁。
      message: `Agent "${input.agentId}" 不是房间 "${room.id}" 的成员（成员：${room.members.map((m) => m.agentId).join(" / ")}）`,
    };
  }
  return { ok: true, room };
}

/** 会话是否存在（给"显式指定 sessionId"的路径用，P7-e 会用到）。 */
export async function mentionSessionExists(agentId: string, sessionId: string): Promise<boolean> {
  return await sessionExists(agentId, sessionId).catch(() => false);
}
