// 房间调度器（R1 · B2，任务书 45 §1–§5 + architect D1–D4 追加决策）：
// 被 @ 才跑的唯一触发/执行入口 —— 排队（合并）、抢占（DB 事务）、增量注入、投影、完成通知。
//
// ## 触发唯一入口（backend 2.1：一处写入）
//
// B1 的 `setRoomMessageListener` 是**单槽**变更钩子；server.ts 启动时注入 `onRoomMessage`
// （先广播 room_message 事件，再 `scheduleRoomTurns`）。用户消息与 agent 投影都经
// `appendRoomMessage` → emit → 这一个入口 —— 没有第二条触发路径，也没有内存锁。
//
// ## 串行（任务书 §1 / 37 §3.2）
//
// 房间级：同一 room 同时最多 1 条 running。载体是 `room_turns` 的
// partial UNIQUE(room_id) WHERE state='running'（DB 层防御纵深）+ `tryClaimNextTurn`
// 的 BEGIN IMMEDIATE 事务；收尾 `finally` 里再 `runNext` 链式拉起下一条。
// Agent 全局不锁（37 §3.2 的"房间级"语义；会话级占位仍由 runTurn 自己的 reserveTurn 保证）。
//
// ## 完成通知（D1/D2，2026-12-12 拍板）
//
// 按**触发者**分流：agent 触发 → 跑完 `dispatchPeerTurn` 投回它的会话（字面复用 back 投递）；
// 用户触发 → 零通知（投影 + 事件已经够了）；用户答复"叫他人" → 唤醒最近 @ 他的那条消息的
// agent 作者。每次自动唤醒都写 info log（details: roomId/from/to/triggerSeq）——
// D1 的已知风险"Agent 来回客套"要用真实数据判断，反转条件是日志里同一对连续唤醒。
import { runTurn, createSession, getSession, displayMessagesOf, type RunTurnOptions } from "../agent-host.ts";
import { dispatchPeerTurn } from "../agent-tools.ts";
import { publish } from "../events.ts";
import { readAgent } from "../agents.ts";
import { readUser } from "../guest/users.ts";
import { log } from "../logging.ts";
import { resolveHome } from "../home.ts";
import { cwdOfProject } from "../projects.ts";
import {
  appendRoomMessage,
  finishRoomTurn,
  isMember,
  latestUnansweredMentionOf,
  memberDisplayNames,
  readAgentCursor,
  readAgentRoomSession,
  readRoom,
  readRoomMessagesBetween,
  readRoomState,
  registerRoomSession,
  resetStaleRunningTurns,
  setAgentCursor,
  setRoomTurnSession,
  tryClaimNextTurn,
  upsertQueuedTurn,
  type RoomMessage,
  type RoomRecord,
  type RoomTurn,
} from "./store.ts";
import type { TurnOrigin } from "../turn-origin.ts";
import { ROOM_SESSION_ENTRY } from "./session-entry.ts";

/** 会话里标"这条 agent_session 属于哪个房间"的 custom entry 类型（常量在 `./session-entry.ts`；读侧 session-rows / agent-host 共用同一常量）。 */
export { ROOM_SESSION_ENTRY };

/** 房间 @ 注入这轮的 origin（42 §2-B2 / D1 授权本件先加的变体）。 */
export type RoomBatchOrigin = Extract<TurnOrigin, { kind: "batch" }>;

/** 执行面：跑一轮（返回 ok 即视为回合成功）。生产默认 `runTurn`；测试注入假执行器（不依赖真模型）。 */
export type RoomTurnExecutor = (input: {
  agentId: string;
  sessionId: string;
  text: string;
  origin: RoomBatchOrigin;
}) => Promise<{ ok: true } | { ok: false; reason: string }>;

/** 投影取文本：读该会话的回复文本；拿不到（只调工具没说话）返回 undefined → no_text（D4）。 */
export type RoomReplyReader = (agentId: string, sessionId: string) => Promise<string | undefined>;

/** 完成通知：投给触发者的会话（D1：dispatchPeerTurn 同一函数）。 */
export type RoomNotifier = (input: {
  agentId: string;
  sessionId: string;
  text: string;
  origin: TurnOrigin;
}) => Promise<{ ok: true } | { ok: false; reason: string }>;

