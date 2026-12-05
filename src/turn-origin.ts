// 一轮的发起者（"这一轮是谁说的"）。
//
// ## 为什么需要它
//
// Pi 的消息只有 role 级身份：`UserMessage = { role, content, timestamp }`（`pi/packages/ai/src/types.ts:564-568`），
// `AgentMessage` 也没有 author（`pi/packages/agent/src/types.ts:374`）。
// 于是界面上的"谁说的"只能按 role 硬编码（`isUser ? 用户 : 当前 Agent`），
// 而 Agent↔Agent 会话里那唯一一条 user 消息其实是**发起方 Agent** 写的 —— 界面却显示成用户。
//
// ## 载体为什么是 plain custom 条目
//
// - 它**立即落盘**（`pi/packages/coding-agent/src/core/session-manager.ts:1191-1196`）→ 刷新/重启后仍然正确；
// - 它**不是消息** → 不进界面消息、不进 counts（`src/session-rows.ts` 只数四种 role）；
// - 它**不进模型上下文**（`sessionEntryToContextMessages` 对 plain custom 返回 `[]`，同文件 `:439-466`）。
//
// 模型侧另有一条通道：系统提示的 `sections`（见 `speakerSection`），
// 与 `src/assembly.ts` 已经在用的 `lifeos_interaction_harness` 同一机制。
//
// ## 参考
//
// - Zulip `zerver/models/messages.py:106`：`sender_id` 是消息的一列（不靠 role 推）；
// - Mattermost `server/public/model/post.go:150`：`UserId` 必填且可校验；
// - Open WebUI `backend/open_webui/models/chats.py:438`：`message.user_id or chat.user_id`（有就记、没有就回落、不猜）。
// 详见 Task 0014 的 `07-references.md` §2。

/** 会话里记录"这一轮谁发起"的自定义条目类型。 */
export const TURN_ORIGIN_ENTRY = "lifeos_turn_origin";

/** 一轮的发起者。`kind: "user"` = 用户本人（含经 HTTP 发送的一切）；`kind: "agent"` = 另一个 Agent 用工具发起。 */
export type TurnOrigin =
  | { kind: "user" }
  | {
    kind: "agent";
    /** 发起方 Agent id（如 coder）。 */
    agentId: string;
    /** 发起方显示名（写入口时带上，读侧不必再查一次 agents 目录）。 */
    name?: string;
    /** 通过哪个工具发起（历史值：`lifeos_send`；旧会话可能还写着 `lifeos_ask`）。 */
    via?: string;
    /**
     * 发起方会话 id + 本次调用的 callId（阶段 C 回执用）。
     *
     * 为什么跟着消息走而不是搞登记表（用户 2026-11-27：「搞什么登记表呢？其实只需要一个钩子」）：
     * 地址随消息落盘 → 进程重启后依然知道“这一轮完成后该叫醒谁”，且不需要额外同步失效。
     * `callId` = 发起那次工具调用的 `toolCallId`；完成时拿它精确配对，
     * 不会把“用户中途插话跑的那一轮”冒充成回执（Task 0014 · L4 同条纪律）。
     */
    initiatorSessionId?: string;
    callId?: string;
    /**
     * 这条 origin 记的是**回执到达**（`lifeos_send({kind:"back"})` 投进来的那一轮），
     * 不是新的派活指令（Task 0057）。
     *
     * 为什么需要它：`receiptRouteOf` 按"最后一条 agent origin"找回执地址，
     * 而 back 回执也会在目标会话落一条 agent origin（地址对称）。多跳编排里
     * （arch→coder 派活、coder→reviewer 子派活、reviewer back 给 coder），
     * coder 会话里最后一条 agent origin 是 reviewer 的**回执**——不标记的话
     * coder 再 back 会把总工作投给子 Agent（reviewer probe-receipt-route.mjs 实锤）。
     * 语义：回执是路过会话的消息，不是派活；地址永远回**最近一次派活**的发起方。
     * 老数据没有这个字段：解析时不出现在对象上，读侧不猜（老回执轮按旧语义处理）。
     */
    receipt?: true;
    /**
     * 执行者的任务归属（Task 0052）：back 回执发出时，执行者自己会话里
     * active_scope 的 taskId 随消息走。派活方的 `speakerSection` 用它显示
     * 「回执自 task NNNN」——不另设登记表，与地址同一钩子。
     * 缺省 = 老回执 / 执行者没有指针：显示侧不猜，直接不显示。
     */
    initiatorTaskId?: string;
  };

export const USER_ORIGIN: TurnOrigin = { kind: "user" };

