// Life OS 自有工具（Pi 生态内实现：defineTool + createAgentSession({ customTools })，
// 不自己造工具系统——文档依据：pi/packages/coding-agent/docs/extensions.md §Tools）。
//
// 两个工具都只是"薄封装"：真正的动作在 src/agents.ts（创建 / 归档），与 HTTP 接口共用同一份实现。
// 名字必须加进 createAgentSession 的 tools allowlist（那是白名单："When provided, only matching
// tools are enabled"），否则注册了也调不到。
// `Type` 从 `typebox` 直接取（Task 0015 · P1）：上游 Pi 从 v1.5.0 起不再从 `@earendil-works/pi-ai`
// 主入口 re-export TypeBox 的 `Type`（校验改由 `@earendil-works/pi-schema` 做），而
// `ToolDefinition.parameters` 的类型仍是 TypeBox `TSchema`（上游 `core/extensions/types.ts`
// 的 `TParams extends TSchema`、`core/tools/tool-definition-wrapper.ts` 写明 "TypeBox's Static"）。
// 版本与 `pi/packages/coding-agent/package.json` 的 typebox 依赖保持一致（1.3.27），
// 否则 pnpm 会装出第二份副本，`defineTool` 的泛型收窄会因两个 TSchema 而失效。
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { archiveAgent, createAgent, readAgent } from "./agents.ts";
import { createFeature, addFeatureMember, addFeatureTask } from "./features.ts";
import { readSharedFeature } from "./feature.ts";
import { setSessionScope, validateScope } from "./session-scope.ts";
import { readPeerSession } from "./session-read.ts";
import { createTask, listTasks, resolveTaskDir } from "./tasks.ts";
import { addReply, pendingFor, readComments, setCommentState, upsertComment } from "./review-comments.ts";
import { broadcast } from "./events.ts";
import { formatReviewOverview, reviewOverviewOf } from "./review-overview.ts";
import { bindProject, cwdOfProject, listAgentProjects, unbindProject } from "./projects.ts";
import { deleteMemory, recordMemory, searchMemory, searchMemoryScopes } from "./memory/index.ts";
import { defaultReadOrder, roleLabel, type MemoryRole } from "./memory/roles.ts";
import { resolveMemoryRole, type MemoryScope } from "./memory/resolve.ts";
import {
  laneCount, listPeerAgents, listPeerSessions, namePeerSession, peerConversation,
  peerSessionTitle, peerSnapshot, resolvePeer,
} from "./peer.ts";
import { appendPeerCall, peerProgressDetails, type PeerToolDetails, type SessionEntryWriter } from "./peer-call.ts";
import { originsOf, type TurnOrigin } from "./turn-origin.ts";
import { activeScopeOf } from "./session-scope.ts";
import { delegateAnchorOf, isDeliveryTurnOf, receiptRouteErrorText, receiptRouteOf } from "./receipt-route.ts";
import { addMember, attachSession, createRoom, readRoom, removeMember, roomOfSession, roomsOfSession, sessionsRelatedTo, type Room, type RoomSession } from "./room.ts";
import { readRoomMessages } from "./room-messages.ts";
import {
  applyChildVerdict, convergenceTextOf, delegateSelfLoopOf, markCallSettled,
  newCallId, openCallsForParent, readCalls, registerCall,
  type DelegateCall, type DelegateChild,
} from "./delegate-coordination.ts";
import { getSession, queueSessionInput, reserveTurn, runTurn, sessionExists, resumeQueue } from "./agent-host.ts";
import { readQueue } from "./session-queue.ts";
import { dispatchGateOf } from "./dispatch-gate.ts";
import { isRunning } from "./session-runtime.ts";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";
import { LIFEOS_TOOL_NAMES } from "./tool-names.ts";
import { findEntry, isMediaId, readCatalog, readMediaBytes, searchEntries, type MediaEntry } from "./media.ts";
import { setAgentAvatar } from "./avatar.ts";

export { LIFEOS_TOOL_NAMES };


/** 工具要绑定"当前会话是谁、在哪个项目"——都由会话自身推导，模型不用传（也不会传错）。 */
export type ToolContext = {
  agentId: string;
  projectId: string;
  /**
   * 当前会话 id（Task 0015 · T7）：`lifeos_send` 要登记"完成后回流到哪"。
   * 缺失时不登记——退化为"只交办、不回流"，而不是报错。
   */
  sessionId?: string | undefined;
  /**
   * 当前会话的 Task（Task 0015 · T1）：lane 的 Task 维度。
   * 缺失时按"不区分 Task"处理（老调用/测试场景）。
   */
  taskId?: string | undefined;
  /**
   * 进入一个 Task：由宿主把会话指针指向它，下一轮装配生效（建 Task 即进入、接已有 Task 也走这里）。
   */
  onEnterTask?: (taskId: string) => void | Promise<void>;
  /**
   * 本会话的条目写入器（Task 0034 · P1 · P0-1）。
   *
   * 为什么工具需要它：`lifeos_ask` / `lifeos_send` 拿到对端会话 id 后，除了 `onUpdate`（事件路径）
   * 还要落一条 `lifeos_peer_call`（读路径）——否则刷新/切回后运行中的那条 ask 没有句柄。
   * 缺失时（老调用 / 测试构造的 ctx）只走事件路径，不报错也不阻断。
   */
  sessionEntries?: SessionEntryWriter | undefined;
};

/**
 * `room.log.md` 追加失败时给用户的一句话（为空串 = 没失败）。
 *
 * 为什么单独成一个函数：它出现在两个工具的**人读回执**里，文案必须一致；
 * 而且"元数据失败不阻断主操作"这条语义（api.md 2.3）要在这里被说出来 ——
 * 用户看到的应该是"操作成功、但日志没记上"，不是"操作失败"。
 */
function logFailureNote(failure: string | undefined): string {
  return failure === undefined ? "" : `\n⚠️ 房间日志 log.md 没写上（${failure}）—— 成员已生效，但那条记录缺了。`;
}

/*
 * 投递块的唯一实现（Task 0054 · api 2.7）：send / back 回执 / delegate 派发与汇合，四条路径同一套
 * 双路径投递（在跑 → 队列；空闲 → 占位起跑；占位失败 → 补偿进队）。
 * 上一版 send 与 back 各写一份（差一个文案前缀），delegate 汇合是第三处 —— 不再抄第四遍。
 *
 * 返回 `{ queued }` 或 `{ failed }`；调用方决定 failed 怎么报（send/back 抛错，delegate 标 child 失败）。
 * `session_idle`（占位/判忙之后竞态翻面）按已受理报告 —— 与被替换的两份旧行为一致；
 * 这个竞态窗口的残余风险（消息可能没进队也没起跑）是既有行为，登记 todo 不在本 Task 修。
 */
type DispatchOutcome = { queued: boolean } | { failed: string };

async function dispatchPeerTurn(
  agentId: string,
  sessionId: string,
  text: string,
  origin: TurnOrigin,
  logLabel: string,
): Promise<DispatchOutcome> {
  /* 探测日志（0058 · 回合静默不启动的定位）：进入路径 */
  void log.info("agent-tools", logLabel, "dispatchPeerTurn 进入", {
    details: { agentId, sessionId, originKind: origin.kind, textLen: text.length },
  });
  const snapshot = await peerSnapshot(agentId, sessionId);
  void log.info("agent-tools", logLabel, "dispatchPeerTurn snapshot", {
    details: { state: snapshot.state },
  });
  if (snapshot.state === "missing") return { failed: "session_not_found" };
  /*
   * 「要不要排队」的判据 = **running ∪ 队列非空**（#66 / 2026-12-07 用户报告）。
   *
   * 判据本体在 `src/dispatch-gate.ts`（纯函数、可穷举）；这里只取事实并执行。
   * 上一版只看 `snapshot.state === "running"`，于是 abort（队列保留）之后再来一条新消息时
   * 它会**越过**队首直接起跑（用户：「感觉你都没排队」）。完整时间线见 `dispatch-gate.ts` 头注。
   *
   * 第三种出口 `queue-then-start` 是本次新增：空闲但队列非空 → 入队且**立刻下发队首**，
   * 否则队首与新的都躺着（用户以为消息丢了）。下发走 `resumeQueue`，它内部复判 `sessionBusyOf`
   * （backend 2.18：发言权只有一处判定）。
   */
  const pendingQueue = await readQueue(agentId, sessionId).catch(() => undefined);
  const gate = dispatchGateOf(
    snapshot.state === "running" ? "running" : "idle",
    pendingQueue?.items.length ?? 0,
  );
  if (gate !== "run-now") {
    const verdict = await queueSessionInput(agentId, sessionId, text, origin);
    if ("code" in verdict && verdict.code !== "session_idle") {
      return { failed: verdict.code === "error" ? verdict.message : verdict.code };
    }
    /*
     * idle + 队列非空（abort/error 后队列保留）→ 入队后必须把队首发出去。
     * 这一步失败不影响「已入队」这个事实（消息没丢），所以只记日志、仍回 queued:true。
     */
    if (gate === "queue-then-start") {
      void resumeQueue(agentId, sessionId).catch((error: unknown) => {
        void log.warn("agent-tools", logLabel, "入队后下发队首失败（消息仍在队列里）", {
          details: { agentId, sessionId, message: error instanceof Error ? error.message : String(error) },
        });
      });
    }
    return { queued: true };
  }
  const slot = reserveTurn(agentId, sessionId);
  if (slot === undefined) {
    // 撞上"已受理未开跑"的窗口 → 补偿进队，绝不谎报已投递（与原 send/back 同一条纪律）
    const verdict = await queueSessionInput(agentId, sessionId, text, origin);
    if ("code" in verdict && verdict.code !== "session_idle") {
      return { failed: verdict.code === "error" ? verdict.message : verdict.code };
    }
    return { queued: true };
  }
  const turn = runTurn(agentId, sessionId, text, { origin, reserved: slot });
  void turn.then((result) => {
    if (result.ok) return;
    slot.release();
    // 两种 reason 分开报（reviewer 0005 · P7-c r3 的 P1-N2）：上一版把"没装载"也当 busy，
    // 日志写"理论上不可达"——于是这类事故从诞生起就没被当真过。
    void log.error("agent-tools", logLabel, `后台回合没有起来（${result.reason}）`, {
      details: { agent: agentId, sessionId, reason: result.reason },
    });
  }).catch((error: unknown) => {
    void log.error("agent-tools", logLabel, "后台回合启动失败", {
      details: { agent: agentId, sessionId, message: error instanceof Error ? error.message : String(error) },
    });
  });
  return { queued: false };
}

/** back 回执的分支条目形状（与 agent-host 读侧同一形状，仅用于解析）。 */
type OriginEntryLike = { type?: string; customType?: string; data?: unknown };

/*
 * delegate 核销分叉（Task 0054 · 单次汇合的核心）：当前会话若是某条 delegate call 的 child
 *（按 origin.callId 精确配对——子 id `<delegateToolCallId>#<n>` 不会与普通 send 的裸 toolCallId 相撞），
 * back 回执**不再投递**给 parent：只核销账本；全部 children 终态时向 parent 恰一次汇合通知（附全部摘要）。
 *
 * 为什么挂在回执而不是回合终态："完成"以回执为准（0051 拍板：删自动唤醒，改工具回执）。
 * child 不回执 → call 永远 open —— 超时/budget 仲裁是明确的 todo（task-brief D5），
 * 不在这里发明第二种"完成"判定（一个事实一套规则）。
 *
 * 未命中（普通 send 的 back）→ undefined，走原投递路径，零行为变化。
 */