/** 首跑建会话：返回该 Agent 在本房间的 session id（生产走 createSession；测试离线桩）。 */
export type RoomSessionCreator = (room: RoomRecord, turn: RoomTurn) => Promise<string>;

const defaultExecutor: RoomTurnExecutor = async ({ agentId, sessionId, text, origin }) => {
  // runTurn 的前置是「已装载进内存」（agent-host.ts：装载的责任在调用方）。重启后房间会话
  // 不在内存 → 必须先 getSession()（它负责从磁盘恢复）；undefined = 磁盘上也没有 → **不新建**：
  // 新建会话（身份/工程归属/lifeos_room 标记/room_turns 登记）是 defaultSessionCreator 首跑路径
  // 的职责，执行器静默新建会造出没有房间标记的孤儿会话（投影、隐藏、读侧全部失效）。
  // 交 executeTurn 的既有失败路径：turn 标 error + 事件 + finally 照常链式拉起（失败不卡房间）。
  const loaded = await getSession(agentId, sessionId).catch(() => undefined);
  if (loaded === undefined) {
    void log.warn("rooms", "execute", "房间会话未装载且磁盘不存在 → 不新建，回合记 session_unloaded", {
      sessionId,
      details: { roomId: origin.roomId, agentId, sessionId },
    });
    return { ok: false, reason: "session_unloaded" };
  }
  const options: RunTurnOptions = { origin };
  const result = await runTurn(agentId, sessionId, text, options);
  return result.ok ? { ok: true } : { ok: false, reason: result.reason };
};

const defaultReplyReader: RoomReplyReader = async (agentId, sessionId) => {
  const state = await getSession(agentId, sessionId).catch(() => undefined);
  if (state === undefined) return undefined;
  const messages = displayMessagesOf(state);
  // 从后往前找最后一条 assistant：工具回合的结尾可能是 toolResult，不能拿它冒充回复（D4）。
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message !== undefined && message.role === "assistant") return message.text;
  }
  return undefined;
};

const defaultNotifier: RoomNotifier = async ({ agentId, sessionId, text, origin }) => {
  const result = await dispatchPeerTurn(agentId, sessionId, text, origin, "room_notify");
  return "failed" in result ? { ok: false, reason: result.failed } : { ok: true };
};

const defaultSessionCreator: RoomSessionCreator = async (room, turn) => {
  /*
   * 房间公屏会话（R3-P2 · Task 0050，设计 §6.1）：
   * - cwd/project 取**房间绑定的项目**（无项目/解析失败 → 回落到 agent 默认项目，与 P2 之前行为一致）；
   * - 建完**必须登记** `room_sessions(kind=public)` —— 否则它落进「未登记 → 按 private」（§11 P1-2），
   *   房间公屏列表与未读全错。登记表是分类的**唯一判据**（不看 `room_turns.session_id`）。
   */
  const projectId = room.projectId !== "" ? room.projectId : "workspace";
  const cwd = await cwdOfProject(turn.agentId, projectId).catch(() => undefined);
  const sessionId = await createSession(
    turn.agentId,
    cwd !== undefined && cwd.ok ? cwd.cwd : resolveHome(),
    projectId,
  );
  const state = await getSession(turn.agentId, sessionId);
  if (state === undefined) throw new Error(`刚建的房间会话读不到：${turn.agentId}/${sessionId}`);
  state.session.sessionManager.appendCustomEntry(ROOM_SESSION_ENTRY, { roomId: room.id });
  setRoomTurnSession(turn.id, sessionId);
  registerRoomSession({ roomId: room.id, sessionId, kind: "public", createdBy: `user:${room.ownerUserId}` });
  void log.info("rooms", "roomSession", "首次被 @ → 建 agent_session（已登记 kind=public）", {
    sessionId,
    details: { roomId: room.id, agentId: turn.agentId, sessionId, projectId },
  });
  return sessionId;
};

let executor: RoomTurnExecutor = defaultExecutor;
let replyReader: RoomReplyReader = defaultReplyReader;
let notifier: RoomNotifier = defaultNotifier;
let sessionCreator: RoomSessionCreator = defaultSessionCreator;

