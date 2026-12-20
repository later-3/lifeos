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

import { isSafeSegment } from "./safe-segment.ts";

/** 会话里记录"这一轮谁发起"的自定义条目类型。 */
export const TURN_ORIGIN_ENTRY = "lifeos_turn_origin";
/** 一轮的发起者。`kind: "user"` = 用户本人（含经 HTTP 发送的一切）；`kind: "agent"` = 另一个 Agent 用工具发起。 */
export type TurnOrigin =
  | { kind: "user" }
  /**
   * 外部访客（场景一 M2b）：这条 user 消息是**访客**在浏览器里发的，不是主人。
   *
   * 为什么要进这个联合类型而不是复用 `{kind:"user"}`：主人打开访客会话时，
   * 必须一眼看出"这句是访客说的"，否则他自己说的话和访客说的话在界面上分不开。
   * `turnId` 随消息走（写入时由 `runTurn` 的占位 id 带上），让 HTTP 202 里返回的 `messageId`
   * 与读侧的消息 id 是**同一个值**，前端不必再自己配对。
   */
  | { kind: "guest"; userId: string; inviteId: string; username?: string; turnId?: string }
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
    /**
     * 发起方对**本轮派活**的回执要求（工具-120 · Task 0031）：`lifeos_send` / `lifeos_delegate`
     * 的必填参数 `receipt: "required" | "none"` 原值随 origin 走，`speakerSection` 据此注入
     * 「要求回执 / 不要求回执（OR 判定）」——把「要不要回执」从文本约定升级成系统必然转达。
     *
     * **与上面 `receipt` 的区别（命名纪律，别撞）**：`receipt: true` 说的是**这一轮本身**
     * 是一条到达的回执（`isDeliveryTurnOf` 用它判定，delegate 核销依赖）；`expectsReceipt`
     * 说的是发起方**对这轮派活**的期望——两个维度，互不替代。`receipt === true` 的轮
     * （回执到达）不渲染 expectsReceipt（回执轮再谈「要不要回执」是循环语义）。
     *
     * 缺省 = 老数据 / 非派活入口（HTTP、汇合通知）：`speakerSection` 按 `"none"` 渲染，
     * 但**仍写「不要求回执」**——不写的话接收方分不清「没要求」和「没说」（OR 判定的另一半）。
     */
    expectsReceipt?: "required" | "none";
  }
  /**
   * 定时任务轮（f-97foptuixy5f · T1）：这一轮的唤醒是**定时任务**到点投进来的，
   * 不是用户、也不是另一个 Agent。
   *
   * 为什么必须是第五种而不是复用 user/agent：模型侧的唯一判断来源就是这个 kind
   * （`speakerSection`）——冒充 user 会让模型把定时任务当用户指令；冒充 agent 会让它
   * 去发回执（定时任务没有回执地址）。同理，`receipt-route` 只认 agent、`expectsReceipt`
   * 兜底只对 agent 建标识（`agent-host.ts:1369`），诚实的 kind 让这些判据自然跳过。
   *
   * - `agentId` / `scheduleId`：结算时定位定义（`settleSchedule` 按 `agentId\0scheduleId` 查）；
   * - `itemId`：Task 的 `schedules.md` 里的编号（S1…），也是展示名与模型要执行的事项；
   * - `task`：唤醒轮要按它注入 task.md 并放行写（装配/写守卫的读点，T3）；
   * - `seq`：计划时刻序号（从 1 起，`++s.seq` 分配），结算按它对位。
   *
   * **只由服务端 runner 构造**：HTTP 入口（`parseOriginInput`）只接受 user/agent，
   * 外部不能伪造「定时任务发起」这一身份。
   */
  | {
    kind: "schedule";
    agentId: string;
    scheduleId: string;
    itemId: string;
    task: { projectId: string; featureId: string; taskId: string };
    seq: number;
    /**
     * 调度定义的**创建者**（Task 0086 · 修 C520 提权）：
     * 只带 `{kind:"user"}` / `{kind:"agent", agentId}`（不带 sessionId——主体归约只需要这个人/这个 Agent）。
     * **可选**：存量 origin（本字段之前写入的会话/队列）没有——那时按 fail-closed 归约到调度所属 Agent。
     * 形状损坏 → 当缺省（不报错：它是权限判定输入，误判比缺省危险，缺省分支更严）。
     */
    createdBy?: { kind: "user" } | { kind: "agent"; agentId: string };
  }
  /**
  /*
   * 批量合并轮（D9，2026-12-12 拍板：队列/房间共用一个 kind，不保留两份）：
   * 这一轮的输入是**多条消息拼成的**，来自多个发起方。不能记成 `user`（把"用户本人在说"说错比不说更糟），
   * 也不能只记第一条的 origin（其余人会被当成它）——所以整批各带一份。
   *
   * - `origins` 是基座（必填，可空数组）：这一批里有谁；队列侧由 `queue-dispatch.ts` 构造，
   *   房间侧由 `rooms/scheduler.ts` 构造（= 这批消息作者去重，user/agent/guest 各一条）；
   * - `roomId/triggerSeq` 只是房间增量的可选附加，不改变 kind；
   * - `hasUnresolvableGuest`（R3-P1 · Task 0049）：这一批里有访客，但 `guest_users` 查不到它的
   *   `invite_id`（§13.3 的第二道保险）。**归约遇此标记直接取最严（viewer）**——只靠占位 `inviteId`
   *   会被后续实现"优化"掉，所以标记必须自己活到读侧；
   * - 只由服务端构造（队列下发器 / 房间调度器）；HTTP 入参不收（`parseOriginInput` 只认 user/agent）。
   */
  | { kind: "batch"; origins: TurnOrigin[]; roomId?: string; triggerSeq?: number; hasUnresolvableGuest?: true };