/** 落盘形状（读侧全部可选，容忍老数据与坏行）。 */
export type StoredOrigin = {
  kind?: unknown;
  agentId?: unknown;
  name?: unknown;
  via?: unknown;
  turnId?: unknown;
  initiatorSessionId?: unknown;
  initiatorTaskId?: unknown;
  callId?: unknown;
  receipt?: unknown;
  at?: unknown;
};

/** 把落盘的 data 解析成 `TurnOrigin`；解析不出来 → undefined（**绝不猜**）。 */
export function parseOrigin(data: StoredOrigin | undefined): TurnOrigin | undefined {
  if (data === undefined) return undefined;
  if (data.kind === "user") return { kind: "user" };
  if (data.kind !== "agent") return undefined;
  const agentId = typeof data.agentId === "string" ? data.agentId.trim() : "";
  if (agentId === "") return undefined;   // 没有 id 的 agent origin 没有意义：宁可回落成用户，也不编一个
  return {
    kind: "agent",
    agentId,
    ...(typeof data.name === "string" && data.name.trim() !== "" ? { name: data.name.trim() } : {}),
    ...(typeof data.via === "string" && data.via.trim() !== "" ? { via: data.via.trim() } : {}),
    ...(typeof data.initiatorSessionId === "string" && data.initiatorSessionId.trim() !== ""
      ? { initiatorSessionId: data.initiatorSessionId.trim() } : {}),
    ...(typeof data.initiatorTaskId === "string" && data.initiatorTaskId.trim() !== ""
      ? { initiatorTaskId: data.initiatorTaskId.trim() } : {}),
    ...(typeof data.callId === "string" && data.callId.trim() !== "" ? { callId: data.callId.trim() } : {}),
    // 只有显式 true 才带（老数据没有这个字段 → 对象上不出现 → 读侧不猜，Task 0057）
    ...(data.receipt === true ? { receipt: true as const } : {}),
  };
}

/** 一轮的条目形状（只用到 type / customType / data）。 */
type EntryLike = { type?: string; customType?: string; data?: unknown };

/**
 * 会话分支里按顺序的**全部** origin（back 回执地址解析用，Task 0051）。
 *
 * 为什么不是只有 `lastOriginOf`：back 要的是"最后一条 `kind:"agent"`"——
 * 最后一条可能是 user（调度者中途插话），但派活地址仍然有效。
 * 坏行（parseOrigin 拿不出来的）跳过，不影响其它条目。
 */
export function originsOf(branch: ReadonlyArray<EntryLike>): TurnOrigin[] {
  const out: TurnOrigin[] = [];
  for (const entry of branch) {
    if (entry?.type !== "custom" || entry.customType !== TURN_ORIGIN_ENTRY) continue;
    const parsed = parseOrigin(entry.data as StoredOrigin | undefined);
    if (parsed !== undefined) out.push(parsed);
  }
  return out;
}

/**
 * 会话分支里**最后一条** origin（= 当前这一轮是谁发起的）。
 *
 * 与 `activeTaskOf()` 完全同一手法（从 branch 末尾往前找）：Task 也是这样"最后一次为准"。
 */
export function lastOriginOf(branch: ReadonlyArray<EntryLike>): TurnOrigin | undefined {
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== "custom" || entry.customType !== TURN_ORIGIN_ENTRY) continue;
    return parseOrigin(entry.data as StoredOrigin | undefined);
  }
  return undefined;
}

/** 展示名：有 name 用 name，否则用 id（与会话行的 `peer.name ?? peer.id` 同口径）。 */
export function originLabel(origin: TurnOrigin): string {
  return origin.kind === "user" ? "用户" : origin.name ?? origin.agentId;
}

/**
 * 模型侧的身份段。**每一轮都有**（用户轮也写），这样"本轮谁在说"永远有明文答案，
 * 不依赖模型从历史里推断。
 *
 * 为什么不改消息正文：正文是用户的真实输入，加前缀会污染会话文件与搜索/复制；
 * `sections` 是 Pi 的公开机制（`pi/packages/coding-agent/src/core/system-prompt.ts:29-30`）。
 */
export function speakerSection(origin: TurnOrigin): string {
  const body = origin.kind === "user"
    ? "本轮消息来自用户本人（不是另一个 Agent）。"
    : `本轮消息来自 ${originLabel(origin)}（另一个 Agent，通过 ${origin.via ?? "工具"} 发起；不是用户本人）`
      // 回执的任务归属（Task 0052）：执行者 back 时把自己当时的 active_scope taskId 随消息带来。
      // 缺省（老回执/无指针）就不显示——不猜。
      + (origin.initiatorTaskId !== undefined ? ` · 回执自 task ${origin.initiatorTaskId}` : "")
      + "。";
  return `<lifeos_current_speaker>${body}</lifeos_current_speaker>`;
}