/** 测试注入口（生产不调 —— server.ts 用默认实现）。四个依赖一起换，避免“半真半假”的组合。 */
export function setRoomTurnDependencies(dependencies: {
  executor?: RoomTurnExecutor;
  replyReader?: RoomReplyReader;
  notifier?: RoomNotifier;
  sessionCreator?: RoomSessionCreator;
}): void {
  executor = dependencies.executor ?? defaultExecutor;
  replyReader = dependencies.replyReader ?? defaultReplyReader;
  notifier = dependencies.notifier ?? defaultNotifier;
  sessionCreator = dependencies.sessionCreator ?? defaultSessionCreator;
}

// ---- 触发（schedule）----

/**
 * 消息入队：对每个被 @ 的 agent upsert 一条 queued turn（合并规则在 store 一处实现）。
 * D1 第三行：用户消息另查"最近 mention 该 user 的消息"，作者是 agent → 唤醒它（裁判闭环）。
 */
export function scheduleRoomTurns(message: RoomMessage): void {
  const room = readRoom(message.roomId);
  if (room === undefined) return;
  const triggers = new Map<string, string | undefined>();
  for (const agentId of message.mentions.agents) {
    // D1 第一/二行：触发者是 agent → 跑完通知它；触发者是用户 → 零通知（D2）。
    triggers.set(agentId, message.authorType === "agent" ? message.authorId : undefined);
  }
  if (message.authorType === "user" && message.mentions.all === false) {
    const last = latestUnansweredMentionOf(message.roomId, message.authorId, message.seq);
    if (last !== undefined && last.authorType === "agent" && !triggers.has(last.authorId)) {
      triggers.set(last.authorId, undefined); // 被唤醒者跑完不需要再通知谁（触发链是用户）
      void log.info("rooms", "schedule", "用户答复了 @ 他的人 → 唤醒该 agent", {
        details: { roomId: message.roomId, from: message.authorId, to: last.authorId, triggerSeq: message.seq },
      });
    }
  }
  if (triggers.size === 0) return;
  for (const [agentId, notifyAgentId] of triggers) {
    const turn = upsertQueuedTurn({
      roomId: message.roomId, agentId, triggerSeq: message.seq,
      ...(notifyAgentId !== undefined ? { notifyAgentId } : {}),
    });
    void log.info("rooms", "schedule", "回合入队", {
      details: { roomId: message.roomId, agentId, triggerSeq: turn.triggerSeq, state: turn.state },
    });
  }
  void runNext(message.roomId);
}

// ---- 抢占与执行 ----

/**
 * 启动复位 + 逐房拉起（B9 · #112）：残留 running 翻 error 之后，对受影响的每个房间
 * 各调一次 `runNext`。只复位不拉起的话，复位后房间仍要等下一条消息才动——
 * 排队中的 queued 明明有活却白等（重启场景：kill 前刚入队的那条）。
 * 调度本体零新写：拉起就是 runNext（tryClaimNextTurn 抢到 → executeTurn，收尾 finally 链式拉起）。
 * server 启动序列调用；executor 用默认真依赖，回合失败照常翻 error（不把房间挂死）。
 */
export function resumeStaleRoomTurns(): { changed: number; roomIds: string[] } {
  const stale = resetStaleRunningTurns();
  for (const roomId of stale.roomIds) runNext(roomId);
  return stale;
}

/** 取下一条：抢到就异步执行；没抢到且队列非空 → 记一次 debug（D1 追加项：“为什么没跑”可查）。
 *  B9（#112）：export —— 启动复位后的拉起复用这**一个**入口（resumeStaleRoomTurns），不新写调度。 */
export function runNext(roomId: string): void {
  const room = readRoom(roomId);
  if (room === undefined) return;
  const turn = tryClaimNextTurn(roomId);
  if (turn !== undefined) {
    void executeTurn(room, turn);
    return;
  }
  const state = readRoomState(roomId);
  if (state.pending.length > 0) {
    void log.debug("rooms", "runNext", "抢占未命中（已有 running，收尾会链式拉起）", {
      details: { roomId, pending: state.pending.length },
    });
  }
}