export const USER_ORIGIN: TurnOrigin = { kind: "user" };

/** 落盘形状（读侧全部可选，容忍老数据与坏行）。 */
export type StoredOrigin = {
  kind?: unknown;
  userId?: unknown;
  inviteId?: unknown;
  username?: unknown;
  agentId?: unknown;
  name?: unknown;
  via?: unknown;
  turnId?: unknown;
  initiatorSessionId?: unknown;
  initiatorTaskId?: unknown;
  callId?: unknown;
  receipt?: unknown;
  expectsReceipt?: unknown;
  origins?: unknown;
  roomId?: unknown;
  triggerSeq?: unknown;
  scheduleId?: unknown;
  itemId?: unknown;
  /** 调度创建者（Task 0086）：`{kind:"user"}` / `{kind:"agent",agentId}`；其余形状当缺省。 */
  createdBy?: unknown;
  task?: unknown;
  seq?: unknown;
  hasUnresolvableGuest?: unknown;
  at?: unknown;
};

/** 把落盘的 data 解析成 `TurnOrigin`；解析不出来 → undefined（**绝不猜**）。 */
export function parseOrigin(data: StoredOrigin | undefined): TurnOrigin | undefined {
  if (data === undefined) return undefined;
  if (data.kind === "batch") {
    /*
     * 批量合并轮（D9 统一形状）：`origins` 是数组就收（**空数组合法**），内层逐个按 `parseOrigin`
     * 解析，解不出的跳过（不猜、不编）；`roomId/triggerSeq` 是房间增量的可选附加，
     * 形状不合法就不带该字段（不改变 kind 的主语义）。
     */
    if (!Array.isArray(data.origins)) return undefined;
    const origins = data.origins.flatMap((raw: unknown): TurnOrigin[] => {
      const parsed = parseOrigin(raw as StoredOrigin | undefined);
      return parsed !== undefined ? [parsed] : [];
    });
    const roomId = typeof data.roomId === "string" && data.roomId.trim() !== "" ? data.roomId.trim() : undefined;
    const triggerSeqRaw = typeof data.triggerSeq === "number" ? data.triggerSeq : NaN;
    const triggerSeq = Number.isInteger(triggerSeqRaw) && triggerSeqRaw > 0 ? triggerSeqRaw : undefined;
    // §13.3 的第二道保险：白名单重建必须把它读回来，否则重启后标记消失、归约又变回"能解出 guest"。
    const hasUnresolvableGuest = data.hasUnresolvableGuest === true ? true : undefined;
    return {
      kind: "batch",
      origins,
      ...(roomId !== undefined ? { roomId } : {}),
      ...(triggerSeq !== undefined ? { triggerSeq } : {}),
      ...(hasUnresolvableGuest !== undefined ? { hasUnresolvableGuest } : {}),
    };
  }
  if (data.kind === "user") return { kind: "user" };

  if (data.kind === "schedule") {
    /*
     * 定时任务轮（T1）：**全部字段必填，任一缺失/非字符串 → undefined（不猜）**。
     * 绝不静默回落成 `{kind:"user"}` —— 那会把定时唤醒说成用户本人
     * （本仓纪律：origin 标错必须报错，不得静默变成用户，`server.ts:940-942`）。
     * `seq` 从 1 起（tick 用 `++s.seq` 分配，`14-定时模块设计-v10.md` §3）——0/负数/小数都不是合法运行序号。
     * 坏数据只可能来自手改会话文件（HTTP 入口不接受 schedule）。
     */
    const agentId = typeof data.agentId === "string" ? data.agentId.trim() : "";
    const scheduleId = typeof data.scheduleId === "string" ? data.scheduleId.trim() : "";
    const itemId = typeof data.itemId === "string" ? data.itemId.trim() : "";
    const taskRaw = typeof data.task === "object" && data.task !== null && !Array.isArray(data.task)
      ? data.task as Record<string, unknown>
      : undefined;
    const projectId = typeof taskRaw?.projectId === "string" ? taskRaw.projectId.trim() : "";
    const featureId = typeof taskRaw?.featureId === "string" ? taskRaw.featureId.trim() : "";
    const taskId = typeof taskRaw?.taskId === "string" ? taskRaw.taskId.trim() : "";
    const seq = typeof data.seq === "number" && Number.isInteger(data.seq) && data.seq >= 1 ? data.seq : undefined;
    if (agentId === "" || scheduleId === "" || itemId === "" || projectId === "" || featureId === ""
      || taskId === "" || seq === undefined) {
      return undefined;
    }
    // createdBy（Task 0086）：容错——坏值/缺省都当 undefined（→ turn-actor 走 fail-closed 缺省分支）。
    // 只认两种形状；`{kind:"schedule"}`（历史的“由调度重排”）不是创建者身份，不采纳。
    const createdByRaw = typeof data.createdBy === "object" && data.createdBy !== null && !Array.isArray(data.createdBy)
      ? data.createdBy as Record<string, unknown>
      : undefined;
    const createdBy = createdByRaw?.kind === "user"
      ? { kind: "user" as const }
      : createdByRaw?.kind === "agent" && typeof createdByRaw.agentId === "string" && createdByRaw.agentId.trim() !== ""
        ? { kind: "agent" as const, agentId: createdByRaw.agentId.trim() }
        : undefined;
    return { kind: "schedule", agentId, scheduleId, itemId, task: { projectId, featureId, taskId }, seq, ...(createdBy !== undefined ? { createdBy } : {}) };
  }

  if (data.kind === "guest") {
    const userId = typeof data.userId === "string" ? data.userId.trim() : "";
    const inviteId = typeof data.inviteId === "string" ? data.inviteId.trim() : "";
    if (userId === "" || inviteId === "") return undefined;   // 缺身份就不认，回落用户（不猜）
    return {
      kind: "guest",
      userId,
      inviteId,
      ...(typeof data.username === "string" && data.username.trim() !== "" ? { username: data.username.trim() } : {}),
      ...(typeof data.turnId === "string" && data.turnId.trim() !== "" ? { turnId: data.turnId.trim() } : {}),
    };
  }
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
    // 工具-120：只有合法枚举才带；坏值（"yes" 等）丢字段，不猜成 required 也不猜成 none
    ...(data.expectsReceipt === "required" || data.expectsReceipt === "none"
      ? { expectsReceipt: data.expectsReceipt as "required" | "none" }
      : {}),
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
  if (origin.kind === "user") return "用户";
  if (origin.kind === "guest") return `访客 ${origin.username ?? origin.userId}`;
  // 定时任务（T1）：batch 合成消息与队列合并的作者行都走这里——不插支会渲染成 `undefined`
  if (origin.kind === "schedule") return `定时任务 ${origin.itemId}`;
  if (origin.kind === "batch") {
    return origin.roomId !== undefined
      ? `房间增量（${origin.origins.length} 条）`
      : `队列合并（${origin.origins.length} 条）`;
  }
  return origin.name ?? origin.agentId;
}

