// 队列下发器（E-4 → 0019「一次吃完」）：回合收尾时决定"队列里积的消息怎么发出去"。
//
// ## 三种结局（用户 2026-11-30 拍板；done 的含义在 0019 升级为"一次吃完"）
//
// | 上一轮怎么结束 | 队列怎么办 |
// |---|---|
// | 正常完成（未打断、未报错） | **取走全部（受预算限制）**，拼成**一轮**下发（不再逐条） |
// | 手动打断（aborted） | 不发，保留 |
// | 异常结束（failedKind / catch） | 不发，保留，并写通知 |
//
// 「中断之后如果有队列不立马发送，需要用户再次点击发送」——所以打断/异常都不自动发。
//
// ## 0019 为什么从"取一条"改成"取一批"
//
// Agent 忙的时候，用户和别的 Agent 会连发好几条；旧逻辑一轮只吃一条，
// N 条排队 = N 轮模型调用，慢且贵，而且每轮之间会话状态可能漂移。
// 「一次吃完」（38-inbox-once.md §5，用户 2026-12-12 提出）：done 时把全部未读按队列顺序
// 拼成**一条带作者 + 时间 + 编号的合成消息**，一轮跑完。三条边界：
//
// 1. **批内含 delegate 派活项 → 不再拆批，照常一次吃完**（B9 · #107，2026-12-13 用户拍板：
//    队列真正统一，删掉拆批例外——原例外是 architect 2026-12-12 拍板的临时边界，
//    反转条件“实现了批内 delegate 核销再放开”已兑现）：delegate 派活项（`from.kind==="agent"
//    && via==="lifeos_delegate" && callId` 非空，派发时写死的标记）随批下发后，
//    由**服务端**在回合正常完成后逐条核销（`agent-tools.ts` 的 `settleBatchDelegateChildren`，
//    与 back 工具同一处实现 `settleDelegateChild`）；全部终态时恰一次汇合。
//    回合异常/打断 → 整批放回队列（现状），delegate 项保持 open 等下一轮。
//    汇合通知（via 同、无 callId）不需要核销，照走普通回执扇出。
// 2. **回执扇出**：批内 `from.kind==="agent"` 的项，其 `initiatorSessionId/callId` 是发起方的
//    回执地址；合成轮的 origin 只有一份（batch），模型侧无法逐条回——所以回合正常结束后
//    由**服务端**逐条代发回执（经 `agent-host.ts` 注入的投递器，实现复用 agent-tools 的
//    back 投递路径），每条注明「与另外 N-1 条一并处理」。单条路径不扇出：单条的 origin 就是
//    那一条的 from，模型照旧自己 back（语义与 0019 之前逐字一致）。
// 3. **批大小**：不新造固定条数。判据是注入的「剩余上下文预算」（agent-host 注入，
//    取 `getContextUsage()` 的剩余 token）；拿不到（无模型 / 测试 / tokens 未知）**不截断**——
//    宁可一大轮也不静默丢条。预算只可能让批变小，不会让消息丢失（剩余仍在队列）。
//    每次批下发把 `items / chars / budget` 写进日志——将来要定的数字先有观测依据。
//
// ## 为什么单独成模块
//
// ① 它要被 `runTurn` 的两处收尾（成功分支 / catch 分支）调用，写在里面会重复两份；
// ② 它要调 `runTurn`（下发下一轮），而 `runTurn` 在 agent-host 里 —— 直接写在
//    agent-host 里会让"下发"这段逻辑与"跑一轮"缠在一起，无法单独测。
//    所以这里只做**决策 + 拼装 + 调注入的下发器**，agent-host 注入实现（与 peer 的工具层同一手法）。
import { log } from "./logging.ts";
import { settleScheduleLaunchFailed } from "./schedule-settle.ts";
import { markDelivered, readQueue, restoreBatch, restoreHead, shiftQueued, takeQueued, takeQueuedBatch, restoreAt } from "./session-queue.ts";
import { appendNotice } from "./notices.ts";
import { originLabel } from "./turn-origin.ts";
import type { QueueItem, QueueOrigin } from "./session-queue.ts";
import type { ImageMimeType } from "./image-input.ts";

/** 一回合怎么结束的。 */
export type TurnEnding = "done" | "aborted" | "error";