/** 单回合全链（任务书 §2–§4）：建会话 → 增量 → 注入 → 投影 → 游标 → 通知 → 收尾 → 链式拉起。 */
async function executeTurn(room: RoomRecord, turn: RoomTurn): Promise<void> {
  publishRoomTurn(room.id, turn.id, turn.agentId, turn.triggerSeq, "running");
  try {
    // 1. 会话：复用该 Agent 在本房间的 agent_session；首跑才建（验收 3：child 数不增长）。
    const sessionId = turn.sessionId ?? readAgentRoomSession(room.id, turn.agentId)
      ?? await sessionCreator(room, turn);

    // 2. 增量边界（任务书 §3）：seq > cursor.read_seq AND seq <= trigger_seq。
    //    B8：排除本 Agent 自己的投影——投影先写、游标后推（cursor=trigger_seq），而投影 seq=MAX+1 > cursor，
    //    不排则下轮增量必含自己上一轮的投影；别人的投影照读（排除在查询侧一处，origins/composeBatch 自动对）。
    const cursor = readAgentCursor(room.id, turn.agentId);
    const incremental = readRoomMessagesBetween(
      room.id, cursor, turn.triggerSeq,
      { authorType: "agent", authorId: turn.agentId },
    );
    const names = await memberDisplayNames(room.id);
    const text = composeBatch(room, incremental, cursor, names);

    // 3. 跑（origin kind:"batch"，D9 统一形状：origins 是基座 = 这批消息作者去重，
    // roomId/triggerSeq 只是房间增量的可选附加；HTTP 入参造不出它 —— 只能由调度器写）。
    // R3-P1（Task 0049）origin 修真：
    //   - 作者是访客 → `{kind:"guest", userId, inviteId}`（不再折叠成 user）——否则同一条公屏轮里
    //     成员发言会被当房主，工具守卫整道门失效；
    //   - 去重键 = `(kind, id)`（§12.1）：同一批里两个不同 guest 各自一条；
    //   - inviteId 来源 = `guest_users.invite_id`（§12.2）；查不到但仍在该房 user 成员里 →
    //     `inviteId:"unknown"` + batch 标 `hasUnresolvableGuest`（§13.3 两道保险）。
    const origins: TurnOrigin[] = [];
    const seen = new Set<string>();
    let hasUnresolvableGuest = false;
    for (const message of incremental) {
      const name = names.get(`${message.authorType}:${message.authorId}`);
      let candidate: TurnOrigin;
      if (message.authorType === "agent") {
        candidate = { kind: "agent", agentId: message.authorId, ...(name !== undefined && name !== "" ? { name } : {}) };
      } else if (message.authorId === room.ownerUserId) {
        candidate = { kind: "user" };
      } else {
        const guest = readUser(message.authorId);
        if (guest !== undefined) {
          candidate = {
            kind: "guest", userId: message.authorId, inviteId: guest.inviteId,
            ...(name !== undefined && name !== "" ? { username: name } : {}),
          };
        } else if (room.members.some((member) => member.principalType === "user" && member.principalId === message.authorId)) {
          // 是该房的 user 成员、但 guest_users 查不到邀请码 —— 仍写成 guest（不回落 user），
          // 用非空占位 `unknown` + batch 标记，归约遇标记直接取最严（§13.3）。
          candidate = {
            kind: "guest", userId: message.authorId, inviteId: "unknown",
            ...(name !== undefined && name !== "" ? { username: name } : {}),
          };
          hasUnresolvableGuest = true;
        } else {
          candidate = { kind: "user" };   // 老数据/非成员：维持现状（不猜）
        }
      }
      const key = candidate.kind === "agent"
        ? `agent:${candidate.agentId}`
        : candidate.kind === "guest"
          ? `guest:${candidate.userId}`
          : "user";
      if (seen.has(key)) continue;
      seen.add(key);
      origins.push(candidate);
    }
    const result = await executor({
      agentId: turn.agentId, sessionId, text,
      origin: {
        kind: "batch", origins, roomId: room.id, triggerSeq: turn.triggerSeq,
        ...(hasUnresolvableGuest ? { hasUnresolvableGuest: true as const } : {}),
      },
    });

    // 4. 投影 + 游标（成功路径）。失败路径 turn 标 error，队列由 finally 拉起（单条失败不卡房间）。
    //    R2-3（0034）：投影前判成员资格（isMember，与 canSeeRoom 同一判据源 room_members）——
    //    被移出的 Agent 不留话（R2-16）：run 返回后若成员已被移出，投影与游标一并丢弃，
    //    turn 已被 removeMember 结算为 skipped（下面的收尾守卫会闸住广播）。
    if (result.ok && !isMember(room.id, "agent", turn.agentId)) {
      void log.info("rooms", "project", "成员已被移出，丢弃投影与游标", {
        details: { roomId: room.id, agentId: turn.agentId, turnId: turn.id, reason: "member_removed" },
      });
    } else if (result.ok) {
      const reply = (await replyReader(turn.agentId, sessionId))?.trim() ?? "";
      if (reply !== "") {
        const projected = await appendRoomMessage({
          roomId: room.id, authorType: "agent", authorId: turn.agentId, text: reply,
        });
        if (!projected.ok) {
          void log.warn("rooms", "project", "投影被拒", {
            details: { roomId: room.id, agentId: turn.agentId, message: projected.message },
          });
        }
      } else {
        // D4：取不到文本（只调工具没说话）→ 落一条 state="no_text" 的空行，**不把工具输出当回复**。
        await appendRoomMessage({ roomId: room.id, authorType: "agent", authorId: turn.agentId, text: "", state: "no_text" });
        void log.warn("rooms", "project", "回合无文本回复 → 投影 no_text", {
          details: { roomId: room.id, agentId: turn.agentId, triggerSeq: turn.triggerSeq },
        });
      }
      setAgentCursor(room.id, turn.agentId, turn.triggerSeq);
    } else {
      void log.warn("rooms", "execute", "回合未受理", {
        details: { roomId: room.id, agentId: turn.agentId, reason: result.reason },
      });
    }
    // 5. 收尾（守卫版，0034 architect 拍板）：finishRoomTurn 只翻 running；false = 该回合已被外部
    //    结算（removeMember 翻 skipped / 启动复位翻 error）→ 不广播、不通知，防止把 skipped
    //    覆盖回 done。finally 仍链式拉起 —— 房间队列不因跳过收尾而卡死。
    const finalized = finishRoomTurn(turn.id, result.ok ? "done" : "error");
    if (!finalized) {
      void log.info("rooms", "execute", "回合已被外部结算（移出/复位），跳过收尾广播与通知", {
        details: { roomId: room.id, agentId: turn.agentId, turnId: turn.id },
      });
      return;
    }
    publishRoomTurn(room.id, turn.id, turn.agentId, turn.triggerSeq, result.ok ? "done" : "error");

    // 5. 完成通知（D1/D2）：agent 触发者 → 投回它的会话；用户触发/无触发者 → 零通知。
    if (result.ok && turn.notifyAgentId !== undefined) {
      await notifyTrigger(room, turn);
    }
  } catch (error) {
    // 守卫版收尾（0034）：已被外部结算（skipped）时不广播 error —— 否则会把前端已收到的
    // room_turn skipped 再翻成 error（同款覆盖问题）。
    const finalized = finishRoomTurn(turn.id, "error");
    if (finalized) publishRoomTurn(room.id, turn.id, turn.agentId, turn.triggerSeq, "error");
    void log.error("rooms", "execute", "回合异常", {
      ...(turn.sessionId !== undefined ? { sessionId: turn.sessionId } : {}),
      details: {
        roomId: room.id, agentId: turn.agentId,
        message: error instanceof Error ? error.message : String(error),
      },
    });
  } finally {
    void runNext(room.id);
  }
}

