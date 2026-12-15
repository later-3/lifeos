/**
 * 「引用」的格式化纯函数（Task 0018 · D15）：把选中的文字格式化成**直接可编辑**的输入框预填文本。
 *
 * 与"检视评论引用"（composer-comment-refs，chip 结构化条目）是**两种形态**：
 * 引用是用户原话要的——"直接把这段话出现在对话框中，然后用户能够自己去往后面去编辑"，
 * 带一点口语化的格式（前缀 + 引号 + 换行箭头）。所以走**文字预填**，不走 chip。
 *
 * 格式（D15，按选中来源分前缀）：
 *  - 选自 assistant 回复：`你说："…"`（用户 2026-11-12 拍板——用户转述 Agent 的话，
 *    原稿"Agent 说"被要求改掉）；
 *  - 选自用户自己发的：`我说："…"`；
 *  - 选自**定时任务**唤醒的消息：`定时任务 S1 说："…"`（Task T3）：它不是本人说的，
 *    也不能无前缀——无前缀会让下一轮模型把它当成用户刚才亲手打的话；
 *  - 其他（思考块 / 工具块展开区）：`"…"`（无前缀）；
 *  - 统一后接换行 + `→ ` —— 箭头是用户的接话位置。
 *
 * 纪律：纯函数（不读 DOM / 不碰 React），可穷举单测。
 */

/**
 * 选中来源。`"user" | "assistant"` 是消息两侧；定时任务是一个**命名来源**（对象而不是
 * 第三种字符串）：前缀要写它的显示名（`定时任务 S1`），而显示名只有 `scheduleSpeakerLabel` 一处实现。
 */
export type SelectionQuoteSpeaker = "user" | "assistant" | { kind: "schedule"; name: string } | undefined;

/** 前缀。assistant 的回复引用时写"你说"（用户对 Agent 转述）；用户自己的话是"我说"。 */
function speakerPrefix(speaker: SelectionQuoteSpeaker): string {
  if (speaker === "assistant") return "你说：";
  if (speaker === "user") return "我说：";
  if (speaker !== undefined) return `${speaker.name} 说：`;   // 定时任务：name 已是「定时任务 S1」
  return "";
}

/** 完整的输入框预填文本（含箭头，用户在箭头后接话）。 */
export function quoteDraftOf(text: string, speaker: SelectionQuoteSpeaker): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  return `${speakerPrefix(speaker)}“${trimmed}”\n→ `;
}
