/**
 * 轮次序号（Task 0030 · 纯函数，供 App 渲染与单测使用）。
 *
 * ## 定义
 *
 * 一轮 = 一次用户输入 + 后续所有 assistant 段（同 `turn-group.ts` 的 span 语义）。
 * 一条消息的轮次序号 = **全量会话里**在它之前的 user 消息条数：
 * assistant 的序号就是那个数（前面无 user → 1，孤儿段归首轮）；user 不显示序号但**占**序号
 * （回执 user 消息也是新一轮的输入，序号 +1）。
 *
 * ## 为什么有 prefixUsers（翻页连续性，"别从 0 重数"）
 *
 * 首屏只下最后 200 条（`App.tsx` 的 `LOAD_TAIL_COUNT`），更早的靠 `?before=` 游标一页页前置。
 * 只在已加载数组里数 user，长会话窗口顶部的序号会**偏小**，且每翻一页数字会跳——不连续。
 * `prefixUsers` = 窗口之外（还没加载的更早部分）的 user 条数，App 由 `/rail` 的**全量刻度**算出
 * （rail 的 user 刻度数 − 已加载数组里带 rail id 的 user 数；推导见 02-design §4）：
 * 前置 k 条旧消息时窗口内计数 +k、偏移 −k，同一条 assistant 的序号**不变**。
 */

/** 本模块真正读的消息字段（结构性子集，避免 api → views 的反向依赖）。 */
export type TurnNumberingMessage = {
  role: "user" | "assistant";
  id?: string;
};

/**
 * 按消息 id 取轮次序号（brief 点名的 API）。
 *
 * - assistant：严格在它之前的 user 条数（≥1）；
 * - user：之前 user 条数 + 1（它开启新的一轮；界面当前不给 user 行显示序号，但语义在此）；
 * - 找不到 `messageId` → `undefined`（调用方不显示，不猜）。
 */
export function turnIndexOf(
  messages: readonly TurnNumberingMessage[],
  messageId: string | undefined,
  prefixUsers = 0,
): number | undefined {
  if (messageId === undefined || messageId === "") return undefined;
  const numbers = turnNumbersOf(messages, prefixUsers);
  const index = messages.findIndex((message) => message.id === messageId);
  return index < 0 ? undefined : numbers[index];
}

/**
 * 一次 O(n) 给出每条消息的轮次序号（渲染循环用；逐条 `turnIndexOf` 是 O(n²)——
 * 8000 条 44ms 的教训在 App 的 `turnStartOf` 注释里）。
 * 返回数组与 `messages` 等长、按下标对齐。
 */
export function turnNumbersOf(messages: readonly TurnNumberingMessage[], prefixUsers = 0): number[] {
  const numbers: number[] = [];
  let seen = prefixUsers;   // 已见 user 数（含窗口外偏移）
  for (const message of messages) {
    if (message.role === "user") {
      seen += 1;
      numbers.push(seen);
    } else {
      // assistant：前面无 user（孤儿段/夹具）→ 归首轮，不显示 0
      numbers.push(Math.max(1, seen));
    }
  }
  return numbers;
}
