// 队列下发器（E-4）：回合收尾时决定"要不要把队列里的下一条发出去"。
//
// ## 三种结局（用户 2026-11-30 拍板）
//
// | 上一轮怎么结束 | 队列怎么办 |
// |---|---|
// | 正常完成（未打断、未报错） | **自动**按顺序发下一条 |
// | 手动打断（aborted） | 不发，保留 |
// | 异常结束（failedKind / catch） | 不发，保留，并写通知 |
//
// 「中断之后如果有队列不立马发送，需要用户再次点击发送」——所以打断/异常都不自动发。
//
// ## 为什么单独成模块
//
// ① 它要被 `runTurn` 的两处收尾（成功分支 / catch 分支）调用，写在里面会重复两份；
// ② 它要调 `runTurn`（递归下发下一条），而 `runTurn` 在 agent-host 里 —— 直接写在
//    agent-host 里会让"下发"这段逻辑与"跑一轮"缠在一起，无法单独测。
//    所以这里只做**决策 + 调注入的下发器**，agent-host 注入实现（与 peer 的工具层同一手法）。
import { log } from "./logging.ts";
import { readQueue, restoreHead, shiftQueued, takeQueued, restoreAt } from "./session-queue.ts";
import { appendNotice } from "./notices.ts";
import type { QueueOrigin } from "./session-queue.ts";
import type { ImageMimeType } from "./image-input.ts";

/** 一回合怎么结束的。 */
export type TurnEnding = "done" | "aborted" | "error";

/**
 * 一次下发要带的全部载荷（`text` + `from` + `images`）。
 *
 * `images` 随消息走（2026-12-02 缺陷修复）：之前下发只传 text，
 * 排队项里的图片被静默丢弃。类型上放一处，注入方与通知方都不会漏。
 */
export type DispatchPayload = {
  agentId: string;
  sessionId: string;
  text: string;
  from: QueueOrigin;
  images?: Array<{ data: string; mimeType: ImageMimeType }>;
};

/**
 * 下发实现（由 agent-host 注入）。
 *
 * 返回 `"sent"` 表示这一条真的开始跑了；`"failed"` 表示下发失败（队列已弹出，不塞回去）。
 */
export type DispatchImpl = (input: DispatchPayload) => Promise<"sent" | "failed">;

let dispatchImpl: DispatchImpl | undefined;
/** 失败通知的实现（由 agent-host 注入；缺失时只记日志）。 */
let notifyImpl: ((input: DispatchPayload) => void) | undefined;

export function setQueueDispatcher(fn: DispatchImpl | undefined, notify?: (input: DispatchPayload) => void): void {
  dispatchImpl = fn;
  notifyImpl = notify;
}

/**
 * 共享的单条下发：dispatch + 失败放回 + 通知（永不抛）。
 *
 * 两个调用方（回合收尾的队首下发 / 手动单条下发）共享同一段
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
    void log.warn("queue", "dispatchNextAfterTurn", "没有注入下发实现（离线/测试环境）", { agentId, sessionId });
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
      void log.error("queue", "dispatchNextAfterTurn", "队列消息下发失败，已放回队列", {
        agentId, sessionId, details: { itemId: head.id, from: head.from, reason },
      });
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
    void log.info("queue", "dispatchNextAfterTurn", "队列消息已下发", {
      agentId, sessionId, details: { itemId: head.id, from: head.from, reason },
    });
    return 1;
  } catch (error) {
    // 抛错同样放回（同一个理由：没发出去就该还原它的位置）
    await restore().catch(() => undefined);
    void log.error("queue", "dispatchNextAfterTurn", "下发抛错（已放回队列，不影响收尾）", {
      agentId, sessionId, details: { itemId: head.id, reason, message: error instanceof Error ? error.message : String(error) },
    });
    await appendNotice(agentId, {
      kind: "queue_failed", sessionId,
      text: `排队的一条消息没发出去（已放回队列）：${head.text.slice(0, 60)}`,
    });
    notifyImpl?.(payload());
    return 0;
  }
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
 * 回合结束后的下发决策。
 *
 * **永不抛**：下发失败不能影响这一轮的收尾（事件、未读、running 清理都在它后面）。
 *
 * @returns 真的发出去了几条（0 或 1）
 */
export async function dispatchNextAfterTurn(input: {
  agentId: string;
  sessionId: string;
  ending: TurnEnding;
}): Promise<0 | 1> {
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
      void log.info("queue", "dispatchNextAfterTurn", `回合${ending === "aborted" ? "被打断" : "异常结束"}，队列保留不自动发`, {
        agentId, sessionId, details: { remaining: queue.items.length, ending },
      });
    }
    return 0;
  }

  const head = await shiftQueued(agentId, sessionId).catch(() => undefined);
  if (head === undefined) return 0;
  // 共享下发流程（dispatch + 失败放回队首 + 通知）：单条手动下发与这里同一段，只差失败落点
  return await dispatchWithFallback({
    agentId, sessionId,
    head: { id: head.id, text: head.text, from: head.from, ...(head.images !== undefined ? { images: head.images } : {}) },
    restore: () => restoreHead(agentId, sessionId, head),
    reason: "turn-end",
  });
}