export async function settleDelegateReceiptIfMatched(
  ctx: ToolContext,
  origins: TurnOrigin[],
  receiptText: string,
  onUpdate: ((result: AgentToolResult<PeerToolDetails>) => void) | undefined,
): Promise<AgentToolResult<PeerToolDetails> | undefined> {
  if (ctx.sessionId === undefined || ctx.sessionId === "") return undefined;
  /*
   * 判据一（reviewer 第三轮 P1）：**这一轮必须是"别人派活给我"**，否则不算交付。
   *
   * 上一轮的判据是 `child.childSessionId === ctx.sessionId`，而两者在真实链路里**恒等**
   * （`childSessionId` 就是子 Agent 调 back 时所在的那条会话），所以它永不触发 ——
   * arch 对汇合通知的一句确认语照样被核销成交付（reviewer 3 跳实测）。
   *
   * 现在读**本轮 origin**（分支里最后一条）的形状：`isDeliveryTurnOf()` 一处判定，
   * 三种形态各有可辨字段（无 receipt 且有 callId / 无 callId / 有 receipt / user）。
   */
  /*
   * **单一判据**（reviewer 第三轮 P1）：锚点只能是**本轮 origin**，而且它必须是"派活给我"。
   *
   * 为什么不再用 `delegateAnchorOf()`（往后扫）：它找的是"最近一条有 callId 的 agent origin"，
   * 在"汇合通知"那一轮会**跳过本轮**、找到更早的派活 —— 那正是确认语被当成交付的路径。
   * 上一轮用 `ownSessionId` 兜，但 `childSessionId === ctx.sessionId` 在真实链路里恒等，兜不住。
   *
   * 现在两件事合并成一件事：**这一轮是谁发起的（最后一条 origin）**。
   * - 派活给我（有 callId、无 receipt）→ 核销，锚点就是它自己；
   * - 汇合通知（无 callId）/ 收到回执（receipt）/ 用户 → 不核销。
   * 一处判定（`isDeliveryTurnOf`）、一处取锚点（本轮 origin），没有第二个可以漂的地方。
   */
  const currentTurn = origins.at(-1);
  if (currentTurn === undefined || currentTurn.kind !== "agent") return undefined;
  if (!isDeliveryTurnOf(currentTurn)) return undefined;
  const { agentId: parentAgentId, callId: childCallId } = currentTurn;
  const parentSessionId = currentTurn.initiatorSessionId ?? "";
  if (childCallId === undefined || childCallId === "" || parentSessionId === "") return undefined;
  const applied = await applyChildVerdict(ctx.projectId, parentAgentId, parentSessionId, childCallId, {
    status: "done", receiptText,
  });
  if (!applied.ok) {
    if (applied.reason === "already_terminal") {
      // 重复回执：幂等，不报错也不二次投递（第一次摘要已入库，第二次不比它更真）
      return {
        content: [{ type: "text", text: `这个子任务（${childCallId}）已经核销过了；本次回执没有重复入账，也没有再次通知派活方。` }],
        details: { agent: parentAgentId, sessionId: parentSessionId, conversationCreated: false, queued: false, completionWillArriveIn: null, direction: "back" },
      };
    }
    /*
     * 走到这里的三种情形，**后续行为取决于 receiptRouteOf**（不是统一的"走普通投递"，reviewer P2-③）：
     *
     * - `call_not_found`：这个 callId 不在**这条 parent 会话**的账本里 ——
     *   通常是普通 send 的 back（不是 delegate child），投给派活方，零行为变化。
     * - `not_this_child`：账本里有这条 callId，但 child 的会话不是本会话。
     *   现在**理论上不可达**（判据一已经用 receipt 把"答复"挡在外面，见上），
     *   保留它是为了"将来出现新形状时挡在核销之外，而不是默默核销一个不相干的 call"。
     * - `unknown_child` / `already_terminal` 已在上面各自处理。
     *
     * 返回 undefined 之后，调用方（deliverBackReceipt）会用 `receiptRouteOf` 继续解析地址：
     *   单跳 + 汇合通知 → 没有更早的派活 → `no_initiator_session`（可行动报错）
     *   多跳 + 汇合通知 → 投给更早的派活方（能投，但不核销 —— 这是 review 认可的语义）
     */
    return undefined;
  }
  const call = applied.call;
  const remaining = openCallsForParent(applied.file.calls, call.parentAgentId, call.parentSessionId);
  const settledNote = remaining.length === 0 ? undefined : `还剩 ${remaining.reduce((n, r) => n + r.children.length, 0)} 个子任务未完成`;
  if (remaining.length === 0) {
    /*
     * 全部终态 → 恰一次汇合。origin 用最后核销 child 的身份 + via=lifeos_delegate，
     * **不带 initiatorSessionId 与 callId**：这轮不是派活，也不是"派给某人"。
     *
     * 修前这里写着「parent 对汇合通知调 back 会得到 no_initiator_session」——
     * 那句话在 Task 0031 · P1-3 之后**已经不成立**（reviewer P2-② 实测）：
     * 无地址的 origin 现在只是"继续往前找"，于是多跳链里 parent 若曾被别人派活过，
     * back 会解析到**那条更早的派活**并投出去。
     *
     * 现行为（架构师裁决保留）：**能投** —— 这点是对的，旧语义下多跳链的中层
     * （architect → arch → coder 里的 arch）收到汇合通知后**根本没法向上回执**，
     * architect 的 call 永远 open。
     *
     * 风险封在核销侧，判据是**本轮 origin**（reviewer 第三轮 P1 修正后的口径）：
     *
     * | 本轮 origin | back 的去向 | 核销吗 |
     * |---|---|---|
     * | ① `{agent, initiatorSessionId, callId}`（派活给我，无 receipt） | 投给派活方 | **核销** |
     * | ② `{agent, via:"lifeos_delegate"}`（**汇合通知**，无 callId） | 单跳报 no_initiator_session / 多跳投给更早派活方 | 不核销 |
     * | ③ `{..., callId, receipt:true}`（收到别人的回执） | 投给派活方 | 不核销 |
     * | ④ `{kind:"user"}`（用户发起） | 投给派活方 | 不核销 |
     *
     * 上一轮用 `childSessionId === ctx.sessionId` 兜，但两者在真实链路里恒等（childSessionId
     * 就是子 Agent 调 back 时所在的会话），所以它永不触发 —— ②的确认语照样被核销成交付。
     * 现在判据合并成**一处**：`isDeliveryTurnOf(本轮 origin)`，三种形态各有可辨字段。
     */
    const selfName = ((await readAgent(ctx.agentId))?.name ?? "").trim();
    const origin: TurnOrigin = {
      kind: "agent",
      agentId: ctx.agentId,
      ...(selfName !== "" ? { name: selfName } : {}),
      via: "lifeos_delegate",
    };
    const dispatched = await dispatchPeerTurn(call.parentAgentId, call.parentSessionId, convergenceTextOf(call), origin, "lifeos_delegate");
    if ("failed" in dispatched) {
      // 失败必须可见（backend 2.9）：settledAt 不写（账本保持"未通知"事实），第一版不重试（todo）
      void log.error("agent-tools", "lifeos_delegate", `汇合通知投递失败（call ${call.id}）`, {
        details: { agent: call.parentAgentId, sessionId: call.parentSessionId, message: dispatched.failed },
      });
    } else {
      await markCallSettled(ctx.projectId, call.id, new Date().toISOString());
    }
  }
  const text = remaining.length === 0
    ? `已核销（call ${call.id}）：全部子任务已终态。汇合通知（含全部回执摘要）已送达派活方 ${call.parentAgentId}（会话 ${call.parentSessionId}）——你的回执文本已入账，无需再发。`
    : `已核销（call ${call.id}，${settledNote}）：回执已入账，**不要**再向派活方单独发回执——全部子任务完成后系统会发一次汇合通知（含全部摘要）。`;
  onUpdate?.({
    content: [{ type: "text", text: remaining.length === 0 ? `delegate 汇合（call ${call.id}）已送达 ${call.parentAgentId}` : `delegate child 已核销（call ${call.id}）` }],
    details: { agent: call.parentAgentId, sessionId: call.parentSessionId, conversationCreated: false, queued: false, completionWillArriveIn: null, direction: "back" },
  });
  return {
    content: [{ type: "text", text }],
    details: { agent: call.parentAgentId, sessionId: call.parentSessionId, conversationCreated: false, queued: false, completionWillArriveIn: null, direction: "back" },
  };
}

/*
 * back 回执（Task 0051）：投回**派活给当前会话的那条会话**。
 *
 * 地址不是参数，是会话事实：派活那一刻 `initiatorSessionId` 已随 `lifeos_turn_origin`
 * 落盘在执行者会话里（地址随消息走，进程重启也在）。解析（`receiptRouteOf` 纯函数）
 * → 存在性（`sessionExists`）→ 装载并投递/排队——投递机制与普通 send 同一套
 * （在跑 → 队列；空闲 → 占位起跑；占位失败 → 补偿进队），但**不走 lane 管理**：
 * 回执目标必然已存在，不新建、不查 lane、不写 scope、不重命名对方会话。
 *
 * send 的返回值即送达确认：已投递 / 已排队都算送达（排队语义见 api.md 2.11）。
 */
async function deliverBackReceipt(
  ctx: ToolContext,
  toolCallId: string,
  message: string,
  onUpdate: ((result: AgentToolResult<PeerToolDetails>) => void) | undefined,
): Promise<AgentToolResult<PeerToolDetails>> {
  if (ctx.sessionId === undefined || ctx.sessionId === "") {
    throw new Error("invalid_request: back：当前调用没有会话上下文（sessionId 缺失），无法解析回执地址");
  }
  const state = await getSession(ctx.agentId, ctx.sessionId);
  if (state === undefined) {
    throw new Error("invalid_request: back：当前会话读不到，无法解析回执地址");
  }
  // ① 解析回执地址（纯函数；取最后一条 kind:"agent" 的 origin）
  const origins = originsOf(state.session.sessionManager.getBranch() as ReadonlyArray<OriginEntryLike>);
  const route = receiptRouteOf(origins);
  if (!route.ok) throw new Error(receiptRouteErrorText(route.reason));
  /*
   * delegate 核销分叉（Task 0054）：命中 delegate call 的 child → 只核销不投递（全部终态时由这里
   * 向派活方恰一次汇合）；未命中 → 继续下面的普通 back 投递，零行为变化。
   */
  const delegateSettled = await settleDelegateReceiptIfMatched(ctx, origins, message, onUpdate);
  if (delegateSettled !== undefined) return delegateSettled;
  // ⑥ 存在性照走（回执不新建会话——派活方会话没了就是没了，不猜不迁就）
  const exists = await sessionExists(route.agentId, route.sessionId).catch(() => false);
  if (!exists) {
    throw new Error(`session_not_found: no session "${route.sessionId}" under agent "${route.agentId}"（派活方会话已不存在，无法回执）`);
  }
  // 投递前装载 + 忙判定（peerSnapshot 内部 getSession；runTurn 要求调用方先装载）
  const snapshot = await peerSnapshot(route.agentId, route.sessionId);
  if (snapshot.state === "missing") {
    throw new Error(`session_not_found: no session "${route.sessionId}" under agent "${route.agentId}"（派活方会话已不存在，无法回执）`);
  }
// 回执的 origin：执行者是发起方，地址随消息走。`receipt: true` 标记这一轮是
// 回执到达而不是新派活（Task 0057）：接收方的 receiptRouteOf 会跳过它——
// 对方再 back 时解析到的是对方自己最近一次**派活**的发起方，回执永远回不到
// 子 Agent 手里（多跳链形见 receipt-route 测试 R-11）。
// 任务归属随同一钩子走（Task 0052）：执行者当下 active_scope 的 taskId 带给派活方，
// 它的 speakerSection 就能显示「回执自 task NNNN」；无指针（taskId 为空）就不带，不猜。
  const scope = activeScopeOf(state.session.sessionManager, ctx.projectId);
  const selfName = ((await readAgent(ctx.agentId))?.name ?? "").trim();
  const origin = {
    kind: "agent" as const,
    agentId: ctx.agentId,
    ...(selfName !== "" ? { name: selfName } : {}),
    via: "lifeos_send",
    initiatorSessionId: ctx.sessionId,
    ...(scope.taskId !== "" ? { initiatorTaskId: scope.taskId } : {}),
    callId: toolCallId,
    receipt: true as const,
  };
  const dispatched = await dispatchPeerTurn(route.agentId, route.sessionId, message, origin, "lifeos_send");
  if ("failed" in dispatched) {
    throw new Error(`Could not queue the receipt for ${route.agentId}: ${dispatched.failed}`);
  }
  const queuedNow = dispatched.queued;
  // 记进本会话的 peer 调用链（前端工具块「查看对话过程」的句柄，与 send/ask 同一落点）
  appendPeerCall(ctx.sessionEntries, { toolCallId, peerSessionId: route.sessionId, peerAgentId: route.agentId });
  onUpdate?.({
    content: [{ type: "text", text: `回执投递给 ${route.agentId}（会话 ${route.sessionId}）${queuedNow ? "——它在跑，已排队" : ""}` }],
    details: peerProgressDetails(route.agentId, route.sessionId),
  });
  return {
    content: [{
      type: "text" as const,
      text: `Receipt delivered to ${route.agentId} (session ${route.sessionId})${queuedNow ? " — it was busy, so the receipt is queued after its current turn" : ""}. `
        + "This return value IS the delivery confirmation (queued counts as delivered). Nothing else to do for this dispatch.",
    }],
    details: {
      agent: route.agentId, sessionId: route.sessionId, conversationCreated: false, queued: queuedNow,
      completionWillArriveIn: null, direction: "back",
    },
  };
}