/** 首跑建会话的默认实现见 `defaultSessionCreator`（37 §2 ③：真 Pi 会话 + lifeos_room 标记，登记在 room_turns）。 */

/** 注入文本（37 §3.3）：一条合成 user 消息，编号 + 作者 + 时间 + 正文，**作者必写**。 */
function composeBatch(
  room: RoomRecord,
  messages: RoomMessage[],
  cursor: number,
  names: Map<string, string>,
): string {
  const nameOf = (message: RoomMessage): string =>
    names.get(`${message.authorType}:${message.authorId}`) ?? message.authorId;
  const lines = messages.map((message) => {
    const who = message.authorType === "agent" ? `Agent ${nameOf(message)}` : `用户 ${nameOf(message)}`;
    const when = message.createdAt.slice(5, 16).replace("T", " ");
    const body = message.state === "no_text" ? "（这轮没有文本回复，只调了工具）" : message.text;
    return `#${message.seq} [${who}] ${when} — ${body}`;
  });
  const to = messages.length > 0 ? messages[messages.length - 1]?.seq ?? cursor : cursor;
  return messages.length === 0
    ? `（房间「${room.title}」在 seq=${cursor} 之后没有新消息，但仍 @ 到了你）`
    : `以下是房间「${room.title}」自你上次阅读（seq=${cursor}）后的 ${messages.length} 条新消息（最新 #${to}）：\n${lines.join("\n")}`;
}