/**
 * 一次下发要带的全部载荷（`text` + `from` + `images`）。
 *
 * `images` 随消息走（2026-12-02 缺陷修复）：之前下发只传 text，
 * 排队项里的图片被静默丢弃。类型上放一处，注入方与通知方都不会漏。
 *
 * 0019 批下发新增：`receiptTargets`（批内 agent 来源的回执地址，回合正常结束后由
 * agent-host 注入的投递器逐条代发回执）与 `batchSize`（批内总条数，回执文案用）。
 * 单条路径两个字段都不带 —— 单条仍由模型自己 back。
 */
export type DispatchPayload = {
  agentId: string;
  sessionId: string;
  text: string;
  from: QueueOrigin;
  images?: Array<{ data: string; mimeType: ImageMimeType }>;
  receiptTargets?: QueueOrigin[];
  /**
   * 批内 delegate 派活项（B9 · #107）：回合正常完成后由服务端逐条核销 + 恰一次汇合。
   * 与 receiptTargets 互斥（派活项不进 receiptTargets）；单条路径不带，模型照旧自己 back。
   */
  delegateTargets?: QueueOrigin[];
  batchSize?: number;
};

/**
 * 下发实现（由 agent-host 注入）。
 *
 * 返回 `"sent"` 表示这一批/这一条真的开始跑了；`"failed"` 表示下发失败（队列已弹出，不塞回去）；
 * `"dropped"` 表示**这一条被消费但故意不起轮**（发起方已不可用，如定时唤醒遇上 Agent 被归档）——
 * 不恢复、不重试、不记投递（那一次没“发出”）。记录与通知由发起方（agent-host 的队列下发器）写。
 */
export type DispatchImpl = (input: DispatchPayload) => Promise<"sent" | "failed" | "dropped">;

let dispatchImpl: DispatchImpl | undefined;
/** 失败通知的实现（由 agent-host 注入；缺失时只记日志）。 */
let notifyImpl: ((input: DispatchPayload) => void) | undefined;

/**
 * 剩余上下文预算（0019）：返回**还能塞进上下文的量**（单位与比较值同用"字符数"，
 * 粗但对保守方向足够——字符数只会高估占用，不会超喂）；拿不到 → undefined = 不截断。
 * 由 agent-host 注入（要读会话的 `getContextUsage()`，queue-dispatch 不 import agent-host）。
 */
type QueueBudgetFn = (input: { agentId: string; sessionId: string }) => Promise<number | undefined>;
let budgetImpl: QueueBudgetFn | undefined;

export function setQueueBudget(fn: QueueBudgetFn | undefined): void {
  budgetImpl = fn;
}

export function setQueueDispatcher(fn: DispatchImpl | undefined, notify?: (input: DispatchPayload) => void): void {
  dispatchImpl = fn;
  notifyImpl = notify;
}

/**
 * 共享的单条下发：dispatch + 失败放回 + 通知（永不抛）。
 *
 * 三个调用方（回合收尾的队首下发〔批退化/单条〕/ 手动单条下发）共享同一段
 * "dispatchImpl → 失败放回 → notify → appendNotice"流程，只差失败后的落点：
 * 队首路径放回队首（它本来就是下一条）；单条路径放回**原位置**
 * （用户点的是第 2 条，失败后它还在第 2 条）。
 *
 * @returns 真的发出去了几条（0 或 1）
 */