export function createAgentTools(ctx: ToolContext) {
  //
  // 能力位（协议 §8）：同步读本 Agent 的 agent.json（注册期一次性、文件很小）。
  // 没能力位 = 工具**不存在**，不是"调了被拒"——工具描述会进模型上下文，
  // 不存在就不占上下文，也不会让模型试了再被拒浪费一轮。
  const caps = (() => {
    try {
      const file = join(resolveHome(), "agents", ctx.agentId, "agent.json");
      const data = JSON.parse(readFileSync(file, "utf8")) as { capabilities?: unknown };
      return Array.isArray(data.capabilities) ? data.capabilities.filter((c): c is string => typeof c === "string") : [];
    } catch { return [] as string[]; }
  })();
  const has = (cap: string) => caps.includes(cap);

  const create = defineTool({
    name: "lifeos_agent_create",
    label: "Create Life OS agent",
    description:
      "Create a new Life OS agent (a long-lived assistant with its own identity, a default workspace project with its default task, and sessions). "
      + "The id is generated once and stays stable — renaming the display name never changes it, so never archive and recreate an agent just to change an id. "
      + "Creating with an existing agent name returns that agent unchanged (no duplicates). Non-ASCII names get an opaque id such as agent-3f9a; that is expected. "
      + "The agent gets its standard skeleton (agent.json, identity.md, tools/, memory/, and the workspace project with flywheel, concept-space, cases, knowledge, tools, todo, sessions and tasks/0001-default). "
      + "Nothing is written outside ~/.lifeos/agents/<id>/, and other agents are untouched.",
    promptSnippet: "Create a new Life OS agent (multi-agent)",
    promptGuidelines: [
      "Use lifeos_agent_create when the user asks for a second assistant with a different role or focus; report the returned id so they can switch with ?agent=<id>.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "Display name of the new agent, e.g. 'Code Reviewer'. Used to generate the id." }),
      description: Type.Optional(Type.String({ description: "One-line summary shown in the agent list (not injected into the prompt)." })),
    }),
    async execute(_toolCallId, params) {
      const result = await createAgent({ name: params.name, ...(params.description !== undefined ? { description: params.description } : {}) });
      if ("code" in result) throw new Error(result.message);
      if (!result.created) {
        return {
          content: [{
            type: "text" as const,
            text: `Agent "${result.name}" already exists (id: ${result.id}); nothing was created.\n`
              + `The id is stable: renaming the display name never changes it — do not archive and recreate an agent to change an id.`,
          }],
          details: { id: result.id, dir: result.dir, created: false },
        };
      }
      return {
        content: [{
          type: "text" as const,
          text: `Created agent "${result.name}" (id: ${result.id}).\n`
            + `Files: ${result.dir}/agent.json · identity.md (skeleton) · projects/workspace/{AGENTS.md,flywheel.md,concept-space.md,specs,cases,knowledge,tools,todo,memory,task-types,sessions,tasks/0001-default}\n`
            + `No preset session: the first message starts a new session.`,
        }],
        details: { id: result.id, dir: result.dir, created: true },
      };
    },
  });

  const remove = defineTool({
    name: "lifeos_agent_delete",
    label: "Archive Life OS agent",
    description:
      "Archive a Life OS agent: hidden from all lists, while its sessions, records and files stay on disk (recoverable by removing archivedAt from its agent.json). "
      + "Fails when the agent has a running session or is the last non-archived agent. "
      + "To discover ids, list ~/.lifeos/agents/ or ask the user.",
    promptSnippet: "Archive a Life OS agent (keeps all data)",
    promptGuidelines: [
      "lifeos_agent_delete only hides an agent; it never deletes conversations. Confirm the agent id with the user before calling it.",
    ],
    annotations: { destructiveHint: true, readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    parameters: Type.Object({
      id: Type.String({ description: "Agent id (the directory name under ~/.lifeos/agents/)." }),
    }),
    async execute(_toolCallId, params) {
      const result = await archiveAgent(params.id);
      if ("code" in result) throw new Error(result.message);
      return {
        content: [{ type: "text" as const, text: `Archived agent ${result.archived} (hidden from lists; sessions and records kept).` }],
        details: { archived: result.archived },
      };
    },
  });

  const taskCreate = defineTool({
    name: "lifeos_task_create",
    label: "Create Life OS task",
    description:
      "Create a numbered task in the current project: a task directory with task.md (single source of truth), the shared task structure and the documents its type declares. "
      + "The type is open-ended: it names a folder under task-types/ that holds the type's template and rules (e.g. development, general). "
      + "If no existing type fits, discuss it with the user and add a new type template instead of forcing one. daily is reserved for the system's default task. "
      + "Creating a task also makes it the current task of this conversation (applied from the next turn).",
    promptSnippet: "Create a numbered task of a declared type (task-types/<type>) with task.md and its documents",
    promptGuidelines: [
      "Use lifeos_task_create when the user asks for real work — then fill the background first, with facts, before planning.",
      "Pick the type whose template fits the work; if none fits, discuss a new type with the user first.",
      "Keep task.md as the single place for status; update 当前指针 as you go. Status is a record, not a lock: the user may reopen a finished task at any time.",
    ],
    parameters: Type.Object({
      title: Type.String({ description: "Task title, e.g. '文件面板：删除已注册根'. Chinese is fine; it becomes the directory name." }),
      type: Type.Optional(Type.String({
        description: "Task type = a folder name under task-types/ (default development). Declared types are described in task-types/*/AGENTS.md. daily is reserved.",
      })),
      category: Type.String({
        description: "Category as declared by the type's template (e.g. development: A / B / C; general: G).",
      }),
      goal: Type.Optional(Type.String({ description: "One-line verifiable goal. Defaults to the title; editable later." })),
      featureId: Type.Optional(Type.String({
        description: "Feature (需求) this task belongs to. Omit = f-default (no requirement). A real feature must already exist — the task is registered in its feature.json.tasks[] so lifeos_send can dispatch to it.",
      })),
    }),
    async execute(_toolCallId, params) {
      const result = await createTask(ctx, {
        title: params.title,
        ...(params.type !== undefined ? { type: params.type } : {}),
        category: params.category,
        ...(params.goal !== undefined ? { goal: params.goal } : {}),
        ...(params.featureId !== undefined ? { featureId: params.featureId } : {}),
      });
      if ("code" in result) throw new Error(result.message);
      const task = result.task;
      await ctx.onEnterTask?.(task.id);
      const files = task.docs ?? [];
      // 工作区 / 提交身份没建起来必须让人看见（协议 §3.7 «提交与署名»）：
      // 静默的话 Agent 会以为自己在工作区里提交，实际落成用户的全局身份。
      const skipped = result.skipped ?? [];
      return {
        content: [{
          type: "text" as const,
          // **给的必须是文档路径**（协议 §3.7「给模型的 Task 路径」）：`task.path` 是两个工作区的
          // 挂载点，主区那份没有文档（新建的 Task 更是连目录都没有），照着写就是凭空造文件或绕过检视。
          text: `Created task ${task.id} (${task.type} · ${task.category}) at ${task.docPath}\n`
            + `(write documents here; ${task.path} is the mount point in the main area — do not write there)\n`
            + `Files: task.md${files.length > 0 ? ` · ${files.join(" · ")}` : ""}\n`
            + (skipped.length > 0 ? `⚠ ${skipped.join("\n⚠ ")}\n` : "")
            + `This conversation now works in task ${task.id} (takes effect from the next turn). Next: fill the background with current facts, then the plan.`,
        }],
        // 字段名自解释：`mountPath` 一眼看得出是挂载点（不要往这写），`docPath` 才是写的地方。
        // 不给裸 `path`——名字中立，模型与人都容易拿错（reviewer 建议，Task 0004 · P2.5）。
        details: { id: task.id, number: task.number, docPath: task.docPath, mountPath: task.path, type: task.type, skipped },
      };
    },
  });

  const taskList = defineTool({
    name: "lifeos_task_list",
    label: "List Life OS tasks",
    description: "List this project's tasks (number, title, category, status, goal) by reading task.md in each task directory. Newest numbers last.",
    promptSnippet: "List this project's tasks and their status",
    parameters: Type.Object({}),
    async execute() {
      const tasks = await listTasks(ctx);
      if (tasks.length === 0) {
        return { content: [{ type: "text" as const, text: "No tasks in this project yet." }], details: { tasks: [] } };
      }
      const text = tasks.map((task) => `${task.id} · ${task.type}/${task.category} · ${task.status} · ${task.goal}`).join("\n");
      return { content: [{ type: "text" as const, text }], details: { tasks } };
    },
  });

  const taskEnter = defineTool({
    name: "lifeos_task_enter",
    label: "Enter an existing Life OS task",
    description:
      "Point this conversation at an existing task of the current project (takes effect from the next turn). "
      + "Use it when the user names a task to continue or take over — do not create a duplicate task for the same work. "
      + "Task switching happens here, in the conversation: there is no separate UI switch command.",
    promptSnippet: "Enter an existing task of this project by its number (applies from the next turn)",
    promptGuidelines: [
      "Use lifeos_task_enter when the user refers to an existing task ('继续 0002', '接手那个 Task').",
      "Call lifeos_task_list first if you are not sure of the number; never guess an id.",
    ],
    parameters: Type.Object({
      taskId: Type.String({ description: "Task number (e.g. 0002); the full directory name (0002-some-title) is also accepted" }),
    }),
    async execute(_toolCallId, params) {
      const tasks = await listTasks(ctx);
      const wanted = params.taskId.trim();
      const found = tasks.find((task) => task.id === wanted || task.dirName === wanted);
      if (found === undefined) {
        throw new Error(`No task ${wanted} in this project. Use lifeos_task_list to see the available tasks.`);
      }
      await ctx.onEnterTask?.(found.id);
      return {
        content: [{
          type: "text" as const,
          // 同 `lifeos_task_create`：给文档路径，不给主区挂载点（协议 §3.7）。
          text: `Now working in task ${found.id} · ${found.title} (takes effect from the next turn).\n`
            + `Documents: ${found.docPath} (write documents here; ${found.path} is the mount point in the main area — do not write there)`,
        }],
        details: { id: found.id, title: found.title, dirName: found.dirName, docPath: found.docPath, mountPath: found.path },
      };
    },
  });

  const projectAdd = defineTool({
    name: "lifeos_project_add",
    label: "Add Life OS project",
    description:
      "Add a directory as a project of this agent: registers it and binds it to the agent so it appears in the project list. "
      + "The path must be an existing directory; nothing is written into it (the manifest lives under ~/.lifeos). "
      + "Adding the same path again is idempotent (returns the existing project, created=false).",
    promptSnippet: "Add a directory as a project of this agent",
    promptGuidelines: [
      "Use lifeos_project_add when the user wants to work on another repository/folder; report the project id so they can select it.",
      "Do not call it for paths that do not exist; ask the user for the correct path instead.",
    ],
    parameters: Type.Object({
      path: Type.String({ description: "Absolute path of an existing directory, e.g. /Users/you/Code/some-project" }),
    }),
    async execute(_toolCallId, params) {
      const result = await bindProject(ctx.agentId, params.path);
      if ("code" in result) throw new Error(result.message);
      // 界面刷新由写实现（src/projects.ts）广播，工具不负责通知
      return {
        content: [{
          type: "text" as const,
          text: result.created
            ? `Added project "${result.project.name}" (id: ${result.project.id}) from ${result.project.path}.`
            : `Project already exists: "${result.project.name}" (id: ${result.project.id}) at ${result.project.path}. Nothing was created.`,
        }],
        details: { project: result.project, created: result.created, defaultTask: result.defaultTask },
      };
    },
  });

  const projectRemove = defineTool({
    name: "lifeos_project_remove",
    label: "Remove Life OS project",
    description:
      "Remove a project from this agent's list so it no longer appears in the UI. "
      + "Files, sessions and records stay on disk and are recoverable by adding the same path again. "
      + "The built-in workspace project and the default project cannot be removed.",
    promptSnippet: "Remove a project from this agent's list (keeps all data)",
    promptGuidelines: [
      "lifeos_project_remove only hides a project from the list; it never deletes the directory or its sessions.",
      "Confirm the project id with the user before removing it.",
    ],
    annotations: { destructiveHint: true, readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({
      id: Type.String({ description: "Project id (directory name under the agent's projects/), as returned by lifeos_project_list" }),
    }),
    async execute(_toolCallId, params) {
      const result = await unbindProject(ctx.agentId, params.id);
      if (result !== "unbound") throw new Error(result.message);
      return {
        content: [{
          type: "text" as const,
          text: `Removed project "${params.id}" from the list. Its files and sessions are unchanged; add the same path again to restore it.`,
        }],
        details: { removed: params.id },
      };
    },
  });

  const projectList = defineTool({
    name: "lifeos_project_list",
    label: "List Life OS projects",
    description:
      "List this agent's projects (id, display name, path, which one is default) by scanning the agent's projects/ directories. "
      + "Use the returned id wherever a project id is required.",
    promptSnippet: "List this agent's projects",
    parameters: Type.Object({}),
    async execute() {
      const projects = await listAgentProjects(ctx.agentId);
      if (projects.length === 0) {
        return { content: [{ type: "text" as const, text: "No projects yet." }], details: { projects: [] } };
      }
      const text = projects
        .map((project) => `${project.id} · ${project.name}${project.isDefault ? " (default)" : ""}${project.path === undefined ? "" : ` · ${project.path}`}`)
        .join("\n");
      return { content: [{ type: "text" as const, text }], details: { projects } };
    },
  });


  const MEMORY_SCOPES = ["agent_project", "project", "agent", "user"] as const;
  const firstLine = (text: string): string => text.split("\n")[0]?.slice(0, 120) ?? "";

  const memorySearch = defineTool({
    name: "lifeos_memory_search",
    label: "Search Life OS memories",
    description:
      "Search this agent's memories. With no scope, searches and merges in this order: agent's project memory (this agent + this project) → project shared memory (this project) → agent memory (this agent, across projects) → user memory. "
      + "Cross-project: pass a GLOBAL projectId together with scope=project — only that project's shared memory is readable; another agent's private project memory is never readable. "
      + "Results include id + scope so they can be deleted later.",
    promptSnippet: "Search memories (project / agent / user) for this agent",
    promptGuidelines: [
      "Search memories when the user refers to something decided or learned before, or asks what you remember.",
      "Default: only the current project. Do not search other projects unless the user explicitly asks; then use scope=project with that project's global projectId.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "What to look for (natural language is fine)." }),
      scope: Type.Optional(Type.Union(MEMORY_SCOPES.map((value) => Type.Literal(value)), {
        description: "Restrict to one memory layer. Omit = merged default order (agent's project memory → project shared → agent → user).",
      })),
      projectId: Type.Optional(Type.String({ description: "Global project id. Only allowed with scope=project, for reading another project's shared memory." })),
      limit: Type.Optional(Type.Number({ description: "Max results (default 10)." })),
    }),
    async execute(_toolCallId, params) {
      const limit = params.limit ?? 10;
      if (params.scope === undefined) {
        const roles = defaultReadOrder({ agentId: ctx.agentId, projectId: ctx.projectId });
        const hits = await searchMemoryScopes(roles, params.query, { limit });
        if (hits.length === 0) return { content: [{ type: "text" as const, text: "No memories found." }], details: { hits: [] } };
        const text = hits.map((hit) => `${roleLabel(hit.role)} · ${hit.score.toFixed(2)} · ${hit.id} · ${firstLine(hit.text)}`).join("\n");
        return { content: [{ type: "text" as const, text }], details: { hits } };
      }
      const resolved = resolveMemoryRole({
        agentId: ctx.agentId, currentProjectId: ctx.projectId, scope: params.scope as MemoryScope,
        ...(params.projectId !== undefined ? { targetProjectId: params.projectId } : {}), action: "search",
      });
      if ("error" in resolved) throw new Error(resolved.error);
      const hits = await searchMemory(resolved.role, params.query, { limit });
      if (hits.length === 0) return { content: [{ type: "text" as const, text: "No memories found." }], details: { hits: [] } };
      const text = hits.map((hit) => `${roleLabel(resolved.role)} · ${hit.score.toFixed(2)} · ${hit.id} · ${firstLine(hit.text)}`).join("\n");
      return { content: [{ type: "text" as const, text }], details: { hits } };
    },
  });

  const memoryRecord = defineTool({
    name: "lifeos_memory_record",
    label: "Record a Life OS memory",
    description:
      "Record one fact the user asked to remember. scope is REQUIRED and decides where it goes: "
      + "agent_project = this agent in this project (private), project = shared with all agents in this project, agent = this agent across projects, user = this user across projects. "
      + "Write only the layer the user's instruction implies; do not auto-record whole conversations and do not share/promote by yourself. "
      + "Never store secrets (API keys, passwords, tokens, cookies).",
    promptSnippet: "Record a fact the user asked to remember (scope required)",
    promptGuidelines: [
      "Only record facts the user explicitly asked to keep (preferences, decisions, project conventions, lessons). Do not record every turn.",
      "Choose the layer from the user's words: project conventions → project; user preferences → user; cross-project lessons → agent; this project's gotchas → agent_project.",
    ],
    parameters: Type.Object({
      content: Type.String({ description: "The fact to remember, one or two sentences." }),
      scope: Type.Union(MEMORY_SCOPES.map((value) => Type.Literal(value)), {
        description: "Required. agent_project (private, this project) | project (shared in this project) | agent (this agent, cross-project) | user (this user, cross-project).",
      }),
      projectId: Type.Optional(Type.String({ description: "Global project id; defaults to the current project. Cannot be used to write into another project." })),
    }),
    async execute(_toolCallId, params) {
      const resolved = resolveMemoryRole({
        agentId: ctx.agentId, currentProjectId: ctx.projectId, scope: params.scope as MemoryScope,
        ...(params.projectId !== undefined ? { targetProjectId: params.projectId } : {}), action: "record",
      });
      if ("error" in resolved) throw new Error(resolved.error);
      const result = await recordMemory(resolved.role, { userText: params.content, agentText: "" });
      return {
        content: [{ type: "text" as const, text: `Recorded (${roleLabel(resolved.role)}) id=${result.traceId}` }],
        details: { id: result.traceId, scope: params.scope, episodeId: result.episodeId },
      };
    },
  });

  const memoryDelete = defineTool({
    name: "lifeos_memory_delete",
    label: "Delete a Life OS memory",
    description:
      "Permanently delete one memory by id + scope (hard delete, irreversible, idempotent). "
      + "Call it ONLY when the user explicitly asks to delete that memory; never as cleanup. "
      + "There is no edit or undo: to correct a memory, delete it and record a new one. "
      + "Never bulk-delete on your own; if the user asks for bulk deletion, list the items and counts first and wait for confirmation.",
    promptSnippet: "Delete one memory (hard delete; only on explicit user request)",
    promptGuidelines: [
      "Confirm the exact id and scope with the user before deleting; deletion is permanent.",
      "Do not delete memories to 'clean up' or to resolve contradictions — record a corrected memory instead (or ask the user).",
    ],
    annotations: { destructiveHint: true, readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({
      id: Type.String({ description: "Memory id from lifeos_memory_search." }),
      scope: Type.Union(MEMORY_SCOPES.map((value) => Type.Literal(value)), {
        description: "The layer the memory lives in (same as returned by search).",
      }),
      projectId: Type.Optional(Type.String({ description: "Global project id; defaults to the current project." })),
    }),
    async execute(_toolCallId, params) {
      const resolved = resolveMemoryRole({
        agentId: ctx.agentId, currentProjectId: ctx.projectId, scope: params.scope as MemoryScope,
        ...(params.projectId !== undefined ? { targetProjectId: params.projectId } : {}), action: "delete",
      });
      if ("error" in resolved) throw new Error(resolved.error);
      const deleted = await deleteMemory(resolved.role, params.id);
      if (!deleted) throw new Error("No memory with that id in this scope (it may already be deleted).");
      return { content: [{ type: "text" as const, text: `Deleted (${roleLabel(resolved.role)}) id=${params.id}` }], details: { id: params.id, scope: params.scope } };
    },
  });

  // ── 与其他 Agent 对话（Task 0013 · M1 → Task 0015 · lane 升级）─────────────
  // 目标 Agent 的会话就是一条普通会话：建在它自己的项目里，出现在列表、有 Task、有未读。
  // lane = (发起方, 目标, 项目, 发起方 taskId)：同一 Task 内复用一个会话，不同 Task 各自一条。
  const peerErrorText = (code: string, target: string, available?: string[], sessionId?: string, detail?: string): string => {
    if (code === "self") return "You cannot message yourself. Pick another Life OS agent.";
    /*
     * 项目身份坏了（reviewer 0005 · P7-c 的 P1-N1）：**不要**说成"没有这个 agent"。
     * `detail` 来自 `ensurePeerProject`，已经写明是哪一环坏了、下一步做什么。
     */
    if (code === "project_unusable") {
      return `Cannot start a conversation with "${target}" in this project: ${detail ?? "the project is not usable"}`;
    }
    if (code === "archived") return `Agent "${target}" is archived; unarchive it first or pick another agent.`;
    if (code === "session_not_found") {
      return `No peer conversation with session id "${sessionId ?? "(unknown)"}"`
        + `${available !== undefined && available.length > 0 ? `. Known sessions with this agent: ${available.join(", ")}` : " (none with this agent yet)"}.`;
    }
    if (code === "session_not_in_lane") {
      return `That session exists but belongs to a different task lane. Sessions in the current lane: ${available?.join(", ") ?? "(none)"}.`;
    }
    return `No Life OS agent with id "${target}". Use lifeos_agent_list to see the available agents.`;
  };

  /** 当前会话的 Task（lane 的 Task 维度）；读不到就 undefined（= 不按 Task 分）。 */
  const currentTaskId = (): string | undefined => ctx.taskId;

  /**
   * `ask`/`send` 新建会话后，把它自动记进“我所在的房间”（P7-b · T-F2）。
   *
   * ## 三条边界（`phases/P7-b` § 3，每条都有测试）
   *
   * 1. **只对新建会话生效**：`created === false` 意味着“接着上次聊”，那条会话已经属于某个上下文，
   *    不该因为“这次从房间里发起的”就顺手搬进来（T-F2b）；
   * 2. **不在任何房间 → 什么都不做**（T-F2c）：私聊行为零变化（`08-房间模型` §6.1）；
   * 3. **失败不阻断**（T-F2f）：`ask`/`send` 的成功语义是“话已经交给对端了”，
   *    room 记账失败是**元数据失败**，不该把一整轮对话说成失败（api.md 2.3）。
   *
   * ## 为什么先反查“我自己”的 session
   *
   * 房间关系是 `room → session`（`08-房间模型` §3：session 不动）。所以我属于哪些房间，
   * 要看**我自己这条会话**被哪些 room 关联过。命中多条时取最近加入的那条（`roomsOfSession` 已排好序）。
   *
   * ## 为什么不直接 await 完再返回
   *
   * 返回值要告诉模型“记到哪个房间了”（排查时它是唯一线索），所以这里 await；
   * 但它内部的所有失败都被吃掉，所以 await 不会把失败传播出去。
   */
  /*
   * 把一条**新产生的**对端会话记进当前房间（P7-b 的 T8）。
   *
   * 参数名刻意叫 `ownerAgentId` 而不是 `peerAgentId`：它的语义是"这条会话的**主人**"，
   * 即 `peerConversation` 用 `createSession(targetAgentId, …)` 建在名下那个 Agent（`src/peer.ts:281`）。
   * 上一版这里叫 `peerAgentId`，结果三个字段填的时候被顺手换了位（reviewer 0005 · P7-b 的 P0-1）——
   * 名字和 `RoomSession.peerAgentId`（对端）重名，就是那次填反的入口。**别改回这个名字。**
   */
  const attachNewSessionToRoom = async (input: {
    ownerAgentId: string; sessionId: string; created: boolean; via: "ask" | "send" | "delegate";
  }): Promise<{ roomId: string; projectId: string; alsoIn?: Array<{ roomId: string; projectId: string }> } | undefined> => {
    if (!input.created) return undefined;
    if (ctx.sessionId === undefined) return undefined;
    try {
      const rooms = await roomsOfSession(ctx.agentId, ctx.sessionId);
      if (rooms.length === 0) return undefined;
      // 命中多条：取最近加入的那条。其它命中的放进日志，方便事后回答“怎么只有这一条”。
      const [room] = rooms;
      if (room === undefined) return undefined;
      /*
       * 三个 Agent 字段各有各的语义，**不能互换**（reviewer 0005 · P7-b 的 P0-1，实测填反过）：
       *
       * | 字段 | 含义 | 这里填谁 |
       * |---|---|---|
       * | `agentId` | 这条会话的 **owner**（会话文件在谁名下） | **目标 Agent** —— `peerConversation` 用 `createSession(targetAgentId, …)` 建的，见 `src/peer.ts:281` |
       * | `peerAgentId` | 这条会话的**对端** | **我**（发起方） |
       * | `addedBy` | 谁把它带进房间的 | **我**（发起方） |
       *
       * 填反的后果（原实现就是反的）：`roomOfSession(owner)` 未命中、发起方视角把自己的会话
       * 报成别人 owner 的、`lifeos_room_attach_session` 默认按调用者当 owner 会 `session_not_found`。
       * 比"报错"更糟的是它把一个**错误的归属**当成事实写进了 room.json。
       */
      const added = await attachSession(room.projectId, room.id, {
        agentId: input.ownerAgentId,
        sessionId: input.sessionId,
        via: input.via,
        addedBy: ctx.agentId,
        peerAgentId: ctx.agentId,
      });
      if (!added.ok) {
        void log.warn("agent-tools", input.via, "自动关联房间失败（不阻断对话）", {
          details: { roomId: room.id, code: added.code, message: added.message },
        });
        return undefined;
      }
      /*
       * 命中多条时**把"还有哪些"放进回执**（reviewer 0005 · P7-b 的 P2-3）。
       *
       * 为什么不能只记日志：模型是回执的唯一读者 —— 它在决定"下一步去哪个房间接活"时
       * 需要一个结构事实，而日志对它不可见。只给 `roomId` 等于让它以为这辈子只在一个房间里。
       *
       * `alsoIn` 只在真有第二条时才出现（不让每一条普通回执都多一个空数组）。
       */
      const alsoIn = rooms.slice(1).map((item) => ({ roomId: item.id, projectId: item.projectId }));
      if (alsoIn.length > 0) {
        void log.info("agent-tools", input.via, "会话命中多个房间，已记入最近的那个", {
          details: { chosen: room.id, all: rooms.map((item) => item.id) },
        });
      }
      return {
        roomId: added.room.id,
        projectId: added.room.projectId,
        ...(alsoIn.length > 0 ? { alsoIn } : {}),
      };
    } catch (error: unknown) {
      void log.warn("agent-tools", input.via, "自动关联房间抱错（不阻断对话）", {
        details: { message: error instanceof Error ? error.message : String(error) },
      });
      return undefined;
    }
  };

  /*
   * 六个必填参数（协议 §3.7 · 场景一 C 阶段）。
   *
   * 为什么 feature 与 task 一起传（用户 2026-11-29）：
   * 「feature 和 task 一定是有父子关系的，如果分开成两个独立的 active feature 和 active task，
   *   万一我传的 feature 和 task 没对应上……那不就错乱了吗？」
   * 所以 `task` 是 feature 内的任务标识，与 featureId 一起进来，一起校验、一起写进 active_scope。
   *
   * `session` 必填（{kind:"new"} 或 {kind:"id"}）：不给就报错，不静默"接管最近那条"——
   * 静默接管会让"我到底发到哪条会话"由历史决定，而不是由调用方决定。
   */

  /**
   * 读另一条会话（阶段 D）：只读、不往里发消息。
   * 阶段 C 的唤醒通知**故意不带正文**，所以发起方被叫醒后靠这个工具把答复读回来。
   */
  const sessionRead = defineTool({
    name: "lifeos_session_read",
    label: "Read another agent's session (read-only)",
    description:
      "Read messages from another agent's session without sending anything into it. "
      + "Default tail=1 returns the last message (usually its reply). tail has no upper bound. "
      + "Pass query to search the whole session for a keyword instead. "
      + "Use it after a lifeos_send receipt arrives in your conversation: the receipt points at the session, this tool reads its content.",
    promptSnippet: "Read another agent's session messages (read-only)",
    promptGuidelines: [
      "After a lifeos_send receipt arrives, call this with the session id from the receipt to read the details.",
      "Start with the default tail=1; raise tail only when you need more context.",
      "query searches the whole session — use it when you are looking for a specific term.",
    ],
    parameters: Type.Object({
      agent: Type.String({ description: "Agent that owns the session." }),
      sessionId: Type.String({ description: "Session id to read." }),
      tail: Type.Optional(Type.Number({ description: "How many trailing messages to return (default 1, no upper bound)." })),
      query: Type.Optional(Type.String({ description: "Search the whole session for this substring instead of taking the tail." })),
    }),
    async execute(_toolCallId, params) {
      const result = await readPeerSession({
        agentId: params.agent.trim(),
        sessionId: params.sessionId.trim(),
        ...(params.tail !== undefined ? { tail: params.tail } : {}),
        ...(params.query !== undefined ? { query: params.query } : {}),
      });
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      const head = result.note !== undefined
        ? result.note
        : `${params.agent} 的会话 ${params.sessionId}：共 ${result.total} 条，这次返回第 ${result.range.from}–${result.range.to} 条。`;
      // content 给模型读；每条带 chars，让调用方自己决定"要不要再读更多"（不替它设上限）。
      const lines = [head];
      for (const message of result.messages) {
        lines.push("", `[${message.role}${message.at !== undefined ? ` · ${message.at}` : ""} · ${message.chars} 字符]`, message.text);
      }
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: {
          agent: params.agent, sessionId: params.sessionId,
          total: result.total, range: result.range, file: result.file, bytes: result.bytes,
          messages: result.messages,
        },
      };
    },
  });

  const sendParameters = Type.Object({
    agent: Type.Optional(Type.String({ description: "Target Life OS agent id (e.g. 'coder'). Required for kind='new'/'id'; omit for kind='back'." })),
    message: Type.String({ description: "The task, with everything the other agent needs to start." }),
    session: Type.Object({
      kind: Type.Union([Type.Literal("new"), Type.Literal("id"), Type.Literal("back")], { description: "'new' to start a fresh conversation, 'id' to continue a specific one, 'back' to deliver a receipt to the session that dispatched this one (no address parameters needed)." }),
      sessionId: Type.Optional(Type.String({ description: "Required when kind='id'; not used by kind='new'/'back'." })),
    }, { description: "Which conversation to deliver into. Required — there is no implicit 'reuse the latest'." }),
    projectId: Type.Optional(Type.String({ description: "Project the feature lives in. Required for kind='new'/'id'; omit for kind='back'." })),
    featureId: Type.Optional(Type.String({ description: "Feature (需求) the task belongs to. Required for kind='new'/'id'; omit for kind='back'." })),
    task: Type.Optional(Type.Object({
      kind: Type.Union([Type.Literal("one"), Type.Literal("many")], { description: "'one' for a single task, 'many' to list several." }),
      taskId: Type.Optional(Type.String({ description: "Four-digit task id when kind='one'." })),
      taskIds: Type.Optional(Type.Array(Type.String(), { description: "Task ids when kind='many'." })),
    }, { description: "Which task(s) of the target agent this work belongs to. Required for kind='new'/'id'; omit for kind='back'. No 'any' and no 'range'." })),
  });

  // send 与 ask 同一条纪律（P2-r3）：`TDetails` 显式给出，拼错的 details 字面量编译不过。
  const send = defineTool<typeof sendParameters, PeerToolDetails>({
    name: "lifeos_send",
    label: "Hand work to another Life OS agent (does not wait)",
    description:
      "Hand a task to another Life OS agent and return immediately; this turn ends and the other agent keeps working "
      + "in its own session (visible in the session list). "
      + "When it finishes, deliver your receipt with session:{kind:\"back\"} — the reply address is resolved from this session's turn origin, "
      + "so you never need to know or guess the dispatcher's session id; the send return value IS the delivery confirmation "
      + "(delivered, or queued if the target was busy — retry later only if it matters). "
      + "You must name the project, the feature and the task (kind='new'/'id'); the task must belong to that feature and to the target agent. "
      + "Messaging your own agent is allowed (open a new session or pick another existing one) — but you CANNOT target the session you are currently in. "
      + "IMPORTANT: do not pass large content in the message. Write a handoff document, save it to the target agent's task directory, "
      + "then send a short message with the document path. The receiving agent reads it from disk, not from the message body. "
      + "Receipt text (kind='back') follows the shared-workspace spec「agent-collaboration · 回执格式」：归属 + 结论 + 情况 + 验证（受阻时加一行「问题：需要谁决策什么」）。",
    promptSnippet: "Hand work to another agent without waiting; send back a receipt with session:{kind:\"back\"} when done",
    promptGuidelines: [
      "After lifeos_send, tell the user what you handed off and to whom — do not claim the work is done.",
      "Never sleep or poll for the result; there is no automatic wake-up. When you finish the dispatched work, deliver a receipt with session:{kind:\"back\"} (no address parameters needed), then end your turn.",
      "Receipt text follows the shared-workspace spec agent-collaboration · 回执格式：归属 + 结论 + 情况 + 验证（受阻时加一行「问题：需要谁决策什么」），不粘贴大段内容。",
      "To read another session use lifeos_session_read with an explicit agent + sessionId — never guess ids.",
      "Do not pass large content through the message body. Write a handoff document to the target agent's task directory, then send a short message with the path.",
      "Before creating a new session, call lifeos_session_list and pick an idle session of the target agent when one fits — do not pile up new sessions when an existing one can continue the work.",
    ],
    parameters: sendParameters,
    async execute(toolCallId, params, _signal, onUpdate) {
      /*
       * 六步校验链（协议 §3.7 · 04 §2.5）：形状 → agent → project → feature → task → session。
       * 顺序有理由：不知道 agent 在不在，说"feature 不对"是误导；不知道 feature 存在，判不了 task 归属。
       */
      // ① 形状：session.kind 与配套字段；back 在一切派活校验之前分叉（回执不是派活）
      if (params.session.kind === "back") {
        return await deliverBackReceipt(ctx, toolCallId, params.message, onUpdate);
      }
      const explicitSessionId = params.session.kind === "id" ? params.session.sessionId?.trim() : undefined;
      if (params.session.kind === "id" && (explicitSessionId === undefined || explicitSessionId === "")) {
        throw new Error("invalid_request: session.kind='id' 时必须给 session.sessionId（或改用 kind='new'）");
      }
      // 派活（new/id）的必填参数：四字段已改 Optional（back 不需要它们），缺了在这里报、且指路 back
      const targetAgent = params.agent?.trim() ?? "";
      if (targetAgent === "") {
        throw new Error("invalid_request: 派活（kind='new'/'id'）需要 agent——发回执请用 session.kind='back'（不需要 agent/projectId/featureId/task）");
      }
      const projectIdParam = params.projectId?.trim() ?? "";
      if (projectIdParam === "") throw new Error("invalid_request: 派活需要 projectId——发回执请用 session.kind='back'");
      const featureIdParam = params.featureId?.trim() ?? "";
      if (featureIdParam === "") throw new Error("invalid_request: 派活需要 featureId——发回执请用 session.kind='back'");
      if (params.task === undefined) throw new Error("invalid_request: 派活需要 task（四位编号）——发回执请用 session.kind='back'");
      /*
       * ①b 目标不能是【当前正在互动的 session】（用户 2026-12-04 拍板：self 限制在 session 层，不在 agent 层）。
       *
       * 为什么：我正在这个窗口里跟用户说话；把消息发回这个窗口 = 在自己的窗口里再发话，
       * 会跟当前正在跑的回合打架（同一会话同一时刻最多一轮，后端规范 2.18）。
       * 发给自己的**其他** session（包括新开一条）完全合法 —— 那正是并行事务的载体（D6）。
       * ctx.sessionId 缺失时不判（老调用/测试场景退化为不限制，与回流登记的缺失处理同一逻辑）。
       */
      if (explicitSessionId !== undefined && ctx.sessionId !== undefined
          && targetAgent === ctx.agentId && explicitSessionId === ctx.sessionId) {
        throw new Error("invalid_request: 目标 session 是当前正在互动的会话——不能在自己的窗口里再发消息；发给自己的其他 session（或新开一条）都可以");
      }
      const taskIds: string[] = params.task.kind === "one"
        ? [params.task.taskId?.trim() ?? ""]
        : (params.task.taskIds ?? []).map((id) => id.trim());
      if (taskIds.length === 0 || taskIds.some((id) => !/^\d{4}$/.test(id))) {
        throw new Error(`invalid_request: task 需要四位编号（kind='one' 给 taskId，kind='many' 给 taskIds 列表）`);
      }
      // ② agent
      const resolved = await resolvePeer(ctx.agentId, targetAgent);
      if (!resolved.ok) throw new Error(peerErrorText(resolved.code, targetAgent));
      // ③ project：必须是发起方可见的项目（cwd 也由它决定 —— 那是目标 Agent 的工具根）
      const cwd = await cwdOfProject(ctx.agentId, projectIdParam);
      if (!cwd.ok) throw new Error(`project_not_found: ${projectIdParam}（${cwd.message}）`);
      // ④ feature + ⑤ task：一次读，逐条核对"在该 feature 里、owner 是对端"
      const scopeVerdict = await validateScope(
        { projectId: projectIdParam, featureId: featureIdParam, taskId: taskIds[0] ?? "" },
        targetAgent,
      );
      if (!scopeVerdict.ok) throw new Error(`${scopeVerdict.code}: ${scopeVerdict.message}`);
      // ⑥ session：kind='id' 时必须真存在且属于该 agent
      if (explicitSessionId !== undefined) {
        const exists = await sessionExists(targetAgent, explicitSessionId).catch(() => false);
        if (!exists) throw new Error(`session_not_found: no session "${explicitSessionId}" under agent "${targetAgent}"`);
      }
      const peer = await peerConversation(ctx.agentId, targetAgent, projectIdParam, cwd.cwd, {
        ...(explicitSessionId !== undefined ? { sessionId: explicitSessionId } : {}),
        ...(params.session.kind === "new" ? { newSession: true } : {}),
      });
      if (!peer.ok) throw new Error(peerErrorText(peer.code, targetAgent, peer.available, explicitSessionId, peer.message));
      const taskId = taskIds[0] ?? "";
      const { sessionId } = peer.conversation;
      // send 与 ask 同一个形状（Task 0034 · P1）：拿到 sessionId 就报 + 落盘，理由见 ask 的注释。
      // 显式标注（P2-4）：理由同 ask。
      const progress: AgentToolResult<PeerToolDetails> = {
        content: [{ type: "text", text: `已交给 ${targetAgent}（会话 ${sessionId}）` }],
        details: peerProgressDetails(targetAgent, sessionId),
      };
      onUpdate?.(progress);
      appendPeerCall(ctx.sessionEntries, { toolCallId, peerSessionId: sessionId, peerAgentId: targetAgent });
      // 同一 lane 里第几条 → 标题带序号（T3：同对端多条会话时列表能区分）
      const ordinal = await laneCount(ctx.agentId, peer.conversation.agentId, ctx.projectId, taskId)
        .catch(() => 1);
      /*
       * 标题 = 「与 <发起方> 的对话」（Task 0002 补充缺陷，2026-12-06 用户实测）。
       * 会话建在**目标 Agent** 名下（createPeerConversation 的 targetAgentId），它的对端是
       * 发起方（peer 标记的 peerAgentId）——所以标题该用发起方名字。
       * 反例（修前）：resolved.name 是目标 Agent 自己的名字 → fd 名下显示「与 Frontend Developer 的对话」。
       */
      const initiatorName = ((await readAgent(ctx.agentId))?.name ?? "").trim();
      namePeerSession(
        await getSession(peer.conversation.agentId, sessionId),
        initiatorName !== "" ? initiatorName : ctx.agentId,
        peer.conversation.created ? ordinal : Math.max(1, ordinal),
      );

      /*
       * 写作用域（阶段 B）：告诉目标 Agent "你这一轮是在哪个 feature 的哪条 task 上做"。
       * 装配时 `getParts()` 读它 → 注入那条 task 的 task.md + feature 路径提示。
       * 校验已在上面做过（同一次 validateScope），这里直接写。
       */
      const targetState = await getSession(peer.conversation.agentId, sessionId);
      if (targetState !== undefined) {
        await setSessionScope(targetState.session.sessionManager, {
          projectId: projectIdParam, featureId: featureIdParam, taskId,
        }, targetAgent);
      }

      /*
       * 自动记进房间（P7-b · T-F2）**不放在这里**（reviewer 0005 · P7-b r2 的 P2-N1）：
       * 下面还有排队与占位两条路径，其中 `queueSessionInput` 失败会 `throw`。
       * 放在它们之前 = 那一刻**房间已记、消息没发** —— 正是 ask 那轮 P2-2 要避免的情形
       * （两条路径的语义必须对称；ask 那边已经挪到"确认投递之后"）。
       */

      // 重入守卫（T8）：目标正在跑 → 进**我们自己的队列**（E 阶段；不再用 Pi 的 followUp）。
      // 投递双路径收在 dispatchPeerTurn 里（Task 0054 · api 2.7：send/back/delegate 同一份）。
      const before = await peerSnapshot(peer.conversation.agentId, sessionId, taskId);
      /*
       * 回执地址随消息走（阶段 C）：`initiatorSessionId` + `callId` 写进目标会话的 turn origin。
       *
       * origin.name = **发起方自己的名字**（Task 0051 修正：原来写 `resolved.name`——那是**目标**的名字，
       * 而 origin 描述的是发起方；`speakerSection` 经 `originLabel`（name 优先）因此显示成目标的名字。
       * 实测现场：本 Task 开工这条会话显示「来自 coder」，而真正派活的是另一个 Agent）。
       */
      const selfName = ((await readAgent(ctx.agentId))?.name ?? "").trim();
      const origin = {
        kind: "agent" as const,
        agentId: ctx.agentId,
        ...(selfName !== "" ? { name: selfName } : {}),
        via: "lifeos_send",
        ...(ctx.sessionId !== undefined ? { initiatorSessionId: ctx.sessionId } : {}),
        callId: toolCallId,
      };
      const dispatched = await dispatchPeerTurn(peer.conversation.agentId, sessionId, params.message, origin, "lifeos_send");
      if ("failed" in dispatched) {
        throw new Error(`Could not queue the message for ${targetAgent}: ${dispatched.failed}`);
      }
      const queuedNow = dispatched.queued;

      /*
       * 到这里消息**确实投递了**（已排队 或 已占位起跑），才记进房间。
       * send 不像 ask 那样等整轮（它本来就是"发出去就返回"），所以这里 await 扫盘
       * 不引入"等到回合结束"的问题 —— 但仍在 `return` 前留出 `details.room`。
       */
      const hints = await attachNewSessionToRoom({
        ownerAgentId: peer.conversation.agentId,
        sessionId,
        created: peer.conversation.created,
        via: "send",
      });

      return {
        content: [{
          type: "text" as const,
          text: `Handed off to ${targetAgent} (session ${sessionId})${queuedNow ? " — it was already running, so the message is queued after its current turn" : ""}. `
            + "When it finishes it will deliver a receipt back into this conversation with session:{kind:\"back\"} — until then do not poll; "
            + "use lifeos_session_read with this session id whenever you need to check on it.",
        }],
        details: {
          agent: targetAgent, sessionId, conversationCreated: peer.conversation.created, queued: queuedNow,
          completionWillArriveIn: ctx.sessionId ?? null,
          projectId: projectIdParam, featureId: featureIdParam, taskId,
          ...(hints !== undefined ? { room: hints } : {}),
        },
      };
    },
  });

  /*
   * lifeos_delegate（Task 0054）：多子任务派发 + 单次汇合。
   * 与 lifeos_send 的分工：单个子任务用 send；一批子任务、全部完成后才要一次唤醒，用 delegate。
   * 每条 child 复用 send 的校验与投递链（api 2.7 一处实现）：resolvePeer / cwdOfProject /
   * validateScope / peerConversation / dispatchPeerTurn —— 不写第二份。
   * child 恒新会话（并行隔离：协作规范 §3「并行写各自独立 worktree」；一 child 一会话一任务边界）。
   */
  const delegateParameters = Type.Object({
    children: Type.Array(Type.Object({
      agent: Type.String({ description: "Target Life OS agent id (e.g. 'coder')." }),
      message: Type.String({ description: "The task for this child, with everything it needs to start. Do not pass large content — write handoff docs, send the path." }),
      projectId: Type.Optional(Type.String({ description: "Project for this child. Defaults to your current project." })),
      featureId: Type.Optional(Type.String({ description: "Feature this child works on. Must be paired with taskId; omit both to dispatch without a task scope." })),
      taskId: Type.Optional(Type.String({ description: "Four-digit task id. Must be paired with featureId." })),
    }), { minItems: 1, description: "One or more child dispatches (each gets its own fresh session)." }),
    roomIds: Type.Optional(Type.Array(Type.String(), { description: "Room ids (in your current project) to attach every child session to. Optional." })),
  });

  const delegate = defineTool({
    name: "lifeos_delegate",
    label: "Dispatch several children and get ONE convergence wake-up",
    description:
      "Dispatch one or more child tasks to other Life OS agents; each child gets its own fresh session and works in parallel. "
      + "The difference from lifeos_send: send = one child, its receipt interrupts you when it finishes. "
      + "delegate = N children, and you are woken exactly ONCE — a single convergence notice with every child's receipt summary, "
      + "delivered after ALL children are settled (done or failed). Child receipts are consumed by the ledger, not delivered to you one by one. "
      + "Each child must name agent (+ optional projectId; featureId/taskId must be paired if given). "
      + "You get back a callId and the per-child dispatch status; a failed child is listed with its reason — retry it with lifeos_send if needed. "
      + "When a child finishes it calls lifeos_send(kind=back) as usual; the ledger settles it silently. "
      + "Do not poll children while waiting — the convergence notice will arrive in this conversation. "
      + "IMPORTANT: do not pass large content in messages; write handoff documents and send paths.",
    promptSnippet: "Dispatch multiple child tasks; you are woken once with all receipts when every child settles",
    promptGuidelines: [
      "Use lifeos_delegate for multi-child work where you want ONE wake-up instead of one per child; use lifeos_send for a single child.",
      "Do not poll delegated children; the convergence notice (all receipt summaries) arrives in your conversation when every child is done or failed.",
      "A failed child (bad feature/task/agent, or a dispatch error) is listed in the delegate result with its reason — retry that one with lifeos_send.",
      "Circular-dispatch guard: if a child agent currently waits on you (it delegated to you and is unsettled), delegating back to it is rejected — wait for the convergence notice first.",
    ],
    parameters: delegateParameters,
    async execute(toolCallId, params, _signal, onUpdate) {
      /*
       * 汇合通知要投回发起方会话——没有会话上下文的 delegate 等于 send×N（丢失"单次汇合"承诺），
       * 所以这里比 send 更严格：sessionId 必须存在。
       */
      if (ctx.sessionId === undefined || ctx.sessionId === "") {
        throw new Error("invalid_request: delegate 需要会话上下文（sessionId 缺失）——汇合通知要投回你的会话；请在你自己的会话里调用");
      }
      const selfName = ((await readAgent(ctx.agentId))?.name ?? "").trim();
      const callId = newCallId();
      const nowIso = () => new Date().toISOString();
      const children: DelegateChild[] = [];
      const report: string[] = [];
      for (const [index, spec] of params.children.entries()) {
        const childCallId = `${toolCallId}#${index + 1}`;
        const childAgent = spec.agent?.trim() ?? "";
        const childProject = spec.projectId?.trim() !== "" && spec.projectId?.trim() !== undefined ? spec.projectId.trim() : ctx.projectId;
        const featureId = spec.featureId?.trim() ?? "";
        const taskId = spec.taskId?.trim() ?? "";
        // 失败收集：单个 child 校验/投递失败不中断整个 delegate——部分成功是正常形态，失败如实列出（task-brief D3）。
        const failChildSpec = (reason: string) => {
          children.push({
            callId: childCallId, childAgentId: childAgent, childSessionId: "",
            projectId: childProject, featureId, taskId, status: "failed", reason, receiptAt: nowIso(),
          });
          report.push(`- ❌ ${childAgent}: ${reason}`);
        };
        if (childAgent === "") {
          failChildSpec("agent 缺失——每条 child 都要写目标 agent id");
          continue;
        }
        if ((featureId === "") !== (taskId === "")) {
          failChildSpec(`featureId/taskId 必须成对给出（现在 featureId=${featureId === "" ? "缺" : "有"}，taskId=${taskId === "" ? "缺" : "有"}）；要么都给，要么都不给（无 scope 派发）`);
          continue;
        }
        // ② agent / ③ project / ④⑤ scope——与 send 同一套函数（api 2.7）
        const resolved = await resolvePeer(ctx.agentId, childAgent);
        if (!resolved.ok) {
          failChildSpec(peerErrorText(resolved.code, childAgent));
          continue;
        }
        const cwd = await cwdOfProject(ctx.agentId, childProject);
        if (!cwd.ok) {
          failChildSpec(`project_not_found: ${childProject}（${cwd.message}）`);
          continue;
        }
        if (featureId !== "") {
          const scopeVerdict = await validateScope({ projectId: childProject, featureId, taskId }, childAgent);
          if (!scopeVerdict.ok) {
            failChildSpec(`${scopeVerdict.code}: ${scopeVerdict.message}`);
            continue;
          }
        }
        // 循环依赖（task-brief D4 · 1 层）：目标正等你（它派给你的 open call 未结）时再派它 = 环，报错给人。
        // 已知局限（02-design §4）：跨项目不覆盖、≥3 节点环不覆盖（全图 BFS 登记 todo）。
        const ledger = await readCalls(ctx.projectId);
        if (delegateSelfLoopOf(ledger.calls, ctx.agentId, childAgent)) {
          failChildSpec(`循环依赖：${childAgent} 名下有一条未结的 call 派给了你——你再派它会形成环。先等它的汇合通知，或用 lifeos_session_read 查它的进度`);
          continue;
        }
        // ⑥ 派发：恒新会话（并行隔离），投递与 send 同一套 dispatchPeerTurn
        const peer = await peerConversation(ctx.agentId, childAgent, childProject, cwd.cwd, { newSession: true });
        if (!peer.ok) {
          failChildSpec(peerErrorText(peer.code, childAgent, peer.available, undefined, peer.message));
          continue;
        }
        const { sessionId } = peer.conversation;
        if (featureId !== "") {
          const targetState = await getSession(childAgent, sessionId);
          if (targetState !== undefined) {
            await setSessionScope(targetState.session.sessionManager, { projectId: childProject, featureId, taskId }, childAgent);
          }
        }
        const origin: TurnOrigin = {
          kind: "agent",
          agentId: ctx.agentId,
          ...(selfName !== "" ? { name: selfName } : {}),
          via: "lifeos_delegate",
          initiatorSessionId: ctx.sessionId,
          callId: childCallId,
        };
        const dispatched = await dispatchPeerTurn(childAgent, sessionId, spec.message, origin, "lifeos_delegate");
        if ("failed" in dispatched) {
          failChildSpec(`投递失败：${dispatched.failed}`);
          continue;
        }
        children.push({
          callId: childCallId, childAgentId: childAgent, childSessionId: sessionId,
          projectId: childProject, featureId, taskId, status: "open", dispatchedAt: nowIso(),
        });
        report.push(`- ✅ ${childAgent} → 新会话 ${sessionId}${featureId !== "" ? `（${featureId}/${taskId}）` : ""}${dispatched.queued ? "（排队）" : ""}`);
        // 自动记进房间（与 send 同一钩子，via=delegate）；显式 roomIds 逐个 attach
        await attachNewSessionToRoom({ ownerAgentId: childAgent, sessionId, created: peer.conversation.created, via: "delegate" });
        for (const roomId of params.roomIds ?? []) {
          const attached = await attachSession(ctx.projectId, roomId, {
            agentId: childAgent, sessionId, via: "delegate", addedBy: ctx.agentId, peerAgentId: ctx.agentId,
          });
          if (!attached.ok) report.push(`  ⚠️ 房间 ${roomId} 关联失败（${attached.message}）——派发已生效，房间里看不到这条会话`);
        }
      }
      const call: DelegateCall = {
        id: callId,
        parentAgentId: ctx.agentId,
        parentSessionId: ctx.sessionId,
        projectId: ctx.projectId,
        children,
        createdAt: nowIso(),
        ...(params.roomIds !== undefined && params.roomIds.length > 0 ? { roomId: params.roomIds[0] } : {}),
      };
      /*
       * 账本必须在 children 已投递之后写吗？不——先登记后投递会丢"实际投递结果"，
       * 先投递后登记的话，登记失败（极端：盘满）会让核销匹配不到 call → child 回执退化成普通 back
 * （逐条打断，丢"单次汇合"承诺但不丢消息）。这个降级必须大声说出来，不能静默。
       */
      try {
        await registerCall(ctx.projectId, call);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        void log.error("agent-tools", "lifeos_delegate", `账本写入失败（call ${callId}）——核销/汇合链不可用`, {
          details: { callId, message },
        });
        report.push(`⚠️ 账本写入失败（${message}）：子任务已投递，但回执将逐条直达（没有单次汇合）；请把 callId ${callId} 报给用户排查磁盘。`);
      }
      const dispatchedCount = children.filter((c) => c.status === "open").length;
      const failedCount = children.length - dispatchedCount;
      const summaryLine = dispatchedCount === children.length
        ? `已派发 ${dispatchedCount}/${children.length} 个子任务（call ${callId}，各自新会话）。`
        : `已派发 ${dispatchedCount}/${children.length} 个子任务（call ${callId}），${failedCount} 条失败（原因见下）。`;
      const convergenceLine = dispatchedCount > 0
        ? "全部完成后系统会向本会话发一次汇合通知（含全部子任务回执摘要）——在那之前不要轮询单个 child。"
        : "没有任何一条投递成功——没有汇合可等；请根据失败原因修正后重派（用 lifeos_send 或重新 delegate）。";
      onUpdate?.({
        content: [{ type: "text", text: `delegate（call ${callId}）：${dispatchedCount} 投递 / ${failedCount} 失败` }],
        details: { callId, dispatched: dispatchedCount, failed: failedCount },
      });
      return {
        content: [{ type: "text", text: `${summaryLine}\n${convergenceLine}\n${report.join("\n")}` }],
        details: {
          callId,
          children: children.map((c) => ({
            agent: c.childAgentId, sessionId: c.childSessionId, status: c.status,
            ...(c.reason !== undefined ? { reason: c.reason } : {}),
          })),
          ...(params.roomIds !== undefined && params.roomIds.length > 0 ? { roomIds: params.roomIds } : {}),
        },
      };
    },
  });

  /**
   * 媒体目录（Task 0016 · P1）：**不返回图片，只返回可用的 id 与关键词**。
   *
   * 为什么非要这么做：让 Agent"读图选图"会按 4800 字符/张烧上下文
   *（`pi/packages/ai/src/utils/estimate.ts:16`），选一张烧一次；而它真正需要的只是**编号与语义**。
   */
  const mediaCatalog = defineTool({
    name: "lifeos_media_catalog",
    label: "Search the Life OS media library",
    description:
      "Search the local media library for avatar candidates or emoji/sticker images. "
      + "Returns ids, packs, keywords, source and license — never the image bytes, so nothing is added to the model context. "
      + "Use it when you need to pick an avatar or find the shortcode of a feeling to send.",
    promptSnippet: "Search avatar/emoji assets by keyword (no image bytes)",
    promptGuidelines: [
      "Prefer this over reading image files: reading an image costs ~4800 chars of context each, this costs a few lines of text.",
      "For an avatar, search kind=avatar, then set it with lifeos_media_avatar_set using the returned id — never read the image first.",
      "For a feeling, search kind=emoji and reply with the asset id wrapped in colons (e.g. :blush:) — the UI renders the image.",
    ],
    parameters: Type.Object({
      kind: Type.Optional(Type.String({ description: "avatar | emoji. Omit for both." })),
      query: Type.Optional(Type.String({ description: "Keywords, Chinese or English (e.g. 猫 / calm / 开心). Space-separated terms are ANDed." })),
      pack: Type.Optional(Type.String({ description: "Restrict to one asset pack (e.g. dicebear-shapes)." })),
      limit: Type.Optional(Type.Number({ description: "Max results (default 20)." })),
    }),
    async execute(_toolCallId, params) {
      const kind = params.kind;
      if (kind !== undefined && kind !== "avatar" && kind !== "emoji") throw new Error("kind must be avatar or emoji");
      const catalog = await readCatalog(resolveHome());
      const items = searchEntries(catalog, {
        ...(params.query !== undefined ? { query: params.query } : {}),
        ...(kind !== undefined ? { kind: kind as "avatar" | "emoji" } : {}),
        ...(params.pack !== undefined ? { pack: params.pack } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
      if (items.length === 0) {
        return {
          content: [{ type: "text" as const, text: `No media matched. Library currently holds ${catalog.entries.length} entries — ask the user to seed it with \`pnpm media:seed\` if that is unexpected.` }],
          details: { items: [] as MediaEntry[], total: catalog.entries.length },
        };
      }
      const lines = items.map((entry) =>
        `- ${entry.id} [${entry.kind}/${entry.pack}] ${entry.keywords.slice(0, 8).join(", ")} (${entry.license})`);
      return {
        content: [{ type: "text" as const, text: `Media matches (${items.length}/${catalog.entries.length}):\n${lines.join("\n")}` }],
        details: { items, total: catalog.entries.length },
      };
    },
  });

  /**
   * 把库里的一件素材设成某个 Agent 的头像（Task 0016 · P1）。
   *
   * 与 HTTP 上传调**同一个** `setAgentAvatar()`：文件 + agent.json + 广播只有一处实现。
   * 模型只传两个 id，图片字节全程不经过上下文。
   */
  const mediaAvatarSet = defineTool({
    name: "lifeos_media_avatar_set",
    label: "Set an agent avatar from the media library",
    description:
      "Set an agent's avatar to an image already in the local media library. "
      + "Writes agents/<id>/avatar/avatar.<ext>, updates agent.json and broadcasts agents_changed so every open tab swaps the image immediately. "
      + "The image bytes never enter the model context. Defaults to your own agent when agentId is omitted.",
    promptSnippet: "Set an agent avatar from a library asset id",
    promptGuidelines: [
      "Find the asset with lifeos_media_catalog first; do not read the image itself.",
      "Omit agentId to change your own avatar; pass another agent id only when the user asked for it.",
    ],
    annotations: { destructiveHint: false, readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({
      mediaId: Type.String({ description: "Asset id from lifeos_media_catalog (e.g. 'calm-otter')." }),
      agentId: Type.Optional(Type.String({ description: "Target agent id; defaults to the current agent." })),
    }),
    async execute(_toolCallId, params) {
      if (!isMediaId(params.mediaId)) throw new Error(`Invalid media id: ${params.mediaId}`);
      const catalog = await readCatalog(resolveHome());
      const entry = findEntry(catalog, params.mediaId);
      if (entry === undefined) throw new Error(`No media ${params.mediaId}. Use lifeos_media_catalog to find an id.`);
      if (entry.kind !== "avatar") throw new Error(`${params.mediaId} is an ${entry.kind} asset, not an avatar.`);
      const buffer = await readMediaBytes(resolveHome(), entry);
      if (buffer === undefined) throw new Error(`Media ${params.mediaId} is registered but its file is missing; re-seed the library.`);
      const target = params.agentId !== undefined && params.agentId !== "" ? params.agentId : ctx.agentId;
      const written = await setAgentAvatar(target, buffer);
      if (!written.ok) throw new Error(written.message);
      return {
        content: [{ type: "text" as const, text: `Avatar of ${target} is now ${entry.id} (${entry.keywords.slice(0, 4).join(", ")}).` }],
        details: { agentId: target, mediaId: entry.id, avatar: written.avatar },
      };
    },
  });

  const agentList = defineTool({
    name: "lifeos_agent_list",
    label: "List Life OS agents",
    description:
      "List the Life OS agents you can talk to (id, name, description, archived). "
      + "Use it before lifeos_ask / lifeos_send when you are not sure the target id exists.",
    promptSnippet: "List the Life OS agents (id + name) you can message",
    promptGuidelines: ["Use the `id` field as the `agent` argument of lifeos_ask / lifeos_send, not the display name."],
    parameters: Type.Object({}),
    async execute() {
      const items = await listPeerAgents(ctx.agentId);
      const lines = items.map((item) =>
        `- ${item.id} — ${item.name}${item.archived ? " (archived)" : ""}${item.description !== undefined ? `：${item.description}` : ""}`);
      return {
        content: [{ type: "text" as const, text: lines.length > 0 ? `Agents you can message (use the id):\n${lines.join("\n")}` : "No other agents exist yet." }],
        details: { items },
      };
    },
  });

  const askList = defineTool({
    name: "lifeos_ask_list",
    label: "List your peer conversations",
    description:
      "List the conversations you already have with other agents. "
      + "Shows sessionId, peer id/name, the task that owns the lane, message count, last activity and whether it is running. "
      + "Use it to find the sessionId to continue a specific conversation, or to see what you already discussed.",
    promptSnippet: "List your existing agent-to-agent conversations (with sessionIds)",
    promptGuidelines: ["Pass `agent` to narrow to one target; pass `includeAllTasks` to see conversations started from other tasks too."],
    parameters: Type.Object({
      agent: Type.Optional(Type.String({ description: "Only list conversations with this agent id." })),
      includeAllTasks: Type.Optional(Type.Boolean({ description: "Include conversations started from other tasks (default: only the current task's lane)." })),
    }),
    async execute(_toolCallId, params) {
      const taskId = currentTaskId();
      const targets = params.agent !== undefined
        ? [{ id: params.agent, name: params.agent }]
        : (await listPeerAgents(ctx.agentId)).map((item) => ({ id: item.id, name: item.name }));
      const rows: Array<Record<string, unknown>> = [];
      const lines: string[] = [];
      for (const target of targets) {
        const sessions = await listPeerSessions(ctx.agentId, target.id, ctx.projectId);
        for (const entry of sessions) {
          const laneTask = entry.marker.initiatorTaskId;
          const sameLane = laneTask === undefined || taskId === undefined || laneTask === taskId;
          if (params.includeAllTasks !== true && !sameLane) continue;
          const title = await peerSessionTitle(target.id, entry.sessionId);
          rows.push({
            sessionId: entry.sessionId, peerAgentId: target.id, peerName: target.name,
            initiatorTaskId: laneTask ?? null, title: title ?? null, messages: entry.messages,
            updatedAt: new Date(entry.updatedAtMs).toISOString(), running: entry.running, sameLane,
          });
          lines.push(
            `- ${entry.sessionId} · ${target.name}${laneTask !== undefined ? ` · task ${laneTask}` : ""}`
            + `${title !== undefined ? ` · ${title}` : ""} · ${entry.messages} msgs${entry.running ? " · running" : ""}`);
        }
      }
      return {
        content: [{
          type: "text" as const,
          text: lines.length > 0
            ? `Your peer conversations${params.includeAllTasks === true ? " (all tasks)" : ` (task ${taskId ?? "(none)"})`}:\n${lines.join("\n")}`
            : "No peer conversations for this selection yet.",
        }],
        details: { items: rows },
      };
    },
  });

  /**
   * 检视状态总览（P4）——**Agent 的入口**：检视对象在哪、有多少改动、几条等我。
   *
   * 用户 2026-11-07："我们做检视模式的工具，把工具给到 agent，然后 agent 能知道怎么查询有哪些检视意见，怎么回复。"
   * 所以这个工具的输出**必须能直接促成下一步**：给出文件样本、线程 id、等待方统计，并点名用哪个工具继续。
   * 业务在 `src/review-overview.ts`（聚合，不新增规则），这里只是外壳（backend 2.6）。
   */
  const reviewState = defineTool({
    name: "lifeos_review_state",
    label: "Read Life OS review state",
    description:
      "Overview of the review mode for a task: where the reviewed sources are (project worktree + task documents), how many files "
      + "changed with +/- counts, and how many comment threads exist per state and per waiting side. Start here when the user says "
      + "'review my task', 'what did I annotate', or 'what do I still owe you'. Then use lifeos_review_comments for full text, "
      + "lifeos_review_comment_reply to answer a thread, lifeos_review_comment_resolve to close one you raised.",
    promptSnippet: "Read the review state of a task (sources, changes, comment counts)",
    promptGuidelines: [
      "Call lifeos_review_state first when review mode comes up; it tells you where the diff is and what is waiting for you.",
      "It only summarises: use lifeos_review_comments for the full comment text and replies.",
      "Threads the user raised can only be closed by the user: reply in them instead of resolving.",
    ],
    parameters: Type.Object({
      taskId: Type.String({ description: "Task number (e.g. '0010'); the full directory name is also accepted." }),
    }),
    async execute(_toolCallId, params) {
      const taskDir = await resolveTaskDir(ctx, params.taskId.trim());
      if (taskDir === undefined) throw new Error(`No task ${params.taskId} in this project. Use lifeos_task_list to see the available tasks.`);
      const overview = await reviewOverviewOf(taskDir, params.taskId.trim());
      return {
        content: [{ type: "text" as const, text: formatReviewOverview(overview) }],
        details: { overview },
      };
    },
  });

  /**
   * 打开某个 Task 的检视面板（D32）：让 Agent 主动把用户带到"这个 Task 的改动"面前。
   *
   * 用户 2026-11-08："这里要做 agent 的触发检视模式，也差不多是这样，总得让 agent 知道该检视啥东西才行。"
   * 语义：写一条 `review_open` 事件（带 taskDir），前端收到就打开面板并切到该 Task。
   * **和用户自己点按钮走同一条路径**——都落到"某个 Task 的检视对象"，不做第二套。
   */
  const reviewOpen = defineTool({
    name: "lifeos_review_open",
    label: "Open the review panel for a task",
    description:
      "Open the review panel on a task's changes so the user can look at them. The panel shows both sources of that task: "
      + "the project worktree (code) and the task's own documents under ~/.lifeos. Use it when the user says "
      + "'show me what I changed', or after you finish a piece of work and want them to review it.",
    promptSnippet: "Open the review panel on a task's changes",
    promptGuidelines: [
      "Call lifeos_review_open with the task id (e.g. '0010') after delivering work the user should look at.",
      "The panel is per task; it always shows both the worktree and the task documents — you do not pick a path.",
      "Do not also paste the diff into the chat: the panel is the place to read it.",
    ],
    parameters: Type.Object({
      taskId: Type.String({ description: "Task number (e.g. '0010'); the full directory name is also accepted." }),
    }),
    async execute(_toolCallId, params) {
      const taskDir = await resolveTaskDir(ctx, params.taskId.trim());
      if (taskDir === undefined) throw new Error(`No task ${params.taskId} in this project. Use lifeos_task_list to see the available tasks.`);
      const taskId = /^(\d{4})/.exec(taskDir.split("/").pop() ?? "")?.[1] ?? params.taskId.trim();
      broadcast({ type: "review_open", taskId, taskDir, agentId: ctx.agentId, projectId: ctx.projectId });
      return {
        content: [{ type: "text" as const, text: `Asked the UI to open the review panel for task ${taskId} (${taskDir}).` }],
        details: { taskId, taskDir },
      };
    },
  });

  /**
   * 读某个 Task 的检视评论（S4-c）。
   *
   * 为什么这个工具存在：**Agent 不需要看界面**，但不能不知道"用户/别的 Agent 在 diff 上说了什么"。
   * 评论绑 taskId（不绑对话，D22 / Gerrit 的 Change-Id 范式），所以任何会话都能读。
   */
  const reviewComments = defineTool({
    name: "lifeos_review_comments",
    label: "Read Life OS review comments",
    description:
      "Read the review comments (threads) left on a task's diff. Comments are bound to the task (not to any conversation), "
      + "so any agent can read them. Returns author, location (path + line range), tone marks, state, awaiting, the root body "
      + "and every reply (who said what, and when). "
      + "Use it when the user says 'look at my review comments' / 'check what I annotated', and to find the threads you still owe an answer to.",
    promptSnippet: "Read the review comment threads on a task's diff",
    promptGuidelines: [
      "Use lifeos_review_comments when the user refers to review comments/annotations they or another agent left.",
      "Pass taskId (e.g. 0010). The current task's id is usually what they mean; if unsure, ask or call lifeos_task_list.",
      "Pass pendingForMe:true to get only the unresolved threads that wait for you (or for nobody yet) — that is your review TODO list.",
    ],
    parameters: Type.Object({
      taskId: Type.String({ description: "Task number (e.g. '0010'); the full directory name is also accepted." }),
      pendingForMe: Type.Optional(Type.Boolean({ description: "Only unresolved threads that wait for this agent (or nobody yet). This is the review TODO list." })),
      state: Type.Optional(Type.String({ description: "Filter by state: draft / open / resolved." })),
    }),
    async execute(_toolCallId, params) {
      const taskDir = await resolveTaskDir(ctx, params.taskId.trim());
      if (taskDir === undefined) throw new Error(`No task ${params.taskId} in this project. Use lifeos_task_list to see the available tasks.`);
      const all = await readComments(taskDir);
      let comments = all;
      if (params.state === "draft" || params.state === "open" || params.state === "resolved") {
        comments = comments.filter((c) => c.state === params.state);
      }
      if (params.pendingForMe === true) {
        // 未闭环 = 我的待办（用户在 2026-11-05 明确："他有很多还没闭环的，那只是他的 TODO"）
        comments = pendingFor(comments, "agent");
      }
      if (comments.length === 0) {
        return { content: [{ type: "text" as const, text: `No review comments on task ${params.taskId} match.` }], details: { comments: [] } };
      }
      const lines = comments.map((c) => {
        const where = c.anchor.start === c.anchor.end ? `L${c.anchor.start}` : `L${c.anchor.start}-L${c.anchor.end}`;
        const tone = c.marks.length > 0 ? ` [${c.marks.join(",")}]` : "";
        const body = c.body === "" ? "(no text)" : c.body;
        const head = `- ${c.id} ${c.anchor.path}:${where} (${c.anchor.side})${tone} by ${c.author.kind}:${c.author.id} · ${c.state}`
          + `${c.awaiting === null ? "" : ` · waiting for ${c.awaiting}`}`;
        // 回复必须带出来：Agent 要看的正是“前一个人说了什么、我答过什么”
        const replies = c.replies.map((r) => `    ↳ ${r.author.kind}:${r.author.id}: ${r.body}`);
        return [head, `  ${body}`, ...replies].join("\n");
      });
      return {
        content: [{ type: "text" as const, text: `${comments.length} review thread(s) on task ${params.taskId}:\n${lines.join("\n")}` }],
        details: { comments },
      };
    },
  });

  /**
   * 写一条检视评论（S4-c）。业务在 `src/review-comments.ts`，这里只是外壳（backend 2.6）。
   * 作者固定为**当前 Agent**（`ctx.agentId`）——这样用户在前端能分辨"这是哪个 Agent 提的"。
   */
  const reviewCommentAdd = defineTool({
    name: "lifeos_review_comment_add",
    label: "Add a Life OS review comment",
    description:
      "Add a review comment on a task's diff at a file/line range. The author is this agent (the user sees which agent wrote it). "
      + "Bound to the task, not to this conversation. Tone marks are optional: query / critic / praise / agree / archive / todo.",
    promptSnippet: "Add a review comment on a task's diff at file:line",
    promptGuidelines: [
      "Review comments are for pointing at specific code: always give path + line range (side is old/new).",
      "Do not paraphrase the user; write what YOU think about that code, and pick a tone mark.",
    ],
    parameters: Type.Object({
      taskId: Type.String({ description: "Task number (e.g. '0010'); the full directory name is also accepted." }),
      source: Type.String({ description: "'worktree' (project code) or 'lifeos' (the task's own documents)." }),
      path: Type.String({ description: "File path relative to the source root, e.g. 'README.md'." }),
      side: Type.String({ description: "Which side of the diff: 'old' (removed) or 'new' (added/context)." }),
      start: Type.Number({ description: "First line (1-based)." }),
      end: Type.Number({ description: "Last line (1-based; same as start for a single line)." }),
      body: Type.String({ description: "The comment text." }),
      marks: Type.Optional(Type.Array(Type.String(), { description: "Optional tone marks." })),
    }),
    async execute(_toolCallId, params) {
      const taskDir = await resolveTaskDir(ctx, params.taskId.trim());
      if (taskDir === undefined) throw new Error(`No task ${params.taskId} in this project. Use lifeos_task_list to see the available tasks.`);
      if (params.source !== "worktree" && params.source !== "lifeos") throw new Error("source must be 'worktree' or 'lifeos'");
      if (params.side !== "old" && params.side !== "new") throw new Error("side must be 'old' or 'new'");
      if (!Number.isFinite(params.start) || !Number.isFinite(params.end) || params.start < 1 || params.end < 1) {
        throw new Error("start/end must be 1-based line numbers (>= 1)");
      }
      const saved = await upsertComment(taskDir, {
        taskId: params.taskId.trim(),
        author: { kind: "agent", id: ctx.agentId },
        anchor: {
          source: params.source,
          path: params.path,
          side: params.side,
          start: params.start,
          end: params.end,
        },
        body: params.body,
        marks: params.marks ?? [],
        state: "open",
        origin: { kind: "agent-tool", ...(ctx.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}) },
      });
      return {
        content: [{ type: "text" as const, text: `Added review comment ${saved.id} on ${saved.anchor.path}:L${saved.anchor.start}${saved.anchor.end === saved.anchor.start ? "" : `-L${saved.anchor.end}`}.` }],
        details: { comment: saved },
      };
    },
  });

  /**
   * 回复一条已有评论（S4-h · A23）——**Agent 闭环后"说明他怎么闭环"的入口**。
   *
   * 用户 2026-11-05："Agent 去闭环了，他肯定要回复一下他是怎么闭环的，然后我们再去查看，再把这个评论给关掉。"
   * 所以：回复 → `awaiting` 自动变成 user（交棒给用户去看、去关）；关闭权限不变（Agent 关不了用户的评论）。
   */
  const reviewCommentReply = defineTool({
    name: "lifeos_review_comment_reply",
    label: "Reply to a Life OS review comment",
    description:
      "Reply inside an existing review thread (the comment id comes from lifeos_review_comments). The reply is written with this agent as author, "
      + "and the thread's `awaiting` flips to the other side: after an agent replies, the user is expected to read and close it. "
      + "Resolved threads cannot be replied to — reopen first.",
    promptSnippet: "Reply inside a review thread (say how you closed it)",
    promptGuidelines: [
      "After you act on a review comment, reply in its thread to say what you changed and where (file:line or commit/subject) — the user reads that before closing.",
      "Do not open a new comment to answer an existing one: use lifeos_review_comment_reply with the thread id.",
      "You cannot close a comment the user opened (only its author or the user can); leave it for the user.",
    ],
    parameters: Type.Object({
      taskId: Type.String({ description: "Task number (e.g. '0010'); the full directory name is also accepted." }),
      id: Type.String({ description: "Thread (comment) id, from lifeos_review_comments." }),
      body: Type.String({ description: "The reply text: what you did, and where." }),
    }),
    async execute(_toolCallId, params) {
      const taskDir = await resolveTaskDir(ctx, params.taskId.trim());
      if (taskDir === undefined) throw new Error(`No task ${params.taskId} in this project. Use lifeos_task_list to see the available tasks.`);
      const updated = await addReply(taskDir, params.id.trim(), { author: { kind: "agent", id: ctx.agentId }, body: params.body });
      return {
        content: [{ type: "text" as const, text: `Replied in thread ${updated.id} (${updated.replies.length} repl${updated.replies.length === 1 ? "y" : "ies"}). Waiting for: ${updated.awaiting ?? "nobody"}.` }],
        details: { comment: updated },
      };
    },
  });

  /**
   * 关闭（或重开）一条评论（S4-h · A23）——只在**你是提出者**或**用户本人**时成功（D24）。
   * 服务端 403 会如实报错，Agent 应该如实转告用户（而不是换个说法假装成功）。
   */
  const reviewCommentResolve = defineTool({
    name: "lifeos_review_comment_resolve",
    label: "Close or reopen a Life OS review comment",
    description:
      "Close (resolved=true) or reopen (resolved=false) a review thread. Permission: only the comment's author or the user can close it — "
      + "an agent cannot close a comment the user raised (reply in it instead).",
    promptSnippet: "Close or reopen a review thread (author or user only)",
    promptGuidelines: [
      "Close only threads you raised yourself. For threads the user raised, reply and let the user close them.",
      "If the server answers 403, tell the user plainly that only they can close it.",
    ],
    parameters: Type.Object({
      taskId: Type.String({ description: "Task number (e.g. '0010'); the full directory name is also accepted." }),
      id: Type.String({ description: "Thread (comment) id, from lifeos_review_comments." }),
      resolved: Type.Optional(Type.Boolean({ description: "true = close (default), false = reopen." })),
    }),
    async execute(_toolCallId, params) {
      const taskDir = await resolveTaskDir(ctx, params.taskId.trim());
      if (taskDir === undefined) throw new Error(`No task ${params.taskId} in this project. Use lifeos_task_list to see the available tasks.`);
      const target = params.resolved === false ? "open" : "resolved";
      const updated = await setCommentState(taskDir, params.id.trim(), target, { kind: "agent", id: ctx.agentId });
      if (updated === undefined) throw new Error(`No review comment ${params.id} on task ${params.taskId}.`);
      return {
        content: [{ type: "text" as const, text: `Thread ${updated.id} is now ${updated.state}.` }],
        details: { comment: updated },
      };
    },
  });

  /* ────────────────────── 房间（Task 0034 · P7-a）──────────────────────
   *
   * 房间是**上层管理与展示概念**，对话本身发生在各自的 session 里（`08-房间模型.md` §1）。
   * 所以这些工具只回答"谁参与、根在哪、关联了哪些 session"，**不产生任何消息**。
   *
   * 入住率最高的两个是 `lifeos_room_get`（看全貌）与 `lifeos_room_sessions`（看和我相关的）。
   */
  /**
   * 房间里正在跑的 session（`agentId\u0000sessionId`）。
   *
   * 返回**数组**而不是 Set（reviewer 0005 · P7-a 的 FYI-2）：Set 进 `details` 会被
   * `JSON.stringify` 变成 `{}`（模型看 content 没问题，但任何消费 `details.running` 的下游拿到空对象）。
   * 内部判定仍用 Set（`has()` 是 O(1)），只在出口转一次。
   */
  const runningSessionsOf = async (room: Room): Promise<string[]> => {
    const out: string[] = [];
    for (const s of room.sessions) if (isRunning(s.agentId, s.sessionId)) out.push(`${s.agentId}\u0000${s.sessionId}`);
    return out;
  };
  const runningKeys = (running: readonly string[]): Set<string> => new Set(running);

  /** 房间的人读摘要（`room_get` 的 content）。 */
  const roomSummary = (room: Room, running: readonly string[]): string => {
    const keys = runningKeys(running);
    return [
      `Room ${room.id} "${room.title}" · project ${room.projectId}`,
      `Root: ${room.root.agentId} / ${room.root.sessionId}`,
      `Members: ${room.members.map((m) => `${m.agentId}(${m.role})`).join(", ")}`,
      `Sessions (${room.sessions.length}):`,
      ...room.sessions.map((s) => `  - ${s.sessionId} · ${s.agentId} · ${s.via}${keys.has(`${s.agentId}\u0000${s.sessionId}`) ? " · running" : ""}`),
    ].join("\n");
  };

  const roomCreate = defineTool({
    name: "lifeos_room_create",
    label: "Create a room (group chat)",
    description:
      "Create a room: a set of participants (you + other agents) plus a root session. "
      + "Rooms are an **upper-layer management/view concept** — conversations still happen in each session; a room produces no messages. "
      + "A fresh root session is always created for the room (never your current session). The project is FIXED at creation (create a new room to use another project). "
      + "Use it when the user agrees to pull other agents into the current work, or when you decide to orchestrate several agents yourself.",
    promptSnippet: "Create a room: participants + root session (project is fixed)",
    promptGuidelines: [
      "Confirm the participant list with the user before creating a room unless they already told you.",
      "Any agent can create a room — you do not need the user to be present.",
      "The room's project cannot change afterwards; create a new room instead.",
    ],
    parameters: Type.Object({
      title: Type.String({ description: "Room title (human-readable; the id is opaque and stable)." }),
      projectId: Type.String({ description: "Global project id (defaults are NOT applied — pass the project this work belongs to). Fixed after creation." }),
      members: Type.Array(Type.String(), { description: "Agent ids to include. You are always included; at least one other agent is required." }),
    }),
    async execute(_toolCallId, params) {
      // root session 恒新建（2026-12-06 架构师拍板）：不再复用调用者当前会话
      const result = await createRoom({
        title: params.title,
        projectId: params.projectId,
        members: params.members,
        caller: { agentId: ctx.agentId },
      });
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      const room = result.room;
      return {
        content: [{ type: "text" as const, text:
          `Created room ${room.id} "${room.title}" under project ${room.projectId}.\n`
          + `Root: ${room.root.agentId} / ${room.root.sessionId}\n`
          + `Members: ${room.members.map((m) => `${m.agentId}(${m.role})`).join(", ")}` }],
        details: { room },
      };
    },
  });

  const roomGet = defineTool({
    name: "lifeos_room_get",
    label: "Read a room",
    description:
      "Read a room: participants, root session, attached sessions, and which sessions are running right now. "
      + "Read-only — it does not produce messages or wake anyone.",
    promptSnippet: "Read a room (participants / root / sessions / who is running)",
    parameters: Type.Object({
      roomId: Type.String({ description: "Room id (e.g. r-k8m2vx4qa9bd)." }),
      projectId: Type.String({ description: "Global project id the room lives in." }),
    }),
    async execute(_toolCallId, params) {
      const room = await readRoom(params.projectId, params.roomId.trim());
      if (room === undefined) throw new Error(`room_not_found: no room "${params.roomId}" under project "${params.projectId}"`);
      const running = await runningSessionsOf(room);
      return {
        content: [{ type: "text" as const, text: roomSummary(room, running) }],
        details: { room, running },
      };
    },
  });

  const roomMembers = defineTool({
    name: "lifeos_room_members",
    label: "List a room's participants",
    description: "List the participants of a room, with how many sessions each has in this room and whether they are running.",
    promptSnippet: "List a room's participants",
    parameters: Type.Object({
      roomId: Type.String({ description: "Room id." }),
      projectId: Type.String({ description: "Global project id the room lives in." }),
    }),
    async execute(_toolCallId, params) {
      const room = await readRoom(params.projectId, params.roomId.trim());
      if (room === undefined) throw new Error(`room_not_found: no room "${params.roomId}" under project "${params.projectId}"`);
      const running = runningKeys(await runningSessionsOf(room));
      const rows = room.members.map((member) => {
        const sessions = room.sessions.filter((s) => s.agentId === member.agentId);
        return {
          agentId: member.agentId,
          role: member.role,
          sessions: sessions.length,
          running: sessions.some((s) => running.has(`${s.agentId}\u0000${s.sessionId}`)),
        };
      });
      return {
        content: [{ type: "text" as const, text: rows.map((r) =>
          `- ${r.agentId} (${r.role}) · ${r.sessions} session(s)${r.running ? " · running" : ""}`).join("\n") }],
        details: { members: rows },
      };
    },
  });

  const roomSessions = defineTool({
    name: "lifeos_room_sessions",
    label: "List sessions in a room (related to an agent)",
    description:
      "List the sessions of a room that are **related to one agent** — the ones it owns (relation `owner`) and the ones whose peer is that agent "
      + "(relation `peer`). Sessions between two other participants are **not** returned. "
      + "Use it before continuing a conversation: reuse an existing session instead of creating a new one.",
    promptSnippet: "List a room's sessions related to an agent (reuse before creating)",
    promptGuidelines: [
      "Prefer reusing an existing session over creating a new one — pass its sessionId to lifeos_ask / lifeos_send.",
    ],
    parameters: Type.Object({
      roomId: Type.String({ description: "Room id." }),
      projectId: Type.String({ description: "Global project id the room lives in." }),
      agentId: Type.Optional(Type.String({ description: "Only list sessions related to this agent. Defaults to you." })),
    }),
    async execute(_toolCallId, params) {
      const room = await readRoom(params.projectId, params.roomId.trim());
      if (room === undefined) throw new Error(`room_not_found: no room "${params.roomId}" under project "${params.projectId}"`);
      const who = (params.agentId ?? ctx.agentId).trim();
      /*
       * 相关性的判定只有一处：`sessionsRelatedTo()`（`src/room.ts`）。
       *
       * 旧写法是 `others.filter((s) => s.agentId !== who)` —— 谓词在已过滤的 `others` 上**恒为真**，
       * 于是房间里所有别人的 session 都被标成 peer（reviewer 0005 · P7-a 的 P1-1 实测：
       * arch 视角拿到了 code↔test 那条完全无关的会话）。工具名与描述都承诺"只返回相关的"，
       * 那就真去查 `peerAgentId`，查不到就**不返回**而不是猜成 peer。
       */
      const related = sessionsRelatedTo(room, who);
      const running = runningKeys(await runningSessionsOf(room));
      const rows = related.map((s) => ({
        agentId: s.agentId,
        sessionId: s.sessionId,
        via: s.via,
        relation: s.relation,
        running: running.has(`${s.agentId}\u0000${s.sessionId}`),
      }));
      return {
        content: [{ type: "text" as const, text: rows.length === 0
          ? `No sessions in room ${room.id} related to ${who} yet.`
          : rows.map((r) => `- ${r.sessionId} · ${r.agentId} · ${r.via} · ${r.relation}${r.running ? " · running" : ""}`).join("\n") }],
        details: { roomId: room.id, agentId: who, sessions: rows },
      };
    },
  });

  const roomAddMember = defineTool({
    name: "lifeos_room_add_member",
    label: "Add a member to a room",
    description:
      "Add an agent to a room's participant list. Only the member list changes — its existing sessions are NOT attached "
      + "(the agent can already find them itself). Idempotent: adding an existing member succeeds without duplicating. "
      + "If the agent is not bound to the room's project, it gets bound to the same directory (workspace needs no binding).",
    promptSnippet: "Add an agent to a room (member list only, no session attach)",
    promptGuidelines: [
      "Confirm with the user before adding members to a room you did not create.",
      "Adding a member does not pull in that agent's older sessions — use lifeos_room_attach_session for a specific one.",
    ],
    parameters: Type.Object({
      roomId: Type.String({ description: "Room id." }),
      projectId: Type.String({ description: "Global project id the room lives in." }),
      agentId: Type.String({ description: "Agent id to add." }),
    }),
    async execute(_toolCallId, params) {
      const result = await addMember({ roomId: params.roomId.trim(), projectId: params.projectId.trim(), agentId: params.agentId.trim() });
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      const room = result.room;
      return {
        content: [{ type: "text" as const, text: (result.added
          ? `Added ${params.agentId} to room ${room.id} "${room.title}". Members (${room.members.length}): ${room.members.map((m) => m.agentId).join(", ")}`
          : `${params.agentId} is already a member of room ${room.id} "${room.title}" (nothing changed).`)
          // 日志没写上是用户可见的事实（`log.md` 是他们要的东西），别只留在服务端日志里
          + logFailureNote(result.logFailure) }],
        details: { room, added: result.added, ...(result.logFailure !== undefined ? { logFailure: result.logFailure } : {}) },
      };
    },
  });

  const roomRemoveMember = defineTool({
    name: "lifeos_room_remove_member",
    label: "Remove a member from a room",
    description:
      "Remove an agent from a room's participant list. **Its sessions are kept** — a room is an upper-layer concept; "
      + "removing a member does not touch the conversations underneath. The host cannot be removed (a room needs its host).",
    promptSnippet: "Remove an agent from a room (its sessions stay in the room)",
    parameters: Type.Object({
      roomId: Type.String({ description: "Room id." }),
      projectId: Type.String({ description: "Global project id the room lives in." }),
      agentId: Type.String({ description: "Agent id to remove." }),
    }),
    async execute(_toolCallId, params) {
      const result = await removeMember({ roomId: params.roomId.trim(), projectId: params.projectId.trim(), agentId: params.agentId.trim() });
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      const room = result.room;
      const kept = room.sessions.filter((s) => s.agentId === params.agentId).length;
      return {
        content: [{ type: "text" as const, text:
          `Removed ${params.agentId} from room ${room.id}. Its ${kept} session(s) stay in the room (history is not rewritten).\n`
          + `Members (${room.members.length}): ${room.members.map((m) => m.agentId).join(", ")}`
          + logFailureNote(result.logFailure) }],
        details: { room, keptSessions: kept, ...(result.logFailure !== undefined ? { logFailure: result.logFailure } : {}) },
      };
    },
  });

  // 房间消息（Task 0052）：装配注入段只给一行摘要，全文用这个工具读（指路必须可达）。
  // 只读外壳调共享模块（backend 2.6）；房间不存在有可行动报错（backend 2.5）。
  const roomMessages = defineTool({
    name: "lifeos_room_messages",
    label: "Read a room's messages",
    description:
      "Read a room's messages (people-talking records, oldest → newest). Read-only; it does not deliver anything or wake anyone. "
      + "The system prompt's room section only carries a one-line summary — use this to read the full text when you need more context. "
      + "limit returns the LAST N messages (most recent). Agent replies live in sessions, not here; read those via lifeos_session_read.",
    promptSnippet: "Read a room's messages (full text of the summary line)",
    parameters: Type.Object({
      projectId: Type.String({ description: "Global project id the room lives in." }),
      roomId: Type.String({ description: "Room id (e.g. r-k8m2vx4qa9bd)." }),
      limit: Type.Optional(Type.Number({ description: "Return only the last N messages. Omit for all." })),
    }),
    async execute(_toolCallId, params) {
      const projectId = params.projectId.trim();
      const roomId = params.roomId.trim();
      const room = await readRoom(projectId, roomId);
      if (room === undefined) throw new Error(`room_not_found: no room "${roomId}" under project "${projectId}"`);
      const messages = await readRoomMessages({ projectId, roomId, ...(params.limit !== undefined && params.limit > 0 ? { limit: Math.floor(params.limit) } : {}) });
      if (messages.length === 0) {
        return {
          content: [{ type: "text" as const, text: `Room "${roomId}"（${room.title}）还没有消息。` }],
          details: { room: { id: room.id, title: room.title }, messages: [], total: 0 },
        };
      }
      const body = messages.map((message) => {
        const author = message.authorKind === "user" ? `用户(${message.authorId})` : message.authorId;
        const mention = message.mention !== undefined ? `（@${message.mention.agentId}）` : "";
        return `- [${message.at}] ${author}${mention}: ${message.body}`;
      }).join("\n");
      return {
        content: [{ type: "text" as const, text: `Room "${roomId}"（${room.title}）的消息，共 ${messages.length} 条（旧 → 新）：\n${body}` }],
        details: { room: { id: room.id, title: room.title }, messages, total: messages.length },
      };
    },
  });

  const roomAttachSession = defineTool({
    name: "lifeos_room_attach_session",
    label: "Attach an existing session to a room",
    description:
      "Attach an existing session to a room so it shows up there (via `manual`). Idempotent — attaching the same session twice is a no-op. "
      + "Use it when the user wants a conversation that already happened to be part of this room. "
      + "Sessions produced by lifeos_ask / lifeos_send inside a room are attached automatically — do not duplicate those.",
    promptSnippet: "Attach an existing session to a room (manual)",
    promptGuidelines: [
      "Prefer this over re-sending a message just to get a session into the room.",
    ],
    parameters: Type.Object({
      roomId: Type.String({ description: "Room id." }),
      projectId: Type.String({ description: "Global project id the room lives in." }),
      sessionId: Type.String({ description: "Session id to attach." }),
      agentId: Type.Optional(Type.String({ description: "Which agent owns the session. Defaults to you." })),
    }),
    async execute(_toolCallId, params) {
      const projectId = params.projectId.trim();
      const roomId = params.roomId.trim();
      const agentId = (params.agentId ?? ctx.agentId).trim();
      const sessionId = params.sessionId.trim();
      const room = await readRoom(projectId, roomId);
      if (room === undefined) throw new Error(`room_not_found: no room "${roomId}" under project "${projectId}"`);
      /*
       * 先验存（T-F5b）：把一条不存在的会话记进房间，会让以后每次读都拿到一个永远读不到的对象。
       * “错要错在写入时，不要让它变成长期脏数据”。
       */
      if (!await sessionExists(agentId, sessionId).catch(() => false)) {
        throw new Error(`session_not_found: no session "${sessionId}" under agent "${agentId}"`);
      }
      const result = await attachSession(projectId, roomId, { agentId, sessionId, via: "manual", addedBy: ctx.agentId });
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      const current = result.room;
      return {
        content: [{ type: "text" as const, text: result.added
          ? `Attached session ${sessionId} (${agentId}) to room ${current.id} "${current.title}".`
          : `Session ${sessionId} was already in room ${current.id} (nothing changed).` }],
        details: { room: current, added: result.added, sessionId, agentId },
      };
    },
  });

  /**
   * 建 feature（需求）：建两层目录与 feature.json。
   * 在自己 project 下建是默认能力；跨 project 需要 feature-admin（协议 §8）。
   */
  const featureCreate = defineTool({
    name: "lifeos_feature_create",
    label: "Create a feature (需求)",
    description:
      "Create a feature (需求): a requirement that spans agents. It creates the shared-layer feature.json and docs/, plus this agent's pointer directory. "
      + "The featureId is generated (f- + random) and cannot be specified. After creation, write the requirement docs yourself with read/write into the returned docs/ path — this tool only creates the skeleton and registration.",
    promptSnippet: "Create a feature (需求) under a project",
    promptGuidelines: [
      "Use when a requirement needs to span multiple agents/tasks. Then write the background/goal docs into docs/ yourself.",
      "Creating in another agent's project requires the feature-admin capability; without it this tool is absent.",
    ],
    parameters: Type.Object({
      title: Type.String({ description: "Feature title (display only, not used in the id)." }),
      projectId: Type.String({ description: "Project this feature belongs to." }),
      docs: Type.Optional(Type.Array(Type.String(), { description: "Relative doc paths to register, e.g. ['docs/需求.md']." })),
    }),
    async execute(_toolCallId, params) {
      if (params.projectId.trim() !== ctx.projectId && !has("feature-admin")) {
        throw new Error(`feature_forbidden: 跨 project 建 feature 需要 feature-admin（当前 project ${ctx.projectId}，目标 ${params.projectId}）`);
      }
      const result = await createFeature({
        title: params.title, projectId: params.projectId, createdBy: ctx.agentId,
        ...(params.docs !== undefined ? { docs: params.docs } : {}),
      });
      if ("code" in result) throw new Error(`${result.code}: ${result.message}`);
      return {
        content: [{ type: "text" as const, text: `Created feature ${result.featureId} "${params.title}" under ${params.projectId}. Write the requirement docs into ${result.sharedPath}/docs/ yourself.` }],
        details: result,
      };
    },
  });

  const featureAddMember = defineTool({
    name: "lifeos_feature_add_member",
    label: "Add a member agent to a feature",
    description:
      "Register an agent as a participant of a feature (creates that agent's pointer directory). Idempotent: adding an existing member is a no-op.",
    promptSnippet: "Add an agent to a feature",
    promptGuidelines: ["Requires feature-admin, or being the feature's creator."],
    parameters: Type.Object({
      featureId: Type.String({ description: "Feature id." }),
      agentId: Type.String({ description: "Agent id to add." }),
      projectId: Type.Optional(Type.String({ description: "Feature's project (defaults to current)." })),
    }),
    async execute(_toolCallId, params) {
      const projectId = (params.projectId ?? ctx.projectId).trim();
      const manifest = await readSharedFeature(projectId, params.featureId.trim());
      const allowed = has("feature-admin") || manifest?.createdBy === ctx.agentId;
      if (!allowed) throw new Error(`feature_forbidden: 加成员需要 feature-admin 或是该 feature 的创建者`);
      const result = await addFeatureMember({ projectId, featureId: params.featureId, agentId: params.agentId });
      if ("code" in result) throw new Error(`${result.code}: ${result.message}`);
      return {
        content: [{ type: "text" as const, text: result.added ? `Added ${params.agentId} to ${result.featureId}.` : `${params.agentId} was already in ${result.featureId}.` }],
        details: result,
      };
    },
  });

  const featureAddTask = defineTool({
    name: "lifeos_feature_add_task",
    label: "Register a task in a feature",
    description:
      "Register an existing task (of any agent) into a feature: writes feature.json.tasks[] and the task.md Feature: line. Idempotent. "
      + "The task must already exist. Adding another agent's task requires feature-admin.",
    promptSnippet: "Register a task in a feature",
    promptGuidelines: ["Use after creating a task, to say which requirement it belongs to."],
    parameters: Type.Object({
      featureId: Type.String({ description: "Feature id." }),
      agentId: Type.String({ description: "Owner agent of the task." }),
      taskId: Type.String({ description: "Four-digit task id." }),
      brief: Type.Optional(Type.String({ description: "One-line summary of this task in the feature." })),
      projectId: Type.Optional(Type.String({ description: "Feature's project (defaults to current)." })),
    }),
    async execute(_toolCallId, params) {
      const projectId = (params.projectId ?? ctx.projectId).trim();
      if (params.agentId.trim() !== ctx.agentId && !has("feature-admin")) {
        throw new Error(`feature_forbidden: 登记别的 Agent 的 task 需要 feature-admin`);
      }
      const result = await addFeatureTask({
        projectId, featureId: params.featureId, agentId: params.agentId, taskId: params.taskId,
        ...(params.brief !== undefined ? { brief: params.brief } : {}),
      });
      if ("code" in result) throw new Error(`${result.code}: ${result.message}`);
      return {
        content: [{ type: "text" as const, text: result.added ? `Registered task ${params.taskId} (${params.agentId}) in ${result.featureId}.` : `Task ${params.taskId} was already in ${result.featureId}.` }],
        details: result,
      };
    },
  });

  // 能力过滤：feature 写工具只在有能力时注册（不存在，而非调了被拒）。
  // 建自己的 feature 是默认能力 → featureCreate 恒在；跨 agent 的两个工具需 feature-admin。
  const all = [create, remove, taskCreate, taskList, taskEnter, projectAdd, projectRemove, projectList, memorySearch, memoryRecord, memoryDelete, send, delegate, agentList, askList, reviewState, reviewOpen, reviewComments, reviewCommentAdd, reviewCommentReply, reviewCommentResolve, sessionRead, mediaCatalog, mediaAvatarSet, roomCreate, roomGet, roomMembers, roomSessions, roomMessages, roomAddMember, roomRemoveMember, roomAttachSession, featureCreate];
  if (has("feature-admin")) all.push(featureAddMember, featureAddTask);
  return all;
}
