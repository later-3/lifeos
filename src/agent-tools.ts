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
import { readFileSync, readFile, writeFile } from "node:fs";
import { readFile as readFileP, writeFile as writeFileP, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { archiveAgent, createAgent, ensureOwnerEntity, readAgent, writeAgent, agentKindOf, listAgents } from "./agents.ts";
import { normalizeAgentName } from "./profile.ts";
import { createFeature, addFeatureMember, addFeatureTask } from "./features.ts";
import { readSharedFeature } from "./feature.ts";
import { setSessionScope, validateScope } from "./session-scope.ts";
import { readPeerSession } from "./session-read.ts";
import { createTask, listTasks, locateTaskDir, resolveTaskCandidates, resolveTaskDir, resolveTaskDocDir } from "./tasks.ts";
import { readTaskGroup, writeTaskGroup, type GroupMember } from "./group.ts";
import { listMyGroups, rebuildGroupIndex, syncGroupIndex } from "./group-index.ts";
import { addReply, pendingFor, readComments, setCommentState, upsertComment } from "./review-comments.ts";
import { broadcast } from "./events.ts";
import { formatReviewOverview, reviewOverviewOf } from "./review-overview.ts";
import { bindProject, cwdOfProject, dispatchTargetVerdict, listAgentProjects, unbindProject } from "./projects.ts";
import { sessionRowsOf, type SessionRow } from "./session-rows.ts";
import { deleteMemory, recordMemory, searchMemory, searchMemoryScopes } from "./memory/index.ts";
import { defaultReadOrder, roleLabel, type MemoryRole } from "./memory/roles.ts";
import { resolveMemoryRole, type MemoryScope } from "./memory/resolve.ts";
import {
  laneCount, listPeerAgents, listPeerSessions, namePeerSession, peerConversation,
  peerSessionTitle, peerSnapshot, resolvePeer, SESSION_FILE_ID_RE,
} from "./peer.ts";
import { appendPeerCall, peerProgressDetails, type PeerToolDetails, type SessionEntryWriter } from "./peer-call.ts";
import { appendChildLink, childLinksFromBranch } from "./child-link.ts";
import { originsOf, lastOriginOf, type TurnOrigin } from "./turn-origin.ts";
import { canSee } from "./authorize/index.ts";
import { readGuestSessionLink } from "./guest/sessions.ts";
import { appendHumanMessage, laneMarkerOfSession } from "./human-session.ts";
import { deliverToOwner } from "./human-session.ts";
import { approveUser } from "./guest/users.ts";
import { extendUserTokens } from "./guest/tokens.ts";
import { recordAudit } from "./guest/audit.ts";
import { isGuestError } from "./guest/errors.ts";
import { currentOriginOf as currentOriginFromBranch, reduceTurnOrigin } from "./tool-guard.ts";
import { createRoomDm, requesterFromOrigin, turnOriginOfRequester, type RoomDmRequester } from "./rooms/dm.ts";
import { isMember } from "./rooms/store.ts";
import { ensureOwnerUser } from "./identity.ts";
import { activeScopeOf } from "./session-scope.ts";
import { delegateAnchorOf, isDeliveryTurnOf, receiptRouteErrorText, receiptRouteOf } from "./receipt-route.ts";
import {
  applyChildVerdict, convergenceTextOf, delegateSelfLoopOf, markCallSettled,
  newCallId, openCallsForParent, readCalls, registerCall,
  type DelegateCall, type DelegateChild,
} from "./delegate-coordination.ts";
import { findSessionFile, getSession, currentTurnIdOf, projectIdOfSession, queueSessionInput, reserveTurn, runTurn, sessionExists, resumeQueue, abortSession } from "./agent-host.ts";
import {
  effectiveMarkersOf, fallbackTextOf, markReceiptDeliveryFailed, PENDING_RECEIPT_ENTRY,
  receiptStateOf, recordPendingReceipt, settlePendingReceipt, unsettledOf,
  type ManagerLike, type PendingReceiptMarker, type SweepEnding,
} from "./receipt-ledger.ts";
import { appendNotice, hasNoticeWithCallId } from "./notices.ts";
import { isOnSession } from "./events.ts";
import { readQueue, removeQueued, clearQueued } from "./session-queue.ts";
import { dispatchGateOf } from "./dispatch-gate.ts";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";
import { effectiveToolsOf, GRANT_TOOL_NAME, LIFEOS_TOOL_NAMES } from "./tool-policy.ts";
import { setAgentToolGrants } from "./tool-grants.ts";
import { mergeTask } from "./task-merge.ts";
import { gitRm } from "./task-git-rm.ts";
import { runSnapshot, snapshotAuditDetail } from "./snapshot.ts";
import { reclaimAuditDetail, runReclaim, validateReclaimRequest } from "./reclaim.ts";
import { findEntry, isMediaId, readCatalog, readMediaBytes, searchEntries, type MediaEntry } from "./media.ts";
import { setAgentAvatar } from "./avatar.ts";
import {
  appendRun, fireCountOf, foldRuns, listSchedules, nextAfter, readRuns, readSchedule,
  removeSchedule, scheduleIdOf, writeSchedule,
  type RunState, type Schedule, type ScheduleSession, type ScheduleTask, type ScheduleTrigger,
} from "./schedules.ts";
import { itemInDoc, readScheduleDoc } from "./schedule-doc.ts";
import { runDoctor, createDoctorWorld, preflightAllows } from "./instance-doctor.ts";
import { runExtTool, renderExtResult, type ExtToolSpec } from "./ext-tools.ts";
import { runHomeInstall } from "./home-install-tool.ts";
import { executeRestart, restartAllowed, buildRestartPlan, type RestartIo } from "./instance-lifecycle.ts";
import { createNodeRestartIo } from "./instance-restart-io.ts";
import { assertCanSchedule } from "./schedule-permission.ts";
import { fireManualSchedule } from "./schedule-fire.ts";
import { isSafeSegment } from "./safe-segment.ts";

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
   * 当前 Task 的 feature（定时模块 T5）：`schedule.task` 是三元组，光有 taskId 定不了 id。
   * 与 `taskId` **同一来源**（`activeScopeOf`），不另设第二份读法；缺失 = 没有当前 Task。
   */
  featureId?: string | undefined;
  /**
   * 进入一个 Task：由宿主把会话指针指向它，下一轮装配生效（建 Task 即进入、接已有 Task 也走这里）。
   */
  onEnterTask?: (taskId: string, featureId?: string) => void | Promise<void>;
  /**
   * 本会话的条目写入器（Task 0034 · P1 · P0-1）。
   *
   * 为什么工具需要它：`lifeos_ask` / `lifeos_send` 拿到对端会话 id 后，除了 `onUpdate`（事件路径）
   * 还要落一条 `lifeos_peer_call`（读路径）——否则刷新/切回后运行中的那条 ask 没有句柄。
   * 缺失时（老调用 / 测试构造的 ctx）只走事件路径，不报错也不阻断。
   */
  sessionEntries?: SessionEntryWriter | undefined;
};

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

/**
 * 对某个 Agent 的某条会话投一轮（busy 排队 / idle 占位起跑）。
 *
 * R1·B2 起从 `lifeos_send` 的 back 投递复用（D1/D2 拍板：agent 触发 → 完成时投回它的会话），
 * 故导出；排队/占位/冻结判据仍然只此一处（backend 2.1：发言权只有一处判定）。
 */