async function dispatchWithFallback(input: {
  agentId: string;
  sessionId: string;
  head: { id: string; text: string; from: QueueOrigin; images?: Array<{ data: string; mimeType: ImageMimeType }> };
  /** 失败后的还原动作（放回队首 / 放回原位置）。 */
  restore: () => Promise<unknown>;
  /** 成功/失败共用的一条日志上下文（哪条、谁发的）。 */
  reason: string;
}): Promise<0 | 1> {
  const { agentId, sessionId, head, restore, reason } = input;
  const payload = () => ({ agentId, sessionId, text: head.text, from: head.from, ...(head.images !== undefined ? { images: head.images } : {}) });
  if (dispatchImpl === undefined) {
    void log.warn("queue", "dispatchPendingAfterTurn", "没有注入下发实现（离线/测试环境）", { agentId, sessionId });
    return 0;
  }
  try {
    const outcome = await dispatchImpl(payload());
    if (outcome === "failed") {
      /*
       * 下发失败 → **放回原处**（不塞回队尾：它本来就该是下一条，用户没动过顺序）。
       * 不做这一步，这一条就凭空消失了 —— 用户只看到"点了继续发送，什么也没发生"。
       */
      await restore().catch(() => undefined);
      void log.error("queue", "dispatchPendingAfterTurn", "队列消息下发失败，已放回队列", {
        agentId, sessionId, details: { itemId: head.id, from: head.from, reason },
      });
      /*
       * 定时项的队列下发失败（T4 · v10 §4.3）：那条已放回队列等重试，但这一次尝试**没跑起来**，
       * 运行记录不能停在 dispatched —— 记 failed_launch（不计失败、不暂停；重试成功后再写 completed，
       * `foldRuns` 取同一 seq 的最后一行，所以最终的结局仍是 completed）。
       */
      if (head.from.kind === "schedule") void settleScheduleLaunchFailed(head.from, `queue_dispatch:${reason}`);
      notifyImpl?.(payload());
      // 通知中心（E2）：排队的那条发不出去，是必须能回查的事（否则用户只记得"我排过一条"）。
      // **await**：`appendNotice` 自己永不抛（内部 catch），而"写完再返回"让调用方与测试
      // 都能确定读到它 —— fire-and-forget 会让紧接着的读取看不到这条。
      await appendNotice(agentId, {
        kind: "queue_failed", sessionId,
        text: `排队的一条消息没发出去（已放回队列）：${head.text.slice(0, 60)}`,
      });
      return 0;
    }
    if (outcome === "dropped") {
      /*
       * 已消费但不起轮（P2-③）：不算“发出去了”（不写 delivered），也不放回（会每轮重试）。
       * 为什么不是 `failed`：failed 的语义是“没发出去、放回队列等重试”，而这一条**本来就不该再试**。
       */
      void log.info("queue", "dispatchPendingAfterTurn", "队列项已消费但未起轮（发起方不可用）", {
        agentId, sessionId, details: { itemId: head.id, from: head.from, reason },
      });
      return 0;
    }
    // 投递留痕（0043 · #142）：成功了才写；永不抛（内部 catch），再拉一道防御——
    // 它若抛，外层 catch 会把**已发出**的这条 restore 回队列 → 真正的重复投递。
    await markDelivered(agentId, sessionId, [head]).catch(() => undefined);
    void log.info("queue", "dispatchPendingAfterTurn", "队列消息已下发", {
      agentId, sessionId, details: { itemId: head.id, from: head.from, reason },
    });
    return 1;
  } catch (error) {
    // 抛错同样放回（同一个理由：没发出去就该还原它的位置）
    await restore().catch(() => undefined);
    void log.error("queue", "dispatchPendingAfterTurn", "下发抛错（已放回队列，不影响收尾）", {
      agentId, sessionId, details: { itemId: head.id, reason, message: error instanceof Error ? error.message : String(error) },
    });
    if (head.from.kind === "schedule") void settleScheduleLaunchFailed(head.from, `queue_dispatch_throw:${reason}`);
    await appendNotice(agentId, {
      kind: "queue_failed", sessionId,
      text: `排队的一条消息没发出去（已放回队列）：${head.text.slice(0, 60)}`,
    });
    notifyImpl?.(payload());
    return 0;
  }
}

/**
 * 批下发（0019）：整批拼成一条合成消息下发；失败**整批放回**队首（保持原顺序）+ 一条通知。
 * 结构与 `dispatchWithFallback` 同族（dispatch → 失败放回 → notify → appendNotice），
 * 不复用它是单条版本：payload 多了 receiptTargets/batchSize，失败落点是整批 `restoreBatch`。
 *
 * @returns 真的发出去的条数（批大小；0 = 没发出去）
 */
