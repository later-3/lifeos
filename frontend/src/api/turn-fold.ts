/**
 * 一轮的"过程折叠"与"回合结论挂点"的**唯一判据**（Task 0040）。
 *
 * ## 为什么要有这个模块
 *
 * 2026-11-25 用户截图：一句「正在生成中…（上一轮曾被中断，本轮结束前不提供重新发送）」
 * 在一轮回复里被重复打印了上百次。根因之一在**挂载**：那句提示是"回合结论"，
 * 却按 `messageLive`（**轮级** live）挂到了这一轮的**每一条**消息上。
 * 平时只出现一次纯属巧合——过程折叠把整轮收成一条，恰好只渲染出一个宿主。
 *
 * 所以两件事必须由同一处判定：
 * 1. **这一轮折不折、折到谁身上**（`foldDecisionOf`）—— 决定哪条回复承载过程条、哪些不再单独渲染；
 * 2. **结论挂在哪一条**（`conclusionHostOf`）—— 一轮恰好一个宿主。
 *
 * 以前折叠这件事只存在于 `App.tsx` 的渲染循环里（`folded.add` 在渲染期就地改集合），
 * 于是"渲染时才存在的状态"无法被提前问一句"结论该挂哪"，只能退回按 `messageLive` 逐条挂。
 *
 * ## 压缩卡为什么不再掐掉整轮折叠（Task 0016 · P7-S9b 的边界修正）
 *
 * 服务端会把**窗口之外**的压缩卡补回窗口首条（`src/server.ts` 的 `markersBeforeWindow`）。
 * 于是当 `?tail=200` 整段落在一轮内部时（实测某轮 292 段），客户端的隐式轮首条就是那张卡。
 * 旧规则 `首条是卡 → 整轮不折叠` 把 200 段全部单独渲染 —— 用户看到的
 * "思考过程 + 工具块 + 中断提示"重复了 200 遍（`evidence/probe-duplication.out.txt`）。
 *
 * 卡片本身必须留在原位（它是"从这里往前被压缩过"的说明，Task 0016 P7-S9b），但它**只是标记、
 * 不是这一轮的回复**：所以宿主改成"第一条不是卡片的回复"，卡片既不隐藏、也不进合并块。
 *
 * 纯函数、无 IO、无 DOM、不 import `.tsx`（`specs/code/frontend/code.md` 2.13）：
 * 判定要能被 node 测试穷举，也要能被 `test/*.test.mjs` 直接加载。
 */
import { groupIntoSpans } from "./turn-group.ts";

/** 判定只需要这几样（结构化解耦，不绑死前端 `Message` 的完整形状）。 */
export type FoldableBlock = { type: string };
export type FoldableMessage = {
  role: string;
  blocks?: readonly FoldableBlock[] | undefined;
  failure?: unknown;
  error?: unknown;
  /** 正文（后端投影一直给；纯失败回复是空串）。 */
  text?: string;
};

export type FoldDecision =
  /** 不折叠：这一轮的每条回复各自渲染（纯聊天、失败轮、整轮只有标记）。 */
  | { kind: "none"; reason: "no-reply" | "only-card" | "no-process" | "failed" }
  /**
   * 折叠：只有 `hostIndex` 渲染，`hidden` 里的回复不再单独渲染。
   * `hidden` **永远不含卡片** —— 压缩标记必须留在原位。
   *
   * `reason` 告诉调用方这次折叠折的是什么：
   * - `"process"`：常规折叠——宿主是**首条**回复，它带着过程条与合并块；
   * - `"failure-only"`：失败重试轮——宿主是**尾条**（结论/失败原因/重试次数都在它身上），
   *   没有过程可合并，调用方只需要隐藏早先的重复失败卡。
   */
  | { kind: "folded"; hostIndex: number; hidden: readonly number[]; reason: "process" | "failure-only" };

/** 这条消息是不是压缩标记（Pi 把早期历史压成的卡，不是回复）。 */
export function isCardMessage(message: FoldableMessage | undefined): boolean {
  if (message === undefined) return false;
  return (message.blocks ?? []).some((block) => block.type === "compaction");
}