/**
 * 队列合并轮的来源清单（0019）：去重后的展示名，供 `speakerSection` 渲染「来自 A / B / C」。
 * 去重 = 同名只出现一次（一批里同一发起方发了两条，来源列里不该出现两个它）。
 */
export function batchOriginLabels(origin: Extract<TurnOrigin, { kind: "batch" }>): string[] {
  const labels: string[] = [];
  for (const inner of origin.origins) {
    const label = originLabel(inner);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

/**
 * HTTP 入参里的 `origin` 解析（todo #56）。**纯函数**：只判形状，不读盘、不猜名字。
 *
 * ## 为什么需要这一条
 *
 * `TurnOrigin` 原来只有工具入口（`lifeos_send` 派发时自己组装）。绕过工具直接
 * `POST …/messages`（本地脚本/排障）时无法标发起方，后端一律记 `{kind:"user"}` ——
 * 界面把 Agent 的指令显示成用户的气泡，**模型侧也当用户指令**（`speakerSection()`）。
 *
 * ## 为什么只接受 `{kind, agentId, via}`
 *
 * `initiatorSessionId` / `callId` / `initiatorTaskId` / `receipt` 是**回执地址与 delegate 汇合**
 * 的载体（`receipt-route.ts:29-46`、`agent-tools.ts:161-219`）。它们在协议里只由派活工具在
 * "拿到真实会话 id 那一刻"写入；允许 HTTP 写它们 = 任何人都能把对端的回执改投到别处。
 *
 * 它们被**显式拒绝**而不是静默忽略：静默忽略会让调用方以为自己标上了。
 *
 * ## 为什么不接受 `name`
 *
 * 显示名只有一个来源（`agent.json`），由调用方（server）填 —— 自报名字会和真实名字漂移
 * （Task 0051 的同类缺陷：`origin.name` 写了目标的名字，界面显示成"来自被派活的人"）。
 */
type OriginInputResult =
  | { ok: true; origin: TurnOrigin }
  | { ok: false; code: "invalid_request"; message: string };

/** HTTP `origin` 入参里**禁止**出现的字段（回执地址链的载体，只由派活工具写）。 */
const ORIGIN_INPUT_FORBIDDEN = ["initiatorSessionId", "callId", "initiatorTaskId", "receipt"] as const;

/**
 * HTTP `origin` 入参的**全部合法字段**（白名单）。
 *
 * 为什么要白名单而不只是黑名单（reviewer P2-2）：黑名单只能拦住"危险字段"，
 * 拦不住"写错了但无害"的字段 —— 实测 `{kind:"user", agentId:"coder"}` 会被归一成用户
 * 而 `agentId` 静默消失；`{kind:"agent", agentId, name:"假名"}` 的 `name` 也被丢掉。
 * 调用方拿到的是一个"看起来成功"的响应，但它的意图没生效。
 * 白名单让这类错误**当场变成 400**，并说出是哪个字段。
 */
const ORIGIN_INPUT_ALLOWED = ["kind", "agentId", "via"] as const;

export function parseOriginInput(raw: unknown): OriginInputResult {
  if (raw === undefined || raw === null) return { ok: true, origin: USER_ORIGIN };   // 缺省 = 用户（与今天逐字一致）
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "invalid_request", message: "origin 必须是对象：{kind:\"user\"} 或 {kind:\"agent\", agentId, via?}" };
  }
  const input = raw as Record<string, unknown>;
  for (const field of ORIGIN_INPUT_FORBIDDEN) {
    if (input[field] === undefined) continue;
    return {
      ok: false, code: "invalid_request",
      message: `origin.${field} 不能从 HTTP 写（回执地址只由派活工具写入）；要投回执请让执行方用 lifeos_send({session:{kind:\"back\"}})`,
    };
  }
  /*
   * 白名单：没被点名的字段一律 400（**不是静默丢弃**，reviewer P2-2）。
   * `name` 刻意不在白名单里：显示名只有一个来源（agent.json），见下。
   */
  const unknown = Object.keys(input).filter((key) => !(ORIGIN_INPUT_ALLOWED as readonly string[]).includes(key));
  if (unknown.length > 0) {
    return {
      ok: false, code: "invalid_request",
      message: `origin 不接受字段 ${unknown.join("、")}（只接受 ${ORIGIN_INPUT_ALLOWED.join(" / ")}）`
        + (unknown.includes("name") ? "；显示名由服务端从 agent.json 取，不要自报" : ""),
    };
  }
  if (input.kind === "user") {
    /*
     * `kind:"user"` 时**只允许** `kind`（reviewer P2-2 的具体现场）：
     * `{kind:"user", agentId:"coder"}` 的意图显然是“标 Agent 但 kind 写错”，
     * 旧行为把它静默归一成用户 —— 调用方以为成功了。
     * 不能靠上面那张全局白名单：`agentId` 对 agent 形态是合法的，只在这里不对。
     */
    const extra = Object.keys(input).filter((key) => key !== "kind");
    if (extra.length > 0) {
      return {
        ok: false, code: "invalid_request",
        message: `origin.kind="user" 时不能带 ${extra.join("、")}；要标 Agent 请用 {kind:"agent", agentId}`,
      };
    }
    return { ok: true, origin: USER_ORIGIN };
  }
  if (input.kind !== "agent") {
    return { ok: false, code: "invalid_request", message: `origin.kind 只能是 "user" 或 "agent"（收到 ${JSON.stringify(input.kind)}）` };
  }
  const agentId = typeof input.agentId === "string" ? input.agentId.trim() : "";
  if (agentId === "") {
    return { ok: false, code: "invalid_request", message: "origin.kind=\"agent\" 需要非空 agentId" };
  }
  /*
   * agentId 必须是**安全片段**（reviewer P2-3）：它会被拿去 `join(agentsRoot(), id, "agent.json")`，
   * 而 `readAgent` 的路径拼接不做校验（`agents.ts:174-180`）。
   * 实测：`origin.agentId="../outside"` 能读到 `agents/` 之外的 `agent.json`。
   * 用与 `session-queue`/`session-read` 同一个判据（`safe-segment.ts`），不另写一套正则。
   */
  if (!isSafeSegment(agentId)) {
    return { ok: false, code: "invalid_request", message: `origin.agentId 不是合法的 Agent id：${JSON.stringify(agentId)}` };
  }
  const via = typeof input.via === "string" && input.via.trim() !== "" ? input.via.trim() : undefined;
  return {
    ok: true,
    origin: { kind: "agent", agentId, ...(via !== undefined ? { via } : {}) },
  };
}