export async function dispatchPeerTurn(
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
    /*
     * 占位失败 → 补偿进队，绝不谎报已投递。
     *
     * 这里**必须** `whenIdle: "enqueue"`：能走到这一行说明这一轮起不来（会话在跑 /
     * 已受理未开跑 / 服务已冻结），而空闲时 `queueSessionInput` 缺省会回 `session_idle`——
     * 那会让本分支"报 queued:true、消息却没落盘"。冻结路径是它最常被走到的时候：
     * 新会话空闲，`reserveTurn` 因冻结拒绝，消息只能进队列等解冻（f-f3audtcicjkp/0001 · T0-6）。
     */
    const verdict = await queueSessionInput(agentId, sessionId, text, origin, undefined, { whenIdle: "enqueue" });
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
 * 为什么挂在回执而不是回合终态：“完成”以回执为准（0051 拍板：删自动唤醒，改工具回执）。
 * child 不回执 → call 永远 open —— 超时/budget 仲裁是明确的 todo（task-brief D5），
 * 不在这里发明第二种“完成”判定（一个事实一套规则）。
 *
 * 未命中（普通 send 的 back）→ undefined，走原投递路径，零行为变化。
 */

/**
 * 按 callId 核销一个 delegate child；该 parent 名下全部终态时向派活方恰一次投汇合。
 *
 * B9（#107）抽出：back 工具路径与队列合并轮的服务端核销（settleBatchDelegateChildren）
 * 原来各自写一份“applyChildVerdict → 算剩余 → 汇合 → markCallSettled”——批轮 origin 是
 * kind:"batch"，不满足 back 的判据（“本轮 origin 必须是 kind:"agent” 且带 callId”），
 * 派活项被合并下发后 child 永远 open。现在两处共用这一个函数，一处实现。
 *
 * - `ownSessionId`：传了就校验“这条 child 属不属于本会话”（批路径传，防核销别人的账）；
 *   back 路径不传（判据一已经把“答复”挡在外面，行为零变化）。
 * - `executorAgentId`：核销者身份——汇合 origin 的 agentId（back 取 ctx.agentId，批取注入的 agentId）。
 * - 全终态判定与 back 原口径一致：`openCallsForParent`（该 parent+parentSession 名下所有 call
 *   无 open children），不是单看本 call —— 派活方等的是它名下全部子任务。
 */
export type SettleDelegateChildResult =
  | { ok: true; allSettled: boolean; call: DelegateCall; /** 该 parent 名下仍未终态的 child 总数（文案用）。 */ openCount: number }
  | { ok: false; reason: "call_not_found" | "unknown_child" | "already_terminal" | "not_this_child" };

export async function settleDelegateChild(input: {
  projectId: string;
  executorAgentId: string;
  parentAgentId: string;
  parentSessionId: string;
  callId: string;
  verdict: { status: "done"; receiptText: string } | { status: "failed"; reason: string };
  ownSessionId?: string;
}): Promise<SettleDelegateChildResult> {
  const applied = await applyChildVerdict(
    input.projectId, input.parentAgentId, input.parentSessionId, input.callId, input.verdict, input.ownSessionId,
  );
  if (!applied.ok) return { ok: false, reason: applied.reason };
  const remaining = openCallsForParent(applied.file.calls, applied.call.parentAgentId, applied.call.parentSessionId);
  const openCount = remaining.reduce((sum, r) => sum + r.children.length, 0);
  if (remaining.length === 0) {
    /*
     * 全部终态 → 恰一次汇合。origin 用核销者身份 + via=lifeos_delegate，
     * **不带 initiatorSessionId 与 callId**：这轮不是派活，也不是“派给某人”。
     *
     * 多跳链行为（架构师裁决保留）：**能投** —— 无地址的 origin 只是“继续往前找”，
     * 多跳链里 parent 若曾被别人派活过，back 会解析到那条更早的派活并投出去
     *（风险封在核销侧，判据是本轮 origin，见 settleDelegateReceiptIfMatched 头注的表）。
     */
    const selfName = ((await readAgent(input.executorAgentId))?.name ?? "").trim();
    const origin: TurnOrigin = {
      kind: "agent",
      agentId: input.executorAgentId,
      ...(selfName !== "" ? { name: selfName } : {}),
      via: "lifeos_delegate",
    };
    const dispatched = await dispatchPeerTurn(applied.call.parentAgentId, applied.call.parentSessionId, convergenceTextOf(applied.call), origin, "lifeos_delegate");
    if ("failed" in dispatched) {
      // 失败必须可见（backend 2.9）：settledAt 不写（账本保持“未通知”事实），第一版不重试（todo）
      void log.error("agent-tools", "lifeos_delegate", `汇合通知投递失败（call ${applied.call.id}）`, {
        details: { agent: applied.call.parentAgentId, sessionId: applied.call.parentSessionId, message: dispatched.failed },
      });
    } else {
      await markCallSettled(input.projectId, applied.call.id, new Date().toISOString());
    }
  }
  return { ok: true, allSettled: remaining.length === 0, call: applied.call, openCount };
}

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
  /*
   * 核销 + 汇合：B9 抽出的 `settleDelegateChild`（与队列合并轮的服务端核销同一处实现）。
   * 不传 `ownSessionId` —— 行为零变化（判据一已经把“答复”挡在外面，见上）。
   */
  const settled = await settleDelegateChild({
    projectId: ctx.projectId,
    executorAgentId: ctx.agentId,
    parentAgentId,
    parentSessionId,
    callId: childCallId,
    verdict: { status: "done", receiptText },
  });
  if (!settled.ok) {
    if (settled.reason === "already_terminal") {
      // 重复回执：幂等，不报错也不二次投递（第一次摘要已入库，第二次不比它更真）。
      // R1-126：already_terminal 当"已结算"——marker 若因故还挂着也一并清（终审①），不二次汇合。
      await settleMarkerForCallId(ctx, childCallId, "back");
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
  const call = settled.call;
  const settledNote = settled.allSettled ? undefined : `还剩 ${settled.openCount} 个子任务未完成`;
  // R1-126：核销成功 → 清这笔派活的未清回执标识（锚点 = 本轮 origin 的 callId，isDeliveryTurnOf 已保证
  // 它是"派活给我"；提前 return 的路径上面 already_terminal 分支同样清）。不清的话回合收尾 sweep
  // 会对这笔已核销的委托再走一次兜底（already_terminal 兜得住，但白走一趟且审计脏）。
  // 必须 await（P2-2）：§15-1 的判据是"回合内清掉"——back 完立刻结束回合时，sweep 不能看到未清 marker。
  await settleMarkerForCallId(ctx, childCallId, "back");
  const text = settled.allSettled
    ? `已核销（call ${call.id}）：全部子任务已终态。汇合通知（含全部回执摘要）已送达派活方 ${call.parentAgentId}（会话 ${call.parentSessionId}）——你的回执文本已入账，无需再发。`
    : `已核销（call ${call.id}，${settledNote}）：回执已入账，**不要**再向派活方单独发回执——全部子任务完成后系统会发一次汇合通知（含全部摘要）。`;
  onUpdate?.({
    content: [{ type: "text", text: settled.allSettled ? `delegate 汇合（call ${call.id}）已送达 ${call.parentAgentId}` : `delegate child 已核销（call ${call.id}）` }],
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

/**
 * 清这笔派活的未清回执标识（R1-126）：back **实际投递成功**后调。
 * callId 用"这次 back 实际投递到的 route origin 的"——send 路径用 `receiptRouteOf` 返回的
 * `route.callId`，delegate 路径用本轮 origin 的 callId（isDeliveryTurnOf 已保证它是派活锚点）。
 * **不是“本轮 origin 的 callId”**：后续回合的 origin 可能是 user 或另一条派活（T7b 锁）。
 * 清不到（无会话上下文 / marker 不存在 / 已结算）都是幂等 no-op，不报错。
 */
async function settleMarkerForCallId(
  ctx: ToolContext,
  callId: string,
  reason: "back" | "batch_fanout" | "delegate_ledger",
): Promise<void> {
  if (callId === "" || ctx.sessionId === undefined || ctx.sessionId === "") return;
  try {
    const state = await getSession(ctx.agentId, ctx.sessionId);
    if (state === undefined) return;
    settlePendingReceipt(state.session.sessionManager as unknown as ManagerLike, { callId, settleReason: reason });
  } catch (error: unknown) {
    // 清失败不阻断 back 本身（marker 留给 sweep；delegate 的 already_terminal 兜底不会二次汇合）
    void log.warn("agent-tools", "settleMarkerForCallId", "清未清回执标识失败（留给 sweep）", {
      details: { callId, message: error instanceof Error ? error.message : String(error) },
    });
  }
}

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
  // R1-126：投递成功（含排队）→ 清这笔派活的未清回执标识。
  // callId 用 route（这次 back 实际投递到的派活 origin）的，不是本轮 origin 的（T7b）。
  await settleMarkerForCallId(ctx, route.callId, "back");
  const queuedNow = dispatched.queued;
  // 记进本会话的 peer 调用链（前端工具块「查看对话过程」的句柄，与 send/ask 同一落点）
  //
  // `direction:"back"`（Task 0007）：回执的对端是**派活方（父）**，与派活同形状但方向相反。
  // 读侧的子边收集（`child-link.ts`）见到这个字段就不把它当子边 —— 否则派活方会出现在执行者的列表里
  // （真实数据：coder 的主会话 `01a21597` 出现在 architect 的列表里）。
  appendPeerCall(ctx.sessionEntries, {
    toolCallId, peerSessionId: route.sessionId, peerAgentId: route.agentId, direction: "back",
  });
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

/*
 * 批回执扇出（Task 0019「一次吃完」）：队列合并轮正常完成后，给批内每个 agent 来源各代发一条回执。
 *
 * 为什么在服务端而不靠模型：合成轮的 origin 只有一份（kind:"batch"），模型侧的
 * `lifeos_send({kind:"back"})` 地址解析（receiptRouteOf 取最后一条 agent origin）
 * 只能对上一个发起方——其余 N-1 个会永远等。服务端有全部来源（队列项的 from），逐条投即可。
 *
 * 复用 back 投递路径：peerSnapshot 存在性 → dispatchPeerTurn（在跑 → 队列；空闲 → 起轮），
 * 与 deliverBackReceipt 同一套投递机制，但不走 delegate 核销——批内的 delegate 派活项
 * 不进这里的 targets（queue-dispatch 的 batchReceiptTargetsOf 已排除），它们由
 * settleBatchDelegateChildren（下方）核销：普通回执与核销是两条互斥的回执通道。
 *
 * 回执文案 = 同一份结论文本（合并轮的最后一条 assistant 消息）+「与另外 N-1 条一并处理」。
 * **永不抛**：回执是通知不是事务；单个目标失败只记日志，不影响其余目标、不影响回合收尾。
 *
 * R1-126：返回**逐目标成败**（不加写者——只是把内部已有的投递结果带出来）：
 * `delivered: true` = dispatchPeerTurn 成功（含排队）；false 或缺失 = 未投出。
 * 调用方（agent-host runTurn 的 done 分支）据此**就地逐目标结算** marker（终审①）：
 * 整批结算会把投递失败的目标也标成 batch_fanout，兜底就不补了（N12）。
 */
export type BatchFanoutResult = { agentId: string; sessionId: string; callId: string; delivered: boolean };

export async function deliverBatchReceipts(input: {
  agentId: string;
  sessionId: string;
  conclusion: string;
  targets: TurnOrigin[];
  batchSize: number;
}): Promise<BatchFanoutResult[]> {
  const { agentId, sessionId, conclusion, targets, batchSize } = input;
  const selfName = ((await readAgent(agentId).catch(() => undefined))?.name ?? "").trim();
  const projectId = (await projectIdOfSession(agentId, sessionId).catch(() => undefined)) ?? "";
  const executorState = await getSession(agentId, sessionId).catch(() => undefined);
  const scopeTaskId = executorState !== undefined ? activeScopeOf(executorState.session.sessionManager, projectId).taskId : "";
  const note = batchSize > 1 ? `（与另外 ${batchSize - 1} 条排队消息一并处理）` : "";
  // 前置条件：conclusion 永非空——唯一生产调用方（agent-host runTurn 批轮收尾）用 boundedReceiptText
  // 兜底（空则「本轮已结束」）。原「（本轮没有文本结论）」空句分支生产/测试均不可达，0045 删
  //（architect 2026-12-15 拍板：不留没人走的分支）。
  // **本函数不挡空串**：传入空串会照常投递（空正文回执/空文本轮）——「空串应当不发」
  // 未实现（0046 architect 提醒）。新调用方传入前必须自己兜底，或先在这里加挡 + 测试。
  const body = conclusion;
  const results: BatchFanoutResult[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index];
    if (target === undefined || target.kind !== "agent") continue;
    const initiatorSessionId = target.initiatorSessionId ?? "";
    if (initiatorSessionId === "") {
      void log.warn("agent-tools", "queue_batch_receipt", "批回执目标没有发起方会话地址，跳过（不猜）", {
        details: { agent: target.agentId, executorSession: sessionId },
      });
      continue;
    }
    try {
      const exists = await sessionExists(target.agentId, initiatorSessionId).catch(() => false);
      if (!exists) {
        // 派活方会话没了就是没了，不猜不迁就（与 deliverBackReceipt 同一口径）；但**不抛**——其余目标照常投
        void log.warn("agent-tools", "queue_batch_receipt", "发起方会话已不存在，这条回执不发", {
          details: { agent: target.agentId, sessionId: initiatorSessionId },
        });
        continue;
      }
      const snapshot = await peerSnapshot(target.agentId, initiatorSessionId);
      if (snapshot.state === "missing") {
        void log.warn("agent-tools", "queue_batch_receipt", "发起方会话读不到，这条回执不发", {
          details: { agent: target.agentId, sessionId: initiatorSessionId },
        });
        continue;
      }
      const origin: TurnOrigin = {
        kind: "agent",
        agentId,
        ...(selfName !== "" ? { name: selfName } : {}),
        via: "lifeos_send",
        initiatorSessionId: sessionId,
        ...(scopeTaskId !== "" ? { initiatorTaskId: scopeTaskId } : {}),
        // 可追溯：用原队列项自带的 callId（发起那次 send 的 toolCallId）；没有就造一个带会话锚的
        callId: target.callId ?? `qreceipt-${sessionId}-${index}`,
        receipt: true as const,
      };
      const dispatched = await dispatchPeerTurn(target.agentId, initiatorSessionId, `${body}${note}`, origin, "queue_batch_receipt");
      if ("failed" in dispatched) {
        void log.error("agent-tools", "queue_batch_receipt", "批回执投递失败", {
          details: { agent: target.agentId, sessionId: initiatorSessionId, reason: dispatched.failed },
        });
      } else {
        results.push({ agentId: target.agentId, sessionId: initiatorSessionId, callId: typeof target.callId === "string" ? target.callId : `qreceipt-${sessionId}-${index}`, delivered: true });
        void log.info("agent-tools", "queue_batch_receipt", "批回执已送达", {
          details: { agent: target.agentId, sessionId: initiatorSessionId, queued: dispatched.queued, batchSize },
        });
      }
    } catch (error) {
      void log.error("agent-tools", "queue_batch_receipt", "批回执投递抛错（继续其余目标）", {
        details: { agent: target.agentId, sessionId: initiatorSessionId, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  return results;
}

/**
 * 批内 delegate 派活项的服务端核销（B9 · #107）：队列合并轮正常完成后，对批内每条
 * `via=lifeos_delegate 且带 callId` 的项逐条核销账本；该 parent 名下全部终态时投一条汇合
 *（settleDelegateChild 内部处理，back 路径同一处实现）。
 *
 * 为什么在服务端：合成轮的 origin 是 kind:"batch"，back 工具的核销判据（本轮 origin 必须是
 * kind:"agent" 且带 callId）对它永不命中——派活项合并下发后，靠模型自己 back 永远等不到核销。
 *
 * receiptText = 本批答复 +「与另外 N-1 条一并处理」（与回执扇出同族文案）。
 * **永不抛**：核销失败逐条 log（already_terminal 幂等 / call_not_found 账本无此账 /
 * not_this_child 归属不对禁止核销），不影响其余目标、不影响回合收尾。
 * 只挂在 runTurn 的 done 分支（与回执扇出同口径）：异常/打断 → 不在这里核销——
 * R1-126 起批内 delegate 也建 marker（每个 required 目标一条），打断/异常由兜底兜住
 * （ending=aborted → settleDelegateChild failed("aborted")，D1：打断不冒充完成）。
 *
 * R1-126：返回**逐目标成败**（同 deliverBatchReceipts，不加写者）：
 * `settled: true` = settleDelegateChild ok **或 already_terminal**（重复核销也该清 marker）。
 */
export type BatchDelegateSettleResult = { agentId: string; sessionId: string; callId: string; settled: boolean };

export async function settleBatchDelegateChildren(input: {
  agentId: string;
  sessionId: string;
  conclusion: string;
  targets: TurnOrigin[];
  batchSize: number;
}): Promise<BatchDelegateSettleResult[]> {
  const { agentId, sessionId, conclusion, targets, batchSize } = input;
  const projectId = (await projectIdOfSession(agentId, sessionId).catch(() => undefined)) ?? "";
  const note = batchSize > 1 ? `（与另外 ${batchSize - 1} 条一并处理）` : "";
  // 同 deliverBatchReceipts：调用方保证永非空（见那里的前置条件注释），空句分支已删（0045）。
  const body = conclusion;
  const results: BatchDelegateSettleResult[] = [];
  for (const target of targets) {
    if (target.kind !== "agent") continue;
    const parentSessionId = target.initiatorSessionId ?? "";
    const callId = typeof target.callId === "string" ? target.callId : "";
    if (parentSessionId === "" || callId === "") {
      void log.warn("agent-tools", "queue_batch_delegate", "批内 delegate 派活项缺回执地址或 callId，无法核销（不猜）", {
        details: { agent: target.agentId, executorSession: sessionId },
      });
      continue;
    }
    try {
      const result = await settleDelegateChild({
        projectId,
        executorAgentId: agentId,
        parentAgentId: target.agentId,
        parentSessionId,
        callId,
        verdict: { status: "done", receiptText: `${body}${note}` },
        // 归属校验：这条 child 必须属于本会话（队列项到达的会话 = 派活时指定的子会话）
        ownSessionId: sessionId,
      });
      if (!result.ok) {
        if (result.reason === "already_terminal") {
          // child 在批核销之前自己 back 核销过了：marker 该清（终审①的 settled 判定含 already_terminal）
          results.push({ agentId: target.agentId, sessionId: parentSessionId, callId, settled: true });
        }
        void log.warn("agent-tools", "queue_batch_delegate", `批内 delegate 项核销未落（${result.reason}）`, {
          details: { agent: target.agentId, sessionId: parentSessionId, callId },
        });
      } else {
        results.push({ agentId: target.agentId, sessionId: parentSessionId, callId, settled: true });
        if (result.allSettled) {
          void log.info("agent-tools", "queue_batch_delegate", `批内 delegate 项核销完成：该 parent 名下全部终态，汇合已投（call ${result.call.id}）`, {
            details: { agent: target.agentId, sessionId: parentSessionId, callId },
          });
        }
      }
    } catch (error) {
      void log.error("agent-tools", "queue_batch_delegate", "批内 delegate 核销抛错（继续其余目标）", {
        details: { agent: target.agentId, sessionId: parentSessionId, callId, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  return results;
}

/*
 * ═══════════════════ 回执兜底（R1-126 · 第三层保证）═══════════════════
 *
 * marker 的建/读/结算纯函数在 receipt-ledger.ts；这里的职责只有编排：
 * ① settleMarkersForFanout：批扇出/批内核销的就地逐目标结算（agent-host done 分支调，终审①）；
 * ② flushPendingReceipts：回合收尾 sweep——未结算 marker 逐条兜底（send 直发 / delegate 账本核销），
 *    永不抛（reviewer 三条之二：finally 里抛错会改写回合结局，agent-host 用 try/catch 包住调用）。
 * marker 的唯一写入口是 receipt-ledger 的 appendCustomEntry（会话条目，不换介质）。
 */

/** 批扇出/核销的就地结算：只结算 results 里成功的目标（失败目标不结算 → finally 的 sweep 兜底补，N12）。 */
export function settleMarkersForFanout(
  manager: ManagerLike,
  results: ReadonlyArray<{ callId: string; delivered?: boolean; settled?: boolean }>,
  reason: "batch_fanout" | "delegate_ledger",
): void {
  for (const result of results) {
    const ok = reason === "batch_fanout" ? result.delivered === true : result.settled === true;
    if (!ok) continue;
    try {
      settlePendingReceipt(manager, { callId: result.callId, settleReason: reason });
    } catch (error: unknown) {
      // 结算失败不影响扇出本身（marker 留给 sweep）
      void log.warn("agent-tools", "settleMarkersForFanout", "扇出结算 marker 失败（留给 sweep）", {
        details: { callId: result.callId, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }
}

/**
 * 回合收尾 sweep：把该会话**未结算**的 marker 逐条兜底。**永不抛**（调用方在 finally 里）。
 *
 * - `dispatch:"send"` → 直发一条兜底（origin: receipt:true + via:"system"，不带 callId——
 *   兜底不是某次委托的交付凭证，receipt:true 已挡住误核销，receipt-route.ts isDeliveryTurnOf）；
 * - `dispatch:"delegate"` → 走账本：settleDelegateChild(verdict=failed)，与既有核销同一写入口；
 *   already_terminal = 已结算（child 自己 back 过，不二次汇合）；
 * - 投递失败：第一次只记 deliveryFailedAt（本轮不重试）；下次 sweep 见到再试一次，
 *   仍失败 → abandoned + log + 通知一次（设计 §9）——该目标最终收不到任何回执是**诚实的终态**。
 */

/**
 * 测试注入钩子（T3b）：把 sweep 换成会抛错的杆，验证 agent-host finally 的 try/catch 拦得住、
 * 回合结局不被改写。注入的杆**不会被吞错**——它抛出去就是为了被 finally 的 catch 接住；
 * 真实实现下面的整段 try/catch 才是“永不抛”的那道防线（摘掉它 T3 的错误路径必红）。
 */
let sweeperOverrideForTest: ((input: {
  agentId: string; sessionId: string; manager: ManagerLike; ending: SweepEnding; failureKind?: string;
}) => Promise<void>) | undefined;

/** 仅测试用：注入/还原 sweep 杆（传 undefined 还原）。 */
export function setReceiptSweeperForTest(
  fn: ((input: { agentId: string; sessionId: string; manager: ManagerLike; ending: SweepEnding; failureKind?: string }) => Promise<void>) | undefined,
): void {
  sweeperOverrideForTest = fn;
}

export async function flushPendingReceipts(input: {
  agentId: string;
  sessionId: string;
  manager: ManagerLike;
  ending: SweepEnding;
  failureKind?: string;
}): Promise<void> {
  const override = sweeperOverrideForTest;
  if (override !== undefined) return override(input);
  const { agentId, sessionId, manager, ending, failureKind } = input;
  try {
    const markers = effectiveMarkersOf(manager.getBranch());
    const unsettled = unsettledOf(markers);
    if (unsettled.length === 0) return;
    void log.info("agent-tools", "flushPendingReceipts", "回合收尾 sweep：发现未回执的派活，补发兜底", {
      agentId, sessionId,
      details: { ending, count: unsettled.length, callIds: unsettled.map((m) => m.callId) },
    });
    for (const marker of unsettled) {
      await flushOnePendingReceipt({
        agentId, sessionId, manager, ending, marker,
        ...(failureKind !== undefined ? { failureKind } : {}),
      });
    }
  } catch (error: unknown) {
    // 永不抛（reviewer 三条之二）：兜底失败不能改写回合结局，也不能阻断 dispatchPendingAfterTurn
    void log.error("agent-tools", "flushPendingReceipts", "兜底 sweep 抛错（已吞掉，不改回合结局）", {
      agentId, sessionId,
      details: { message: error instanceof Error ? error.message : String(error) },
    });
  }
}

/** sweep 的单条处理（flushPendingReceipts 内部逐条调；内部异常也不抛出循环）。 */
async function flushOnePendingReceipt(input: {
  agentId: string;
  sessionId: string;
  manager: ManagerLike;
  ending: SweepEnding;
  failureKind?: string;
  marker: PendingReceiptMarker;
}): Promise<void> {
  const { agentId, sessionId, manager, ending, failureKind, marker } = input;
  const text = fallbackTextOf({
    marker, ending, executorSessionId: sessionId,
    ...(failureKind !== undefined ? { failureKind } : {}),
  });
  try {
    if (marker.dispatch === "delegate") {
      // delegate 兜底走账本核销（同一写入口 settleDelegateChild，不直调 failChild——reviewer 三条之三）。
      // 诚实：父方汇合里看到的是"该 child 失败（无回执）"，不是完成（设计 §6）。
      const projectId = (await projectIdOfSession(agentId, sessionId).catch(() => undefined)) ?? "";
      const result = await settleDelegateChild({
        projectId,
        executorAgentId: agentId,
        parentAgentId: marker.route.agentId,
        parentSessionId: marker.route.sessionId,
        callId: marker.callId,
        verdict: { status: "failed", reason: text },
      });
      if (result.ok) {
        settlePendingReceipt(manager, { callId: marker.callId, settleReason: "delegate_ledger" });
        return;
      }
      if (result.reason === "already_terminal") {
        // child 自己 back 核销过、marker 因故还挂着：当"已结算"，不二次汇合（reviewer 三条之一）
        settlePendingReceipt(manager, { callId: marker.callId, settleReason: "delegate_ledger" });
        return;
      }
      // call_not_found / not_this_child / unknown_child：账本里没有/不是它的账——兜底投递只会污染派活方。
      // abandoned 如实落盘（架构师拍板：跑通即实证；正常链路里 delegate marker 必有对应账本条目，
      // 走到这里说明数据不一致，log 让它可见，不静默）。
      void log.warn("agent-tools", "flushPendingReceipts", `delegate 兜底未落（${result.reason}），marker 标 abandoned`, {
        agentId, sessionId,
        details: { callId: marker.callId, route: marker.route },
      });
      settlePendingReceipt(manager, { callId: marker.callId, settleReason: "abandoned" });
      return;
    }
    // send：直发一条兜底（收件方在跑则排队；排队也算了送达——回执语义见 api 2.11）
    const snapshot = await peerSnapshot(marker.route.agentId, marker.route.sessionId);
    if (snapshot.state === "missing") {
      recordDeliveryFailure(manager, marker, text);
      return;
    }
    const selfName = ((await readAgent(agentId).catch(() => undefined))?.name ?? "").trim();
    const origin: TurnOrigin = {
      kind: "agent",
      agentId,
      ...(selfName !== "" ? { name: selfName } : {}),
      // 起作用的是 receipt:true（receiptRouteOf / isDeliveryTurnOf 都先看它，receipt-route.ts:100-101）；
      // via:"system" 标系统代发。不带 callId：兜底不是某次委托的交付凭证（设计 §7）。
      receipt: true,
      via: "system",
    };
    const dispatched = await dispatchPeerTurn(marker.route.agentId, marker.route.sessionId, text, origin, "receipt_fallback");
    if ("failed" in dispatched) {
      recordDeliveryFailure(manager, marker, text);
      return;
    }
    settlePendingReceipt(manager, { callId: marker.callId, settleReason: "fallback" });
    // 通知（§8.3，拍板 c）：用户不在派活方会话上时留一条可查历史；同 callId 去重（重试不重复留痕）；
    // kind 复用 peer_done（NoticeKind 仍四值，不加第五种）；isOnSession 是全局判据（agent-host 同一函数）。
    if (!isOnSession(marker.route.agentId, marker.route.sessionId) && !(await hasNoticeWithCallId(marker.route.agentId, marker.callId))) {
      void appendNotice(marker.route.agentId, {
        kind: "peer_done",
        sessionId: marker.route.sessionId,
        callId: marker.callId,
        text,
      });
    }
  } catch (error: unknown) {
    // 单条失败不影响其余 marker（deliverBatchReceipts 同一口径）；不抛出循环
    void log.error("agent-tools", "flushPendingReceipts", "单条兜底抛错（继续其余）", {
      agentId, sessionId,
      details: { callId: marker.callId, message: error instanceof Error ? error.message : String(error) },
    });
  }
}

/** 兜底投递失败（send 路径）：第一次记 deliveryFailedAt；重试仍失败 → abandoned + log + 通知一次（§9）。 */
function recordDeliveryFailure(manager: ManagerLike, marker: PendingReceiptMarker, text: string): void {
  if (marker.deliveryFailedAt !== undefined) {
    // 上一轮已失败过：这是重试，仍失败 → abandoned（终态；该目标最终收不到任何回执是诚实的终态——会话没了）
    settlePendingReceipt(manager, { callId: marker.callId, settleReason: "abandoned" });
    void log.error("agent-tools", "flushPendingReceipts", "兜底重试仍投递失败，marker 标 abandoned（该目标最终收不到回执）", {
      details: { callId: marker.callId, route: marker.route },
    });
    void appendNotice(marker.route.agentId, {
      kind: "peer_error",
      sessionId: marker.route.sessionId,
      callId: marker.callId,
      text: `一条派给你的回执两次投递都没能送达（${text.slice(0, 60)}…）`,
    }).catch(() => undefined);
    return;
  }
  markReceiptDeliveryFailed(manager, marker.callId);
  void log.warn("agent-tools", "flushPendingReceipts", "兜底投递失败（记 deliveryFailedAt，下轮 sweep 再试一次）", {
    details: { callId: marker.callId, route: marker.route },
  });
}

/** lifeos_receipts 的一行 owed（会话坐标 + 读侧派生 state）。 */
type OwedReceipt = {
  callId: string;
  fromAgentId: string;
  fromName?: string;
  dispatch: "send" | "delegate";
  route: { agentId: string; sessionId: string };
  projectId: string;
  sessionId: string;
  createdAt: string;
  state: "open" | "stale" | "settled";
  settledAt?: string;
  settleReason?: string;
};

/**
 * 本 Agent 全部会话的 marker 清单（lifeos_receipts 用；只读）。
 *
 * 为什么扫文件不装会话：装载每条会话要走 getSession（创建 Pi 会话、装配工具），
 * 查个清单不该付出这个代价。会话被删 → 文件没了 → 自然不报（拍板 (a) 的验收：删会话 = 债消失）。
 *
 * 读法（P1 + P2-5 修后）：
 * - sessionId 从文件名用 `SESSION_FILE_ID_RE` 反解（复用 peer.ts 的同一正则）——
 *   文件名形状是 `<时间戳>_<uuid>.jsonl`，整段去后缀会把时间戳主干当成 id（P1 实测）。
 * - 同一 sessionId 的多份文件（Pi 轮转/中断残留）→ **取 mtime 最新的主文件**（与
 *   `findSessionFile` 同一判据，0058 实测：选错空/旧文件会把会话读成旧内容）；按文件报会重复。
 * - **流式逐行过滤**（createReadStream + readline）：只把含 marker 的行留在内存——
 *   实测 coder 的 sessions 目录 340 MB、单文件最大 55 MB，整文件 readFile 是"查个欠账"付不起的代价（P2-5）。
 */
export async function owedReceiptsOf(agentId: string): Promise<OwedReceipt[]> {
  const { readdir, stat } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { createReadStream } = await import("node:fs");
  const { createInterface } = await import("node:readline");
  const projectsDir = join(resolveHome(), "agents", agentId, "projects");
  const projects = await readdir(projectsDir).catch(() => [] as string[]);
  const out: OwedReceipt[] = [];
  for (const projectId of projects) {
    const sessionsDir = join(projectsDir, projectId, "sessions");
    const files = (await readdir(sessionsDir).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl"));
    // 先按文件名反解 sessionId，同 sessionId 只留 mtime 最新的主文件（findSessionFile 同一判据）
    const primaryBySession = new Map<string, { file: string; mtimeMs: number }>();
    for (const file of files) {
      const sessionId = SESSION_FILE_ID_RE.exec(file)?.[1];
      if (sessionId === undefined) continue;   // 名字里没有 uuid 的不是会话文件，跳过（不猜）
      const mtimeMs = (await stat(join(sessionsDir, file)).catch(() => undefined))?.mtimeMs ?? 0;
      const current = primaryBySession.get(sessionId);
      if (current === undefined || mtimeMs > current.mtimeMs) primaryBySession.set(sessionId, { file, mtimeMs });
    }
    for (const [sessionId, primary] of primaryBySession) {
      const path = join(sessionsDir, primary.file);
      // 流式逐行：readline 背压由 stream 自管，内存只留含 marker 的行（marker 行在真实文件里是极少数）
      const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
      const branch: Array<{ type?: string; customType?: string; data?: unknown }> = [];
      try {
        rl.on("close", () => rl.close());
        for await (const line of rl) {
          if (!line.includes(PENDING_RECEIPT_ENTRY)) continue;
          try {
            const entry = JSON.parse(line) as { type?: string; customType?: string; data?: unknown };
            if (entry?.type === "custom" && entry.customType === PENDING_RECEIPT_ENTRY) branch.push(entry);
          } catch { /* 坏行跳过不猜 */ }
        }
      } catch { /* 读失败（权限/被删）：当无 marker，不拆整次扫描 */ }
      if (branch.length === 0) continue;
      const currentTurnId = currentTurnIdOf(agentId, sessionId);
      for (const marker of effectiveMarkersOf(branch)) {
        const state = receiptStateOf(marker, currentTurnId);
        out.push({
          callId: marker.callId,
          fromAgentId: marker.fromAgentId,
          ...(marker.fromName !== undefined ? { fromName: marker.fromName } : {}),
          dispatch: marker.dispatch,
          route: marker.route,
          projectId,
          sessionId,
          createdAt: marker.createdAt,
          state,
          ...(marker.settledAt !== undefined ? { settledAt: marker.settledAt } : {}),
          ...(marker.settleReason !== undefined ? { settleReason: marker.settleReason } : {}),
        });
      }
    }
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export function createAgentTools(ctx: ToolContext) {
  //
  // Task 0072：`capabilities` 已删除——工具可用性是唯一闸。
  // 管理员判据 = 持有 `lifeos_agent_grant`（见 tool-policy.ts 的 isToolAdmin）。
  // 建 Task 路径不判管理员（Task 0001）：跨 Agent 建 task 的权限 = 有没有 `lifeos_task_create_other`。

  /**
   * 「持有某个工具」的**唯一判据**（Task 0006）：管理员（结构身份）或 `agent.json.tools.granted` 里被授予。
   *
   * 实现只走 `effectiveToolsOf`（`tool-policy.ts` 的有效集：`isToolAdmin || granted`）。调用点**不得**
   * 各自再判 `isToolAdmin`——同一判据四处实现过一次：策略表说「admin 档、可授予」，工具体却只认
   * 「id === lifeosagent」，被授予的非管理员一调就 `feature_forbidden`（Task 0001 的 defects + Task 0006）。
   *
   * 读不到 `agent.json` 时按「没持有」处理（失败方向是**关**，不是开）；管理员由 id 决定，不依赖档案存在。
   */
  const holdsTool = async (name: string): Promise<boolean> => {
    const record = await readAgent(ctx.agentId).catch(() => undefined);
    return effectiveToolsOf(record ?? { id: ctx.agentId }).includes(name);
  };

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
      + "Fails when the agent is the factory Life Agent (lifeosagent, the only one that can grant tool permissions), has a running session, or is the last non-archived agent. "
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

  /**
   * 建 Task 的**唯一实现**（后端规范 2.6 / 2.7）：建在谁名下只由 `targetAgent` 这个入参决定，
   * **不读 `params.agent`**（Task 0001 已拍板）。
   *
   * 为什么保留一条实现、只换 ctx：`createTask(ctx, …)` 的 ctx 决定了全部落点
   * （目录 `tasksRootOfFeature`、工作区分支 `createTaskWorktrees({agentId})`、项目 path
   * `readProjectManifest(ctx.agentId)`、feature 登记 `appendFeatureTaskEntry({agentId})`）。
   * 换 ctx 就是换落点，一行都不用改；新写一份会立刻分叉出四处第二实现。
   *
   * 为什么目标是**入参**而不是从 `params` 里挑：Pi 的参数校验只按 schema 校验/coerce，
   * **不剥掉未声明的属性**（`pi-ai/utils/validation.js` 的 `validateToolArguments`）。只要这里读
   * `params.agent`，全员档的 `lifeos_task_create` 就多出一条隐藏的跨 Agent 入口（缺陷 A2）。
   */
  const createTaskAs = async (targetAgent: string, input: {
    title: string;
    category: string;
    type?: string | undefined;
    goal?: string | undefined;
    featureId?: string | undefined;
    /** 跨 Agent 时必须显式给（Task 0012 · C525）；同 Agent 忽略（用 ctx.projectId）。 */
    projectId?: string | undefined;
  }) => {
    const isForeign = targetAgent !== ctx.agentId;
    if (isForeign) {
      // 目标必须真实存在、且未归档 —— 否则会建出一个谁都打不开的目录。
      const target = await readAgent(targetAgent);
      if (target === undefined) throw new Error(`unknown_agent: 找不到 Agent "${targetAgent}"（用 lifeos_agent_list 看可用的 id）`);
      if (target.archivedAt !== undefined) throw new Error(`unknown_agent: Agent "${targetAgent}" 已归档：先恢复它，或换一个目标`);
    }
    /*
     * 项目：**跨 Agent 时不得吃缺省**（Task 0012 · C525）。
     * 旧代码 `projectId: ctx.projectId` —— 那个 id 是**调用方**当前项目，不代表对方参与了它，
     * 于是 Task 落进对方没参与的项目（云起左栏多出一个不该有的组）。
     * 判据只在 `dispatchTargetVerdict()` 一处，错误里带对方实际参与的项目清单。
     */
    const verdict = await dispatchTargetVerdict(ctx.agentId, targetAgent, input.projectId);
    if ("code" in verdict) throw new Error(`${verdict.code}: ${verdict.message}`);
    const projectId = isForeign ? verdict.projectId : ctx.projectId;
    const targetCtx = isForeign ? { agentId: targetAgent, projectId } : ctx;
    const result = await createTask(targetCtx, {
      title: input.title,
      ...(input.type !== undefined ? { type: input.type } : {}),
      category: input.category,
      ...(input.goal !== undefined ? { goal: input.goal } : {}),
      ...(input.featureId !== undefined ? { featureId: input.featureId } : {}),
    });
    if ("code" in result) throw new Error(result.message);
    const task = result.task;
    /*
     * 指针：**只有用自己的空间时才切**。
     *
     * 理由（协议 §7）：active_scope 回答「**这条会话**下一轮按哪个 Task 装配」。
     * 给别的 Agent 建 task 时，那条 task 不是"我在做的工作"，把它写进我的指针会让我
     * 下一轮拿着别人的 task.md 干活。
     */
    if (!isForeign) await ctx.onEnterTask?.(task.id, task.featureId);
    const files = task.docs ?? [];
    // 工作区 / 提交身份没建起来必须让人看见（协议 §3.7 «提交与署名»）：
    // 静默的话 Agent 会以为自己在工作区里提交，实际落成用户的全局身份。
    const skipped = result.skipped ?? [];
    const where = isForeign ? ` under agent ${targetAgent}` : "";
    return {
      content: [{
        type: "text" as const,
        // **给的必须是文档路径**（协议 §3.7「给模型的 Task 路径」）：`task.path` 是两个工作区的
        // 挂载点，主区那份没有文档（新建的 Task 更是连目录都没有），照着写就是凭空造文件或绕过检视。
        text: `Created task ${task.id} (${task.type} · ${task.category})${where} at ${task.docPath}\n`
          + `(write documents here; ${task.path} is the mount point in the main area — do not write there)\n`
          + `Files: task.md${files.length > 0 ? ` · ${files.join(" · ")}` : ""}\n`
          + (skipped.length > 0 ? `⚠ ${skipped.join("\n⚠ ")}\n` : "")
          + (isForeign
            ? `This task belongs to ${targetAgent}; **your own conversation pointer is unchanged** (you are still working in your previous task). `
              + `Hand it over with lifeos_send (feature ${task.featureId}, task ${task.id}).`
            : `This conversation now works in task ${task.id} (takes effect from the next turn). Next: fill the background with current facts, then the plan.`),
      }],
      // 字段名自解释：`mountPath` 一眼看得出是挂载点（不要往这写），`docPath` 才是写的地方。
      // 不给裸 `path`——名字中立，模型与人都容易拿错（reviewer 建议，Task 0004 · P2.5）。
      details: { id: task.id, number: task.number, docPath: task.docPath, mountPath: task.path, type: task.type, skipped, ownerAgentId: targetAgent, entered: !isForeign },
    };
  };

  const taskCreate = defineTool({
    name: "lifeos_task_create",
    label: "Create Life OS task",
    description:
      "Create a numbered task in the current project: a task directory with task.md (single source of truth), the shared task structure and the documents its type declares. "
      + "The type is open-ended: it names a folder under task-types/ that holds the type's template and rules (e.g. development, general). "
      + "If no existing type fits, discuss it with the user and add a new type template instead of forcing one. daily is reserved for the system's default task. "
      + "By default the task is created **in your own space** and becomes the current task of this conversation (applied from the next turn). "
      + "This tool only creates tasks in **your own space**. To create one under another agent, use lifeos_task_create_other (admin only).",
    promptSnippet: "Create a numbered task of a declared type (task-types/<type>) with task.md and its documents",
    promptGuidelines: [
      "Use lifeos_task_create when the user asks for real work — then fill the background first, with facts, before planning.",
      "Pick the type whose template fits the work; if none fits, discuss a new type with the user first.",
      "Keep task.md as the single place for status; update 当前指针 as you go. Status is a record, not a lock: the user may reopen a finished task at any time.",
      "To create a task under another agent, use lifeos_task_create_other (only the Life Agent has it by default).",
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
      // **只建自己的**：传的永远是 `ctx.agentId`。`params` 里没有 `agent`，这里也不从它读（Task 0001）。
      return await createTaskAs(ctx.agentId, params);
    },
  });

  /**
   * 把一条已有会话挂到**当前会话**下面（Task 0005 · 跨 Agent 子树的 manual 边）。
   *
   * 用户的话：「也可以把之前创建的其他 session 显示在这里（用户主动触发）」。
   * 与工具派活的边同形同落点（`lifeos_child_link` 写在父会话里），只是 `origin: "manual"`。
   *
   * 为什么不自动收编：自动挂在"谁的会话里写了我的 id"上，等于任何会话都能把自己挂到别人的树上
   * （architect 的护栏一：边 = 授权，只认父会话显式登记的）。
   */
  const sessionAttach = defineTool({
    name: "lifeos_session_attach",
    label: "Attach an existing session under this one",
    description:
      "Attach an existing session (possibly owned by another agent) under the current session, so it shows up in this "
      + "session's tree. Writes one `lifeos_child_link` entry (origin=manual) into the current session; the child session "
      + "itself is not modified. Idempotent — attaching the same session twice is a no-op. "
      + "**This is a display-only mount: it does NOT grant read access.** Reading its content still needs "
      + "`lifeos_session_read` (and that is what enforces the other agent's boundary).",
    promptSnippet: "Attach an existing session under this one (manual child link)",
    promptGuidelines: [
      "Use it when the user asks to bring an earlier session into the current one's tree.",
      "The entry is written on the parent side: the child session's own file stays untouched.",
    ],
    parameters: Type.Object({
      sessionId: Type.String({ description: "Session id to attach (the child)." }),
      agentId: Type.Optional(Type.String({ description: "Which agent owns that session. Defaults to you." })),
      projectId: Type.Optional(Type.String({ description: "Project the child session lives in. Optional — it is derived from the file location when omitted." })),
    }),
    async execute(_toolCallId, params) {
      if (ctx.sessionId === undefined || ctx.sessionId === "") {
        throw new Error("invalid_request: 需要在某个会话里调用（当前调用没有 sessionId）——子边记在父会话上");
      }
      const childAgent = (params.agentId ?? ctx.agentId).trim();
      const childSessionId = params.sessionId.trim();
      if (childSessionId === "") throw new Error("invalid_request: sessionId 不能为空");
      const child = await readAgent(childAgent);
      if (child === undefined) throw new Error(`unknown_agent: 找不到 Agent "${childAgent}"`);
      if (child.archivedAt !== undefined) throw new Error(`unknown_agent: Agent "${childAgent}" 已归档——先恢复它，或换一个来源`);
      // 存证：挂一条不存在的会话，以后每次组装都要处理一条永远读不到的边（错要错在写入时）。
      const exists = await sessionExists(childAgent, childSessionId).catch(() => false);
      if (!exists) throw new Error(`session_not_found: no session "${childSessionId}" under agent "${childAgent}"`);
      if (childAgent === ctx.agentId && childSessionId === ctx.sessionId) {
        throw new Error("invalid_request: 不能把会话挂到它自己下面");
      }
      /*
       * 幂等（协议 §2.3）：已经登记过就什么都不写。判据读**父会话的分支**（内存 + 已落盘），
       * 与组装行时的读法同一份（`childLinksFromBranch`）。
       */
      const branch = (await getSession(ctx.agentId, ctx.sessionId))?.session.sessionManager.getBranch() ?? [];
      const already = childLinksFromBranch(branch as ReadonlyArray<{ type?: unknown; customType?: unknown; data?: unknown }>)
        .some((link) => link.agentId === childAgent && link.sessionId === childSessionId);
      if (already) {
        return {
          content: [{ type: "text" as const, text: `Session ${childSessionId} (${childAgent}) is already attached under this session (nothing changed).` }],
          details: { sessionId: childSessionId, agentId: childAgent, attached: false },
        };
      }
      const projectId = params.projectId?.trim();
      appendChildLink(ctx.sessionEntries, {
        sessionId: childSessionId,
        agentId: childAgent,
        ...(projectId !== undefined && projectId !== "" ? { projectId } : {}),
        origin: "manual",
      });
      return {
        content: [{ type: "text" as const, text:
          `Attached session ${childSessionId} (${childAgent}) under this session.\n`
          + `The child session itself was not modified — the link is one entry in this session's own file.` }],
        details: { sessionId: childSessionId, agentId: childAgent, ...(projectId !== undefined && projectId !== "" ? { projectId } : {}), attached: true },
      };
    },
  });

  /*
   * 房间私聊（R3-P2 · Task 0050）：agent 主动给某个成员建一条私聊并发一句话。
   *
   * 与 HTTP 端点 `POST /api/rooms/:id/dm` **同一个内部函数**（`rooms/dm.ts` 的 `createRoomDm`）——
   * 两个入口只差“谁在要”（origin 归约 vs `canSeeRoom`），不差建会话的任何一步。
   * 那一轮必须**显式传 origin**（P2-5：`runTurn` 缺省是 USER_ORIGIN），否则成员触发的轮会被当房主。
   */
  const roomDm = defineTool({
    name: "lifeos_room_dm",
    label: "Send a private message to a room member",
    description:
      "Create (or reuse the empty latest) private 1:1 session with one room member and queue one message into it. "
      + "Use it when a room member should get a private follow-up instead of public chatter. "
      + "The target must be a member of the room (user member); the DM session gets viewer tool access and belongs to that member. "
      + "Constraints: a guest-triggered turn may only message the guest itself; an agent-triggered turn may message any member; the owner may message any member. "
      + "The message is queued (does not block this turn).",
    promptSnippet: "Create/reuse a private session with a room member and queue a message",
    promptGuidelines: [
      "Guest-triggered turns can only DM the guest themselves — never message another member on their behalf.",
      "Prefer the public room for things everyone should see; DMs are for private follow-ups.",
    ],
    parameters: Type.Object({
      roomId: Type.String({ description: "Room id (the agent must be a member of it)." }),
      userId: Type.String({ description: "Target member's user id (must be in room_members)." }),
      text: Type.String({ description: "Message to queue into the private session." }),
    }),
    async execute(_toolCallId, params) {
      const roomId = params.roomId.trim();
      const userId = params.userId.trim();
      const text = params.text.trim();
      if (roomId === "" || userId === "" || text === "") {
        throw new Error("invalid_request: roomId / userId / text 都不能为空");
      }
      const branch = ctx.sessionId === undefined
        ? []
        : ((await getSession(ctx.agentId, ctx.sessionId).catch(() => undefined))?.session.sessionManager.getBranch() ?? []);
      const requester = requesterFromOrigin(lastOriginOf(branch as ReadonlyArray<{ type?: string; customType?: string; data?: unknown }>));
      if (requester === undefined) {
        throw new Error("forbidden: 这条会话没有 turn origin，按最严拒绝建私聊（无法判定你是房主/成员）。");
      }
      const ownerId = requester.kind === "owner" ? ensureOwnerUser().id : undefined;
      const effective: RoomDmRequester = requester.kind === "owner" && ownerId !== undefined
        ? { kind: "owner", userId: ownerId }
        : requester;
      // 目标必须是该房成员（P1-10）；成员轮只能发自己。
      if (!isMember(roomId, "user", userId)) {
        throw new Error(`forbidden: ${userId} 不是房间 ${roomId} 的成员——私聊只能发给同房成员。`);
      }
      if (effective.kind === "guest" && effective.userId !== userId) {
        throw new Error("forbidden: 访客触发的轮次只能给自己建私聊（不能替别人建）。");
      }
      // 0069：目标与属主分开——`agentId` 是跑 DM 的 agent，`target` 是"这条私聊给谁"。
      const created = await createRoomDm({ roomId, agentId: ctx.agentId, target: { kind: "user", userId }, requester: effective });
      if (!created.ok) throw new Error(`${created.code}: ${created.message}`);
      // P2-5：显式传 origin（不是 USER_ORIGIN）——访客触发就是 guest，房主就是 user，agent 就是 agent。
      const verdict = await queueSessionInput(
        ctx.agentId, created.sessionId, text, turnOriginOfRequester(effective), [], { whenIdle: "enqueue" },
      );
      if ("code" in verdict && verdict.code === "session_not_found") {
        throw new Error(`session_not_found: 刚建/复用的私聊会话读不到：${created.sessionId}`);
      }
      // 入队不阻塞：下一条待处理消息由队列在会话空闲时拉起（调用方不等模型）。
      void resumeQueue(ctx.agentId, created.sessionId);
      return {
        content: [{ type: "text" as const, text:
          `Private session ${created.sessionId} with ${userId} ${created.reused ? "reused (was empty)" : "created"}; the message is queued.` }],
        details: { sessionId: created.sessionId, userId, reused: created.reused, queued: "queued" in verdict },
      };
    },
  });

  /*
   * 建 task 在别人空间（Task 0072）：**独立工具**而不是 lifeos_task_create 的一个参数——
   * 「建在谁的空间」由**工具**决定，参数里没有隐藏开关（Task 0001 拍板）。
   * 权限由策略表决定（access: "admin"）：普通 Agent 的 active set 里没有它，授给谁谁就能用；
   * 所以工具内部**不需要**再判能力位（"权限 = 有没有这个工具"）。
   */
  const taskCreateOther = defineTool({
    name: "lifeos_task_create_other",
    label: "Create a Life OS task under another agent",
    description:
      "Create a numbered task under **another agent** (not yourself). Only the Life Agent has this tool by default; "
      + "grant it to others with lifeos_agent_grant if they need to dispatch work that way. It does **not** switch your own pointer. "
      + "The task's project must be a project the target agent actually participates in (`projectId` is required for this tool — "
      + "an omitted value never means 'the target's project').",
    promptSnippet: "Create a task under another agent (admin only)",
    promptGuidelines: ["Prefer dispatching with lifeos_send when the other agent can create its own task."],
    parameters: Type.Object({
      agent: Type.String({ description: "Target agent id (must not be yourself)." }),
      title: Type.String({ description: "Task title; it becomes the directory name." }),
      category: Type.String({ description: "Category declared by the type template (e.g. A / B / C for development)." }),
      type: Type.Optional(Type.String({ description: "Task type folder name under task-types/ (default development)." })),
      featureId: Type.Optional(Type.String({ description: "Feature the task belongs to (omit = f-default)." })),
      projectId: Type.Optional(Type.String({
        description: "Project the task belongs to. **Required when the target agent is not you**: this tool creates under another agent, "
          + "so an omitted value never means 'the target's project' (it would silently fall back to your current project). "
          + "Use lifeos_project_list with that agent to see the projects it actually participates in.",
      })),
      goal: Type.Optional(Type.String({ description: "One-line verifiable goal." })),
    }),
    async execute(_toolCallId, params) {
      /*
       * `agent` 必填，且不得是自己。
       *
       * schema 已声明 `required: ["agent"]`，真链路由 Pi 的参数校验先拦（`validateToolArguments`）；
       * 这里再判一次：`tool.execute` 也会被直接调用（测试、内部转发都会绕过那道闸），而且
       * 「省了 agent」与「写了自己」的下一步完全不同，必须各自可行动地报错，不能静默回落成建自己的。
       */
      const targetAgent = typeof params.agent === "string" ? params.agent.trim() : "";
      if (targetAgent === "") {
        throw new Error("invalid_request: agent 必填——要建在谁名下就写谁的 id（用 lifeos_agent_list 看可用的 id）");
      }
      if (targetAgent === ctx.agentId) {
        throw new Error(`invalid_request: 这条工具只建在**别人**名下；给自己建请用 lifeos_task_create（agent=${ctx.agentId} 就是你自己）`);
      }
      return await createTaskAs(targetAgent, params);
    },
  });

  /*
   * 合并（Task 0073）：把某个 Task 的两个工作区合回各自 main 并删掉工作区。
   *
   * 这是对「合并只由用户触发」的**受控破例**（用户 2026-12-09 拍板要交给 reviewer）：
   * 所以它是 `admin` 档、可授予、且每次调用都留痕。
   * 语义完全复用 `mergeTask`（主区脏则拒；冲突回滚并报冲突文件，**不自动解**）。
   * **只做 git**：不 build、不重启——产物构建仍归用户，否则主区会跑出与进程错版的产物。
   */
  // —— 实例生命周期工具箱（Task 0009，life agent 专属）——

  /*
   * 外部工具包装层（Task 0085）：`lifeos_ext_agent_reach`。
   *
   * 单个包装只声明**差异**（二进制、白名单、安装提示）；六条统一处理在 `src/ext-tools.ts` 的
   * `runExtTool` 里（HOME 重定向 / 白名单 / 审计 / 错误归一 / 超时 / 截断）。
   * 白名单外（`login` / `add` / `update`）→ 拒：那些动作要用户在场，不能由 Agent 代做。
   */
  const EXT_AGENT_REACH: ExtToolSpec = {
    name: "agent-reach",
    bin: "agent-reach",
    allowedActions: ["channels", "search", "read", "doctor"],
    installHint: "安装见 ~/.agents/skills/agent-reach/SKILL.md；或用 `pipx install agent-reach`。",
  };

  const extAgentReachTool = defineTool({
    name: "lifeos_ext_agent_reach",
    label: "Run agent-reach (wrapped external tool)",
    description:
      "Run the external tool `agent-reach` **through Life OS**: its state lives in LIFEOS_HOME/state/ext/agent-reach "
      + "(HOME is redirected), every call is audited (ext_tool_run), output is truncated to 32KB and the timeout is bounded. "
      + "Allowed actions: channels / search / read / doctor. "
      + "Actions that need the user (login / add / update) are rejected — ask the owner to run them.",
    promptSnippet: "Run agent-reach through the Life OS wrapper (audited, state in Life OS)",
    promptGuidelines: [
      "Never call agent-reach directly via bash — always use this tool so the run is audited and its state stays inside Life OS.",
      "If it returns ext_not_installed, report the install hint to the user instead of trying to install it yourself.",
    ],
    parameters: Type.Object({
      action: Type.String({ description: "Sub-command: channels | search | read | doctor." }),
      args: Type.Optional(Type.Array(Type.String(), { description: "Arguments passed to the sub-command (count and length are bounded)." })),
      timeoutMs: Type.Optional(Type.Number({ description: "Timeout in ms (default 60000, max 300000)." })),
    }),
    async execute(_toolCallId, params) {
      const result = await runExtTool(EXT_AGENT_REACH, {
        action: params.action,
        args: params.args ?? [],
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        actor: ctx.agentId,
      }, {
        lifeosHome: resolveHome(),
        audit: (entry) => recordAudit({ action: "ext_tool_run", ...(entry.actor !== undefined ? { actor: entry.actor } : {}), detail: entry.detail }),
      });
      void log.info("agent-tools", "ext-tool", result.ok ? "外部工具调用成功" : "外部工具调用失败", {
        agentId: ctx.agentId,
        details: { tool: result.tool, action: result.action, exitCode: result.exitCode, durationMs: result.durationMs, error: result.error },
      });
      return {
        content: [{ type: "text" as const, text: renderExtResult(result) }],
        details: result,
        ...(result.ok ? {} : { isError: true }),
      };
    },
  });

  /*
   * 家目录同步（Task 0015）：模板 → 家目录，单向、默认 dry-run、只有 Life Agent 能调。
   * 双闸：TOOL_POLICY admin（第一道）+ 执行层 ctx.agentId === LIFE_AGENT_ID（第二道）。
   */
  const homeInstallTool = defineTool({
    name: "lifeos_home_install",
    label: "Sync the repo template into the Life OS home (life agent only)",
    description:
      "Sync **template → home** (the same implementation as `pnpm home:sync`): copies interaction-harness and "
      + "project specs from the repo into LIFEOS_HOME. **Dry-run by default** — pass apply:true to write. "
      + "Only template → home is allowed (arbitrary paths and reverse direction are rejected). Life agent only.",
    promptSnippet: "Sync template → home (dry-run by default, life agent only)",
    promptGuidelines: [
      "Call it without apply first and show the user the plan; only apply when they asked for the sync.",
      "It cannot sync any other path: the source is always this repo's template.",
    ],
    parameters: Type.Object({
      apply: Type.Optional(Type.Boolean({ description: "false (default) = dry-run; true = write into LIFEOS_HOME." })),
    }),
    async execute(_toolCallId, params) {
      // 双闸之二：执行层只认 Life Agent（admin 档被别人授予也调不动）。
      const gate = restartAllowed({ toolAccess: "admin", agentId: ctx.agentId });
      if (!gate.ok) throw new Error(gate.reason);
      const result = await runHomeInstall({
        templateRoot: process.cwd(),
        home: resolveHome(),
        apply: params.apply === true,
      });
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      if (result.applied) {
        recordAudit({
          action: "home_sync_applied", actor: ctx.agentId,
          detail: `files=${result.written.length},create=${result.plan.entries.filter((e) => e.action === "create").length},overwrite=${result.plan.entries.filter((e) => e.action === "overwrite").length}`,
        });
      }
      return {
        content: [{ type: "text" as const, text: result.text }],
        details: { applied: result.applied, written: result.written, entries: result.plan.entries },
      };
    },
  });


  const instanceDoctorTool = defineTool({
    name: "lifeos_instance_doctor",
    label: "Doctor the Life OS instance (read-only)",
    description:
      "Read-only health check of the running instance: version drift / port ownership / orphan worktree instances / "
      + "leftover processes / unmerged dev branches / dirty main / lockfile consistency. "
      + "Each check reports ok|warn|fail + evidence + advice. Never writes anything — run it before restart.",
    promptSnippet: "Read-only instance health check (admin only)",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params) {
      const report = runDoctor(createDoctorWorld({ repoRoot: process.cwd() }));
      const gate = preflightAllows(report);
      const lines = report.checks.map((c) =>
        `- ${c.id} [${c.state}] ${c.evidence}\n  建议：${c.advice}`);
      return {
        content: [{ type: "text" as const, text:
          `${report.summary}\npreflight：${gate.ok ? "通过" : `被 ${gate.blockers.join(",")} 阻断`}\n\n${lines.join("\n")}` }],
        details: { ...report, preflight: gate },
      };
    },
  });

  const instanceRestartTool = defineTool({
    name: "lifeos_instance_restart",
    label: "Restart the Life OS instance (life agent only)",
    description:
      "Orchestrated restart: preflight (doctor) → merge source into main → install → build (bare only) → "
      + "warm-up on a temp port → drain → stop old / restart via supervisor (SIGHUP) → verify. "
      + "Hard rules: a failed warm-up never stops the running instance; the kill step validates the pid "
      + "belongs to this repo; every step is journaled to state/instance-restarts.jsonl. "
      + "Double gate: TOOL_POLICY admin + hard check that the caller is the life agent.",
    promptSnippet: "Restart the instance safely (life agent only, double-gated)",
    parameters: Type.Object({
      source: Type.Optional(Type.String({ description: 'Branch to merge into main before restarting (default "main" = use main as-is).' })),
      skipBuild: Type.Optional(Type.Boolean({ description: "Skip pnpm build (bare mode only; supervised runs src directly and never builds)." })),
      dryRun: Type.Optional(Type.Boolean({ description: "Run preflight + print the plan; no writes, no restart." })),
    }),
    async execute(_toolCallId, params) {
      // 双闸之二：执行层硬校验（TOOL_POLICY admin 是第一道；admin 被授予他人也不能用这个）
      const gate = restartAllowed({ toolAccess: "admin", agentId: ctx.agentId });
      if (!gate.ok) throw new Error(gate.reason);
      const source = (params.source ?? "main").trim() || "main";
      const skipBuild = params.skipBuild === true;
      const dryRun = params.dryRun === true;
      const portArg = process.argv.find((arg) => arg.startsWith("--port="));
      const port = portArg === undefined ? 43120 : Number(portArg.slice("--port=".length));
      const io: RestartIo & { port: number } = createNodeRestartIo({ port, repoRoot: process.cwd() });
      const result = await executeRestart(io, {
        source, skipBuild, dryRun, port, repoRoot: process.cwd(),
        // Task 0013/0016/0018：坐标 + 发起会话随 pending 落盘（唯一取值点 = `restartCoordsOf`）。
        ...restartCoordsOf(ctx),
      });
      void log.info("agent-tools", "instance-restart", result.ok ? "编排推进" : "编排阻断", {
        agentId: ctx.agentId,
        details: { mode: result.mode, ok: result.ok, dryRun, source, oldPid: result.oldPid, supervisorPid: result.supervisorPid, runnerPid: result.runnerPid },
      });
      return {
        content: [{ type: "text" as const, text: (result.ok ? "重启编排：" : "重启编排未继续：") + result.message }],
        details: result,
      };
    },
  });

  const mergeTaskTool = defineTool({
    name: "lifeos_merge",
    label: "Merge a task's worktrees into main",
    description:
      "Merge a task's project and home worktrees back into their main branches, then delete the worktrees. "
      + "Refuses when the main area is dirty; on conflict it rolls back and reports the conflicting files (never auto-resolves). "
      + "It does **not** build or restart anything: after merging, the user still has to run the build and restart.",
    promptSnippet: "Merge a task's worktrees into main (admin only)",
    promptGuidelines: [
      "Only merge when the work has been reviewed and the branch is based on current main.",
      "If it reports conflict, stop and hand the conflicts to the user — do not resolve them yourself.",
    ],
    parameters: Type.Object({
      taskId: Type.String({ description: "Four-digit task id (e.g. 0072)." }),
      agentId: Type.Optional(Type.String({
        description: "Owner agent of the task (default: yourself). Merging **another agent's** task needs this — e.g. the reviewer merges coder's task.",
      })),
      projectId: Type.Optional(Type.String({ description: "Project of the task (default: your current project)." })),
      featureId: Type.Optional(Type.String({ description: "Feature id — needed when the same task number exists in several features." })),
    }),
    async execute(_toolCallId, params) {
      const featureId = params.featureId?.trim();
      // 合并谁的 Task：默认自己；reviewer 合 coder 的 Task 时传 agentId（Task 0073）
      const wantedOwner = (params.agentId ?? "").trim();
      const ownerId = wantedOwner === "" ? ctx.agentId : wantedOwner;
      const wantedProject = (params.projectId ?? "").trim();
      const ownerProject = wantedProject === "" ? ctx.projectId : wantedProject;
      const ownerCtx = { agentId: ownerId, projectId: ownerProject };
      const taskDir = await resolveTaskDir(ownerCtx, params.taskId.trim(), featureId === "" ? undefined : featureId);
      if (taskDir === undefined) {
        const candidates = await resolveTaskCandidates(ownerCtx, params.taskId.trim());
        throw new Error(
          `task_not_found: 找不到唯一的 Task ${params.taskId}`
          + (candidates.length > 1 ? `（同号在多个 feature：${candidates.join(" / ")}，请带 featureId）` : ""),
        );
      }
      const result = await mergeTask(taskDir);
      void log.info("agent-tools", "merge", "合并工作区", {
        agentId: ctx.agentId,
        details: { ownerId, taskId: params.taskId, taskDir, ok: result.ok, steps: result.steps.map((step) => ({ kind: step.kind, status: step.status, dirty: step.dirtyFiles?.length ?? 0 })) },
      });
      const lines = result.steps.map((step) =>
        // `dirtyFiles` 逐条列在 `step.message` 里（`dirtyMessageOf` 是唯一实现）：这里再拼一遍
        // 就会有两份文案，改一处忘另一处（backend 2.6）。回执里只补 message 放不下的结构字段。
        `- ${step.kind}: ${step.status} — ${step.message}`
        + (step.conflicts !== undefined && step.conflicts.length > 0 ? `\n  冲突文件：${step.conflicts.join(", ")}` : ""));
      return {
        content: [{ type: "text" as const, text:
          (result.ok ? "合并完成。\n" : "合并未完成（见下）。\n")
          + lines.join("\n")
          + (result.ok ? "\n\n**还需要用户构建并重启**：工具只做 git，不改产物。" : "") }],
        details: result,
      };
    },
  });

  /**
   * `lifeos_git_rm`（P2′ · feature f-b75pwn5nnrer）：Task 目录内的窄删除 + 一次提交。
   *
   * 业务全在 `src/task-git-rm.ts`（同一份实现将来给 HTTP 用），这里只是外壳（backend 2.6）：
   * 定位 Task（三态：找到 / 没有 / 同号多条，backend 2.7）+ 把结果原样回报。
   * **不合并**：合并只有 `lifeos_merge` 一个入口（设计 §2 步骤 5）。
   */
  const gitRmTool = defineTool({
    name: "lifeos_git_rm",
    label: "Delete paths inside one task directory",
    description:
      "Remove paths **inside one task's scope** and record the removal as exactly one commit. "
      + "Two segments: `paths` are relative to the **task directory** (tracked + untracked may be deleted); "
      + "`worktreePaths` are relative to the task's **home worktree root** and only **untracked/ignored** residue may be deleted there "
      + "(tracked content outside the task directory is refused — it may belong to another task or the shared layer). "
      + "Tracked paths go through `git rm`; untracked ones are deleted from disk; when nothing changes it commits nothing. "
      + "Dry-run by default (`apply:false`): lists each path with existence / tracked / size and touches nothing. "
      + "It never merges (call lifeos_merge for that), never touches state/, sessions/, .git/, never crosses into the repo worktree, "
      + "and never rewrites history (roll back with git revert).",
    promptSnippet: "Delete residue inside one task's directory (or untracked residue in its home worktree); dry-run by default",
    promptGuidelines: [
      "Use it only for residue or misfiled files — product code and docs are changed, not deleted.",
      "Show the dry-run list to the user before applying; if the deletion must reach main, call lifeos_merge separately.",
      "`paths` are relative to the task directory; `worktreePaths` are relative to its home worktree root (untracked only).",
      "Wildcards, '..', absolute paths and state/, sessions/, .git/ are refused in both segments.",
    ],
    parameters: Type.Object({
      taskId: Type.String({ description: "Four-digit task id (e.g. 0011); the full directory name is also accepted." }),
      paths: Type.Optional(Type.Array(Type.String(), {
        description:
          "Paths relative to the task directory (tracked or untracked). No wildcards, no '..', no absolute paths. "
          + "At least one of `paths` / `worktreePaths` is required.",
      })),
      worktreePaths: Type.Optional(Type.Array(Type.String(), {
        description:
          "Paths relative to the task's home worktree root, for residue sitting **outside** the task directory "
          + "(e.g. 'x.tmp'). Only untracked/ignored entries are deletable there; tracked ones are refused.",
      })),
      reason: Type.String({ description: "Why these paths are removed (goes into the commit message and the audit row)." }),
      apply: Type.Optional(Type.Boolean({ description: "false/omitted = dry-run (list only). true = delete + exactly one commit." })),
      branchMode: Type.Optional(Type.Union([Type.Literal("reuse"), Type.Literal("create")], {
        description:
          "What to do when the task's branch already exists (it usually does: removing a worktree keeps the branch). "
          + "Default 'reuse' = check that branch out; 'create' = refuse when it exists.",
      })),
      agentId: Type.Optional(Type.String({
        description: "Owner agent of the task (default: yourself). Pass it to clean **another agent's** task (e.g. the Life Agent).",
      })),
      projectId: Type.Optional(Type.String({ description: "Project of the task (default: your current project)." })),
      featureId: Type.Optional(Type.String({ description: "Feature id — needed when the same task number exists in several features." })),
    }),
    annotations: { destructiveHint: true, idempotentHint: true },
    async execute(_toolCallId, params) {
      const wantedOwner = (params.agentId ?? "").trim();
      const ownerId = wantedOwner === "" ? ctx.agentId : wantedOwner;
      const wantedProject = (params.projectId ?? "").trim();
      const ownerProject = wantedProject === "" ? ctx.projectId : wantedProject;
      const wantedFeature = params.featureId?.trim();
      const ownerCtx = { agentId: ownerId, projectId: ownerProject };
      const located = await locateTaskDir(ownerCtx, params.taskId.trim(), wantedFeature === "" ? undefined : wantedFeature);
      if (located.kind !== "found") {
        // 三态（backend 2.7）：没有 → task_not_found；同号多条 → 报候选，不静默取第一条。
        const candidates = await resolveTaskCandidates(ownerCtx, params.taskId.trim());
        throw new Error(
          (located.kind === "none" ? "task_not_found: 找不到 Task " : "task_ambiguous: 同号在多个 feature：")
          + `${params.taskId}（${ownerId}/${ownerProject}）`
          + (candidates.length > 1 ? `：${candidates.join(" / ")}，请带 featureId` : ""),
        );
      }
      const entry = located.entry;
      // Task 编号取目录名的前四位（`params.taskId` 可能是完整目录名）：分支名与审计都要它，不能是模糊输入。
      const taskId = entry.dirName.slice(0, 4);
      const result = await gitRm({
        coords: { agentId: ownerId, projectId: ownerProject, featureId: entry.featureId, taskId, taskDirName: entry.dirName, taskDir: entry.dir },
        paths: params.paths,
        ...(params.worktreePaths !== undefined ? { worktreePaths: params.worktreePaths } : {}),
        reason: params.reason,
        apply: params.apply === true,
        // 缺省 reuse（设计 §2：分支已存在时 checkout，不 `-b` 硬建）；只认显式 "create"。
        branchMode: params.branchMode === "create" ? "create" : "reuse",
        callerId: ctx.agentId,
      });
      void log.info("agent-tools", "git_rm", result.ok ? "删除链路推进" : "删除未完成", {
        agentId: ctx.agentId,
        details: {
          ownerId, projectId: ownerProject, featureId: entry.featureId, taskId,
          status: result.status, apply: params.apply === true, committed: result.committed === true,
        },
      });
      return { content: [{ type: "text" as const, text: result.message }], details: result };
    },
  });

  /**
   * `lifeos_snapshot`（P3′ · feature f-b75pwn5nnrer）：四类运行数据的全量快照 + 五步换链。
   *
   * 业务全在 `src/snapshot.ts`（同一份实现将来给 HTTP / 脚本用），这里只是外壳（backend 2.6）：
   * 参数 + 审计 + 把结果原样回报。**dry-run 缺省**（与 privileged-actions 的纪律一致）。
   */
  const snapshotTool = defineTool({
    name: "lifeos_snapshot",
    label: "Back up Life OS runtime data (dry-run by default)",
    description:
      "Copy the four kinds of runtime data that are **not in git and cannot be rebuilt** — "
      + "`agents/*/projects/*/sessions/`, `state/`, the four memory roots, `config/` — into "
      + "`backup/<purpose>/<YYYYMMDD-HHMMSS>/` and publish it as `<purpose>/latest` (a **relative** symlink). "
      + "Every SQLite file goes through `VACUUM INTO` (a live WAL database must never be copied by cp). "
      + "The chain is: write `.tmp-<ts>/` → verify (per-file size + integrity_check + last-line parse) → "
      + "rename to `<ts>/` → symlink `latest.new` → rename to `latest`, so a crash never breaks the previous `latest`. "
      + "Nothing is hard-linked and nothing is incremental (sessions are append-only). "
      + "**Dry-run by default** (`apply:false`): lists the four classes, bytes, space check and leftovers, and changes nothing. "
      + "It also reads the home `.gitignore` and checks that it lists `backup/` (by reading the file itself rather than git's resolved ignore set, which local git config can alter): if the line is missing, the dry-run says so and "
      + "`apply` is refused (otherwise a task-worktree archive would silently commit the snapshot manifest into the home repo).",
    promptSnippet: "Back up runtime data (sessions/state/memory/config) into backup/<purpose>; dry-run by default",
    promptGuidelines: [
      "Call it without apply first and show the user the counts and the space check; only apply when they asked for a backup.",
      "It never deletes other snapshots; `replace:true` keeps only the new snapshot of the same purpose.",
      "If it reports `drifted` files, the snapshot is still usable — those session files were appended or atomically rewritten while being copied.",
      "If it reports the home `.gitignore` does not ignore `backup/`, add that line to the home repo first; `apply` stays refused until then.",
    ],
    parameters: Type.Object({
      purpose: Type.String({
        description: "Short purpose slug; it becomes the path segment `backup/<purpose>/` and is recorded in the audit row (e.g. 'pre-migration').",
      }),
      apply: Type.Optional(Type.Boolean({ description: "false/omitted = dry-run (nothing written); true = copy + verify + swap `latest`." })),
      replace: Type.Optional(Type.Boolean({ description: "true = after publishing, remove the other snapshots of the same purpose (keep only the new one)." })),
    }),
    annotations: { destructiveHint: true, idempotentHint: false },
    async execute(_toolCallId, params) {
      const apply = params.apply === true;
      const replace = params.replace === true;
      const result = await runSnapshot({ home: resolveHome(), purpose: params.purpose, apply, replace });
      // 审计：dry-run 不写（它一个字节都不改）；apply 的成功、被拒、失败都记一条（含 status）。
      if (apply) {
        recordAudit({ action: "snapshot", actor: ctx.agentId, detail: snapshotAuditDetail(result, { apply, replace }) });
      }
      void log.info("agent-tools", "snapshot", result.ok ? "快照链路推进" : "快照未完成", {
        agentId: ctx.agentId,
        details: { purpose: result.purpose, status: result.status, apply, replace, files: result.files, drifted: result.verify?.drifted.length },
      });
      return { content: [{ type: "text" as const, text: result.message }], details: result };
    },
  });

  /**
   * `lifeos_reclaim`（P4′+P5′ · feature f-b75pwn5nnrer）：失效产物回收。
   *
   * 业务全在 `src/reclaim.ts`（report / dry-run / apply 共用同一份判定）；这里只是外壳（backend 2.6）：
   * 参数 + 审计 + 把结果原样回报。**默认 dry-run**；`references` 不在 scope 枚举里（类型 + 运行时各一条）。
   */
  const reclaimTool = defineTool({
    name: "lifeos_reclaim",
    label: "Reclaim runtime artifacts (report first; dry-run by default)",
    description:
      "Reclaim rebuildable/expired runtime artifacts by three **hard-coded** scopes:"
      + " `tmp` (`tmp/<purpose>/<YYYYMMDD>/`, age = newest write inside), `rehearsal` (`~/lifeos-rehearsal-*`, age),"
      + " `backups` (`backup/<purpose>/<YYYYMMDD-HHMMSS>/`, keep the newest K per purpose)."
      + " **`references` is not a scope and never will be**: reference/ is the cross-project reference root (user assets, files with no git)."
      + " `report:true` is a read-only survey: deletable bytes per scope + the directories that do **not** follow the naming"
      + " convention + snapshot leftovers (`.tmp-*`, `latest.new`, dangling `latest`)."
      + " Dry-run by default. `apply:true` requires an explicit `scope` plus `olderThanDays` (tmp/rehearsal) or `keep` (backups)"
      + " — there are **no defaults** (§3.13). It refuses to delete the snapshot `latest` points to (re-point it first),"
      + " never follows symlinks, and never touches agents/projects/state/attachments/media/interaction-harness/config."
      + " Nothing is restored.",
    promptSnippet: "Reclaim tmp/rehearsal/backups (report first, dry-run by default, admin only)",
    promptGuidelines: [
      "Start with report:true (or omit apply) and show the user the plan; apply only after the user agreed, and pass the numbers they chose.",
      "keep / olderThanDays have no defaults: if the user did not give a number, ask — do not pick one.",
      "A backup that `latest` points to is refused; re-point latest first, then re-run.",
      "Directories that do not follow the naming convention are only reported: never rename or delete them on your own.",
      "`references` is not an available scope: reference/ holds cross-project material and user assets.",
    ],
    parameters: Type.Object({
      report: Type.Optional(Type.Boolean({ description: "true = read-only survey of all three scopes (non-conforming list + snapshot leftovers included)." })),
      scope: Type.Optional(Type.Union([
        Type.Literal("tmp"),
        Type.Literal("rehearsal"),
        Type.Literal("backups"),
      ], { description: "Scope to survey/delete. `references` is intentionally absent." })),
      olderThanDays: Type.Optional(Type.Number({ description: "Age threshold in days for tmp/rehearsal. No default; required for apply." })),
      keep: Type.Optional(Type.Number({ description: "How many newest snapshots to keep per backup purpose. No default; required for apply." })),
      apply: Type.Optional(Type.Boolean({ description: "false/omitted = dry-run (nothing deleted); true = delete the planned entries (requires scope + thresholds)." })),
    }),
    annotations: { destructiveHint: true, idempotentHint: true },
    async execute(_toolCallId, params) {
      const request = {
        report: params.report, apply: params.apply, scope: params.scope,
        olderThanDays: params.olderThanDays, keep: params.keep,
      };
      const result = await runReclaim({ home: resolveHome(), request });
      // 审计：只读模式不写（一个字节都不改）；apply 的成功、被拒、失败都记一条（含 status）。
      if (params.apply === true) {
        const verdict = validateReclaimRequest(request);
        recordAudit({
          action: "reclaim", actor: ctx.agentId,
          detail: reclaimAuditDetail(result, verdict.ok ? verdict.input : { mode: "apply", scopes: [] }),
        });
      }
      void log.info("agent-tools", "reclaim", result.ok ? "回收链路推进" : "回收未完成", {
        agentId: ctx.agentId,
        details: { mode: result.mode, status: result.status, deleted: result.deleted.length, failed: result.failed.length },
      });
      return { content: [{ type: "text" as const, text: result.message }], details: result };
    },
  });

  const taskList = defineTool({
    name: "lifeos_task_list",
    label: "List Life OS tasks",
    description: "List this project's tasks (number, feature, title, category, status, goal) by reading task.md in each task directory. Newest numbers last.",
    promptSnippet: "List this project's tasks and their status",
    parameters: Type.Object({}),
    async execute() {
      const tasks = await listTasks(ctx);
      if (tasks.length === 0) {
        return { content: [{ type: "text" as const, text: "No tasks in this project yet." }], details: { tasks: [] } };
      }
      /*
       * 为什么每行都带 featureId（Task 0001 · 2026-12-09 实测）：
       * 这个工具是 `lifeos_task_enter` 指引里「不确定编号就先看这里」的那一步。
       * 而 Task 编号**只在 feature 内唯一**（协议 §3.7）——architect 有 5 个 `0001`、coder 有 14 组同号。
       * 不带 featureId 时，五行输出只差 goal，调用方无从知道该给 enter 传哪个 featureId，
       * 只能靠 narration 猜或先撞一次 `task_ambiguous` 换候选（多一轮，且猜错会进错 Task）。
       * 所以：消歧需要的那个字段，必须出现在“用来消歧的那个工具”的输出里。
       */
      const text = tasks
        .map((task) => `${task.id} · ${task.featureId} · ${task.type}/${task.category} · ${task.status} · ${task.goal}`)
        .join("\n");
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
      featureId: Type.Optional(Type.String({ description: "Feature id — required when the same task number exists in several features (the error lists the candidates)." })),
    }),
    async execute(_toolCallId, params) {
      const wanted = params.taskId.trim();
      const wantedFeature = params.featureId?.trim();
      /*
       * 同号消歧（Task 0074）：复用 `locateTaskDir`（Task 0059 已实现的唯一一份）——
       * 裸编号命中多条 → 报候选；完整目录名是**精确身份**（不按编号回落）。
       * 改前这里自己写了一份 `tasks.find(...)`：取第一条（静默进错）+ 只传 found.id
       * （宿主再按 id 找 → task_ambiguous，连完整目录名都进不去）。
       */
      const located = await locateTaskDir(ctx, wanted, wantedFeature === "" ? undefined : wantedFeature);
      if (located.kind === "none") {
        const candidates = await resolveTaskCandidates(ctx, wanted);
        throw new Error(
          `No task ${wanted} in this project`
          + (candidates.length > 1 ? `（同号在多个 feature：${[...new Set(candidates)].join(" / ")}，请带 featureId）` : "")
          + ". Use lifeos_task_list to see the available tasks.",
        );
      }
      if (located.kind === "ambiguous") {
        const list = located.candidates.map((entry) => `- feature ${entry.featureId} · ${entry.dirName}`).join("\n");
        throw new Error(
          `task_ambiguous: ${wanted} 命中 ${located.candidates.length} 条，不猜：\n${list}\n`
          + `请带 featureId（${located.candidates.map((entry) => `"${entry.featureId}"`).join(" / ")}）。`,
        );
      }
      const summary = (await listTasks(ctx)).find((task) => task.dirName === located.entry.dirName);
      const found = {
        id: summary?.id ?? /^(\d{4})/.exec(located.entry.dirName)?.[0] ?? wanted,
        featureId: located.entry.featureId,
        title: summary?.title ?? located.entry.dirName.replace(/^\d{4}-/, ""),
        dirName: summary?.dirName ?? located.entry.dirName,
        docPath: summary?.docPath ?? located.entry.dir,
        path: summary?.path ?? located.entry.dir,
      };
      await ctx.onEnterTask?.(found.id, found.featureId);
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
      "长期记忆的使用约束见 shared workspace knowledge/memory-usage.md（projects/workspace/knowledge/memory-usage.md）：任务开始先主动 search 一次；该写/不该写的判据都在那里。",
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
      const ownerId = ensureOwnerUser().id;   // 主人实体：读序最后一跳（T5b · A2；自己是主人时去重）
      if (params.scope === undefined) {
        const roles = defaultReadOrder({ agentId: ctx.agentId, projectId: ctx.projectId, ownerId });
        const hits = await searchMemoryScopes(roles, params.query, { limit });
        if (hits.length === 0) return { content: [{ type: "text" as const, text: "No memories found." }], details: { hits: [] } };
        const text = hits.map((hit) => `${roleLabel(hit.role)} · ${hit.score.toFixed(2)} · ${hit.id} · ${firstLine(hit.text)}`).join("\n");
        return { content: [{ type: "text" as const, text }], details: { hits } };
      }
      const resolved = resolveMemoryRole({
        agentId: ctx.agentId, currentProjectId: ctx.projectId, scope: params.scope as MemoryScope,
        ...(params.projectId !== undefined ? { targetProjectId: params.projectId } : {}), action: "search", ownerId,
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
      "长期记忆的使用约束见 shared workspace knowledge/memory-usage.md（projects/workspace/knowledge/memory-usage.md）：该写/不该写、scope 选择与参考项目对照都在那里。",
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
        ...(params.projectId !== undefined ? { targetProjectId: params.projectId } : {}), action: "record", ownerId: ensureOwnerUser().id,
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
        ...(params.projectId !== undefined ? { targetProjectId: params.projectId } : {}), action: "delete", ownerId: ensureOwnerUser().id,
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
    if (code === "human_target") {
      return `"${target}" is a human (the owner), not an agent. Use lifeos_message_owner to leave them a message — it lands in their thread with you and never runs a model.`;
    }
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
   * 列自己的会话（Task 0048）：`lifeos_send` guideline 里「派活前挑空闲会话复用」的数据源。
   *
   * 为什么必须有这个工具：guideline 原来就叫 agent 先调 `lifeos_session_list`——但工具不存在，
   * 规则悬空，每次派活默认 `kind:"new"`（会话越堆越多）。工具补的是判据的**输入**：
   * `state`（四态，来自 `row.activity.state`，本工具不自判）+ `taskId`/`featureId`（会话指针）
   * + `messageCount`（长会话接近压缩）+ `lastMessageAt`（挑最近的）。
   *
   * 一个形状一处实现：数据全部来自 `sessionRowsOf`（与 HTTP 列表同一份组装；本文件不扫任何会话目录）。
   * 访客集合不传——R2.2-136 起 `sessionRowsOf` 默认自动取，访客会话天然不在结果里。
   * 缺省列全部绑定项目（`listAgentProjects`）；传 `projectId` 只看一个。
   */
  const sessionList = defineTool({
    name: "lifeos_session_list",
    label: "List your own sessions (state, task, size)",
    description:
      "List YOUR OWN sessions (of this agent, across your bound projects) with state, current task, size and last activity. "
      + "Use it before lifeos_send to pick an idle session to reuse (session:{kind:\"id\"}) instead of opening a new one every time. "
      + "Skip sessions whose state is \"running\" (a turn is in flight; your dispatch would be queued behind it). "
      + "Prefer the most recent session with state:\"idle\" whose task.featureId matches the work you are about to dispatch. "
      + "A large messageCount means the session is long (likely near compaction) — prefer a new session for substantially new work. "
      + "Guest-owned sessions are excluded (same rule as the UI list). Read-only; no side effects.",
    promptSnippet: "List your own sessions (state + task) to pick one for reuse before dispatching",
    promptGuidelines: [
      "Before dispatching with session:{kind:\"new\"}, run the three steps: ① call lifeos_session_list; ② reuse (session:{kind:\"id\"}) the most recent session with state:\"idle\" and a matching task.featureId (same-domain continuation, no parallelism needed); ③ otherwise open session:{kind:\"new\"} (different feature or domain, parallel work, session too long or drifted, review tasks, or the previous work is closed out).",
    ],
    parameters: Type.Object({
      projectId: Type.Optional(Type.String({ description: "Only list sessions of this project id. Omit = all your bound projects." })),
    }),
    async execute(_toolCallId, params) {
      const wanted = params.projectId?.trim();
      const projects = wanted !== undefined && wanted !== "" ? [{ id: wanted }] : await listAgentProjects(ctx.agentId);
      const rows: SessionRow[] = [];
      for (const project of projects) {
        rows.push(...(await sessionRowsOf(ctx.agentId, project.id)));
      }
      // sessionRowsOf 排序是项目内的；跨项目合并后按同一键重排（最近活动在前）。
      rows.sort((a, b) => (a.time.lastActivityAt < b.time.lastActivityAt ? 1 : -1));
      const sessions = rows.map((row) => ({
        sessionId: row.sessionId,
        state: row.activity.state,
        ...(row.task !== null ? { taskId: row.task.id, featureId: row.task.featureId, taskTitle: row.task.title } : {}),
        title: row.title.display,
        messageCount: row.counts.total,
        ...(row.time.lastMessageAt !== undefined ? { lastMessageAt: row.time.lastMessageAt } : {}),
        project: row.project.id,
      }));
      const text = sessions.length === 0
        ? "No sessions yet."
        : sessions
          .map((row) => `${row.sessionId} · ${row.state} · ${row.project} · ${row.taskId ?? "—"} · ${row.messageCount} msgs · ${row.lastMessageAt ?? "—"} · ${row.title}`)
          .join("\n");
      return { content: [{ type: "text" as const, text }], details: { sessions } };
    },
  });

  /**
   * `lifeos_session_read` 的资源鉴权（R3-P1 · Task 0049）：读前按当前轮的发起方接 `canSee`。
   *
   * 为什么在工具层而不在 `readPeerSession`：读实现的单测（`session-read.test.mjs`）直接调它，
   * 那里没有 ctx/origin；鉴权需要的是“谁在读”，而那是**工具调用**的上下文。
   *
   * 归属来源（§6.2.2）：目标会话在 `guest_sessions` 里就用它的 `owner_principal`；否则 = 房主。
   * 主体：guest → 真 principal；owner → 房主（快速通道）；agent → 只一条判据（读房主会话保持现状，
   * 读访客名下 → 拒，§6.2.4）；无 origin → 拒（最严，§6.2.3）。
   */
  const assertCanReadSession = async (targetAgentId: string, targetSessionId: string): Promise<void> => {
    const link = readGuestSessionLink(targetSessionId);
    const ownerPrincipal = link === undefined ? "owner:local" : (link.ownerPrincipal ?? `user:${link.userId}`);
    const branch = ctx.sessionId === undefined
      ? []
      : ((await getSession(ctx.agentId, ctx.sessionId).catch(() => undefined))?.session.sessionManager.getBranch() ?? []);
    const actor = reduceTurnOrigin(currentOriginFromBranch(branch));
    if (actor.kind === "agent") {
      // §6.2.4：agent 轮读**房主名下**会话保持现状；读**访客名下**（owner 是访客）→ 拒。
      if (link !== undefined) {
        throw new Error(`forbidden: 会话 ${targetSessionId} 归 ${ownerPrincipal}（不是你这一轮的发起者/房主）；`
          + `agent 轮次只能读房主名下的会话。`);
      }
      return;
    }
    const principal = actor.kind === "guest"
      ? ({ kind: "guest", userId: actor.userId, inviteId: actor.inviteId } as const)
      : actor.kind === "owner"
        ? ({ kind: "anonymous-local" } as const)
        : undefined;
    if (principal === undefined) {
      throw new Error(`forbidden: 这条会话没有 turn origin，按最严拒绝读会话（session ${targetSessionId}）。`);
    }
    const verdict = canSee(principal, "read", { type: "session", sessionId: targetSessionId, agentId: targetAgentId, ownerPrincipal });
    if (!verdict.allowed) {
      throw new Error(`forbidden: 不能读会话 ${targetSessionId}（${verdict.reason}）——它不是你的会话。`);
    }
  };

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
      await assertCanReadSession(params.agent.trim(), params.sessionId.trim());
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

  /**
   * `lifeos_session_abort` 的资源鉴权（f-zdtamigmw11n C1）：打断前按四层主体判，先判后动。
   *
   * 归约唯一实现：调用者与目标双方都走 `reduceTurnOrigin`（api.md 2.7 一个形状一处实现，不写字段级第二套）。
   * 身份事实与 `assertCanReadSession` 同源：工具调用的身份 = 该轮发起者归约后的 Actor——
   * 用户在 Agent 会话里发起的轮 → owner；派活轮 → 发起方 Agent；回执轮 → 回执发送方 Agent。
   *
   * 四层主体（任一命中即放行；全不匹配 → 拒，fail-closed）：
   * - L4 管理员：`holdsTool(GRANT_TOOL_NAME)`（唯一判据，不直接判 isToolAdmin——agent-tools.ts 头部纪律）；
   * - L3 归属者：调用者归约 owner（owner 快速通道）；或调用者 guest 且目标 `owner_principal` 与其相等；
   * - L1 当前轮发起者：目标最后一条 origin 归约 == 调用者（agent 比 agentId 或目标 origin 的
   *   initiatorSessionId==调用者会话；guest 比 userId；batch 遍历 origins 任一命中）；
   * - L2 派活发起方：目标 origins 里任一条 agent origin 的 initiatorSessionId == 调用者会话
   *   （覆盖“目标会话后来被用户插话/处于回执轮”的场景）。
   *
   * 「跨级停不支持」（方案 R1 Q10）：arch 停不了孙级（tester），须经直接派活方——最小权限，文案说明免得当 bug 报。
   * 「会话所属 Agent 不放行」不补第五类（方案 R1 Q6）：会话主人停自己会话有 UI，模型不停自己。
   * 目标会话不存在/读不到 → origins 空 → L1/L2 不中；owner/管理员仍可过（abortSession 透传 not-found）。
   */
  const assertCanAbortSession = async (targetAgentId: string, targetSessionId: string): Promise<void> => {
    // L4 管理员（唯一判据：管理员 ∪ 被授予者；失败方向是关）。
    if (await holdsTool(GRANT_TOOL_NAME)) return;
    const callerBranch = ctx.sessionId === undefined
      ? []
      : ((await getSession(ctx.agentId, ctx.sessionId).catch(() => undefined))?.session.sessionManager.getBranch() ?? []);
    const caller = reduceTurnOrigin(currentOriginFromBranch(callerBranch));
    // L3 归属者：owner 快速通道；guest 名下会话比 owner_principal（与 assertCanReadSession 同一来源）。
    if (caller.kind === "owner") return;
    const link = readGuestSessionLink(targetSessionId);
    const ownerPrincipal = link === undefined ? "owner:local" : (link.ownerPrincipal ?? `user:${link.userId}`);
    if (caller.kind === "guest" && ownerPrincipal === `user:${caller.userId}`) return;
    // 目标会话 origins（不存在/读不到 → 空，fail-closed）。
    const branch = ((await getSession(targetAgentId, targetSessionId).catch(() => undefined))?.session.sessionManager.getBranch() ?? []);
    const origins = originsOf(branch as ReadonlyArray<{ type?: string; customType?: string; data?: unknown }>);
    const matchOrigin = (origin: TurnOrigin): boolean => {
      // batch（队列/房间合并轮）：遍历 origins 任一命中即放行（方案 R1 复检修正）。
      if (origin.kind === "batch") return origin.origins.some(matchOrigin);
      const actor = reduceTurnOrigin(origin);
      if (caller.kind === "agent") {
        if (actor.kind !== "agent") return false;
        // 同一 Agent（它的任何会话派的活、或它自己的会话轮）。
        if (actor.agentId === ctx.agentId) return true;
        // 或这个派活就是从调用者会话发出的。
        return origin.kind === "agent" && origin.initiatorSessionId !== undefined && origin.initiatorSessionId === ctx.sessionId;
      }
      if (caller.kind === "guest") return actor.kind === "guest" && actor.userId === caller.userId;
      return false; // none（无 origin）：最严，拒。
    };
    // L1：目标最后一条 origin（= 当前轮发起者）。
    const lastOrigin = origins.length > 0 ? origins[origins.length - 1] : undefined;
    if (lastOrigin !== undefined && matchOrigin(lastOrigin)) return;
    // L2：派活发起方——目标会话的任一条派活 origin 是从调用者会话发出的。
    if (ctx.sessionId !== undefined && ctx.sessionId !== ""
      && origins.some((origin) => origin.kind === "agent" && origin.initiatorSessionId === ctx.sessionId)) return;
    throw new Error(`forbidden: 不能打断会话 ${targetSessionId}（agent ${targetAgentId}）——四层判据全不匹配：`
      + `L1 它的当前轮发起者不是你；L2 你不是它的派活发起方；L3 会话不归你名下（owner ${ownerPrincipal}）；`
      + `L4 你不是管理员。要停别人的活，让它的直接派活方来停（跨级停不支持）。`);
  };

  /**
   * 打断一个会话的当前轮并清它的队列（f-zdtamigmw11n C1 · 方案 T3）。
   *
   * 为什么默认清队列：`abortSession` 只停当前 run，队列 pending 会在占位释放后立即触发下一轮——
   * C564 的原始痛点正是排队消息；“要对方停”= 轮和排队的活都不要继续。`purgeQueue:false` 只打断当前轮。
   * HTTP abort 路由是 owner-only（server.ts）：Agent 一律走本工具（鉴权四层主体）。
   */
  const sessionAbort = defineTool({
    name: "lifeos_session_abort",
    label: "Abort a session's current turn (interrupt, don't message)",
    description:
      "Interrupt another session: stop its current turn and (by default) clear its queued messages. "
      + "Use it when the other side should STOP — interrupt it instead of sending another message it would have to read and react to "
      + "(agent-collaboration: interrupt, don't message). "
      + "Three outcomes, reported honestly: aborted=true (a running turn was interrupted); "
      + "aborted=false with reason=\"idle\" (the session has no running turn — not an error); "
      + "error session_not_found (no such session). "
      + "purgeQueue defaults to true: the session's queue is cleared too (details.removed = how many queued items were dropped); "
      + "pass purgeQueue=false to only abort the current turn and keep queued work. "
      + "Authorization is enforced here, four-way: L4 admin / L3 session owner / L2 the dispatcher whose session initiated the target's work / "
      + "L1 whoever initiated the target's current turn; an unrelated agent is denied — have the direct dispatcher stop it instead (no cross-level abort). "
      + "HTTP POST .../abort is owner-only: agents must use this tool, never raw HTTP.",
    promptSnippet: "Abort a session's current turn and clear its queue (four-way authorization inside)",
    promptGuidelines: [
      "要对方停下来 → 打断（本工具），不要发一条它还得读完再反应的消息（agent-collaboration：打断而非发消息）。",
      "三态如实：aborted=true 真的打断了一轮；aborted=false+reason=\"idle\" 是会话空闲（不是错误，别重试）；session_not_found 是会话不存在。",
      "purgeQueue 默认 true（轮和排队的活一起停）；只想停当前轮、保留排队任务时显式传 false。",
    ],
    parameters: Type.Object({
      agent: Type.String({ description: "Agent that owns the session." }),
      sessionId: Type.String({ description: "Session id to abort." }),
      purgeQueue: Type.Optional(Type.Boolean({ description: "Also clear the session's queued messages (default true). Pass false to only abort the current turn." })),
    }),
    async execute(_toolCallId, params) {
      const targetAgentId = params.agent.trim();
      const targetSessionId = params.sessionId.trim();
      if (!isSafeSegment(targetSessionId)) throw new Error("invalid_request: sessionId 不合法");
      await assertCanAbortSession(targetAgentId, targetSessionId);
      const result = await abortSession(targetAgentId, targetSessionId);
      if (result === "not-found") throw new Error("session_not_found: 找不到这个会话");
      const purge = params.purgeQueue !== false; // 默认 true
      const removed = purge ? await clearQueued(targetAgentId, targetSessionId) : undefined;
      const aborted = result === "aborted";
      const text = aborted
        ? `已打断 ${targetAgentId} 的会话 ${targetSessionId}${purge ? `，并清空队列（移除 ${removed ?? 0} 条排队消息）` : "（队列保留）"}。`
        : `会话 ${targetSessionId} 当前没有在跑的回合（idle），无需打断${purge ? `；队列已清（移除 ${removed ?? 0} 条）` : "；队列保留"}。`;
      return {
        content: [{ type: "text" as const, text }],
        details: {
          agent: targetAgentId, sessionId: targetSessionId, aborted,
          ...(result === "idle" ? { reason: "idle" } : {}),
          ...(purge ? { removed: removed ?? 0 } : { purgeQueue: false }),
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
    projectId: Type.Optional(Type.String({ description: "Project the feature lives in. Required for kind='new'/'id' (omit for kind='back'). "
      + "**It is YOUR current project by default and does NOT mean the target participates in it** — for a cross-agent dispatch "
      + "it must be given explicitly and the target must participate, otherwise agent_not_in_project lists the projects it actually has." })),
    featureId: Type.Optional(Type.String({ description: "Feature (需求) the task belongs to. Required for kind='new'/'id'; omit for kind='back'." })),
    task: Type.Optional(Type.Object({
      kind: Type.Union([Type.Literal("one"), Type.Literal("many")], { description: "'one' for a single task, 'many' to list several." }),
      taskId: Type.Optional(Type.String({ description: "Four-digit task id when kind='one'." })),
      taskIds: Type.Optional(Type.Array(Type.String(), { description: "Task ids when kind='many'." })),
    }, { description: "Which task(s) of the target agent this work belongs to. Required for kind='new'/'id'; omit for kind='back'. No 'any' and no 'range'." })),
    /*
     * 工具-120（Task 0031）：派活必填「要不要回执」。Schema 层 Optional（back 不需要它），
     * execute 里对 kind='new'/'id' 硬校验——缺了报 invalid_request，不再允许「没说」被当成「没要求」。
     * 值随 origin.expectsReceipt 落盘并注入接收方身份段（speakerSection，OR 判定）。
     */
    receipt: Type.Optional(Type.Union([Type.Literal("required"), Type.Literal("none")], {
      description: "Whether this dispatch expects a receipt back. Required for kind='new'/'id' (omit for kind='back'). "
        + "'required' = the receiver MUST call lifeos_send({session:{kind:\"back\"}}) when done — and it WILL arrive: "
        + "if the executor forgets, the system sends a one-line fallback receipt at the end of its turn (three-layer guarantee). "
        + "'none' = not required, but if the message body asks for a receipt, the body wins (OR rule). "
        + "Omitting it is an error — the receiver is told explicitly either way, so 'not said' can never masquerade as 'not required'.",
    })),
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
      + "Receipt text (kind='back') follows the shared-workspace spec「agent-collaboration · 回执格式」：归属 + 结论 + 情况 + 验证（受阻时加一行「问题：需要谁决策什么」）。 "
      + "A receipt can also be a progress note (e.g. received, working on it) — every one you send clears the pending flag for this dispatch (R1-126). "
      + "Even if you do NOT plan to send a final receipt this turn (e.g. waiting for approval, or just answering briefly), "
      + "you MUST still send a progress receipt (kind:'back') to clear the pending flag — "
      + "otherwise the system's fallback fires at turn end and the dispatcher may think you forgot. "
      + "That fallback is a safety net, not a substitute: your own receipt carries the detail, the fallback carries only a conclusion. "
      + "receipt is REQUIRED for kind='new'/'id': 'required' tells the receiver a receipt is expected (injected into its context); "
      + "'none' says not required, but a receipt asked for in the message body still wins (OR rule). Omitting it is an error.",
    promptSnippet: "Hand work to another agent without waiting; send back a receipt with session:{kind:\"back\"} when done",
    promptGuidelines: [
      "After lifeos_send, tell the user what you handed off and to whom — do not claim the work is done.",
      "Even when you do NOT plan to send a final receipt this turn (waiting for approval, or answering briefly), still send a progress receipt (kind:\"back\") to clear the pending flag — otherwise the system's fallback fires at turn end.",
      "Never sleep or poll for the result; there is no automatic wake-up. When you finish the dispatched work, deliver a receipt with session:{kind:\"back\"} (no address parameters needed), then end your turn.",
      "Receipt text follows the shared-workspace spec agent-collaboration · 回执格式：归属 + 结论 + 情况 + 验证（受阻时加一行「问题：需要谁决策什么」），不粘贴大段内容。",
      "To read another session use lifeos_session_read with an explicit agent + sessionId — never guess ids.",
      "Do not pass large content through the message body. Write a handoff document to the target agent's task directory, then send a short message with the path.",
      "Before creating a new session, pick in three steps: ① call lifeos_session_list; ② reuse (session:{kind:\"id\", sessionId}) the most recent session with state:\"idle\" whose task.featureId matches this dispatch's featureId — when the new work continues the same code/domain and you do not need parallelism; ③ otherwise open session:{kind:\"new\"} (different feature or domain, parallel work, previous session too long or drifted, review tasks, or the previous work is closed out). Do not pile up new sessions when an existing one can continue the work.",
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
      /*
       * 工具-120：receipt 必填（back 已在上面分叉，走不到这里）。放在形状校验这一段——
       * 它与 agent/projectId 一样是「不知道就报」的参数，错误要在一切外部读盘之前发生。
       */
      if (params.receipt !== "required" && params.receipt !== "none") {
        throw new Error("invalid_request: 派活必须显式声明要不要回执（receipt: \"required\" | \"none\"）——"
          + "\"required\" = 对方完成后必须回执；\"none\" = 不要求，但若消息正文写了要回执仍以正文为准（OR 判定）");
      }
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
      // ③ project：跨 Agent 时必须显式给、而且**对方必须参与**（Task 0012 · C525，判据在 dispatchTargetVerdict）
      const projectVerdict = await dispatchTargetVerdict(ctx.agentId, targetAgent, projectIdParam);
      if ("code" in projectVerdict) throw new Error(`${projectVerdict.code}: ${projectVerdict.message}`);
      const cwd = await cwdOfProject(ctx.agentId, projectVerdict.projectId);
      if (!cwd.ok) throw new Error(`project_not_found: ${projectVerdict.projectId}（${cwd.message}）`);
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
      /*
       * 子边（Task 0005 · 跨 Agent 子树）：记在**我的会话**里，指向目标 Agent 下的那条会话。
       *
       * **写侧一律登记（Task 0087 修订，2026-12-21）**：`peer.conversation.created` 在**写时**分不开两种情形——
       * ① 同一 lane 里复用自己的会话（合法：`lifeos_send` 指定 sessionId 继续对话，`B-2` 契约要求留边）；
       * ② 给一条陌生会话发消息（用户报的树 bug）。两者都是 `created === false`。
       * 判别信息**只存在于目标会话自己的第一轮 origin**（`parentSessionId`），所以闸放在读侧：
       * `session-rows.ts` 对 `origin === "tool"` 的边要求目标自己的 `parentSessionId === 该父`，
       * 不等就不挂载（存量假边因此自愈），manual/backfill 不设限。
       *
       * 教训（案例 C522）：**写侧没有判别信息时，不要在写侧猜**——会把合法情形一起挡掉。
       *
       * 与 `appendPeerCall` 并存而不是取代它：那一份是「这次工具调用的对端是谁」（前端工具块
       * 「查看对话过程」的句柄，按 toolCallId 配对）；这一份是「我的子树里有哪些会话」，
       * 两种用途、两种读法。读侧（`childLinksOf`）会把两者按 (agentId, sessionId) 去重。
       */
      appendChildLink(ctx.sessionEntries, {
        sessionId, agentId: targetAgent, projectId: projectIdParam, origin: "tool", toolCallId,
      });
      // 同一 lane 里第几条 → 标题带序号（T3：同对端多条会话时列表能区分）
      const ordinal = await laneCount(ctx.agentId, peer.conversation.agentId, ctx.projectId, taskId)
        .catch(() => 1);
      /*
       * 标题 = 「与 <发起方> 的对话」（Task 0002 补充缺陷，2026-12-06 用户实测）。
       * 会话建在**目标 Agent** 名下（createPeerConversation 的 targetAgentId），它的对端是
       * 发起方（peer 标记的 peerAgentId）——所以标题该用发起方名字。
       * 反例（修前）：resolved.name 是目标 Agent 自己的名字 → fd 名下显示「与 Frontend Developer 的对话」。
       */
      /*
       * 标题（Task 0068）：以 **Task 名** 命名（用户 2026-12-08：「以任务名来命名，如果多个 session
       * 对应一个任务，就有编号」）。同号 Task 靠 featureId 消歧（Task 0066）；
       * 拿不到任务名 → `namePeerSession` 自己回落「与 X 的对话」，**不编名字**。
       *
       * 查**目标 Agent** 的列表（Task 0058）：这条 Task 属于目标 Agent——上面 `validateScope` /
       * `setSessionScope` 用的都是 `targetAgent`。查发起方会拿不到（回落「与 X 的对话」），
       * 而发起方在同一 feature 下有同号 Task 时更糟：取到的是**发起方那条**的题目。
       * project 用本轮的 `projectIdParam`（Task 的落点），不是 `ctx.projectId`——
       * 跨项目派活时两者不同，查发起方的当前项目同样会静默取空。
       */
      const taskTitle = taskId === ""
        ? undefined
        : (await listTasks({ agentId: targetAgent, projectId: projectIdParam })
            .then((tasks) => tasks.find((item) => item.id === taskId && item.featureId === featureIdParam)?.title)
            .catch(() => undefined));
      const initiatorName = ((await readAgent(ctx.agentId))?.name ?? "").trim();
      namePeerSession(
        await getSession(peer.conversation.agentId, sessionId),
        initiatorName !== "" ? initiatorName : ctx.agentId,
        peer.conversation.created ? ordinal : Math.max(1, ordinal),
        taskTitle,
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
        // 工具-120：回执要求随 origin 落盘（speakerSection 注入接收方；OR 判定），
        // 字段名是 expectsReceipt——receipt 已被「这一轮是回执」占用（turn-origin.ts 命名纪律）。
        expectsReceipt: params.receipt,
      };
      const dispatched = await dispatchPeerTurn(peer.conversation.agentId, sessionId, params.message, origin, "lifeos_send");
      if ("failed" in dispatched) {
        throw new Error(`Could not queue the message for ${targetAgent}: ${dispatched.failed}`);
      }
      const queuedNow = dispatched.queued;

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
    /*
     * 工具-120（Task 0031）：delegate 顶层必填 receipt，值广播到每条 child 的 origin
     * （expectsReceipt）。"none" = 不要求 child 回执（也就可能没有汇合唤醒）——这是派活方自己选的；
     * "required" = 现有链路（child back → 核销 → 恰一次汇合）。核销/汇合代码不改。
     */
    receipt: Type.Optional(Type.Union([Type.Literal("required"), Type.Literal("none")], {
      description: "Whether these children are expected to send receipts back. Required — omitting it is an error. "
        + "'required' = each child MUST call lifeos_send({session:{kind:\"back\"}}) when done (normal chain: ledger settles it, you get ONE convergence wake-up); "
        + "'none' = not required, but if a message body asks for a receipt, the body wins (OR rule) — with 'none' a child that never receipts means no convergence wake-up. "
        + "The value is broadcast to every child's turn origin and injected into its context.",
    })),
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
      + "IMPORTANT: do not pass large content in messages; write handoff documents and send paths. "
      + "receipt is REQUIRED: 'required' = children must receipt back (normal chain, one convergence wake-up); "
      + "'none' = not required — a child that never receipts means no wake-up; a receipt asked for in the message body still wins (OR rule).",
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
      // 工具-120：receipt 必填，fail-fast 在任何 child 校验/投递之前（部分成功之前先报缺参）。
      if (params.receipt !== "required" && params.receipt !== "none") {
        throw new Error("invalid_request: delegate 必须显式声明要不要回执（receipt: \"required\" | \"none\"）——"
          + "\"required\" = 每条 child 完成后必须回执（核销 + 恰一次汇合）；\"none\" = 不要求（child 不回执就没有汇合唤醒），消息正文写了要仍以正文为准（OR 判定）");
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
          // 工具-120：调用级 receipt 广播到每条 child（expectsReceipt，turn-origin.ts 命名纪律）。
          expectsReceipt: params.receipt,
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
        // 子边（Task 0005 · 跨 Agent 子树）：一条 child 一条边，`toolCallId` 用**本工具调用**的 id
        // （同一次 delegate 的 N 条 child 共享它；ch 的 id 是 `${toolCallId}#n`，那对边没有意义）。
        appendChildLink(ctx.sessionEntries, {
          sessionId, agentId: childAgent, projectId: childProject, origin: "tool", toolCallId,
        });
      }
      const call: DelegateCall = {
        id: callId,
        parentAgentId: ctx.agentId,
        parentSessionId: ctx.sessionId,
        projectId: ctx.projectId,
        children,
        createdAt: nowIso(),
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
      "Self-only: changes YOUR OWN avatar; there is no way to target another agent (the owner uses the UI for that).",
    ],
    annotations: { destructiveHint: false, readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({
      mediaId: Type.String({ description: "Asset id from lifeos_media_catalog (e.g. 'calm-otter')." }),
      agentId: Type.Optional(Type.String({ description: "Target agent id; defaults to the current agent." })),
    }),
    async execute(_toolCallId, params) {
      // 0006 · 头像 self-only（reviewer 抓的洞：原来任意 agentId 都放行）：
      // 工具只改**自己**的头像；owner 改别人走界面（PUT /api/agents/:id/avatar）。伪造 targetId = 结构性不可能？
      // 不——agentId 参数存在，所以必须在参数层拒。
      if (params.agentId !== undefined && params.agentId !== "" && params.agentId !== ctx.agentId) {
        throw new Error(`forbidden: lifeos_media_avatar_set is self-only (agent ${ctx.agentId});`
          + ` the owner changes other agents' avatars via the UI.`);
      }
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

  /**
   * 改名工具（Task 0006 · self-only）：**没有 targetId 参数**——这就是边界的实现方式
   * （reviewer P0-4：owner 例外落成工具 = "任何 agent 在用户在场那轮都能改任何人"；
   * schedule → owner / batch → owner 两条现成路径佐证）。
   * owner 改别人走已有 owner-only 路由 PUT /api/agents/:id（AgentConfig 界面在用）。
   */
  const agentRename = defineTool({
    name: "lifeos_agent_rename",
    label: "Rename your own Life OS agent",
    promptSnippet: "Rename your own agent (name/description/personality; self-only)",
    description:
      "Update the agent that is running this tool (self-only; there is no target parameter - you can only change yourself).\n"
      + "Sets the display name and/or description (agent.json, max 60/300, normalized like the owner's PUT /api/agents/:id),\n"
      + "and/or replaces the personality section of your identity.md. Human entities are renamed by the owner via /api/profile.",
    annotations: { destructiveHint: false, readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    parameters: Type.Object({
      name: Type.Optional(Type.String({ description: "New display name (max 60; whitespace collapsed; non-empty)." })),
      description: Type.Optional(Type.String({ description: "New description (max 300)." })),
      personality: Type.Optional(Type.String({ description: "New text for the personality (人) section of identity.md; replaces that section." })),
    }),
    async execute(_toolCallId, params) {
      const name = params.name !== undefined ? normalizeAgentName(params.name, 60) : undefined;
      if (params.name !== undefined && name === undefined) {
        throw new Error("invalid_name: name must be a non-empty string (max 60).");
      }
      if (name === undefined && params.description === undefined && params.personality === undefined) {
        throw new Error("invalid_request: nothing to change - give name / description / personality.");
      }
      const self = await readAgent(ctx.agentId);
      if (self === undefined) throw new Error(`not_found: agent ${ctx.agentId} does not exist.`);
      if (agentKindOf(self) !== "ai") {
        throw new Error(`not_ai_entity: ${ctx.agentId} is a human entity; rename it via /api/profile (owner-only).`);
      }
      const changedName = name !== undefined && name !== self.name;
      await writeAgent({ ...self, ...(name !== undefined ? { name } : {}), ...(params.description !== undefined ? { description: params.description.trim().slice(0, 300) } : {}) });
      // personality：identity.md 的「## 人格」段级替换（段边界 = 下一个 "## " 或 EOF；缺段则追加）——不整文件重写。
      if (params.personality !== undefined) {
        const identityPath = join(resolveHome(), "agents", ctx.agentId, "identity.md");
        const current = await readFileP(identityPath, "utf8").catch(() => undefined);
        if (current === undefined) throw new Error(`not_found: identity.md missing for ${ctx.agentId}.`);
        const lines = current.split("\n");
        const start = lines.findIndex((line) => line.trim() === "## 人格");
        const block = ["## 人格", "", `- ${params.personality.trim()}`].join("\n");
        let next: string[];
        if (start === -1) next = [...lines, "", block];
        else {
          let end = lines.length;
          for (let i = start + 1; i < lines.length; i += 1) {
            const line: string = lines[i] ?? "";
            if (line.startsWith("## ")) { end = i; break; }
          }
          next = [...lines.slice(0, start), ...block.split("\n"), ...lines.slice(end)];
        }
        await writeFileP(identityPath, next.join("\n"), { encoding: "utf8", mode: 0o600 });
      }
      if (changedName) {
        recordAudit({ action: "agent_renamed", actor: ctx.agentId, agentId: ctx.agentId, detail: `old=${self.name},new=${name}` });
        // 0006 · S4：改名广播（rename 才发；与 owner 界面路径同源）
        broadcast({ type: "agents_changed" });
      }
      return {
        content: [{ type: "text" as const, text: `Agent ${ctx.agentId} updated: name=${name ?? self.name}${params.description !== undefined ? ", description set" : ""}${params.personality !== undefined ? ", personality set" : ""}.` }],
        details: { ok: true, name: name ?? self.name, changed: changedName },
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
   * review 工具的 Task 定位（Task 0059）：`taskId`（编号或完整目录名）+ 可选 `featureId`。
   *
   * 为什么加 featureId：协议 §3.7 里 Task ID **只在 feature 内唯一**
   *（`f-default/0057` 与 `f-5x5c34tk4m3g/0057` 合法并存）。改前只接 taskId：
   * 同号 → `resolveTaskDir` 返回 undefined（报 "No task"）；传完整目录名又因编号前缀命中两条。
   * **不猜**：唯一匹配保持旧行为，多条就把候选（agent/project/feature/taskId/title）报出来，
   * 调用方带上 featureId 再来。
   *
   * 为什么加 agentId（Task 0060 · 缺陷 H2）：改前定位恒用 `ctx.agentId`，于是 reviewer 看不到 coder 的 Task、
   * 评论也留不到作者的 Task 上（调度方核对检视状态同样被挡）。`agentId` 缺省 = 调用者自己，
   * 与 `lifeos_merge` 的 `agentId` 同形同语义；跨 Agent 检视是协作常态，不另加权限判据
   *（工具可用性就是唯一的闸，Task 0072）。
   */
  const resolveReviewTask = async (taskIdInput: string, featureIdInput?: string, agentIdInput?: string) => {
    const taskId = taskIdInput.trim();
    const featureId = featureIdInput?.trim();
    // 检视对象是谁的 Task：默认自己；看别人的 Task 时传作者的 id（与 lifeos_merge 同一写法）。
    const wantedOwner = (agentIdInput ?? "").trim();
    const ownerAgentId = wantedOwner === "" ? ctx.agentId : wantedOwner;
    const ownerCtx = { agentId: ownerAgentId, projectId: ctx.projectId };
    const located = await locateTaskDir(ownerCtx, taskId, featureId === "" ? undefined : featureId);
    const inFeature = featureId === undefined || featureId === "" ? "" : ` in feature ${featureId}`;
    if (located.kind === "found") {
      return {
        taskDir: located.entry.dir,
        agentId: ownerAgentId,
        projectId: ctx.projectId,
        taskId: /^(\d{4})/.exec(located.entry.dirName)?.[0] ?? taskId,
        featureId: located.entry.featureId,
      };
    }
    // 报错说**目标** Agent：说调用者会让排查方向反掉（"我这明明没有 0057"其实是别人名下有）。
    if (located.kind === "none") {
      throw new Error(`No task ${taskId}${inFeature} in ${ownerAgentId}/${ctx.projectId}. Use lifeos_task_list to see the available tasks.`);
    }
    const candidates = located.candidates.map((entry) => {
      const id = /^(\d{4})/.exec(entry.dirName)?.[0] ?? entry.dirName;
      const title = entry.dirName.replace(/^\d{4}-/, "");
      return `- agent ${ownerAgentId} · project ${ctx.projectId} · feature ${entry.featureId} · task ${id} · title ${title}`;
    });
    throw new Error(
      `Task ${taskId}${inFeature} matches ${located.candidates.length} tasks in ${ownerAgentId}/${ctx.projectId} — not guessing:\n`
      + `${candidates.join("\n")}\n`
      + `Pass featureId to pick one (${located.candidates.map((entry) => `"${entry.featureId}"`).join(" / ")}).`,
    );
  };

  /** 定位结果回显给调用方的四元组（谁 / 哪个 project / 哪个 feature / 哪条）——一件事一处形状（api 2.7）。 */
  const reviewTaskRef = (task: { agentId: string; projectId: string; featureId: string; taskId: string }) =>
    ({ agentId: task.agentId, projectId: task.projectId, featureId: task.featureId, taskId: task.taskId });

  /** review 工具共用的三个定位参数（同一个参数形状只写一次，api 2.7）。 */
  const reviewTaskLocator = () => ({
    taskId: Type.String({ description: "Task number (e.g. '0057'); the full directory name is also accepted." }),
    featureId: Type.Optional(Type.String({
      description: "Feature (需求) id (e.g. 'f-default'). Needed when the same task number exists in several features; a unique match works without it.",
    })),
    agentId: Type.Optional(Type.String({
      description: "Owner agent of the task (default: yourself). Pass the author's id to review **another agent's** task — e.g. a reviewer inspecting coder's task. Same shape and meaning as lifeos_merge's agentId.",
    })),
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
      "If the same task number exists in several features, pass featureId (an ambiguous number returns the candidate list instead of guessing).",
      "To review another agent's task (e.g. reviewer inspecting coder's), pass agentId with the author's id; omit it for your own tasks.",
      "It only summarises: use lifeos_review_comments for the full comment text and replies.",
      "Threads the user raised can only be closed by the user: reply in them instead of resolving.",
    ],
    parameters: Type.Object({
      ...reviewTaskLocator(),
    }),
    async execute(_toolCallId, params) {
      const task = await resolveReviewTask(params.taskId, params.featureId, params.agentId);
      const overview = await reviewOverviewOf(task.taskDir, task.taskId);
      return {
        content: [{ type: "text" as const, text: formatReviewOverview(overview) }],
        details: { overview, task: reviewTaskRef(task) },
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
      ...reviewTaskLocator(),
    }),
    async execute(_toolCallId, params) {
      const task = await resolveReviewTask(params.taskId, params.featureId, params.agentId);
      /*
       * 事件里的 agentId/projectId 是**调用者**（Task 0060 的取舍，写进 log）：前端的闸是
       * "用户此刻是不是就待在这个 agent×project 里"——请求来自调用者的会话，用户就在那儿看。
       * 改成目标 Agent 会让用户在被 reviewer 请求时收到"在另一个项目里"的提示而不开面板。
       * 面板本身只认 taskDir（`/api/review/diff`），跨 Agent 一样能打开被检视那条 Task。
       */
      broadcast({ type: "review_open", taskId: task.taskId, taskDir: task.taskDir, agentId: ctx.agentId, projectId: ctx.projectId });
      return {
        content: [{ type: "text" as const, text: `Asked the UI to open the review panel for task ${task.taskId} (${task.taskDir}).` }],
        details: { taskId: task.taskId, taskDir: task.taskDir, task: reviewTaskRef(task) },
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
      "If the same task number exists in several features, pass its featureId — the error lists the candidates when you omit it.",
      "Pass pendingForMe:true to get only the unresolved threads that wait for you (or for nobody yet) — that is your review TODO list.",
    ],
    parameters: Type.Object({
      ...reviewTaskLocator(),
      pendingForMe: Type.Optional(Type.Boolean({ description: "Only unresolved threads that wait for this agent (or nobody yet). This is the review TODO list." })),
      state: Type.Optional(Type.String({ description: "Filter by state: draft / open / resolved." })),
    }),
    async execute(_toolCallId, params) {
      const task = await resolveReviewTask(params.taskId, params.featureId, params.agentId);
      const all = await readComments(task.taskDir);
      let comments = all;
      if (params.state === "draft" || params.state === "open" || params.state === "resolved") {
        comments = comments.filter((c) => c.state === params.state);
      }
      if (params.pendingForMe === true) {
        // 未闭环 = 我的待办（用户在 2026-11-05 明确："他有很多还没闭环的，那只是他的 TODO"）
        comments = pendingFor(comments, "agent");
      }
      if (comments.length === 0) {
        return {
          content: [{ type: "text" as const, text: `No review comments on task ${task.taskId} match.` }],
          details: { comments: [], task: reviewTaskRef(task) },
        };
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
        content: [{ type: "text" as const, text: `${comments.length} review thread(s) on task ${task.taskId}:\n${lines.join("\n")}` }],
        details: { comments, task: reviewTaskRef(task) },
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
      ...reviewTaskLocator(),
      source: Type.String({ description: "'worktree' (project code) or 'lifeos' (the task's own documents)." }),
      path: Type.String({ description: "File path relative to the source root, e.g. 'README.md'." }),
      side: Type.String({ description: "Which side of the diff: 'old' (removed) or 'new' (added/context)." }),
      start: Type.Number({ description: "First line (1-based)." }),
      end: Type.Number({ description: "Last line (1-based; same as start for a single line)." }),
      body: Type.String({ description: "The comment text." }),
      marks: Type.Optional(Type.Array(Type.String(), { description: "Optional tone marks." })),
    }),
    async execute(_toolCallId, params) {
      const task = await resolveReviewTask(params.taskId, params.featureId, params.agentId);
      if (params.source !== "worktree" && params.source !== "lifeos") throw new Error("source must be 'worktree' or 'lifeos'");
      if (params.side !== "old" && params.side !== "new") throw new Error("side must be 'old' or 'new'");
      if (!Number.isFinite(params.start) || !Number.isFinite(params.end) || params.start < 1 || params.end < 1) {
        throw new Error("start/end must be 1-based line numbers (>= 1)");
      }
      const saved = await upsertComment(task.taskDir, {
        taskId: task.taskId,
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
        details: { comment: saved, task: reviewTaskRef(task) },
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
      ...reviewTaskLocator(),
      id: Type.String({ description: "Thread (comment) id, from lifeos_review_comments." }),
      body: Type.String({ description: "The reply text: what you did, and where." }),
    }),
    async execute(_toolCallId, params) {
      const task = await resolveReviewTask(params.taskId, params.featureId, params.agentId);
      const updated = await addReply(task.taskDir, params.id.trim(), { author: { kind: "agent", id: ctx.agentId }, body: params.body });
      return {
        content: [{ type: "text" as const, text: `Replied in thread ${updated.id} (${updated.replies.length} repl${updated.replies.length === 1 ? "y" : "ies"}). Waiting for: ${updated.awaiting ?? "nobody"}.` }],
        details: { comment: updated, task: reviewTaskRef(task) },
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
      ...reviewTaskLocator(),
      id: Type.String({ description: "Thread (comment) id, from lifeos_review_comments." }),
      resolved: Type.Optional(Type.Boolean({ description: "true = close (default), false = reopen." })),
    }),
    async execute(_toolCallId, params) {
      const task = await resolveReviewTask(params.taskId, params.featureId, params.agentId);
      const target = params.resolved === false ? "open" : "resolved";
      const updated = await setCommentState(task.taskDir, params.id.trim(), target, { kind: "agent", id: ctx.agentId });
      if (updated === undefined) throw new Error(`No review comment ${params.id} on task ${task.taskId}.`);
      return {
        content: [{ type: "text" as const, text: `Thread ${updated.id} is now ${updated.state}.` }],
        details: { comment: updated, task: reviewTaskRef(task) },
      };
    },
  });

  /**
   * 建 feature（需求）：建两层目录与 feature.json。
   * 在自己 project 下建是默认能力；跨 project 需要**持有该工具**（管理员或 `tools.granted` 被授予），
   * 判据只走 `holdsTool` → `effectiveToolsOf`（Task 0006）。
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
      "Creating under another project requires holding this tool (admins do; others need it granted with lifeos_agent_grant).",
    ],
    parameters: Type.Object({
      title: Type.String({ description: "Feature title (display only, not used in the id)." }),
      projectId: Type.String({ description: "Project this feature belongs to." }),
      docs: Type.Optional(Type.Array(Type.String(), { description: "Relative doc paths to register, e.g. ['docs/需求.md']." })),
    }),
    async execute(_toolCallId, params) {
      if (params.projectId.trim() !== ctx.projectId && !(await holdsTool("lifeos_feature_create"))) {
        throw new Error(`feature_forbidden: 跨 project 建 feature 需要持有 lifeos_feature_create（当前 project ${ctx.projectId}，目标 ${params.projectId}）——让 Life Agent 用 lifeos_agent_grant 给 ${ctx.agentId} 授 lifeos_feature_create`);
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
    promptGuidelines: ["Requires holding this tool (admins do; others need it granted) or being the feature's creator."],
    parameters: Type.Object({
      featureId: Type.String({ description: "Feature id." }),
      agentId: Type.String({ description: "Agent id to add." }),
      projectId: Type.Optional(Type.String({ description: "Feature's project (defaults to current)." })),
    }),
    async execute(_toolCallId, params) {
      const projectId = (params.projectId ?? ctx.projectId).trim();
      const manifest = await readSharedFeature(projectId, params.featureId.trim());
      // 创建者宽限保留（Task 0006 明确不改它）：创建过这个 feature 的 Agent 不必再持有本工具。
      const allowed = (await holdsTool("lifeos_feature_add_member")) || manifest?.createdBy === ctx.agentId;
      if (!allowed) throw new Error(`feature_forbidden: 加成员需要持有 lifeos_feature_add_member 或是该 feature 的创建者——让 Life Agent 用 lifeos_agent_grant 给 ${ctx.agentId} 授 lifeos_feature_add_member`);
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
      + "The task must already exist. Adding another agent's task requires holding this tool (admins do; others need it granted).",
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
      if (params.agentId.trim() !== ctx.agentId && !(await holdsTool("lifeos_feature_add_task"))) {
        throw new Error(`feature_forbidden: 登记别的 Agent 的 task 需要持有 lifeos_feature_add_task——让 Life Agent 用 lifeos_agent_grant 给 ${ctx.agentId} 授 lifeos_feature_add_task`);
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

  /*
   * 小组（协议 §3.15 · Task 0006a）：一个 task 一份 `group.json`，成员集合只回答「这个 task 由谁一起完成」。
   *
   * 参数是**四元组** `{projectId, featureId, taskId}`：Task 编号不带 feature 就不唯一（协议 §3.7）。
   *
   * **定位顺序必须“先自己、后跨 Agent”**（reviewer 2026-12-22 指出）：本 feature 的编号分布实测
   * `0001×3 / 0002×3 / 0003×2 / 0004×2`——5/7 个编号同号，**同号是常态**。若先遍历全体再按歧义拒绝，
   * 就等于把唯一合法的路径（“我自己那条”）也挡了。所以：
   *   ① 先按 `ctx.agentId` 定位——命中即用，根本不进入歧义判断；
   *   ② `show` 自己那条未命中才跨 Agent 扫（保留“看别人组”），且可用 `ownerAgentId` 指定看谁；
   *   ③ `create` 不把“扫”当作可行路径：只有 owner 能写；扫描只在失败时用来把 owner 写进 403 文案。
   * 扫描按 `agents/` 目录枚举（含已归档实体：归档的 task 仍在，报 task_not_found 会是误导）。
   */
  const assertGroupCoords = (featureId: string, taskId: string): { id: string; feature: string } => {
    const id = taskId.trim();
    if (!/^\d{4}$/.test(id)) throw new Error(`invalid_task_id: taskId 应为四位编号（如 0002），实际 ${id || "（空）"}——完整目录名不在这里用，跨 Agent 请传 ownerAgentId`);
    const feature = featureId.trim();
    if (feature === "") throw new Error("invalid_feature_id: featureId 不能为空——Task 只在 feature 内唯一，只给 taskId 定不了位");
    return { id, feature };
  };

  /** ① 自己名下那条（不跨 Agent、无歧义）。 */
  const ownGroupTask = async (projectId: string, featureId: string, taskId: string): Promise<{ owner: string; docDir: string } | undefined> => {
    const { id, feature } = assertGroupCoords(featureId, taskId);
    const docDir = await resolveTaskDocDir({ agentId: ctx.agentId, projectId }, id, feature);
    return docDir === undefined ? undefined : { owner: ctx.agentId, docDir };
  };

  /** 指定某个 Agent 名下那条（`show` 的 `ownerAgentId`）。 */
  const ownedGroupTask = async (owner: string, projectId: string, featureId: string, taskId: string): Promise<{ owner: string; docDir: string } | undefined> => {
    const { id, feature } = assertGroupCoords(featureId, taskId);
    const docDir = await resolveTaskDocDir({ agentId: owner.trim(), projectId }, id, feature);
    return docDir === undefined ? undefined : { owner: owner.trim(), docDir };
  };

  /** 跨 Agent 扫（产物只用于“看别人的组”与 403 文案；`agents/` 目录枚举，含已归档）。 */
  const scanGroupTasks = async (projectId: string, featureId: string, taskId: string): Promise<Array<{ owner: string; docDir: string }>> => {
    const { id, feature } = assertGroupCoords(featureId, taskId);
    const ids = await readdir(join(resolveHome(), "agents")).then(
      (entries) => entries.filter((entry) => !entry.startsWith(".")),
      () => [] as string[],
    );
    const hits: Array<{ owner: string; docDir: string }> = [];
    for (const owner of ids) {
      const docDir = await resolveTaskDocDir({ agentId: owner, projectId }, id, feature);
      if (docDir !== undefined) hits.push({ owner, docDir });
    }
    return hits;
  };

  const groupShow = defineTool({
    name: "lifeos_group_show",
    label: "Show a task's group",
    description:
      "Read a task's group.json (the group that works on this task, protocol §3.15). "
      + "Returns the full JSON text. Readable by anyone; the file lives next to task.md. "
      + "Looks up YOUR own task first (same task id exists for several agents — that is normal); pass ownerAgentId to read another agent's task.",
    promptSnippet: "Read the group of a task (own task first; ownerAgentId for someone else's)",
    promptGuidelines: [
      "Use when you need to know who is working on a task together. Params are the quadruple {projectId, featureId, taskId}.",
      "Your own task is found first — a shared task id is not ambiguous for you. To read another agent's task with the same id, pass ownerAgentId.",
      "A corrupted group.json returns a clear error, never a partial object.",
    ],
    parameters: Type.Object({
      projectId: Type.String({ description: "Project id." }),
      featureId: Type.String({ description: "Feature (需求) id the task belongs to." }),
      taskId: Type.String({ description: "Four-digit task id, e.g. 0002." }),
      ownerAgentId: Type.Optional(Type.String({ description: "Whose task to read (another agent's id). Omit = your own task first, then look across agents." })),
    }),
    async execute(_toolCallId, params) {
      const projectId = params.projectId.trim();
      let ref = params.ownerAgentId !== undefined
        ? await ownedGroupTask(params.ownerAgentId, projectId, params.featureId, params.taskId)
        : await ownGroupTask(projectId, params.featureId, params.taskId);
      if (ref === undefined && params.ownerAgentId !== undefined) {
        throw new Error(`task_not_found: ${String(params.ownerAgentId)}/${projectId}/${params.featureId}/${params.taskId} 不存在`);
      }
      if (ref === undefined) {
        // 自己名下没有 → 才跨 Agent 扫（看别人的组）。同号多条是常态，命中多条时给可做到的下一步。
        const hits = await scanGroupTasks(projectId, params.featureId, params.taskId);
        if (hits.length === 1) ref = hits[0]!;
        else if (hits.length === 0) throw new Error(`task_not_found: ${projectId}/${params.featureId} 下找不到 Task ${params.taskId}（含已归档 Agent）`);
        else {
          throw new Error(`task_ambiguous: ${projectId}/${params.featureId}/${params.taskId} 命中 ${hits.length} 条（${hits.map((hit) => hit.owner).join("、")}）——用 ownerAgentId 指定属于哪个 Agent（完整目录名不在这里用），或换一个 featureId`);
        }
      }
      const read = await readTaskGroup(ref.docDir);
      if ("code" in read) throw new Error(`${read.code}: ${read.message}`);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(read.group, null, 2) }],
        details: { ...read.group, owner: ref.owner, path: `${ref.docDir}/group.json` },
      };
    },
  });

  const groupCreate = defineTool({
    name: "lifeos_group_create",
    label: "Create / update a task's group",
    description:
      "Create or update the group of a task: writes group.json next to task.md. Only the task's owner may write (the lead is always the owner, protocol §3.15). "
      + "members is a full replacement when given (not an incremental add): to add someone, pass the new full list; to change the lead, change its role in the list. "
      + "Rules enforced: at least 1 member, exactly 1 lead, the lead must be an agent and must be the task owner, member ids must exist, no duplicates.",
    promptSnippet: "Create/update a task group (owner only; members replace the whole list)",
    promptGuidelines: [
      "Params are the quadruple {projectId, featureId, taskId}; the caller must be the task owner, otherwise the tool refuses with group_forbidden.",
      "members replaces the whole list. Keep exactly one role:lead and it must be the task owner.",
    ],
    parameters: Type.Object({
      projectId: Type.String({ description: "Project id." }),
      featureId: Type.String({ description: "Feature (需求) id the task belongs to." }),
      taskId: Type.String({ description: "Four-digit task id, e.g. 0002." }),
      name: Type.Optional(Type.String({ description: "Group name (defaults to the current name, or Task <id> 的小组)." })),
      members: Type.Optional(Type.Array(Type.Object({
        kind: Type.Union([Type.Literal("agent"), Type.Literal("user")], { description: "agent or user" }),
        id: Type.String({ description: "Agent id or user id." }),
        role: Type.Union([Type.Literal("lead"), Type.Literal("member")], { description: "exactly one lead; it must be the task owner" }),
      }), { description: "Full member list (replaces the existing one)." })),
    }),
    async execute(_toolCallId, params) {
      const projectId = params.projectId.trim();
      // ① 先定位**自己**那条：命中即用，不进歧义判断（同 feature 同号是常态，见上方注释）。
      const ref = await ownGroupTask(projectId, params.featureId, params.taskId);
      if (ref === undefined) {
        // ② 自己不持有它 → 扫一遍只为分清「别人的 task」与「压根没有这条」：
        //    前者是 group_forbidden（写入永远不会落到这里），后者是 task_not_found（reviewer 2026-12-22 建议）。
        const hits = await scanGroupTasks(projectId, params.featureId, params.taskId);
        if (hits.length === 0) {
          throw new Error(`task_not_found: ${projectId}/${params.featureId.trim()}/${params.taskId} 不存在（含已归档 Agent）——确认 taskId 与 featureId`);
        }
        throw new Error(`group_forbidden: 只有组长（task owner = ${hits.map((hit) => hit.owner).join("、")}）可以改小组，${ctx.agentId} 只读——让 owner 改，或由用户决定`);
      }
      const existing = await readTaskGroup(ref.docDir);
      const current = "group" in existing ? existing.group : undefined;
      const name = params.name ?? current?.name ?? `Task ${params.taskId} 的小组`;
      const result = await writeTaskGroup({
        taskDocDir: ref.docDir,
        ownerAgentId: ref.owner,
        name,
        ...(params.members !== undefined ? { members: params.members as GroupMember[] } : {}),
      });
      if ("code" in result) throw new Error(`${result.code}: ${result.message}`);
      /*
       * 分片索引（Task 0006b · L1）：**所有成员**的分片都要更新，不只发起方。
       * 失败不把这次写说成失败（P2：group.json 已是事实），只带 `indexWarning`。
       */
      const indexWarning = await syncGroupIndex(
        { agentId: ref.owner, projectId, featureId: params.featureId.trim(), taskId: params.taskId.trim() },
        result.group,
      );
      const who = result.group.members.map((member) => `${member.id}（${member.role}）`).join("、");
      return {
        content: [{
          type: "text" as const,
          text: `Group ${result.group.groupId} for ${ref.owner}/${projectId}/${params.featureId}/${params.taskId}: ${who} → ${result.path}`
            + (indexWarning !== undefined ? `\n⚠ 索引未更新：${indexWarning}（group.json 已写入，可 lifeos_group_rebuild 重建）` : ""),
        }],
        details: { groupId: result.group.groupId, path: result.path, members: result.group.members, name: result.group.name, ...(indexWarning !== undefined ? { indexWarning } : {}) },
      };
    },
  });

  const groupList = defineTool({
    name: "lifeos_group_list",
    label: "List my groups",
    description:
      "List the groups I belong to, read from my own shard (state/groups/by-agent/<me>.json) — no full-library scan. "
      + "Each entry is a coordinate (groupId/name/projectId/featureId/taskId/role); read group.json for the member list. "
      + "A corrupted shard is skipped with a warning (rebuild can restore it).",
    promptSnippet: "List the groups I am in (my shard; rebuild restores it)",
    promptGuidelines: [
      "Use instead of scanning tasks when you need \"which groups am I in\". Missing or corrupted shard → lifeos_group_rebuild.",
    ],
    parameters: Type.Object({}),
    async execute() {
      const { entries, shardExists, warning } = await listMyGroups(ctx.agentId);
      return {
        // 第一块必须是**纯 JSON**（可被 JSON.parse 的消费者直接用）；warning 单独一块，不污染数据。
        content: [
          { type: "text" as const, text: JSON.stringify(entries, null, 2) },
          ...(warning !== undefined ? [{ type: "text" as const, text: `⚠ ${warning}` }] : []),
        ],
        details: { count: entries.length, shardExists, ...(warning !== undefined ? { warning } : {}) },
      };
    },
  });

  const groupRebuild = defineTool({
    name: "lifeos_group_rebuild",
    label: "Rebuild group shard index",
    description:
      "Rebuild the per-agent group shards from all group.json files (a derived cache; safe to delete and rebuild). "
      + "Admins rebuild every shard; a non-admin rebuilds only their own shard (that member's entries).",
    promptSnippet: "Rebuild group index shards from group.json (admins: all; others: own)",
    promptGuidelines: [
      "Use after shard files were deleted/corrupted, or to verify the index against the facts.",
      "Admins rebuild all members; other agents rebuild only their own shard.",
    ],
    parameters: Type.Object({}),
    async execute() {
      const admin = await holdsTool("lifeos_group_rebuild");
      const result = await rebuildGroupIndex(admin ? {} : { onlyAgentId: ctx.agentId });
      return {
        content: [{
          type: "text" as const,
          text: `Rebuilt ${result.scanned} group.json → ${result.written} shard(s) · ${result.entries} entries`
            + (admin ? "" : "（非 admin：只重建了你自己的分片）"),
        }],
        details: { ...result, scope: admin ? "all" : "self" },
      };
    },
  });

  /*
   * 工具权限分配（Task 0072）：唯一写入口。
   * 三条硬约束（代码里，不靠文档）：①不能改自己 ②不能授出 lifeos_agent_grant（管理员唯一）
   * ③只有超级管理员能调（isToolAdmin）。
   */
  /*
   * 回执可查（R1-126 · 设计 §11）："我欠谁"——只读，无写操作。
   * owed = 本 Agent 全部会话的 marker（扫会话文件，不装载）；
   * state ∈ {open, stale, settled} 全部**读侧派生**（receipt-ledger.receiptStateOf），stale 不落盘。
   * awaitingDelegate = delegate 账本（唯一数据源）里本 Agent 是 parent 且未汇合的 child。
   */
  const receipts = defineTool({
    name: "lifeos_receipts",
    label: "List pending receipts (who I owe)",
    description:
      "Read-only view of receipts this agent owes (dispatches received with receipt='required' that were never answered). "
      + "Returns owed receipts with state open/stale/settled (derived at read time; stale = the session that carried it moved on) "
      + "and, for lifeos_delegate, the children still awaited (the delegate ledger is the only source). "
      + "No write operations.",
    promptSnippet: "List receipts this agent owes (open/stale/settled) and delegate children still awaited",
    promptGuidelines: [
      "Use lifeos_receipts to check which dispatches still await your receipt (settled ones included for audit).",
    ],
    parameters: Type.Object({}),
    async execute() {
      const owed = await owedReceiptsOf(ctx.agentId);
      const ledger = await readCalls(ctx.projectId);
      const awaitingDelegate = ledger.calls
        .filter((call) => call.parentAgentId === ctx.agentId && call.settledAt === undefined)
        .flatMap((call) => call.children
          .filter((child) => child.status === "open")
          .map((child) => ({
            callId: call.id,
            childAgentId: child.childAgentId,
            childSessionId: child.childSessionId,
            dispatchedAt: child.dispatchedAt,
          })));
      const summary = owed.length === 0 && awaitingDelegate.length === 0
        ? "没有未清回执，也没有在等的 delegate 子任务。"
        : `欠 ${owed.filter((item) => item.state !== "settled").length} 笔（其中 stale ${owed.filter((item) => item.state === "stale").length}），等 ${awaitingDelegate.length} 个 delegate 子任务。`;
      return {
        content: [{ type: "text" as const, text: summary }],
        details: { owed, awaitingDelegate },
      };
    },
  });

  // ── 定时（8 个工具，v10 §7）───────────────────────────────────────────────
  //
  // 三条纪律：
  // 1. 定义与运行记录只经 `schedules.ts`（T2 的唯一实现）——本文件不写第二份落盘逻辑；
  // 2. 投递只在 runner（T4）——`run` 通过 `schedule-fire` 的注册钩子递票，工具**不 deliver**；
  // 3. 7 个自用工具的 schema 里**没有 `agent`**（Task 0001：Pi 只按 schema 校验、不剥离未声明
  //    属性，“参数没声明 ≠ 送不进来”）。跨 Agent 只有 admin 档的 `lifeos_schedule_other`。
  //
  // 权限判据只调 `assertCanSchedule`（`schedule-permission.ts` 的纯函数，单点）。
  type ScheduleTarget = { agentId: string; projectId: string };

  const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

  const triggerTextOf = (trigger: ScheduleTrigger): string => {
    if (trigger.kind === "once") return `once @ ${trigger.at}`;
    if (trigger.kind === "every") {
      const size = trigger.everyMs % 60_000 === 0 ? `${trigger.everyMs / 60_000} min` : `${trigger.everyMs} ms`;
      return `every ${size} (anchor ${trigger.anchorAt})`;
    }
    const on = trigger.on !== undefined && trigger.on.length > 0 ? ` on ${trigger.on.join(",")}` : "";
    return `calendar ${trigger.every} ${trigger.at} ${trigger.timezone}${on}`;
  };

  const createdByTextOf = (createdBy: Schedule["createdBy"]): string =>
    createdBy.kind === "user"
      ? "user"
      : createdBy.kind === "agent"
        ? `agent ${createdBy.agentId}`
        : `schedule ${createdBy.scheduleId}#${createdBy.seq}`;

  const sessionTextOf = (session: ScheduleSession): string =>
    session.kind === "pinned" ? `pinned ${session.sessionId}` : `new${session.projectId !== undefined ? ` (project ${session.projectId})` : ""}`;

  /** Task 三元组校验：缺省 = 当前 scope；显式 = 必须在目标 Agent 的空间里定位到（同号不猜）。 */
  const scheduleTaskOf = async (
    target: ScheduleTarget,
    explicit: ScheduleTask | undefined,
    allowCurrent: boolean,
  ): Promise<{ ok: true; task: ScheduleTask } | { ok: false; code: string; message: string }> => {
    if (explicit !== undefined) {
      const { projectId, featureId } = explicit;
      const taskId = explicit.taskId.trim();
      if (!isSafeSegment(projectId) || !isSafeSegment(featureId) || !/^\d{4}$/.test(taskId)) {
        return {
          ok: false,
          code: "invalid_request",
          message: `task 形状不合法：${projectId}/${featureId}/${taskId}（taskId 四位数字；三段都要能当路径片段）`,
        };
      }
      const dir = await resolveTaskDir({ agentId: target.agentId, projectId }, taskId, featureId);
      if (dir === undefined) {
        const candidates = await resolveTaskCandidates({ agentId: target.agentId, projectId }, taskId);
        return {
          ok: false,
          code: "task_not_found",
          message: candidates.length > 1
            ? `Task ${taskId} 在 ${target.agentId}/${projectId} 下有多个候选（${candidates.join(" / ")}）：请带确切的 featureId`
            : `在 ${target.agentId}/${projectId} 下找不到 Task ${taskId}（feature ${featureId}）`,
        };
      }
      return { ok: true, task: { projectId, featureId, taskId } };
    }
    if (!allowCurrent) {
      return {
        ok: false,
        code: "invalid_request",
        message: "给别的 Agent 建调度必须显式传 task {projectId, featureId, taskId}——不猜别人的「当前 Task」",
      };
    }
    const taskId = ctx.taskId;
    const featureId = ctx.featureId;
    if (taskId === undefined || featureId === undefined) {
      return {
        ok: false,
        code: "invalid_request",
        message: "这条会话没有当前 Task：请显式传 task {projectId, featureId, taskId}（调度要挂在某个 Task 的 schedules.md 上）",
      };
    }
    const dir = await resolveTaskDir({ agentId: target.agentId, projectId: target.projectId }, taskId, featureId);
    if (dir === undefined) {
      return {
        ok: false,
        code: "task_not_found",
        message: `当前 Task ${taskId}（feature ${featureId}）在 ${target.agentId}/${target.projectId} 下定位不到：请显式传 task`,
      };
    }
    return { ok: true, task: { projectId: target.projectId, featureId, taskId } };
  };

  /** `schedules.md` 的当前状态（读 `taskDocRootOf` 那份：有工作区就是工作区里）。 */
  const scheduleDocItemOf = async (
    target: ScheduleTarget,
    task: ScheduleTask,
    itemId: string,
  ): Promise<{ path?: string; docRoot?: string; found: boolean; title?: string; warning?: string }> => {
    const docRoot = await resolveTaskDocDir(
      { agentId: target.agentId, projectId: task.projectId },
      task.taskId,
      task.featureId,
    );
    if (docRoot === undefined) {
      return {
        found: false,
        warning: `⚠ Task ${task.taskId} 的文档目录定位不到（${target.agentId}/${task.projectId}）：itemId ${itemId} 无法核对`,
      };
    }
    const doc = await readScheduleDoc(docRoot);
    const item = itemInDoc(doc, itemId);
    if (item === undefined) {
      return {
        docRoot,
        path: doc.path,
        found: false,
        warning: `⚠ itemId ${itemId} 不在文档里（${doc.path}）：先写 \`## ${itemId} <标题>\`，否则唤醒轮不知道该做什么`,
      };
    }
    return { docRoot, path: doc.path, found: true, ...(item.title !== undefined ? { title: item.title } : {}) };
  };

  /** 撤销某个会话里属于本调度的在途队列项（`removeQueued` 是队列的唯一写入口）。 */
  const cancelInFlightOf = async (schedule: Schedule, sessionId: string | undefined): Promise<number> => {
    if (sessionId === undefined) return 0;
    const queue = await readQueue(schedule.agentId, sessionId);
    const mine = queue.items.filter((item) => item.from.kind === "schedule" && item.from.scheduleId === schedule.id);
    let removed = 0;
    for (const item of mine) {
      const result = await removeQueued(schedule.agentId, sessionId, item.id);
      if (result.ok) removed += 1;
    }
    return removed;
  };

  /** 跨 project 的拒绝文案：create / update{task} / 会话（pinned・new）三处入口共用一份——同一不变量只有一种说法。 */
  const crossProjectReason = (taskProject: string, sessionProject: string): string =>
    `跨 project 的调度 P1 不支持：task 在 project ${taskProject}，当前会话属于 ${sessionProject}。`
    + "请在目标 project 的会话里操作。";

  /**
   * 会话侧的同一不变量（第三处入口，2026-12-16 architect 拍板）：**唤醒会话的 project 必须 = task 的 project**。
   * 为什么工具侧要判：runner 的 `failed_launch` + `pause` 是**到点之后**才发生（用户等几小时才看到停摆）；
   * 这里当场拒绝并给出口。同一不变量在 create / update{task} / 会话三处都判，不留旁路。
   *
   * 返回拒绝文案；`undefined` = 通过。
   */
  const sessionProjectReasonOf = async (
    target: ScheduleTarget,
    session: ScheduleSession,
    task: ScheduleTask,
  ): Promise<string | undefined> => {
    if (session.kind === "new") {
      const project = session.projectId ?? task.projectId;
      return project === task.projectId ? undefined : crossProjectReason(task.projectId, project);
    }
    // 当前会话按定义就在 ctx.projectId（自用工具已于 task 校验过它 = task.projectId）；
    // 新建会话还没落盘时 `projectIdOfSession` 查不到它——用身份短路，不去猜（离线/测试场景也走这条）。
    if (target.agentId === ctx.agentId && session.sessionId === ctx.sessionId) return undefined;
    const project = await projectIdOfSession(target.agentId, session.sessionId).catch(() => undefined);
    if (project === undefined) {
      return `无法确认会话 ${session.sessionId} 属于哪个 project（会话记录里没有项目信息）：`
        + "请改用 session:{kind:\"new\"}，或换一个在目标 project 里的会话。";
    }
    return project === task.projectId ? undefined : crossProjectReason(task.projectId, project);
  };

  type CreateScheduleResult =
    | { ok: true; schedule: Schedule; warning?: string; docPath?: string }
    | { ok: false; code: string; message: string };

  /** create 的唯一实现（自用与 `schedule_other` 共用；后者只换 target）。 */
  const createScheduleOp = async (input: {
    target: ScheduleTarget;
    itemId: string;
    trigger: ScheduleTrigger;
    catchUp?: "none" | "latest" | undefined;
    session?: ScheduleSession | undefined;
    task?: ScheduleTask | undefined;
    /** 会话是显式传的还是缺省（缺省 = 当前会话，构造上有效，不核盘）。 */
    explicitSession: boolean;
    /**
     * 当前**会话**的 project（只有自用工具传）。传了就把「task 必须在同一个 project」当硬边界。
     * 跨 Agent（`schedule_other`）不传：操作者与目标的 project 本来就可能不同。
     */
    sessionProjectId?: string | undefined;
  }): Promise<CreateScheduleResult> => {
    const itemId = input.itemId.trim();
    if (!isSafeSegment(itemId)) {
      return { ok: false, code: "invalid_request", message: `itemId 必须是 path-safe 的片段（如 S1）：${JSON.stringify(itemId)}` };
    }
    const taskVerdict = await scheduleTaskOf(input.target, input.task, input.target.agentId === ctx.agentId);
    if (!taskVerdict.ok) return taskVerdict;
    const task = taskVerdict.task;
    /*
     * 跨 project 的调度 P1 不支持（2026-12-16 architect 拍板，T4 交付时暴露的边界）：
     * `schedules.md` 的读根是 `taskDocRootOf(taskDir, scope, dirName)`，而 scope 里的 project
     * 是**会话的 project**（写守卫/装配的读点）。task 在别的 project 时，到点那一轮的写守卫
     * 会按会话 project 找文档根 → 找不到 → 拒写。
     * **每一处入口都判**（create 与 update 各一条；update 不能绕过 create 的边界）。
     * 钉住的会话 / new 会话的 project 已显式给错的情况仍会产生同一状态——runner 侧 failed_launch + pause 兜底（T4）。
     */
    if (input.sessionProjectId !== undefined && task.projectId !== input.sessionProjectId) {
      return {
        ok: false,
        code: "invalid_request",
        message: crossProjectReason(task.projectId, input.sessionProjectId),
      };
    }

    let session: ScheduleSession;
    if (input.session !== undefined) {
      session = input.session;
      if (input.explicitSession && session.kind === "pinned") {
        const exists = await sessionExists(input.target.agentId, session.sessionId).catch(() => false);
        if (!exists) {
          return { ok: false, code: "session_not_found", message: `找不到 ${input.target.agentId} 的会话 ${session.sessionId}` };
        }
      }
    } else if (input.target.agentId === ctx.agentId && ctx.sessionId !== undefined) {
      session = { kind: "pinned", sessionId: ctx.sessionId };
    } else {
      // 跨 Agent 且没指定会话：不往自己的会话里发，也不猜别人的会话——首跑建一条新的。
      session = { kind: "new", projectId: task.projectId };
    }

    // 会话侧的同一不变量（第三处入口）：唤醒会话的 project 必须 = task 的 project。
    const sessionReason = await sessionProjectReasonOf(input.target, session, task);
    if (sessionReason !== undefined) {
      return { ok: false, code: "invalid_request", message: sessionReason };
    }

    if (input.trigger.kind === "once" && input.catchUp === "latest") {
      return {
        ok: false,
        code: "invalid_request",
        message: "once 不能 catchUp:\"latest\"：补跑一条过期提醒比不跑更糟。改成 catchUp:\"none\"，或改用 calendar/every",
      };
    }
    const catchUp = input.trigger.kind === "once" ? "none" : input.catchUp ?? "latest";

    const id = scheduleIdOf(task, itemId);
    if (id === undefined) {
      return { ok: false, code: "invalid_request", message: `task 的三段 id 或 itemId 不能用作路径片段：${JSON.stringify(itemId)}` };
    }
    const existing = await readSchedule(input.target.agentId, id);
    if (existing !== undefined) {
      return {
        ok: false,
        code: "already_exists",
        message: `同一条已经存在：${id}（nextRunAt ${existing.nextRunAt ?? "—"}，${existing.paused ? "已暂停" : "在跑"}）。`
          + "改时间用 lifeos_schedule_update，不要重复 create。",
      };
    }

    const doc = await scheduleDocItemOf(input.target, task, itemId);
    const now = new Date().toISOString();
    const nextRunAt = nextAfter(input.trigger, now, now);

    const sessionId = ctx.sessionId;
    if (sessionId === undefined) {
      return { ok: false, code: "invalid_request", message: "这条会话没有 id（createdBy 记不了来源）：请在有会话的上下文里调用" };
    }
    const schedule: Schedule = {
      schemaVersion: 1,
      id,
      agentId: input.target.agentId,
      task,
      itemId,
      ...(doc.title !== undefined ? { title: doc.title } : {}),
      session,
      trigger: input.trigger,
      catchUp,
      paused: false,
      seq: 0,
      nextRunAt,
      createdBy: { kind: "agent", agentId: ctx.agentId, sessionId },
      createdAt: now,
      updatedAt: now,
    };
    // 形状校验（含非法 trigger）在数据层（T2 的 coerceSchedule）——这里不写第二份。
    await writeSchedule(schedule);

    const warnings: string[] = [];
    if (doc.warning !== undefined) warnings.push(doc.warning);
    if (input.trigger.kind === "once" && nextRunAt === null) {
      warnings.push(`⚠ once 的时刻已经过去（${input.trigger.at}）：到点不会跑；要跑一次用 lifeos_schedule_run`);
    }
    return {
      ok: true,
      schedule,
      ...(warnings.length > 0 ? { warning: warnings.join("\n") } : {}),
      ...(doc.path !== undefined ? { docPath: doc.path } : {}),
    };
  };

  /** list 的一行（自用与 other 共用）。 */
  type ScheduleRow = {
    id: string;
    itemId: string;
    title?: string;
    nextRunAt: string | null;
    paused: boolean;
    fireCount: number;
    lastState?: RunState;
    lastAt?: string;
    task: ScheduleTask;
    createdBy: Schedule["createdBy"];
    itemInDoc: boolean;
    taskFound: boolean;
    docPath?: string;
  };

  const scheduleRowOf = async (schedule: Schedule): Promise<ScheduleRow> => {
    const runs = foldRuns(await readRuns(schedule));
    const last = runs[runs.length - 1];
    const docRoot = await resolveTaskDocDir(
      { agentId: schedule.agentId, projectId: schedule.task.projectId },
      schedule.task.taskId,
      schedule.task.featureId,
    );
    const taskFound = docRoot !== undefined;
    const doc = docRoot !== undefined ? await readScheduleDoc(docRoot) : undefined;
    return {
      id: schedule.id,
      itemId: schedule.itemId,
      ...(schedule.title !== undefined ? { title: schedule.title } : {}),
      nextRunAt: schedule.nextRunAt,
      paused: schedule.paused,
      fireCount: fireCountOf(runs),
      ...(last !== undefined ? { lastState: last.state, lastAt: last.firedAt } : {}),
      task: schedule.task,
      createdBy: schedule.createdBy,
      itemInDoc: doc !== undefined && itemInDoc(doc, schedule.itemId) !== undefined,
      taskFound,
      ...(doc !== undefined ? { docPath: doc.path } : {}),
    };
  };

  const scheduleRowText = (row: ScheduleRow): string => {
    const title = row.title !== undefined ? `（${row.title}）` : "";
    const last = row.lastState !== undefined ? `last ${row.lastState}${row.lastAt !== undefined ? ` @ ${row.lastAt}` : ""}` : "last —";
    const task = `${row.task.projectId}/${row.task.featureId}/${row.task.taskId}`;
    const marker = !row.taskFound ? " ⚠ Task 找不到" : !row.itemInDoc ? " ⚠ itemId 不在文档里" : "";
    return `${row.id} · ${row.itemId}${title} · next ${row.nextRunAt ?? "—"} · ${row.paused ? "paused" : "active"}`
      + ` · fired ${row.fireCount} · ${last} · ${task} · by ${createdByTextOf(row.createdBy)}${marker}`;
  };

  const listSchedulesOp = async (target: ScheduleTarget): Promise<ScheduleRow[]> => {
    const all = await listSchedules(target.agentId);
    const rows: ScheduleRow[] = [];
    for (const schedule of all) rows.push(await scheduleRowOf(schedule));
    return rows;
  };

  /** show/history 共用的「读一条 + 折叠后的 runs」。 */
  const scheduleWithRunsOf = async (
    target: ScheduleTarget,
    id: string,
    options: { month?: string; limit?: number } = {},
  ): Promise<{ ok: true; schedule: Schedule; runs: ReturnType<typeof foldRuns> } | { ok: false; code: string; message: string }> => {
    const schedule = await readSchedule(target.agentId, id.trim());
    if (schedule === undefined) {
      return { ok: false, code: "not_found", message: `找不到调度 ${id}（用 lifeos_schedule_list 看现有 id）` };
    }
    if (options.month !== undefined && !/^\d{4}-\d{2}$/.test(options.month)) {
      return { ok: false, code: "invalid_request", message: `month 的形状是 YYYY-MM：${options.month}` };
    }
    if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 0)) {
      return { ok: false, code: "invalid_request", message: `limit 必须是 ≥ 0 的整数：${options.limit}` };
    }
    const raw = await readRuns(schedule, options.month !== undefined ? { month: options.month } : {});
    return { ok: true, schedule, runs: foldRuns(raw) };
  };

  const runLineOf = (run: { seq: number; state: RunState; plannedAt: string; firedAt: string; dueReason?: string }): string =>
    `#${run.seq} ${run.state} · planned ${run.plannedAt} · fired ${run.firedAt}${run.dueReason !== undefined ? ` · ${run.dueReason}` : ""}`;

  type UpdateScheduleResult =
    | { ok: true; schedule: Schedule; changed: string[]; cancelled: number; warning?: string }
    | { ok: false; code: string; message: string };

  /** update 的唯一实现。config_changed 的写者：trigger / session / task（v10 §8 的写者表）。 */
  const updateScheduleOp = async (input: {
    target: ScheduleTarget;
    id: string;
    trigger?: ScheduleTrigger | undefined;
    catchUp?: "none" | "latest" | undefined;
    session?: ScheduleSession | undefined;
    task?: ScheduleTask | undefined;
    paused?: boolean | undefined;
    explicitSession: boolean;
    /** 当前会话的 project（只自用工具传）：task 改到别的 project 时拒绝（与 create 同一条不变量）。 */
    sessionProjectId?: string | undefined;
  }): Promise<UpdateScheduleResult> => {
    const schedule = await readSchedule(input.target.agentId, input.id.trim());
    if (schedule === undefined) {
      return { ok: false, code: "not_found", message: `找不到调度 ${input.id}（用 lifeos_schedule_list 看现有 id）` };
    }
    const changed: string[] = [];
    const configChanged: string[] = [];
    const warnings: string[] = [];
    const now = new Date().toISOString();

    const beforeTrigger = schedule.trigger;
    const beforeSession = schedule.session;
    const beforeTask = schedule.task;

    let nextTrigger = schedule.trigger;
    if (input.trigger !== undefined) {
      if (input.trigger.kind === "once" && input.catchUp === "latest") {
        return { ok: false, code: "invalid_request", message: "once 不能 catchUp:\"latest\"：改成 catchUp:\"none\"，或改用 calendar/every" };
      }
      nextTrigger = input.trigger;
      changed.push("trigger");
      configChanged.push("trigger");
    }
    let nextCatchUp = schedule.catchUp;
    if (input.catchUp !== undefined) {
      nextCatchUp = input.catchUp;
      changed.push("catchUp");
    }
    // 新 trigger 是 once → 数据层强制 catchUp:none（coerceSchedule 会拒）；自己先改，别让它撞错。
    if (nextTrigger.kind === "once" && nextCatchUp !== "none") {
      nextCatchUp = "none";
      if (!changed.includes("catchUp")) changed.push("catchUp");
    }
    let nextTask = schedule.task;
    let titleAfter: string | undefined = schedule.title;
    if (input.task !== undefined) {
      const verdict = await scheduleTaskOf(input.target, input.task, false);
      if (!verdict.ok) return verdict;
      if (input.sessionProjectId !== undefined && verdict.task.projectId !== input.sessionProjectId) {
        return { ok: false, code: "invalid_request", message: crossProjectReason(verdict.task.projectId, input.sessionProjectId) };
      }
      nextTask = verdict.task;
      changed.push("task");
      configChanged.push("task");
      const doc = await scheduleDocItemOf(input.target, nextTask, schedule.itemId);
      titleAfter = doc.title;
      if (doc.warning !== undefined) warnings.push(doc.warning);
    }
    let nextSession = schedule.session;
    if (input.session !== undefined) {
      nextSession = input.session;
      changed.push("session");
      configChanged.push("session");
      if (input.explicitSession && nextSession.kind === "pinned") {
        const exists = await sessionExists(input.target.agentId, nextSession.sessionId).catch(() => false);
        if (!exists) {
          return { ok: false, code: "session_not_found", message: `找不到 ${input.target.agentId} 的会话 ${nextSession.sessionId}` };
        }
      }
    }
    if (input.paused !== undefined) changed.push("paused");
    // 会话侧的同一不变量（第三处入口）：只有 task / session 被改时才判（不改就沿用原状，
    // 不去拦暂停/恢复这类不想扩大违例的操作——否则一条存量坏数据会连停都停不掉）。
    if (input.task !== undefined || input.session !== undefined) {
      const sessionReason = await sessionProjectReasonOf(input.target, nextSession, nextTask);
      if (sessionReason !== undefined) {
        return { ok: false, code: "invalid_request", message: sessionReason };
      }
    }
    if (changed.length === 0) {
      return { ok: false, code: "invalid_request", message: "update 至少给一个可变字段：trigger / catchUp / session / task / paused" };
    }

    // ── 先校验、后提交（P1-1，2026-12-16 检视）：改动只在**候选副本**上应用；
    //    `writeSchedule` 是数据层的唯一写入口，校验（coerceSchedule）抛错时缓存里的旧对象
    //    **一字未动**。上一版直接改缓存对象再调 writeSchedule，校验失败会留下
    //    nextRunAt=null / seq+1 / 非法 trigger 的坏缓存，下一次 tick 就会用坏值。
    const oldNextRunAt = schedule.nextRunAt;
    const nextNextRunAt = input.trigger !== undefined
      ? (nextTrigger.kind === "once" ? nextTrigger.at : nextAfter(nextTrigger, now, now))
      : schedule.nextRunAt;
    if (input.paused === false && nextNextRunAt === null) {
      warnings.push("nextRunAt 是 null（once 已跑完）：恢复不会让它再跑；要再跑请改 trigger 或 lifeos_schedule_run");
    }
    const nextSeq = configChanged.length > 0 ? schedule.seq + 1 : schedule.seq;
    const candidate: Schedule = {
      ...schedule,
      trigger: nextTrigger,
      catchUp: nextCatchUp,
      task: nextTask,
      session: nextSession,
      seq: nextSeq,
      nextRunAt: nextNextRunAt,
      updatedAt: now,
      ...(input.paused !== undefined ? { paused: input.paused } : {}),
    };
    if (input.task !== undefined) {
      if (titleAfter !== undefined) candidate.title = titleAfter;
      else delete candidate.title;
    }

    // 校验 + 落盘 + 换进缓存是同一个动作（schedules.ts 的唯一写入口）。
    await writeSchedule(candidate);

    // ── 校验已通过，才撤在途项（校验失败不能撤掉用户的在途消息）──────────────
    const oldPinned = beforeSession.kind === "pinned" ? beforeSession.sessionId : undefined;
    const newPinned = nextSession.kind === "pinned" ? nextSession.sessionId : undefined;
    let cancelled = 0;
    if (input.session !== undefined && oldPinned !== undefined && oldPinned !== newPinned) {
      cancelled += await cancelInFlightOf(candidate, oldPinned);
    }
    if (input.paused === true) cancelled += await cancelInFlightOf(candidate, newPinned);

    if (configChanged.length > 0) {
      // 新开 seq 已写进 candidate（T2 §5：config_changed 不复用已有号，否则会覆盖那条 run 的状态）。
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      if (configChanged.includes("trigger")) {
        before.trigger = beforeTrigger;
        after.trigger = candidate.trigger;
      }
      if (configChanged.includes("session")) {
        before.session = beforeSession;
        after.session = candidate.session;
      }
      if (configChanged.includes("task")) {
        before.task = beforeTask;
        after.task = candidate.task;
      }
      await appendRun(candidate, {
        seq: nextSeq,
        plannedAt: oldNextRunAt ?? now,
        firedAt: now,
        state: "config_changed",
        before,
        after,
      });
    }
    return {
      ok: true,
      schedule: candidate,
      changed,
      cancelled,
      ...(warnings.length > 0 ? { warning: warnings.join("\n") } : {}),
    };
  };

  const deleteScheduleOp = async (
    target: ScheduleTarget,
    id: string,
  ): Promise<{ ok: true; schedule: Schedule; cancelled: number } | { ok: false; code: string; message: string }> => {
    const schedule = await readSchedule(target.agentId, id.trim());
    if (schedule === undefined) {
      return { ok: false, code: "not_found", message: `找不到调度 ${id}（用 lifeos_schedule_list 看现有 id）` };
    }
    // 在途项只在 pinned 会话；`cancelled` 行由 `removeQueued` 的唯一写者记（T4；2026-12-16 拍板）。
    const cancelled = await cancelInFlightOf(schedule, schedule.session.kind === "pinned" ? schedule.session.sessionId : undefined);
    await removeSchedule(target.agentId, schedule.id);
    return { ok: true, schedule, cancelled };
  };

  const runScheduleOp = async (
    target: ScheduleTarget,
    id: string,
  ): Promise<{ ok: true; schedule: Schedule; seq: number } | { ok: false; code: string; message: string }> => {
    const schedule = await readSchedule(target.agentId, id.trim());
    if (schedule === undefined) {
      return { ok: false, code: "not_found", message: `找不到调度 ${id}（用 lifeos_schedule_list 看现有 id）` };
    }
    const fired = await fireManualSchedule({ agentId: target.agentId, scheduleId: schedule.id });
    if (!fired.ok) return { ok: false, code: fired.code, message: fired.message };
    return { ok: true, schedule, seq: fired.seq };
  };

  // 触发条件的三型 schema（判别式 union；模型按 kind 给字段，数据层再校验一次形状）。
  const triggerSchema = Type.Union([
    Type.Object({
      kind: Type.Literal("once"),
      at: Type.String({ description: "ISO 8601 time, e.g. 2026-12-17T09:00:00+08:00. A time already past will not fire (use lifeos_schedule_run to run once now)." }),
    }),
    Type.Object({
      kind: Type.Literal("every"),
      everyMs: Type.Integer({ description: "Interval in milliseconds (600000 = 10 minutes). The grid is anchorAt + k*everyMs — never drifts from the last finish." }),
      anchorAt: Type.String({ description: "ISO 8601 anchor of the interval grid." }),
    }),
    Type.Object({
      kind: Type.Literal("calendar"),
      every: Type.Union([Type.Literal("day"), Type.Literal("week")], { description: "day = every day; week = only the weekdays given in `on`." }),
      at: Type.String({ description: "Wall-clock HH:MM, e.g. 09:00." }),
      timezone: Type.String({ description: "IANA timezone, e.g. Asia/Shanghai (required — never guessed)." }),
      on: Type.Optional(Type.Array(Type.Union(WEEKDAYS.map((day) => Type.Literal(day))), { description: "Weekdays for every:\"week\" (sun,mon,tue,wed,thu,fri,sat)." })),
    }),
  ], { description: "When to wake: once {at} | every {everyMs, anchorAt} | calendar {every, at, timezone, on?}." });

  const sessionSchema = Type.Union([
    Type.Object({
      kind: Type.Literal("pinned"),
      sessionId: Type.String({ description: "Deliver the wake-up into this existing session." }),
    }),
    Type.Object({
      kind: Type.Literal("new"),
      projectId: Type.Optional(Type.String({ description: "Project of the new session (default: the task's project). Created on the first wake-up, then reused." })),
    }),
  ], { description: "Where the wake-up goes. Default: this conversation." });

  const taskSchema = Type.Object({
    projectId: Type.String({ description: "Project id." }),
    featureId: Type.String({ description: "Feature id." }),
    taskId: Type.String({ description: "Four-digit task id." }),
  }, { description: "Task whose schedules.md holds the item. Default: the task this conversation is in." });

  const scheduleCreate = defineTool({
    name: "lifeos_schedule_create",
    label: "Create a Life OS schedule",
    description:
      "Create a wake-up for yourself (this agent) at a time or interval — \"到点唤醒我做某件事\". "
      + "The item must live in the task's `schedules.md` as a heading like `## S1 检查 3000 端口` (itemId = S1); the heading text becomes the title used in the wake-up. "
      + "If the item is missing from the document the schedule is still created, but the reply carries a ⚠ warning (write the document first — '先把任务准备好再挂'). "
      + "`once` cannot use catchUp:\"latest\". Creating the same itemId of the same task twice is rejected (use update instead). "
      + "The task must belong to this conversation's project — cross-project schedules are not supported (P1): create them from a conversation in the target project. "
      + "Side effects: writes the schedule state file under ~/.lifeos/state/schedules; never writes Task documents. "
      + "Cross-agent schedules need lifeos_schedule_other.",
    promptSnippet: "Create a schedule (wake me up at / every …) tied to a schedules.md item",
    promptGuidelines: [
      "Use lifeos_schedule_create only after the item is written into the task's schedules.md; report the returned id and nextRunAt to the user.",
      "The default target task is the task this conversation is in and the default session is this conversation; pass `task`/`session` only to change that.",
      "If the user asks to change an existing schedule, use lifeos_schedule_update — create rejects a duplicate itemId.",
    ],
    parameters: Type.Object({
      itemId: Type.String({ description: "Item id used in schedules.md, e.g. S1." }),
      trigger: triggerSchema,
      catchUp: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("latest")], { description: "What to do about missed runs: none = record missed only; latest = replay the latest one. Default latest; once forces none." })),
      session: Type.Optional(sessionSchema),
      task: Type.Optional(taskSchema),
    }),
    async execute(_toolCallId, params) {
      const result = await createScheduleOp({
        target: { agentId: ctx.agentId, projectId: ctx.projectId },
        itemId: params.itemId,
        trigger: params.trigger as ScheduleTrigger,
        ...(params.catchUp !== undefined ? { catchUp: params.catchUp } : {}),
        ...(params.session !== undefined ? { session: params.session as ScheduleSession } : {}),
        ...(params.task !== undefined ? { task: params.task } : {}),
        explicitSession: params.session !== undefined,
        sessionProjectId: ctx.projectId,
      });
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      const s = result.schedule;
      return {
        content: [{
          type: "text" as const,
          text: `Created schedule ${s.id}\n`
            + `itemId: ${s.itemId}${s.title !== undefined ? `（${s.title}）` : ""}\n`
            + `trigger: ${triggerTextOf(s.trigger)}\n`
            + `nextRunAt: ${s.nextRunAt ?? "—"}\n`
            + `catchUp: ${s.catchUp} · session: ${sessionTextOf(s.session)}\n`
            + `task: ${s.task.projectId}/${s.task.featureId}/${s.task.taskId}\n`
            + `doc: ${result.docPath ?? "—"}\n`
            + (result.warning !== undefined ? `${result.warning}\n` : ""),
        }],
        details: {
          id: s.id, agentId: s.agentId, itemId: s.itemId, trigger: s.trigger,
          nextRunAt: s.nextRunAt, catchUp: s.catchUp, session: s.session, task: s.task,
          ...(s.title !== undefined ? { title: s.title } : {}),
          ...(result.docPath !== undefined ? { docPath: result.docPath } : {}),
          ...(result.warning !== undefined ? { warning: result.warning } : {}),
        },
      };
    },
  });

  const scheduleList = defineTool({
    name: "lifeos_schedule_list",
    label: "List my schedules",
    description:
      "List every schedule this agent owns: id, itemId (title), nextRunAt, paused, how many times it fired, the last outcome, its task and who created it. "
      + "A row is marked `⚠ itemId 不在文档里` when the schedule's task has no matching heading in its schedules.md, and `⚠ Task 找不到` when the task itself cannot be resolved. Read-only.",
    promptSnippet: "List my schedules (next run, fired count, last outcome, ⚠ doc mismatch)",
    promptGuidelines: ["Call lifeos_schedule_list before updating/deleting: ids are long (project--feature--task--itemId) and must not be guessed."],
    annotations: { destructiveHint: false, readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({}),
    async execute() {
      const rows = await listSchedulesOp({ agentId: ctx.agentId, projectId: ctx.projectId });
      return {
        content: [{
          type: "text" as const,
          text: rows.length === 0 ? "没有定时任务。" : rows.map(scheduleRowText).join("\n"),
        }],
        details: { schedules: rows },
      };
    },
  });

  const scheduleShow = defineTool({
    name: "lifeos_schedule_show",
    label: "Show one schedule",
    description:
      "Show one schedule's full definition plus its last 5 runs (folded by seq, newest first). Read-only. Pass the full id from lifeos_schedule_list.",
    promptSnippet: "Show a schedule definition + its last 5 runs",
    annotations: { destructiveHint: false, readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({
      id: Type.String({ description: "Full schedule id (project--feature--task--itemId)." }),
    }),
    async execute(_toolCallId, params) {
      const found = await scheduleWithRunsOf({ agentId: ctx.agentId, projectId: ctx.projectId }, params.id);
      if (!found.ok) throw new Error(`${found.code}: ${found.message}`);
      const s = found.schedule;
      const recent = found.runs.slice(-5).reverse();
      return {
        content: [{
          type: "text" as const,
          text: `${s.id} — ${s.itemId}${s.title !== undefined ? `（${s.title}）` : ""}\n`
            + `trigger: ${triggerTextOf(s.trigger)}\n`
            + `nextRunAt: ${s.nextRunAt ?? "—"} · paused: ${s.paused} · catchUp: ${s.catchUp} · seq: ${s.seq}\n`
            + `session: ${sessionTextOf(s.session)}\n`
            + `task: ${s.task.projectId}/${s.task.featureId}/${s.task.taskId}\n`
            + `createdBy: ${createdByTextOf(s.createdBy)} · createdAt ${s.createdAt} · updatedAt ${s.updatedAt}\n`
            + `recent runs (folded, newest first):\n`
            + (recent.length === 0 ? "  （还没有运行记录）" : recent.map((run) => `  ${runLineOf(run)}`).join("\n")),
        }],
        details: { schedule: s, runs: recent },
      };
    },
  });

  const scheduleHistory = defineTool({
    name: "lifeos_schedule_history",
    label: "Show a schedule's run history",
    description:
      "Run history of one schedule: folded by seq (the terminal row wins), newest first, optionally restricted to one month (YYYY-MM). "
      + "Default window: the newest two month files; default page size 20 (pass limit for more). Read-only.",
    promptSnippet: "Run history of a schedule (folded, newest first, month?)",
    annotations: { destructiveHint: false, readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({
      id: Type.String({ description: "Full schedule id." }),
      month: Type.Optional(Type.String({ description: "Only this month file, YYYY-MM." })),
      limit: Type.Optional(Type.Integer({ description: "Max folded rows to return (default 20)." })),
    }),
    async execute(_toolCallId, params) {
      const found = await scheduleWithRunsOf(
        { agentId: ctx.agentId, projectId: ctx.projectId },
        params.id,
        { ...(params.month !== undefined ? { month: params.month } : {}), ...(params.limit !== undefined ? { limit: params.limit } : {}) },
      );
      if (!found.ok) throw new Error(`${found.code}: ${found.message}`);
      const limit = params.limit ?? 20;
      const rows = found.runs.slice().reverse().slice(0, limit);
      return {
        content: [{
          type: "text" as const,
          text: `${found.schedule.itemId} — ${rows.length} run(s)${params.month !== undefined ? ` in ${params.month}` : ""}（folded, newest first）\n`
            + (rows.length === 0 ? "（没有运行记录）" : rows.map(runLineOf).join("\n")),
        }],
        details: {
          id: found.schedule.id, runs: rows,
          ...(params.month !== undefined ? { month: params.month } : {}),
        },
      };
    },
  });

  const scheduleUpdate = defineTool({
    name: "lifeos_schedule_update",
    label: "Update a schedule",
    description:
      "Change one of my schedules: trigger / catchUp / session / task / paused. Changing the trigger recomputes nextRunAt (a once trigger already past is kept as-is and becomes due on the next tick; repeating triggers move to the next future grid point). "
      + "Changing session (or pausing) removes this schedule's still-queued wake-ups from the old session's queue. Changing trigger/session/task writes a config_changed run row with before/after. "
      + "Changing the owning agent is not supported — delete and create instead.",
    promptSnippet: "Update a schedule (trigger / session / task / pause)",
    promptGuidelines: ["Get the id from lifeos_schedule_list; after updating, check nextRunAt in the reply."],
    parameters: Type.Object({
      id: Type.String({ description: "Full schedule id." }),
      trigger: Type.Optional(triggerSchema),
      catchUp: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("latest")], { description: "Missed-run policy." })),
      session: Type.Optional(sessionSchema),
      task: Type.Optional(taskSchema),
      paused: Type.Optional(Type.Boolean({ description: "true = pause (and drop queued wake-ups); false = resume." })),
    }),
    async execute(_toolCallId, params) {
      const result = await updateScheduleOp({
        target: { agentId: ctx.agentId, projectId: ctx.projectId },
        id: params.id,
        ...(params.trigger !== undefined ? { trigger: params.trigger as ScheduleTrigger } : {}),
        ...(params.catchUp !== undefined ? { catchUp: params.catchUp } : {}),
        ...(params.session !== undefined ? { session: params.session as ScheduleSession } : {}),
        ...(params.task !== undefined ? { task: params.task } : {}),
        ...(params.paused !== undefined ? { paused: params.paused } : {}),
        explicitSession: params.session !== undefined,
        sessionProjectId: ctx.projectId,
      });
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      const s = result.schedule;
      return {
        content: [{
          type: "text" as const,
          text: `Updated ${s.id}: ${result.changed.join(", ")}\n`
            + `trigger: ${triggerTextOf(s.trigger)}\n`
            + `nextRunAt: ${s.nextRunAt ?? "—"} · paused: ${s.paused} · catchUp: ${s.catchUp}\n`
            + `session: ${sessionTextOf(s.session)}\n`
            + (result.cancelled > 0 ? `removed ${result.cancelled} queued wake-up(s)\n` : "")
            + (result.warning !== undefined ? `${result.warning}\n` : ""),
        }],
        details: {
          id: s.id, changed: result.changed, cancelled: result.cancelled,
          trigger: s.trigger, nextRunAt: s.nextRunAt, paused: s.paused, catchUp: s.catchUp,
          session: s.session, task: s.task,
          ...(result.warning !== undefined ? { warning: result.warning } : {}),
        },
      };
    },
  });

  const scheduleDelete = defineTool({
    name: "lifeos_schedule_delete",
    label: "Delete a schedule",
    description:
      "Delete one of my schedules. Run records are kept (history stays queryable). Queued wake-ups of this schedule are removed from the session queue. "
      + "Deleting is irreversible from the tool's side — recreate with lifeos_schedule_create if needed.",
    promptSnippet: "Delete a schedule (run records are kept)",
    promptGuidelines: ["Confirm the id with lifeos_schedule_list first; delete removes the definition but keeps its run history."],
    annotations: { destructiveHint: true, readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    parameters: Type.Object({
      id: Type.String({ description: "Full schedule id." }),
    }),
    async execute(_toolCallId, params) {
      const result = await deleteScheduleOp({ agentId: ctx.agentId, projectId: ctx.projectId }, params.id);
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      return {
        content: [{
          type: "text" as const,
          text: `Deleted schedule ${result.schedule.id}（${result.schedule.itemId}）。`
            + (result.cancelled > 0 ? ` 移除 ${result.cancelled} 条在途队列项。` : " 没有在途队列项。")
            + " 运行记录保留，history 仍可查。",
        }],
        details: { id: result.schedule.id, itemId: result.schedule.itemId, cancelled: result.cancelled },
      };
    },
  });

  const scheduleRun = defineTool({
    name: "lifeos_schedule_run",
    label: "Run a schedule now",
    description:
      "Fire one of my schedules immediately, as a manual run (dueReason \"manual\"): the runner records a dispatched row and delivers it like a due tick (busy session → queued). "
      + "Works for paused schedules too. It does NOT move nextRunAt — the planned grid is unchanged. "
      + "If the schedule runner is not running, this tool reports schedule_runner_not_running instead of pretending it ran.",
    promptSnippet: "Fire a schedule now (manual run, does not shift nextRunAt)",
    promptGuidelines: ["Use lifeos_schedule_run to test a schedule right after creating it, or when the user asks 'run it now'."],
    parameters: Type.Object({
      id: Type.String({ description: "Full schedule id." }),
    }),
    async execute(_toolCallId, params) {
      const result = await runScheduleOp({ agentId: ctx.agentId, projectId: ctx.projectId }, params.id);
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      return {
        content: [{
          type: "text" as const,
          text: `Manual run dispatched: ${result.schedule.id} #${result.seq}（dueReason manual）。`
            + " 投递沿用 runner 的到点路径：会话忙 → 入队，空闲 → 立刻起一轮；结算按这个 seq 对位。nextRunAt 不变。",
        }],
        details: { id: result.schedule.id, seq: result.seq, dueReason: "manual", nextRunAt: result.schedule.nextRunAt },
      };
    },
  });

  // `schedule_other` 的 details 跨 7 个 action：用带索引签名的宽形状（各 action 的字段不同），
  // 否则 `defineTool` 会拿**第一个 return** 的 details 当 TDetails，后续分支全部不兼容。
  type ScheduleOtherDetails = { agent: string; action: string; [key: string]: unknown };

  const scheduleOther = defineTool({
    name: "lifeos_schedule_other",
    label: "Manage another agent's schedules",
    description:
      "Admin tool (grantable): run any of the schedule actions (create/list/show/history/update/delete/run) against ANOTHER agent's schedules. "
      + "The target agent must exist and must have written the item into its own task's schedules.md — the write guard forbids writing another agent's task documents, so this tool never writes them either. "
      + "For your own schedules use the seven lifeos_schedule_* tools instead (this tool rejects agent = yourself). "
      + "`task` is required for action=create; the default session for a foreign schedule is a new session in the task's project.",
    promptSnippet: "Manage another agent's schedules (admin, grantable)",
    promptGuidelines: [
      "Only holders of this tool can call it (the Life Agent by default); agent = yourself is rejected — use the self tools.",
      "Cross-agent create needs an explicit task; ask the target agent to write the schedules.md item first.",
    ],
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("create"), Type.Literal("list"), Type.Literal("show"), Type.Literal("history"),
        Type.Literal("update"), Type.Literal("delete"), Type.Literal("run"),
      ], { description: "Which schedule action to perform on the target agent." }),
      agent: Type.String({ description: "Target agent id (must not be yourself)." }),
      id: Type.Optional(Type.String({ description: "Full schedule id (show/history/update/delete/run)." })),
      itemId: Type.Optional(Type.String({ description: "Item id (create)." })),
      trigger: Type.Optional(triggerSchema),
      catchUp: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("latest")], { description: "Missed-run policy (create/update)." })),
      session: Type.Optional(sessionSchema),
      task: Type.Optional(taskSchema),
      paused: Type.Optional(Type.Boolean({ description: "Pause/resume (update)." })),
      month: Type.Optional(Type.String({ description: "History month, YYYY-MM." })),
      limit: Type.Optional(Type.Integer({ description: "History page size (default 20)." })),
    }),
    async execute(_toolCallId, params) {
      const targetAgent = params.agent.trim();
      if (targetAgent === ctx.agentId) {
        throw new Error("invalid_request: agent 不能是自己——自己的调度用 7 个 lifeos_schedule_* 工具（它们只作用自己）");
      }
      const target = await readAgent(targetAgent);
      if (target === undefined) throw new Error(`unknown_agent: 找不到 Agent "${targetAgent}"（用 lifeos_agent_list 看可用的 id）`);
      if (target.archivedAt !== undefined) throw new Error(`unknown_agent: Agent "${targetAgent}" 已归档：先恢复它，或换一个目标`);
      // 唯一权限判据（schedule-permission.ts）；这里只提供"是否持有跨 Agent 工具"这个事实。
      const verdict = assertCanSchedule({
        actorAgentId: ctx.agentId,
        targetAgentId: targetAgent,
        holdsCrossAgentTool: await holdsTool("lifeos_schedule_other"),
      });
      if (!verdict.ok) throw new Error(`${verdict.code}: ${verdict.message}`);

      const targetCtx: ScheduleTarget = { agentId: targetAgent, projectId: params.task?.projectId ?? ctx.projectId };
      const id = params.id?.trim() ?? "";
      const needId = (): string => {
        if (id === "") throw new Error(`invalid_request: action=${params.action} 需要 id（用 lifeos_schedule_other action=list 先看目标的 id）`);
        return id;
      };
      const prefix = `[agent ${targetAgent}] `;

      if (params.action === "list") {
        const rows = await listSchedulesOp(targetCtx);
        return {
          content: [{ type: "text" as const, text: rows.length === 0 ? `${prefix}没有定时任务。` : rows.map((row) => prefix + scheduleRowText(row)).join("\n") }],
          details: { agent: targetAgent, action: params.action, schedules: rows } as ScheduleOtherDetails,
        };
      }
      if (params.action === "show") {
        const found = await scheduleWithRunsOf(targetCtx, needId());
        if (!found.ok) throw new Error(`${found.code}: ${found.message}`);
        const s = found.schedule;
        const recent = found.runs.slice(-5).reverse();
        return {
          content: [{
            type: "text" as const,
            text: `${prefix}${s.id} — ${s.itemId}${s.title !== undefined ? `（${s.title}）` : ""}\n`
              + `trigger: ${triggerTextOf(s.trigger)} · nextRunAt: ${s.nextRunAt ?? "—"} · paused: ${s.paused} · catchUp: ${s.catchUp}\n`
              + `session: ${sessionTextOf(s.session)} · task: ${s.task.projectId}/${s.task.featureId}/${s.task.taskId}\n`
              + (recent.length === 0 ? "（还没有运行记录）" : recent.map((run) => `  ${runLineOf(run)}`).join("\n")),
          }],
          details: { agent: targetAgent, action: "show", schedule: s, runs: recent },
        };
      }
      if (params.action === "history") {
        const found = await scheduleWithRunsOf(targetCtx, needId(), {
          ...(params.month !== undefined ? { month: params.month } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        });
        if (!found.ok) throw new Error(`${found.code}: ${found.message}`);
        const limit = params.limit ?? 20;
        const rows = found.runs.slice().reverse().slice(0, limit);
        return {
          content: [{
            type: "text" as const,
            text: `${prefix}${found.schedule.itemId} — ${rows.length} run(s)${params.month !== undefined ? ` in ${params.month}` : ""}\n`
              + (rows.length === 0 ? "（没有运行记录）" : rows.map(runLineOf).join("\n")),
          }],
          details: { agent: targetAgent, action: "history", id: found.schedule.id, runs: rows },
        };
      }
      if (params.action === "create") {
        if (params.itemId === undefined) throw new Error("invalid_request: action=create 需要 itemId");
        if (params.trigger === undefined) throw new Error("invalid_request: action=create 需要 trigger");
        const result = await createScheduleOp({
          target: targetCtx,
          itemId: params.itemId,
          trigger: params.trigger as ScheduleTrigger,
          ...(params.catchUp !== undefined ? { catchUp: params.catchUp } : {}),
          ...(params.session !== undefined ? { session: params.session as ScheduleSession } : {}),
          ...(params.task !== undefined ? { task: params.task } : {}),
          explicitSession: params.session !== undefined,
        });
        if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
        const s = result.schedule;
        return {
          content: [{
            type: "text" as const,
            text: `${prefix}Created schedule ${s.id}\n`
              + `itemId: ${s.itemId}${s.title !== undefined ? `（${s.title}）` : ""} · trigger: ${triggerTextOf(s.trigger)}\n`
              + `nextRunAt: ${s.nextRunAt ?? "—"} · catchUp: ${s.catchUp} · session: ${sessionTextOf(s.session)}\n`
              + `task: ${s.task.projectId}/${s.task.featureId}/${s.task.taskId}\n`
              + (result.warning !== undefined ? `${result.warning}\n` : ""),
          }],
          details: { agent: targetAgent, action: "create", id: s.id, itemId: s.itemId, title: s.title, trigger: s.trigger, nextRunAt: s.nextRunAt, session: s.session, task: s.task, docPath: result.docPath, warning: result.warning },
        };
      }
      if (params.action === "update") {
        const result = await updateScheduleOp({
          target: targetCtx,
          id: needId(),
          ...(params.trigger !== undefined ? { trigger: params.trigger as ScheduleTrigger } : {}),
          ...(params.catchUp !== undefined ? { catchUp: params.catchUp } : {}),
          ...(params.session !== undefined ? { session: params.session as ScheduleSession } : {}),
          ...(params.task !== undefined ? { task: params.task } : {}),
          ...(params.paused !== undefined ? { paused: params.paused } : {}),
          explicitSession: params.session !== undefined,
        });
        if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
        const s = result.schedule;
        return {
          content: [{
            type: "text" as const,
            text: `${prefix}Updated ${s.id}: ${result.changed.join(", ")} · nextRunAt ${s.nextRunAt ?? "—"} · paused ${s.paused}`
              + (result.cancelled > 0 ? ` · removed ${result.cancelled} queued` : "")
              + (result.warning !== undefined ? `\n${result.warning}` : ""),
          }],
          details: { agent: targetAgent, action: "update", id: s.id, changed: result.changed, cancelled: result.cancelled, trigger: s.trigger, nextRunAt: s.nextRunAt, paused: s.paused, session: s.session, warning: result.warning },
        };
      }
      if (params.action === "delete") {
        const result = await deleteScheduleOp(targetCtx, needId());
        if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
        return {
          content: [{ type: "text" as const, text: `${prefix}Deleted schedule ${result.schedule.id}（${result.schedule.itemId}）· removed ${result.cancelled} queued · runs kept` }],
          details: { agent: targetAgent, action: "delete", id: result.schedule.id, cancelled: result.cancelled },
        };
      }
      const result = await runScheduleOp(targetCtx, needId());
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      return {
        content: [{ type: "text" as const, text: `${prefix}Manual run dispatched: ${result.schedule.id} #${result.seq}（dueReason manual）` }],
        details: { agent: targetAgent, action: "run", id: result.schedule.id, seq: result.seq },
      };
    },
  });

  /*
   * 访客运营两件（0059）：**两件具体场景的工具，不是"审批"**（审批是抽象动作，卡片 UI 在 todo #161）。
   *
   * 两个都是薄封装，与 HTTP 路由调同一个函数（backend 2.6）：
   * - approve → `approveUser`（与 `POST /api/guest/users/:id/approve` 同一函数）；
   * - extend  → `extendUserTokens`（与 `POST /api/guest/users/:id/extend-token` 同一实现）。
   *
   * 权限：guest 轮调不到它们——tool-guard 对 guest 只放 `TOOL_SETS[角色]`（内置文件工具），`lifeos_*` 一律拦；
   * 有测试锁住（test/guest-tools.test.mjs 的 A5）。
   */
  const guestApproveUser = defineTool({
    name: "lifeos_guest_approve_user",
    label: "Approve a guest registration",
    description:
      "Approve one external user who registered with an invite that requires approval: their status goes pending → active, "
      + "so their existing token starts working immediately. This is one concrete action (agreeing to a registration), "
      + "not a generic review flow. It writes the same audit entry (user_approved) as the owner's API.",
    promptSnippet: "Approve a pending guest user (pending → active)",
    promptGuidelines: [
      "Use it when the owner says to let an external user in; the userId starts with 'gu-' (owner's guest user list).",
      "Replies and sessions are separate: approving a user does not approve any message.",
    ],
    annotations: { destructiveHint: false, readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({
      userId: Type.String({ description: "Guest user id (gu-…). Required; unknown id fails with user_not_found." }),
    }),
    async execute(_toolCallId, params) {
      const userId = params.userId.trim();
      if (userId === "") throw new Error("invalid_request: userId 不能为空");
      const approved = approveUser(userId);
      if (isGuestError(approved)) throw new Error(`${approved.code}: ${approved.message}`);
      recordAudit({ action: "user_approved", userId: approved.id, inviteId: approved.inviteId });
      return {
        content: [{ type: "text" as const, text:
          `Guest user ${approved.id} (${approved.username}) is now ${approved.status}.` }],
        details: { userId: approved.id, username: approved.username, status: approved.status },
      };
    },
  });

  const guestExtendToken = defineTool({
    name: "lifeos_guest_extend_token",
    label: "Extend a guest user's token expiry",
    description:
      "Push the expiry of a guest user's still-valid tokens forward by N days: each token's expires_at becomes "
      + "max(now, current expiry) + days. Use it when the owner says an external user should stay signed in longer. "
      + "The invite (code) is not touched — users never see invite expiry. "
      + "Fails with token_not_found when the user has no valid token left (they must log in again first).",
    promptSnippet: "Extend a guest user's token expiry by N days",
    promptGuidelines: [
      "days is a positive integer (e.g. 4 for 'another four days'); there is no upper bound.",
      "The userId starts with 'gu-'; extending does not create a token — an expired/logged-out user must log in again.",
    ],
    annotations: { destructiveHint: false, readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    parameters: Type.Object({
      userId: Type.String({ description: "Guest user id (gu-…)." }),
      days: Type.Integer({ description: "Days to add to each valid token's expiry (positive integer)." }),
    }),
    async execute(_toolCallId, params) {
      const userId = params.userId.trim();
      if (userId === "") throw new Error("invalid_request: userId 不能为空");
      const extended = extendUserTokens(userId, params.days);
      if (isGuestError(extended)) throw new Error(`${extended.code}: ${extended.message}`);
      recordAudit({
        action: "token_extended", userId: extended.userId, inviteId: extended.inviteId, detail: `days=${params.days}`,
      });
      return {
        content: [{ type: "text" as const, text:
          `Token of ${extended.userId} extended by ${params.days} day(s): ${extended.previousExpiresAt} → ${extended.expiresAt} `
          + `(${extended.tokens} token(s)).` }],
        details: { ...extended, days: params.days },
      };
    },
  });

  /*
   * 给主人留消息（T3 · 0062）：**AI → owner 人实体**的唯一投递口。
   *
   * 不复用 `lifeos_send`：它的 session/project/feature/task/receipt 六个参数全是 AI lane 的概念、
   * 人没有"回执"这回事；改造它会把 send/delegate/回执三条共用路径都拖进来（A4 的"AI↔AI 零变化"风险）。
   * 本工具只做一件事：落到「这个 Agent ↔ owner」的常设线程（每人一条，坐标固定 owner × workspace），
   * **只追加、不跑模型**（`deliverToOwner` → `appendHumanMessage`），并记未读（`session-views` + 行补丁）。
   * guest 轮调不到它：tool-guard 对 guest 只放 `TOOL_SETS[角色]`，`lifeos_*` 一律拦（有测试）。
   */
  const messageOwner = defineTool({
    name: "lifeos_message_owner",
    label: "Message the owner",
    description:
      "Send a message to the owner's personal thread with you (one persistent conversation per agent **per project**). "
      + "It appends only: no model runs, nothing replies automatically, and the message shows up for the owner as unread. "
      + "Use it for results the owner should read later. Unlike lifeos_send this is one-way (no receipt) and "
      + "cannot target other agents — guests cannot use it at all.",
    promptSnippet: "Leave a one-way message for the owner (no model run)",
    promptGuidelines: [
      "Repeated calls in the same project reuse the same thread with the owner — do not create a new conversation each time.",
      "The thread is scoped to your current project (ctx.projectId): the owner sees it under that project.",
      "Use lifeos_send for other agents; this tool is only for the human owner.",
    ],
    annotations: { destructiveHint: false, readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    parameters: Type.Object({
      text: Type.String({ description: "Message text for the owner (non-empty)." }),
    }),
    async execute(_toolCallId, params) {
      const text = params.text.trim();
      if (text === "") throw new Error("invalid_request: text 不能为空");
      const me = await readAgent(ctx.agentId);
      const delivered = await deliverToOwner({
        fromAgentId: ctx.agentId,
        fromName: me?.name ?? ctx.agentId,
        text,
        projectId: ctx.projectId,
      });
      if (!delivered.ok) throw new Error(`${delivered.code}: ${delivered.message}`);
      return {
        content: [{ type: "text" as const, text:
          `Delivered to the owner (${delivered.ownerId}) in session ${delivered.sessionId}${delivered.created ? " (new thread)" : ""}; it is unread until they open it.` }],
        details: { ownerId: delivered.ownerId, sessionId: delivered.sessionId, messageId: delivered.messageId, created: delivered.created, projectId: delivered.projectId },
      };
    },
  });

  /*
   * 代我回复（T5b · 0075）：在「属主 = 我的 human 实体」的会话里，**以那个人的身份**发言。
   *
   * 与 `lifeos_message_owner` 的边界（reviewer 0012 T5-3）：那边是 AI→人（assistant 侧投递、单向）；
   * 这边是**代替人**对第三方说话（user 侧消息，作者=那个人，对外会被当成"人在回"）。方向与作者都相反，
   * 扩成一个工具会让描述自相矛盾——所以新工具、底层同一写入口 `appendHumanMessage`。
   *
   * 判据（唯一授权条件；不按 lane、不按"任何 human 会话"）——两段校验，顺序即安全边界：
   *   ① guest_sessions 有行 → 只允许 `link.agentId === 我的 human id`（访客↔我）；别人的 → guest_session_forbidden；
   *   ② 非访客会话 → 必须落在我名下（getSession 装载得到；Pi 延迟落盘，不用 findSessionFile）；
   *      装载不到（ai 会话 / 别人的 human 名下）→ not_my_human_session。
   * origin 固定 `{kind:"user"}`——以人的身份，不带工具/Agent 痕迹（对外只显「我」，用户拍板）。
   * 留痕：Pi 自带 tool call 记录 + `human_bridge_reply` 审计一行（detail 只写 sessionId）。
   */
  const bridgeReply = defineTool({
    name: "lifeos_bridge_reply",
    label: "Reply as the owner in their own conversation",
    description:
      "Reply AS THE OWNER (the human) inside one of their own conversations, so external participants see the human replying. "
      + "Only conversations owned by YOUR human entity qualify (guest conversations with you count; other agents' or AI sessions do not). "
      + "The message is written as a user-side entry attributed to the owner — no model runs, no turn. "
      + "Do not use it to impersonate anyone else, and do not use lifeos_message_owner for this (that one is AI→owner, one-way).",
    promptSnippet: "Reply as the owner in their own conversation",
    parameters: Type.Object({
      sessionId: Type.String({ description: "Session id owned by your human entity." }),
      text: Type.String({ description: "Message text to write as the owner (non-empty, <= 64KB)." }),
    }),
    async execute(_toolCallId, params) {
      const sessionId = params.sessionId.trim();
      const text = params.text.trim();
      const ownerId = (await ensureOwnerEntity()).id;
      // ① 访客会话：只允许"拜访的是我"的那些；别人的访客会话一律拒（不开新口子）。
      const link = readGuestSessionLink(sessionId);
      if (link !== undefined && link.agentId !== ownerId) {
        throw new Error(`guest_session_forbidden: 会话 ${sessionId} 是别的 Agent（${link.agentId}）的访客会话——只能代你自己的 human 实体发言。`);
      }
      // ② 非访客会话：必须落在我名下（owner 的 human 会话不经 guest 通道，无 guest_sessions 行）。
      //    Pi 延迟落盘：未发消息的会话没有文件——findSessionFile 会把"刚建未说话"的会话误判为不存在，
      //    所以存在性用 getSession 装载判定。
      const state = await getSession(ownerId, sessionId);
      if (state === undefined) {
        throw new Error(`not_my_human_session: 会话 ${sessionId} 不属于你的 human 实体——只能代你自己的 human 实体发言。`);
      }
      // ②′（T9 · A9）：**主人 lane 拒绝**——lane 是「AI ↔ 主人」的投递线程，主人不在这里被代发言；
      //    要给主人留言的正确工具是 `lifeos_message_owner`（文案给出，审计留痕）。访客会话无标记，不受影响。
      const lane = await laneMarkerOfSession(ownerId, sessionId);
      if (lane !== undefined) {
        recordAudit({ action: "human_bridge_reply_denied", sessionId });
        throw new Error(`owner_lane_forbidden: 会话 ${sessionId} 是主人 lane（${lane.by} ↔ 主人），不能在这里代主人发言——要给主人留言，用 lifeos_message_owner。`);
      }
      // ③ 文本：非空 + 上限沿用 server.ts:1560 的 64KB（同值同写法；不另定新数，§3.13）。
      if (text === "") {
        throw new Error("invalid_request: text 不能为空");
      }
      if (text.length > 64 * 1024) {
        throw new Error("invalid_request: text 超过 64KB（与 server.ts 的文本上限同值）");
      }
      const written = appendHumanMessage({
        agentId: ownerId, sessionId, text, session: state,
        origin: { kind: "user" },          // 以人的身份（对外只显「我」；不带工具/Agent 痕迹）
      });
      recordAudit({ action: "human_bridge_reply", sessionId });
      return {
        content: [{ type: "text" as const, text:
          `Replied as the owner in session ${sessionId} (message ${written.messageId}).` }],
        details: { sessionId, messageId: written.messageId },
      };
    },
  });

  const agentGrant = defineTool({
    name: GRANT_TOOL_NAME,
    label: "Grant or revoke tool permissions",
    description:
      "Grant or revoke Life OS tools for another agent. Only the Life Agent (super admin) can call this. "
      + "This tool cannot change your own tools, and cannot grant itself to anyone (administration stays single).",
    promptSnippet: "Grant or revoke another agent's tools",
    promptGuidelines: ["Only the Life Agent can use this; self-escalation and re-granting this tool are forbidden."],
    parameters: Type.Object({
      agentId: Type.String({ description: "Target agent id (must not be yourself)." }),
      grants: Type.Optional(Type.Array(Type.String(), { description: "Tool names to grant (or re-enable if denied)." })),
      revokes: Type.Optional(Type.Array(Type.String(), { description: "Tool names to revoke (or deny)." })),
    }),
    async execute(_toolCallId, params) {
      const result = await setAgentToolGrants({
        actorId: ctx.agentId,
        targetId: params.agentId.trim(),
        ...(params.grants !== undefined ? { grants: params.grants } : {}),
        ...(params.revokes !== undefined ? { revokes: params.revokes } : {}),
      });
      if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
      return {
        content: [{ type: "text" as const, text: `Updated ${params.agentId}: ${result.after.length} tools available.` }],
        details: result,
      };
    },
  });

  // 注册与权限是两件事（Task 0072）：工具**一律注册**；「这个 Agent 能不能用」由策略表算出的
  // active set 决定（`access` + `tools.granted/denied`，见 agent-host.ts:369）。
  // 建 Task 路径同理（Task 0001）：跨 Agent 建 task = 有没有 `lifeos_task_create_other` 这把工具。
  const all = [create, remove, taskCreate, taskCreateOther, mergeTaskTool, gitRmTool, snapshotTool, reclaimTool, homeInstallTool, extAgentReachTool, instanceDoctorTool, instanceRestartTool, taskList, taskEnter, projectAdd, projectRemove, projectList, memorySearch, memoryRecord, memoryDelete, send, delegate, receipts, agentList, askList, reviewState, reviewOpen, reviewComments, reviewCommentAdd, reviewCommentReply, reviewCommentResolve, sessionRead, sessionList, sessionAttach, sessionAbort, roomDm, mediaCatalog, mediaAvatarSet, featureCreate, agentRename];
  all.push(featureAddMember, featureAddTask);
  // 小组两件（协议 §3.15 · Task 0006a）：排序由 LIFEOS_TOOL_NAMES 决定，这里只需入列。
  all.push(groupShow, groupCreate, groupList, groupRebuild);
  // 注册顺序与 TOOL_POLICY 对齐（Task 0006 实测：分组 push 的历史顺序与策略表漂移——
  // feature/grant 错位被 rename 的首个红遮蔽；agent-tools.test 的「顺序与全集一致」断言会查）。
  // 排序按 LIFEOS_TOOL_NAMES 的 index——新工具进策略表后无须再对数组顺序。
  // 定时 8 个：顺序与 `TOOL_POLICY` 一致（`agent-tools.test.mjs` 的「顺序与全集一致」断言会查）。
  all.push(
    scheduleCreate, scheduleList, scheduleShow, scheduleHistory,
    scheduleUpdate, scheduleDelete, scheduleRun, scheduleOther,
  );
  // 访客运营两件（0059）：插在 grant 之前，与 `TOOL_POLICY` 的顺序一致（agent-tools.test 的「顺序与全集一致」。
  all.push(guestApproveUser, guestExtendToken, messageOwner, bridgeReply, agentGrant);
  // 注册顺序与 TOOL_POLICY 对齐（Task 0006 实测：分组 push 的历史顺序与策略表漂移——
  // feature/grant 错位被 rename 的首个红遮蔽）。**必须在所有 push 之后**（放在前面会被后续 push 绕过）。
  // 排序按 LIFEOS_TOOL_NAMES 的 index——新工具进策略表后无须再对数组顺序。
  const order = new Map(LIFEOS_TOOL_NAMES.map((name, index) => [name, index]));
  all.sort((a, b) => (order.get(a.name) ?? order.size) - (order.get(b.name) ?? order.size));
  return all;
}

/**
 * restart 的 pending 坐标（Task 0018 · T2）：**从 ToolContext 取，三坐标一个都不能丢**。
 * 抽成纯函数是为了让"调用点有没有传"可测（旧 bug 就是调用点没传，而下游字段都齐）。
 */
export function restartCoordsOf(ctx: { agentId: string; projectId: string; featureId?: string | undefined; taskId?: string | undefined; sessionId?: string | undefined }): {
  initiator: { kind: "agent"; id: string };
  projectId: string;
  featureId?: string;
  taskId?: string;
  task: string | null;
  initiatorAgentId: string;
  initiatorSessionId?: string;
} {
  return {
    initiator: { kind: "agent" as const, id: ctx.agentId },
    projectId: ctx.projectId,
    ...(ctx.featureId !== undefined ? { featureId: ctx.featureId } : {}),
    ...(ctx.taskId !== undefined ? { taskId: ctx.taskId } : {}),
    task: ctx.taskId ?? null,
    initiatorAgentId: ctx.agentId,
    ...(ctx.sessionId !== undefined ? { initiatorSessionId: ctx.sessionId } : {}),
  };
}