function hasProcessBlock(message: FoldableMessage | undefined): boolean {
  return (message?.blocks ?? []).some((block) => block.type === "toolCall" || block.type === "thinking");
}

/**
 * 「纯失败」回复：只有一张错误卡，没有过程块、没有正文。
 *
 * 这是网断时 Pi 自动重试的产物形状：每次尝试失败落一条 assistant，
 * 除了 `failure` / `error` 什么都没有。
 */
function isFailureOnlyReply(message: FoldableMessage | undefined): boolean {
  if (message === undefined) return false;
  if (message.failure === undefined && message.error === undefined) return false;
  if (hasProcessBlock(message)) return false;
  return (message.text ?? "").trim() === "";
}

/**
 * 这一轮是不是**以失败结束**？
 *
 * ## 为什么不能问"轮内有没有任何一段失败"（Task 0047）
 *
 * 用户 2026-12-02 截图：一轮里冒出十几个「Architect 20:03」头，每段工具各自成行。
 * 真实现场（`architect/…/2026-12-02T10-20-41…jsonl`）：
 *
 * | 轮 | assistant 段数 | 其中 `stopReason=error` | 实际表现 |
 * |---|---|---|---|
 * | 1 | 26 | 0 | 正常折叠 |
 * | 2 | 48 | 0 | 正常折叠 |
 * | **3** | **36** | **1**（Cloudflare 520） | **整轮摊开** |
 * | **4** | **6** | **1**（520） | **整轮摊开** |
 *
 * 那个 520 是**中途**被网关抖了一下，Pi 随后继续跑完了。旧判据
 * （`replyMessages.some(m => m.failure || m.error)`）把"中途抖一下"读成"这一轮挂了"，
 * 代价是整轮收纳全部失效 —— 与 Task 0040 放过的那类"一个错误前提产出多个现象"同构。
 *
 * ## 判据
 *
 * 看**这一轮最后一条真回复**（跳过压缩卡：它是标记不是回复，`failure` 恒 `undefined`，
 * 拿它判定等于永远"没失败"）的 `failure` / `error`。
 */
export function endedInFailure(messages: readonly FoldableMessage[], span: { replyIndexes: readonly number[] }): boolean {
  const tail = [...span.replyIndexes].reverse().find((index) => !isCardMessage(messages[index]));
  if (tail === undefined) return false;
  const message = messages[tail];
  // 用户主动打断不是失败结局（Task 0027 · 用户 2026-12-04 裁决：打断后的过程总体是一条，D1）：
  // 打断也是这一轮结束（specs/code/frontend/code.md 2.31），折叠照常发生，「停在哪」仍可见——
  // 被打断的工具块无 result，历史回放走 tool-state 的 missing（未完成）分支。
  // 与全系统既有 aborted 口径一致：compaction-state.ts:56（打断不是失败）、
  // event-router.ts:121（打断不算完成不弹提示）、agent-host.ts:832（打断不发完成通知）。
  // 判据以 failure === "aborted" 为准，不兼看 error 字段：真实 aborted 段的 errorMessage 非空
  // （"Request was aborted"，真会话 01a240f4 实测），看 error 会把打断轮放回「失败 → 摊开」。
  // 真失败（error 结尾、其余 failure kind）仍算失败——T0047 的 520 现场语义不变。
  if (message?.failure === "aborted") return false;
  return message?.failure !== undefined || message?.error !== undefined;
}

/**
 * 这一轮折不折、折到谁身上。
 *
 * 判据与改造前一致（有过程块才折、失败轮不折、无回复不折），唯一的差别是
 * **宿主的选择**：`replies[0]` 是压缩卡时取它后面的第一条回复，而不是整轮放弃折叠。
 *
 * @param messages 会话消息（与 `span.replyIndexes` 同一坐标系）
 * @param span     一轮（`groupIntoSpans` 的产物）
 */