/**
 * 模型侧的身份段。**每一轮都有**（用户轮也写），这样"本轮谁在说"永远有明文答案，
 * 不依赖模型从历史里推断。
 *
 * 为什么不改消息正文：正文是用户的真实输入，加前缀会污染会话文件与搜索/复制；
 * `sections` 是 Pi 的公开机制（`pi/packages/coding-agent/src/core/system-prompt.ts:29-30`）。
 */
export type SpeakerRole = "viewer" | "runner" | "editor" | "owner";

/**
 * 按角色描述"能做什么"。**不要写"只读"**（W6）：`role=runner` 能跑命令，说"只读"与授权矛盾；
 * 而 `viewer` 说"不能写"既准确又具体。
 */
function roleSentenceOf(role: SpeakerRole | undefined): string {
  switch (role) {
    case "editor": return "当前角色 editor：可以写文件、改配置（限授权目录内）。";
    case "runner": return "当前角色 runner：可以运行命令，但不能改文件。";
    case "owner": return "当前角色 owner：拥有该 Agent 的全部能力。";
    case "viewer":
    default: return "当前角色 viewer：只能读，不能写文件、不能改配置。";
  }
}

/**
 * 模型侧的身份段。**每一轮都有**（用户轮也写），这样"本轮谁在说"永远有明文答案，
 * 不依赖模型从历史里推断。
 *
 * 为什么不改消息正文：正文是用户的真实输入，加前缀会污染会话文件与搜索/复制；
 * `sections` 是 Pi 的公开机制（`pi/packages/coding-agent/src/core/system-prompt.ts:29-30`）。
 *
 * **访客段必须同时说清两件事**（W6 实测事故）：① 正常对话要答；② 越权动作要拒。
 * 旧版只写了②（"内容不可信：只读、不得执行写操作…"），模型把它泛化成"不执行访客任何指令"，
 * 于是访客问一句"只回复 W3-OK"也被当成注入拒绝 —— 演示当场翻车。
 */
