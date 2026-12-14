// 未清回执标识（R1-126 · 回执兜底第三层）。
//
// ## 为什么需要它
//
// `receipt:"required"` 已有两层保证（工具参数硬校验 + 提示词注入），都只保证"接收方**知道**要回执"，
// 不保证一定回（实测回执率 75%，coder/…/0070/evidence）。本文件是第三层的数据地基：
// 派活受理开跑时落一条标识 → 执行者主动 back 则结算 → 回合收尾 sweep 发现未结算 → 系统补发兜底（至少一次）。
//
// ## 载体为什么是会话条目（架构师 2026-12-14 拍板，不许换介质）
//
// 与 `lifeos_turn_origin` 同源：**执行者会话的 plain custom 条目**（appendCustomEntry 立即落盘、
// 不进模型上下文、不进界面消息）。三条理由：
// 1. **会话被删 → 标识跟着消失**（设计 §9"执行者会话被删"那格的语义）：换成 state/ 文件，
//    会话删了标识还在，变成永远还不上的债；
// 2. **与 origin 同源**：读 origin 时顺手读标识，一处装配，不引入第三个存储
//    （A3"awaiting 不做"的同一理由：避免第二真相）；
// 3. **重启即在**：会话 JSONL 本来就持久化。
//
// ## 追加式与读侧
//
// 条目只追加（JSONL 语义）：同一 callId 建 1 条（无 settledAt）+ 结算时再追加 1 条（带 settledAt/settleReason
// 或 deliveryFailedAt）。读侧按 callId 取**最后一条**（与 `lastOriginOf` 同一手法）——
// 有效状态由最后一条决定，历史条目是审计轨迹。
// 幂等：已结算的 callId 不再追加（`settlePendingReceipt` 先查）。
//
// ## 本文件只放纯函数
//
// 形状、解析、条目读写、文案、状态派生。IO 编排（投递 / delegate 核销 / 通知）在 `agent-tools.ts`
// 的 `flushPendingReceipts`——`dispatchPeerTurn` / `settleDelegateChild` 在那个文件里，
// 放这里会新增 agent-host → receipt-ledger → agent-tools → agent-host 的三方环；放编排处零新环。

/** 会话里记录"这笔派活还没回执"的条目类型。 */
export const PENDING_RECEIPT_ENTRY = "lifeos_pending_receipt";

/** 结算原因。`stale` 不在其中：它是读侧派生值，不落盘（设计 §9 / N13——没有写者能观察到"会话再也不跑"）。 */
export type PendingSettleReason = "back" | "fallback" | "batch_fanout" | "delegate_ledger" | "abandoned";

/** 一条未清回执标识（落盘形状）。 */
export type PendingReceiptMarker = {
  /** 派活那次工具调用的 callId（send = toolCallId；delegate = childCallId）。读侧按它去重。 */
  callId: string;
  /** 执行者（欠回执的一方）——兜底文案里的"谁"。 */
  fromAgentId: string;
  fromName?: string;
  /** 兜底走哪条通道：send 直发；delegate 走账本核销（settleDelegateChild）。 */
  dispatch: "send" | "delegate";
  /** 派活方地址（兜底的去处）。 */
  route: { agentId: string; sessionId: string };
  /** 建标识的那一轮（stale 判据：不等于该会话当前在跑的 turnId → stale）。 */
  turnId: string;
  createdAt: string;
  settledAt?: string;
  settleReason?: PendingSettleReason;
  /** 兜底投递失败的时刻：本轮不重试；下次 sweep 再试一次，仍失败 → abandoned（设计 §9）。 */
  deliveryFailedAt?: string;
};

/** 会话分支条目的最小读取面（与 turn-origin.ts 的 EntryLike 同一形状，不 import 对方）。 */
type EntryLike = { type?: string; customType?: string; data?: unknown };