async function dispatchBatchWithFallback(input: {
  agentId: string;
  sessionId: string;
  items: QueueItem[];
  reason: string;
}): Promise<number> {
  const { agentId, sessionId, items, reason } = input;
  if (dispatchImpl === undefined) {
    void log.warn("queue", "dispatchPendingAfterTurn", "没有注入下发实现（离线/测试环境）", { agentId, sessionId });
    return 0;
  }
  const composed = composeBatchText(items);
  const images = items.flatMap((item) => item.images ?? []);
  const receiptTargets = batchReceiptTargetsOf(items);
  const delegateTargets = batchDelegateTargetsOf(items);
  const payload: DispatchPayload = {
    agentId, sessionId,
    text: composed.text,
    from: { kind: "batch", origins: items.map((item) => item.from) },
    ...(images.length > 0 ? { images } : {}),
    ...(receiptTargets.length > 0 ? { receiptTargets } : {}),
    ...(delegateTargets.length > 0 ? { delegateTargets } : {}),
    batchSize: items.length,
  };
  try {
    const outcome = await dispatchImpl(payload);
    if (outcome === "dropped") {
      // 批里出现 dropped 在当前设计里不可达（定时项永不进合成批）；真出现就整批不重试（记录由发起方写）。
      void log.warn("queue", "dispatchPendingAfterTurn", "批次被丢弃（不可达路径：定时项不应在批里）", {
        agentId, sessionId, details: { reason, items: items.length },
      });
      return 0;
    }
    if (outcome === "failed") {
      /*
       * 下发失败 → **整批放回队首**（保持原顺序）。批里的每一条都没发出去，
       * 任何一条不还原都是消息丢失（与单条路径同一条纪律，只是粒度是批）。
       */
      await restoreBatch(agentId, sessionId, items).catch(() => undefined);
      void log.error("queue", "dispatchPendingAfterTurn", "队列批下发失败，已整批放回", {
        agentId, sessionId, details: { reason, items: items.length, chars: composed.chars },
      });
      notifyImpl?.(payload);
      await appendNotice(agentId, {
        kind: "queue_failed", sessionId,
        text: `排队的 ${items.length} 条消息没发出去（已整批放回队列）：${items[0]?.text.slice(0, 60) ?? ""}`,
      });
      return 0;
    }
    // 投递留痕（0043 · #142）：批内每条都记；永不抛（内部 catch）+ 调用点防御（同单条的理由）。
    await markDelivered(agentId, sessionId, items).catch(() => undefined);
    void log.info("queue", "dispatchPendingAfterTurn", "队列批已合并下发（一次吃完）", {
      agentId, sessionId, details: { reason, items: items.length, chars: composed.chars, authors: receiptTargets.length > 0 ? `含 ${receiptTargets.length} 条 Agent 来源于回执扇出` : "全部用户来源" },
    });
    return items.length;
  } catch (error) {
    await restoreBatch(agentId, sessionId, items).catch(() => undefined);
    void log.error("queue", "dispatchPendingAfterTurn", "批下发抛错（已整批放回队列，不影响收尾）", {
      agentId, sessionId, details: { reason, items: items.length, message: error instanceof Error ? error.message : String(error) },
    });
    await appendNotice(agentId, {
      kind: "queue_failed", sessionId,
      text: `排队的 ${items.length} 条消息没发出去（已整批放回队列）：${items[0]?.text.slice(0, 60) ?? ""}`,
    });
    notifyImpl?.(payload);
    return 0;
  }
}

/**
 * 批内 delegate 派活项判据（B9 · #107）：`from.kind==="agent"` 且 `via==="lifeos_delegate"`
 * 且带非空 `callId`（派发时写死的标记）。汇合通知（via 同、无 callId）不算——它不需要核销。
 */
function isDelegateDeliveryOrigin(from: QueueOrigin): boolean {
  return from.kind === "agent"
    && from.via === "lifeos_delegate"
    && typeof from.callId === "string"
    && from.callId !== "";
}

/**
 * 批内需要**服务端代发回执**的来源（0019）：
 * `from.kind==="agent"` 且带 `initiatorSessionId`（回执地址随消息走）的项。
 * delegate 派活项不在这里（B9 · #107）：它们走核销 + 汇合（`batchDelegateTargetsOf`），
 * 普通回执与核销是两条互斥的回执通道——放行会出现“普通回执 + 汇合”双投。
 */
function batchReceiptTargetsOf(items: QueueItem[]): QueueOrigin[] {
  return items
    .filter((item) => item.from.kind === "agent"
      && typeof item.from.initiatorSessionId === "string" && item.from.initiatorSessionId !== ""
      && !isDelegateDeliveryOrigin(item.from))
    .map((item) => item.from);
}