/** 完成通知（D2）：投回触发 agent 自己的房间会话；找不到会话就跳过（不硬造落点）。 */
async function notifyTrigger(room: RoomRecord, turn: RoomTurn): Promise<void> {
  const notifyAgentId = turn.notifyAgentId;
  if (notifyAgentId === undefined) return;
  try {
    const sessionId = readAgentRoomSession(room.id, notifyAgentId);
    if (sessionId === undefined) {
      void log.warn("rooms", "notify", "触发者在本房间没有会话，跳过完成通知", {
        details: { roomId: room.id, from: turn.agentId, to: notifyAgentId, triggerSeq: turn.triggerSeq },
      });
      return;
    }
    const answerer = await readAgent(turn.agentId);
    const answererName = answerer?.name ?? turn.agentId;
    const text = `${answererName} 已在房间「${room.title}」回答（seq=${turn.triggerSeq}）`;
    // D1：每次自动唤醒都写 log —— 将来用真实数据判断"来回客套"要不要加载止。
    void log.info("rooms", "notify", "自动唤醒触发者", {
      sessionId,
      details: { roomId: room.id, from: turn.agentId, to: notifyAgentId, triggerSeq: turn.triggerSeq },
    });
    const result = await notifier({
      agentId: notifyAgentId, sessionId, text,
      origin: {
        kind: "agent", agentId: turn.agentId,
        ...(answererName !== "" ? { name: answererName } : {}),
        via: "room_notify",
      },
    });
    if (!result.ok) {
      void log.warn("rooms", "notify", "完成通知投递失败（消息可能已排队）", {
        details: { roomId: room.id, to: notifyAgentId, reason: result.reason },
      });
    }
  } catch (error) {
    // B7 · Fix 3：通知是回合收尾后的**附加动作**，不属于回合成败 —— 抛错绝不外泄。
    // 不接住的话，executeTurn 的 catch 会把已落定的 done 翻成 error、再发一条 error 事件
    // （终态事件被一个通知故障改写，前端把成功的回合当失败展示）。与 store.ts 的 emit 同一手法。
    void log.warn("rooms", "notify", "完成通知抛错（不影响回合终态）", {
      details: {
        roomId: room.id, from: turn.agentId, to: notifyAgentId, triggerSeq: turn.triggerSeq,
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }
}

// ---- 事件 ----

function publishRoomTurn(roomId: string, turnId: string, agentId: string, triggerSeq: number, state: string): void {
  publish("lifeosagent", { type: "room_turn", roomId, turn: { id: turnId, agentId, triggerSeq, state } });
}

/**
 * B1 单槽监听器的注入体（server.ts 启动时调）：先广播 room_message（前端时间线实时更新），
 * 再触发调度。**这是房间唯一的触发入口** —— 想加第二触发源先读 38 §5 的 inbox 模型，不要在这里加分叉。
 */
export function onRoomMessage(message: RoomMessage): void {
  publish("lifeosagent", { type: "room_message", roomId: message.roomId, message });
  scheduleRoomTurns(message);
}