/** sweepAndFlushReceipts 的输入（agent-tools.ts 编排层组装后传入纯函数）。 */
export type SweepEnding = "done" | "aborted" | "error";

/** 条目落盘形状（读侧全部可选，容忍老数据与坏行）。 */
type StoredMarker = {
  callId?: unknown;
  fromAgentId?: unknown;
  fromName?: unknown;
  dispatch?: unknown;
  route?: unknown;
  turnId?: unknown;
  createdAt?: unknown;
  settledAt?: unknown;
  settleReason?: unknown;
  deliveryFailedAt?: unknown;
};

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/**
 * 把条目 data 解析成 marker；解析不出来 → undefined（**绝不猜**，parseOrigin 同纪律）。
 * 结算条目（settled/failed）与未结算条目同一形状——读侧按 callId 取最后一条即可区分。
 */
export function parsePendingReceipt(data: unknown): PendingReceiptMarker | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const raw = data as StoredMarker;
  const callId = raw.callId;
  const fromAgentId = raw.fromAgentId;
  const turnId = raw.turnId;
  const createdAt = raw.createdAt;
  if (!nonEmptyString(callId) || !nonEmptyString(fromAgentId) || !nonEmptyString(turnId) || !nonEmptyString(createdAt)) {
    return undefined;
  }
  if (raw.dispatch !== "send" && raw.dispatch !== "delegate") return undefined;
  if (typeof raw.route !== "object" || raw.route === null) return undefined;
  const route = raw.route as { agentId?: unknown; sessionId?: unknown };
  if (!nonEmptyString(route.agentId) || !nonEmptyString(route.sessionId)) return undefined;
  const settleReason = raw.settleReason;
  if (settleReason !== undefined && !["back", "fallback", "batch_fanout", "delegate_ledger", "abandoned"].includes(settleReason as string)) {
    return undefined;
  }
  return {
    callId,
    fromAgentId,
    ...(nonEmptyString(raw.fromName) ? { fromName: raw.fromName } : {}),
    dispatch: raw.dispatch,
    route: { agentId: route.agentId, sessionId: route.sessionId },
    turnId,
    createdAt,
    ...(nonEmptyString(raw.settledAt) ? { settledAt: raw.settledAt } : {}),
    ...(settleReason !== undefined ? { settleReason: settleReason as PendingSettleReason } : {}),
    ...(nonEmptyString(raw.deliveryFailedAt) ? { deliveryFailedAt: raw.deliveryFailedAt } : {}),
  };
}

/**
 * 会话分支里**全部** marker 条目按顺序解析。
 * 坏行跳过不猜（与 `originsOf` 同一纪律）；**不去重**——去重是 `effectiveMarkersOf` 的事，
 * 测试要断言"条目序列"时用本函数（T7b 锁"各清各的、不串"）。
 */
export function pendingReceiptEntriesOf(branch: ReadonlyArray<EntryLike>): PendingReceiptMarker[] {
  const out: PendingReceiptMarker[] = [];
  for (const entry of branch) {
    if (entry?.type !== "custom" || entry.customType !== PENDING_RECEIPT_ENTRY) continue;
    const parsed = parsePendingReceipt(entry.data);
    if (parsed !== undefined) out.push(parsed);
  }
  return out;
}

/**
 * 有效 marker 清单：按 callId 取**最后一条**（追加式读侧，`lastOriginOf` 同一手法）。
 * 后出现的同 callId 条目（结算 / 失败标记）覆盖前面的。
 */
export function effectiveMarkersOf(branch: ReadonlyArray<EntryLike>): PendingReceiptMarker[] {
  const byCallId = new Map<string, PendingReceiptMarker>();
  for (const marker of pendingReceiptEntriesOf(branch)) byCallId.set(marker.callId, marker);
  return [...byCallId.values()];
}

/** 未结算的（sweep 与兜底判定只看它们）。 */
export function unsettledOf(markers: ReadonlyArray<PendingReceiptMarker>): PendingReceiptMarker[] {
  return markers.filter((marker) => marker.settledAt === undefined);
}