/** 批内 delegate 派活项（B9 · #107）：回合正常完成后由服务端逐条核销。 */
function batchDelegateTargetsOf(items: QueueItem[]): QueueOrigin[] {
  return items.filter((item) => isDelegateDeliveryOrigin(item.from)).map((item) => item.from);
}

/** 预算估算（0019）：一条的占用 ≈ 正文 + 图片 base64 + 拼装头行（约 40 字符）。粗估，只求保守。 */
function itemCostOf(item: QueueItem): number {
  const images = (item.images ?? []).reduce((sum, image) => sum + image.data.length, 0);
  return item.text.length + images + 40;
}

/**
 * 把一批排队项拼成一条合成消息（0019）。
 *
 * 格式（38-inbox-once.md §5）：`#N · 作者 · 时间` + 正文。**作者必须写清楚**——
 * 否则模型会把三个人的话当成一个人说的。N===1 时不走这里（单条走旧路径零改动）。
 * 有 Agent 来源时附一句"回执由系统代发"，防止模型对合并轮自调 back
 * （单 origin 装不下多个发起方，自调会双投/误投）。
 */
function composeBatchText(items: QueueItem[]): { text: string; chars: number } {
  const entries = items.map((item, index) => {
    const author = originLabel(item.from);
    // createdAt 由 enqueue 写入（ISO）；老数据可能缺 → 缺就不写时间（不编）
    const at = item.createdAt !== "" ? ` · ${formatQueueTime(item.createdAt)}` : "";
    return `#${index + 1} · ${author}${at}\n${item.text}`;
  });
  // B9：含 delegate 派活项在内的**全部 agent 来源**都要这句提醒——派活项的回执同样是服务端代发（核销 + 汇合），
  // 模型对合并轮自调 back 的 origin 是 batch，既核销不了也可能误投。
  const agentCount = items.filter((item) => item.from.kind === "agent").length;
  const header = `【队列合并】以下是本会话忙时排队的 ${items.length} 条消息，按排队顺序一次投递：`
    + (agentCount > 0
      ? `\n（其中来自其他 Agent 的条目，系统会在本轮完成后代发回执；你不需要也不应再对它们调 lifeos_send({session:{kind:"back"}})。）`
      : "");
  const text = `${header}\n\n${entries.join("\n\n")}`;
  return { text, chars: text.length };
}

/** 队列项时间 → 本地 `MM-DD HH:mm`（拼装文案用；解析不出就原样给 ISO，不编）。 */
function formatQueueTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 手动下发**指定的那一条**（单条立即发送，Task 0029）：从队列取出它直接投递，
 * 其余条目顺序不变。与 `resumeQueue` 同族（打断后手动续发），但锚点是 itemId 不是队首。
 *
 * **永不抛**：失败以返回值表达（`item_not_found` / `sent:false`），不打断调用方。
 */
export async function dispatchQueuedItem(input: {
  agentId: string;
  sessionId: string;
  itemId: string;
}): Promise<{ ok: true; sent: boolean } | { ok: false; code: "item_not_found" }> {
  const { agentId, sessionId, itemId } = input;
  const taken = await takeQueued(agentId, sessionId, itemId).catch(() => undefined);
  if (taken === undefined) return { ok: false, code: "item_not_found" };
  const sent = await dispatchWithFallback({
    agentId, sessionId,
    head: { id: taken.item.id, text: taken.item.text, from: taken.item.from, ...(taken.item.images !== undefined ? { images: taken.item.images } : {}) },
    restore: () => restoreAt(agentId, sessionId, taken.item, taken.index),
    reason: "manual:item",
  });
  return { ok: true, sent: sent === 1 };
}

/**
 * 回合结束后的下发决策（0019「一次吃完」）。
 *
 * **永不抛**：下发失败不能影响这一轮的收尾（事件、未读、running 清理都在它后面）。
 *
 * 决策顺序：
 * 1. `ending !== "done"` → 整批保留不发（打断是用户主动决定；异常上继续跑只会放大错误）；
 * 2. 读队列；空 → 0；
 * 3. 预算定条数 k（拿不到预算 → k = 全部）；
 * 4. k===1 → **旧的单条路径逐字保留**（含 origin=条目 from、模型自己 back——单条场景零改动）；
 * 5. 否则整批拼一条合成消息下发（batch origin + 服务端回执扇出清单 + delegate 派活项核销清单）。
 *    旧的第 5 步「批内含 delegate 派活项 → 拆开逐条」已删（B9 · #107：队列真正统一，
 *    delegate 项随批下发，服务端核销——见模块头注边界 1）。
 *
 * @returns 真的发出去的条数（单条 0/1；批 0..k）
 */