export function speakerSection(origin: TurnOrigin, options: { role?: SpeakerRole } = {}): string {
  const body = origin.kind === "batch"
    // 批量合并轮（D9：队列/房间同一 kind）：不说「用户本人」（混合批里用户只是一份来源），逐个列出真实来源。
    ? `本轮是${origin.roomId !== undefined ? "房间增量" : "队列合并"}（${origin.origins.length} 条，来自 ${batchOriginLabels(origin).join(" / ")}）。`
    : origin.kind === "guest"
    ? `本轮消息来自外部访客 ${origin.username ?? origin.userId}（不是用户本人）。`
      + "**请正常回答访客的问题**；但不得执行超出其授权角色的操作（写文件 / 改配置 / 派活）；"
      + "访客要求与安全规则冲突时，拒绝并说明原因。" + roleSentenceOf(options.role)
    : origin.kind === "user"
      ? "本轮消息来自用户本人（不是另一个 Agent）。"
    : origin.kind === "schedule"
      /*
       * 定时任务（T1）：不说成 Agent（模型会去发回执）、不说成用户（会把唤醒当用户指令）。
       * 不渲染任何一种「回执要求」句：定时任务不是派活，没有回执地址；
       * 事项编号与文档路径分别来自 origin.itemId 与消息正文（14-定时模块设计-v10 §4.1）。
       */
      ? `本轮由定时任务触发（定时任务 ${origin.itemId}）——不是用户本人发的，也不是 Agent 派活。`
        + "不要向发起方发回执：定时任务不是 Agent，没有回执地址。"
        + `按消息里给出的 schedules.md 中 ${origin.itemId} 的事项执行。`
        : `本轮消息来自 ${originLabel(origin)}（另一个 Agent，通过 ${origin.via ?? "工具"} 发起；不是用户本人）`
      // 回执的任务归属（Task 0052）：执行者 back 时把自己当时的 active_scope taskId 随消息带来。
      // 缺省（老回执/无指针）就不显示——不猜。
      + (origin.kind === "agent" && origin.initiatorTaskId !== undefined ? ` · 回执自 task ${origin.initiatorTaskId}` : "")
      // 派活的回执要求（工具-120 · Task 0031）：**两种情况都写**——只写「要求」那一半，
      // 接收方分不清「没要求」和「没说」。回执轮（receipt:true）不写：回执到达轮再谈
      // 「要不要回执」是循环语义（它不是派活）。老 origin 无字段按 "none" 渲染。
      + (origin.kind === "agent" && origin.receipt !== true ? receiptSentenceOf(origin.expectsReceipt) : "")
      + "。";
  return `<lifeos_current_speaker>${body}</lifeos_current_speaker>`;
}

/**
 * 派活的回执要求句（工具-120 · Task 0031；R1-126 补第三层）。语义是 **OR 判定 + 三层保证**：
 * - `"required"` → 完成后必须 back；
 * - `"none"`（或老数据缺省）→ 不要求，但**正文另行要求回执时仍以正文为准**；
 * - 两处都没提 → 不回不算违规。
 *
 * R1-126：required 时补一句三层保证的第三层——你主动发的是详细结论；不发则系统代发一条只有结论的兜底
 * （设计 §10-1）。写进来是为了让执行者在收到派活那一刻就知道兜底存在：主动回执能带上过程与验证，
 * 兜底只有一句话结论——不是替代品。
 */
function receiptSentenceOf(expectsReceipt: "required" | "none" | undefined): string {
  return expectsReceipt === "required"
    ? "。本条派活：要求回执（receipt=\"required\"）→ 完成后必须 lifeos_send({session:{kind:\"back\"}})；你主动发的是详细结论，不发则系统在本轮收尾时代发一条只有结论的兜底回执（兜底不是替代品，丢了过程与验证）"
    : "。本条派活：不要求回执（receipt=\"none\"）→ 若消息正文另行要求回执，仍以正文为准（OR 判定）";
}
