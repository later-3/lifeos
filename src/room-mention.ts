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
 * ## 选择规则（两条，按优先级）
 *
 * 1. **优先 `peer === null` 的会话**（用户↔X 那条），其中取最近活跃的；
 * 2. 没有用户↔X 的会话时，**退而取任意最近活跃的一条**（可能是 A↔X 的 peer 会话）；
 * 3. 一条都没有 → `sessionId: ""` + `via: "new"`，由路由层建会话。
 *    **给空串而不是 undefined**：调用方必须显式处理"要建"这条分支，
 *    不能被 `undefined` 静默当成"没找到就跳过"。
 *
 * `sessionRowsOf` 已按 `lastActivityAt` 降序，就是会话列表用的那个函数
 * （`specs/code/api/api.md` 2.7：同一个对象只有一个形状、一处实现）。
 *
 * ## 为什么第 1 条要优先"没有 peer 标记的"（reviewer 0005 · P7-c 的 P2-2）
 *
 * 上一版只取"最近活跃"，于是实测出现过：code 名下最近活跃的是 **arch↔code 的 peer 会话** →
 * 用户 @code 的话**落进了 arch↔code 的对话**，而不是用户↔code 那条。
 *
 * 上一版注释的论据是「只有 `peerMarkerOf` 能区分」——**前半句对，后半句不准确**：
 * `sessionRowsOf` 返回的 row 里**已经有 `peer: RowPeer | null`**（`session-rows.ts:53`），
 * 不用去扫会话文件。
 *
 * ## 为什么会保留第 2 条（退化分支）
 *
 * 与 Agent 的会话可能**只有 peer 会话**（例如它从没被用户单独 @ 过，只在 A↔X 里出现过）。
 * 那时"没有候选"比"复用一条可能不完全对口的会话"更糟 —— 后者至少能送达，且用户在房间消息上
 * 能看见 `mention.sessionId` 这个落点。**这条退化是有意的，代价是"落错上下文"**；
 * 判据是"用户发起的动作要送达"，不是"必须挑到语义最对口的那条"。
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

  /*
   * **自己判成员，不靠调用方先判**（reviewer 0005 · P7-c 的 P2-3）。
   *
   * 现在唯一的调用方（`room-routes.ts`）确实在它之前就判过成员，于是这一道看起来是重复的。
   * 但那个判定的位置在**调用方**里，第二个调用方（P7-e 的"指定 session 发送"、
   * P7-f 的多路同屏）就会照抄"先判再调"而漏掉一次 —— 而漏掉的后果是**给非成员发消息**。
   * 判据放回函数内部，调用方就不可能绕过（`api.md` 2.7：同一个判定只有一处实现）。
   */
  if (!input.room.members.some((member) => member.agentId === agentId)) {
    return {
      ok: false,
      code: "invalid_request",
      message: `Agent "${agentId}" 不是房间 "${input.room.id}" 的成员（成员：${input.room.members.map((m) => m.agentId).join(" / ")}）`,
    };
  }

  const rows = await sessionRowsOf(agentId, input.room.projectId);
  // `sessionRowsOf` 已按 `lastActivityAt` 降序（`session-rows.ts` 末尾的 sort）
  if (rows.length === 0) return { ok: true, target: { agentId, sessionId: "", via: "new" } };
  /*
   * 优先用户↔X 的会话（`peer === null`），其次才退化到任意最近活跃的那条。
   * 两行都要能单独证伪：去掉前半句 → U-M3 红（落进 peer 会话）；
   * 去掉 `?? rows[0]` → 只有 peer 会话时变成"新建"（U-M4 红）。
   */
  const candidate = rows.find((row) => row.peer === null) ?? rows[0];
  if (candidate === undefined) return { ok: true, target: { agentId, sessionId: "", via: "new" } };
  return { ok: true, target: { agentId, sessionId: candidate.sessionId, via: "reuse" } };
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
  /*
   * token 里**不含点**（reviewer 0005 · P7-c 的 P2-1）：真实 agentId 的形态是
   * `^[a-z0-9][a-z0-9-]{0,63}$`（`segments.ts:31` 的 `URL_ID`），没有点。
   * 而上一版把 `.` 也算进 token，于是「@code. 你看一下」（句号收尾）**不唤醒** ——
   * 实测 `@code，` / `@code!` / `@code(` 都正常，只有 `.` 这一种被吃掉。
   * 那是**用户在正常打字**时的常见写法，不该因为标点丢掉一次 @。
   */
  const hits = [...body.matchAll(/@([A-Za-z0-9][A-Za-z0-9_-]*)/g)];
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