export async function dispatchPendingAfterTurn(input: {
  agentId: string;
  sessionId: string;
  ending: TurnEnding;
}): Promise<number> {
  const { agentId, sessionId, ending } = input;
  if (ending !== "done") {
    /*
     * 打断 / 异常：**不发**。
     *
     * 打断是用户的主动决定（"停下来看看"）；异常时在"已经出错"的基础上继续跑下一条，
     * 只会把错误放大。两种情况都把队列留着，让用户决定继续还是清空。
     */
    const queue = await readQueue(agentId, sessionId).catch(() => undefined);
    if (queue !== undefined && queue.items.length > 0) {
      void log.info("queue", "dispatchPendingAfterTurn", `回合${ending === "aborted" ? "被打断" : "异常结束"}，队列保留不自动发`, {
        agentId, sessionId, details: { remaining: queue.items.length, ending },
      });
    }
    return 0;
  }

  const queue = await readQueue(agentId, sessionId).catch(() => undefined);
  const pending = queue?.items ?? [];
  if (pending.length === 0) return 0;

  // 预算 → 条数 k（0019）：拿不到预算不截断；首条超预算也要发（否则队列永远卡死在第一条）。
  let count = pending.length;
  let budget: number | undefined;
  if (budgetImpl !== undefined) {
    budget = await budgetImpl({ agentId, sessionId }).catch(() => undefined);
    if (budget !== undefined) {
      let used = 0;
      let k = 0;
      for (const item of pending) {
        const cost = itemCostOf(item);
        if (used + cost > budget && k > 0) break;   // k===0 时恒取首条：进度保证，卡死比超预算更糟
        used += cost;
        k += 1;
      }
      count = k;
    }
  }

  /*
   * 批边界（T3/T4 · v10 §1 道 4 推论）：**定时唤醒永不进合成批**。
   *
   * 合批的 origin 是 `{kind:"batch", origins[]}` → ① 结算判据（`kind === "schedule"`）不成立，
   * 那条 run 永远停在 dispatched；② 一批里可能有多条 schedule、各自 Task 不同 → Task 归属多义。
   * 所以遇到定时项就截断：队首是定时项 → 只发它一条（单条路径保留它的 origin）；
   * 定时项在 k 中间 → 只发它前面那些，定时项留到下一轮（N9：不跳队、不合并）。
   */
  const firstSchedule = pending.findIndex((item) => item.from.kind === "schedule");
  if (firstSchedule === 0) count = 1;
  else if (firstSchedule > 0 && count > firstSchedule) count = firstSchedule;

  if (count === 1) {
    // 单条：旧路径逐字保留（origin = 条目 from，模型照旧自己 back；回执语义与 0019 之前一致）。
    // 注意这不是拆批例外：单条没有合成轮，本轮 origin 就是那一条的 from，
    // delegate 派活项的核销照旧走 back 工具路径（settleDelegateReceiptIfMatched）。
    const head = await shiftQueued(agentId, sessionId).catch(() => undefined);
    if (head === undefined) return 0;
    return await dispatchWithFallback({
      agentId, sessionId,
      head: { id: head.id, text: head.text, from: head.from, ...(head.images !== undefined ? { images: head.images } : {}) },
      restore: () => restoreHead(agentId, sessionId, head),
      reason: "turn-end",
    });
  }

  // 批（k ≥ 2）：原子取走前 k 条 → 拼合成消息 → 批下发（失败整批放回）。
  // B9：delegate 派活项不再拆批，随批走（核销在 runTurn done 分支，见模块头注边界 1）。
  const taken = await takeQueuedBatch(agentId, sessionId, count).catch(() => undefined);
  if (taken === undefined || taken.length === 0) return 0;
  void log.info("queue", "dispatchPendingAfterTurn", "回合结束：一次吃完队列", {
    agentId, sessionId, details: { items: taken.length, chars: taken.reduce((sum, item) => sum + itemCostOf(item), 0), budget },
  });
  return await dispatchBatchWithFallback({ agentId, sessionId, items: taken, reason: "turn-end:batch" });
}