export function foldDecisionOf(messages: readonly FoldableMessage[], span: { replyIndexes: readonly number[] }): FoldDecision {
  const replies = span.replyIndexes;
  if (replies.length === 0) return { kind: "none", reason: "no-reply" };
  const hostIndex = replies.find((index) => !isCardMessage(messages[index]));
  // 整轮只有压缩标记（异常数据）：没有可承载过程条的回复，也就不折。
  if (hostIndex === undefined) return { kind: "none", reason: "only-card" };

  const replyMessages = replies.map((index) => messages[index]);
  /*
   * 失败重试轮（Task 0047 · 现场见 T0047-F8）：整轮**每条**都是纯失败 → 收成尾条一个头。
   *
   * 必须放在 `no-process` 之前：这一轮恰恰**没有**过程块（模型没被够到），
   * 旧顺序会先命中 `no-process`（"纯聊天不折"）而整轮摊开 —— 4 次重试各自一个头。
   * 但它们是同一件事的重复：尾条已有同样的错误与「已自动重试 N 次」，
   * 展开的收益为零，成本是 N 个头 + N 张一样的卡。
   *
   * 宿主取**尾条**而不是首条：回合结论（`conclusionHostOf`）、失败原因、
   * 「已自动重试 N 次」都挂在尾条上 —— 折到首条等于把它们藏掉。
   */
  const nonCardReplies = replies.filter((index) => !isCardMessage(messages[index]));
  if (nonCardReplies.length > 1 && nonCardReplies.every((index) => isFailureOnlyReply(messages[index]))) {
    const last = nonCardReplies[nonCardReplies.length - 1];
    return {
      kind: "folded",
      hostIndex: last,
      hidden: nonCardReplies.filter((index) => index !== last),
      reason: "failure-only",
    };
  }
  if (!replyMessages.some((message) => hasProcessBlock(message))) return { kind: "none", reason: "no-process" };
  /*
   * 失败的轮次保持展开：用户要能看到它停在哪、为什么停。
   *
   * 判据是**整轮的结局**，不是"轮内有没有某一段失败"（Task 0047）——
   * 中途被网关抖一下（520）之后 Pi 继续跑完，那一轮仍是成功的，没理由整轮不收纳。
   * 用户主动打断**不算**失败结局（Task 0027，endedInFailure 内排除）：打断也是这一轮结束
   * （frontend/code.md 2.31），打断轮走上面的 process 分支照常折叠。
   * 与 `App.tsx` 共用这一处函数：同一事实两处实现，改一处等于没改。
   */
  if (endedInFailure(messages, span)) return { kind: "none", reason: "failed" };
  return {
    kind: "folded",
    hostIndex,
    hidden: replies.filter((index) => index !== hostIndex && !isCardMessage(messages[index])),
    reason: "process",
  };
}

/**
 * 一轮里**承载结论 / 合并块**的那条回复：折叠时是宿主，不折叠时是最后一条非卡片回复。
 *
 * 返回 `undefined` = 这一轮没有可承载的回复（还没回、或整轮只有标记），此时调用方**不渲染结论**，
 * 而不是退回"挂到每条上"（那正是 Task 0040 的缺陷）。
 */
export function hostReplyOf(messages: readonly FoldableMessage[], span: { replyIndexes: readonly number[] }): number | undefined {
  const decision = foldDecisionOf(messages, span);
  if (decision.kind === "folded") return decision.hostIndex;
  const reply = [...span.replyIndexes].reverse().find((index) => !isCardMessage(messages[index]));
  return reply;
}

/**
 * 回合结论（"这一轮完成/失败/被中断"这类**一句话结论**）该挂在哪一条消息上。
 *
 * 结论属于**这一轮**，不轮询到每一条消息上：一轮恰好一个宿主，全对话只有最新一轮持有它
 * （`specs/code/frontend/code.md` 2.41）。
 */
export function conclusionHostOf(messages: readonly FoldableMessage[]): number | undefined {
  const spans = groupIntoSpans(messages);
  const last = spans[spans.length - 1];
  if (last === undefined) return undefined;
  return hostReplyOf(messages, last);
}