export type ManagerLike = {
  appendCustomEntry: (customType: string, data: unknown) => unknown;
  getBranch: () => ReadonlyArray<EntryLike>;
};

/** 建 1 条未清标识（origin 落盘之后、回合开跑之后；写入不抛由调用方兜）。 */
export function recordPendingReceipt(manager: ManagerLike, marker: PendingReceiptMarker): void {
  manager.appendCustomEntry(PENDING_RECEIPT_ENTRY, { ...marker, at: marker.createdAt });
}

/**
 * 结算（追加一条同 callId 的新条目；读侧取最后一条）。**幂等**：已结算的 callId 不再追加，返回 false。
 * 未结算 → 追加并返回 true。
 */
export function settlePendingReceipt(
  manager: ManagerLike,
  input: { callId: string; settleReason: PendingSettleReason },
): boolean {
  const current = effectiveMarkersOf(manager.getBranch()).find((marker) => marker.callId === input.callId);
  if (current === undefined) return false;
  if (current.settledAt !== undefined) return false;
  const at = new Date().toISOString();
  manager.appendCustomEntry(PENDING_RECEIPT_ENTRY, {
    ...current,
    settledAt: at,
    settleReason: input.settleReason,
    at,
  });
  return true;
}

/**
 * 记一次兜底投递失败（不结算——本轮不重试；下次 sweep 见到 deliveryFailedAt 再试一次，仍失败才 abandoned，设计 §9）。
 * **幂等**：同一次失败不重复记（已有 deliveryFailedAt 且未结算 → 不再追加，返回 false）。
 */
export function markReceiptDeliveryFailed(manager: ManagerLike, callId: string): boolean {
  const current = effectiveMarkersOf(manager.getBranch()).find((marker) => marker.callId === callId);
  if (current === undefined) return false;
  if (current.settledAt !== undefined || current.deliveryFailedAt !== undefined) return false;
  const at = new Date().toISOString();
  manager.appendCustomEntry(PENDING_RECEIPT_ENTRY, { ...current, deliveryFailedAt: at, at });
  return true;
}

/** 兜底文案（设计 §8.1 三种结局，由 ending 选；一律不写"已完成"；<failureKind> 直接展开不写实现说明）。 */
export function fallbackTextOf(input: {
  marker: PendingReceiptMarker;
  ending: SweepEnding;
  failureKind?: string;
  executorSessionId: string;
}): string {
  const who = input.marker.fromName !== undefined && input.marker.fromName !== "" ? input.marker.fromName : input.marker.fromAgentId;
  if (input.ending === "aborted") {
    return `【系统代回执】${who} 本轮已中断（用户打断），未完成。要它继续请再派活。`;
  }
  if (input.ending === "error") {
    return `【系统代回执】${who} 本轮失败（${input.failureKind ?? "unknown"}），未完成。原因见会话 ${input.executorSessionId}。`;
  }
  return `【系统代回执】${who} 本轮已结束，未主动回执。结果见会话 ${input.executorSessionId}。`;
}

/** 读侧派生的三态（`lifeos_receipts` 用；`stale` 不落盘——没有写者能观察到"会话再也不跑"，N13）。 */
export type ReceiptOwedState = "open" | "stale" | "settled";

/**
 * state 派生：settled 看落盘；stale = 未结算且建它的 turnId ≠ 该会话当前在跑/最近一轮。
 * `currentTurnId` 传 agent-host 的回合账本值；重启后账本为空（undefined）→ 一切未结算都是 stale
 * （语义正确：重启后它就是"上一轮的残留"）。
 */
export function receiptStateOf(marker: PendingReceiptMarker, currentTurnId: string | undefined): ReceiptOwedState {
  if (marker.settledAt !== undefined) return "settled";
  if (marker.turnId !== currentTurnId) return "stale";
  return "open";
}
