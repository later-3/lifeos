/**
 * 房间视图的纯函数（R1 · F2）：合并 / mention 芯片 / 状态转移 / 发送失败文案。
 *
 * 为什么单独一个文件：这些规则由"两种到达路径"共同驱动（POST 回包 + 事件），
 * 界面上偶发重复一条、排队位次不消失都很难复现。放成无 IO 的纯函数才能穷举测试。
 * **本文件不许有运行时 import**（只有 `import type`）：Node 的 strip-types 测试直接加载它，
 * 前端源码的 extensionless import 在这里解析不了（`room-view.ts` 持有 IO，由 Vite 打包）。
 */
import type { RoomMember, RoomMessage, RoomState } from "./rooms";

/** B1 `mention_json` 的形状（`src/rooms/mentions.ts`）。 */
export type MentionSummary = {
  agents: string[];
  users: string[];
  all: boolean;
  unknown: string[];
};

/**
 * 合并消息（历史 + POST 回包 + `room_message` 事件都走这一条）：
 * **按 id 去重**（事件与回包常常同时到达），**按 seq 升序**（服务端单调，不用时间戳排）。
 * 同一 seq 不同 id 视为两条（不该发生；保留事实，不猜哪条对）。
 */
export function mergeRoomMessages(existing: readonly RoomMessage[], incoming: readonly RoomMessage[]): RoomMessage[] {
  const byId = new Map<string, RoomMessage>();
  for (const message of [...existing, ...incoming]) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

export type MentionChip = { kind: "agent" | "user" | "all" | "unknown"; id?: string; name: string };

/**
 * 成员显示名（R1·B5）：**只认后端下发的 `displayName`** —— 它与 `parseMentions` 是同一个函数
 * （owner = profile 名、Agent = agent.json name、外部用户 = username），所以补全显示的名字
 * 就是正文里要插入、后端能解析的名字。没有 `displayName`（旧后端/列表响应）才用宿主回落。
 */
export function memberDisplayNameOf(member: { displayName?: string | undefined }, fallback: string): string {
  return member.displayName !== undefined && member.displayName !== "" ? member.displayName : fallback;
}

/**
 * mention → 芯片（**以后端解析结果为准**，前端不重新扫正文）：
 * 芯片按 agents → users → all → unknown 排列，同一类内按后端给的顺序（= 正文出现顺序）。
 * `nameOf` 由宿主提供（agent 名来自 agents 清单，用户来自 profile），解析层不碰显示名。
 */
export function mentionChipsOf(
  mentions: MentionSummary | undefined,
  nameOf: (kind: "agent" | "user", id: string) => string,
): MentionChip[] {
  if (mentions === undefined) return [];
  const chips: MentionChip[] = [];
  for (const id of mentions.agents) chips.push({ kind: "agent", id, name: nameOf("agent", id) });
  for (const id of mentions.users) chips.push({ kind: "user", id, name: nameOf("user", id) });
  if (mentions.all) chips.push({ kind: "all", name: "全体成员" });
  for (const word of mentions.unknown) chips.push({ kind: "unknown", name: word });
  return chips;
}

/**
 * 展示层面：只有用户消息的 @ 才需要「未知成员」提示（R2.1-132），
 * 且只提示「像打错」的词（0027 收窄）。
 *
 * 判据一：`authorType === "user"` 这个结构化字段，不是文本启发式：后端只对用户消息派活
 * （`src/rooms/scheduler.ts` 只认 `authorType === "user"`），Agent 正文里的 @ 无论怎么写
 * （引用别人原话、括号、直引）都不会产生「找这个人」的副作用，对它报「没有叫 … 的成员」
 * 从一开始就无的放矢。已解析的真实成员芯片（agent/user/all）两种消息都保留——那是信息量。
 *
 * 判据二（0027）：用户消息的 unknown 词只有**是某个成员名的前缀**时才提示——
 * 后端 parseMentions 只对「全名 + 词边界」命中，打到一半就发送的词（`@cod`、`@小`）
 * 恰好落 unknown；而「@了你」「@全体」不是任何成员名的前缀，静默，消息照发。
 * `memberNames` 传渲染点的成员显示名集合（displayName 优先，与 parseMentions 同源）；
 * **空集合 = 全静默**（访客详情降级态：没有数据就无法断定「像打错」，宁可不提示）。
 *
 * 后端 `parseMentions` 大小写**敏感**（`@COD` 不命中 coder）；这里**故意不敏感**——
 * 我们是「你可能打错了」的提示，不是匹配。**两者不同源是有意的**，不要对齐。
 *
 * 两个渲染点（主人 `room-view.tsx` / 成员 `guest-room.tsx`）都调这一个函数——
 * 过滤逻辑只许有一处实现，改判据不会只改半边。
 */
const isPrefixOfMember = (word: string, names: readonly string[]): boolean =>
  names.some((name) => name !== "" && name.toLowerCase().startsWith(word.toLowerCase()));

export function mentionDisplayOf<T extends { kind: string; name: string }>(
  message: { authorType: "user" | "agent" },
  chips: T[],
  unknown: readonly string[],
  memberNames: readonly string[],
): { chips: T[]; unknown: string[] } {
  if (message.authorType !== "user") {
    return { chips: chips.filter((chip) => chip.kind !== "unknown"), unknown: [] };
  }
  const kept = unknown.filter((word) => isPrefixOfMember(word, memberNames));
  const keptSet = new Set(kept);
  return {
    chips: chips.filter((chip) => chip.kind !== "unknown" || keptSet.has(chip.name)),
    unknown: kept,
  };
}

/** 房间的即时状态：谁在跑、谁在排队（位置按 trigger_seq）、谁上一轮失败了。 */
export type RoomPresence = {
  running?: { agentId: string; triggerSeq: number };
  pending: Array<{ agentId: string; triggerSeq: number }>;
  /** agentId → 失败的 triggerSeq（新一轮开始 running 或该轮到达终态 done/skipped 时清掉）。 */
  errors: Record<string, number>;
};

export function presenceOf(state: RoomState): RoomPresence {
  const running = state.running?.[0];
  return {
    ...(running !== undefined ? { running: { agentId: running.agentId, triggerSeq: running.triggerSeq } } : {}),
    pending: (state.pending ?? []).map((turn) => ({ agentId: turn.agentId, triggerSeq: turn.triggerSeq })),
    errors: {},
  };
}

/**
 * `room_turn` 事件 → 新状态。事件状态：`queued | running | done | error | skipped`（B2 四种；
 * 0034 增 skipped = 成员被移出时 removeMember 结算）：
 * - running：该 Agent 从排队里拿走，进 running；清掉它上一轮的错误；
 * - done/error/skipped：running 结束；error 记一条行内错误（事件里**没有**原因文本，UI 只说"失败了"）；
 *   done/skipped 同样清掉该 Agent 的错误（R2.1-132：终态到达 = 之前的失败不再是当前状态，
 *   否则事件丢失/重连后横幅永久挂着——与 running 同一个 delete，不存在第二份清理实现）；
 * - queued：入队（B2 目前不发这个事件，保留分支：收到时不把正在跑的挤掉）；
 * - skipped：落到与 done/error 同一段（清 running/pending、不记错误）—— 移出成员后状态归零、不报错。
 */
export function applyRoomTurn(
  presence: RoomPresence,
  turn: { agentId: string; triggerSeq: number; state: string },
): RoomPresence {
  const withoutPending = presence.pending.filter((item) => item.agentId !== turn.agentId);
  if (turn.state === "queued") {
    const already = presence.pending.some((item) => item.agentId === turn.agentId);
    return { ...presence, pending: already ? withoutPending : [...withoutPending, { agentId: turn.agentId, triggerSeq: turn.triggerSeq }] };
  }
  if (turn.state === "running") {
    const errors = { ...presence.errors };
    delete errors[turn.agentId];
    return { running: { agentId: turn.agentId, triggerSeq: turn.triggerSeq }, pending: withoutPending, errors };
  }
  // done | error | skipped
  const errors = { ...presence.errors };
  if (turn.state === "error") errors[turn.agentId] = turn.triggerSeq;
  else delete errors[turn.agentId]; // done|skipped：终态到达，与 running 同一个 delete（R2.1-132）
  const running = presence.running !== undefined
    && presence.running.agentId === turn.agentId
    && presence.running.triggerSeq === turn.triggerSeq
    ? undefined
    : presence.running;
  return { ...(running !== undefined ? { running } : {}), pending: withoutPending, errors };
}

/** 发送失败的一句话（与读路径的 `failureTextOf` 分开：发送时用户已知自己在干什么，文案要说下一步）。 */
export function sendFailureTextOf(failure: { kind: "timeout" | "network" | "http"; status?: number; message?: string }): string {
  if (failure.kind === "timeout") return "发送超时：消息可能没发出去，重试一次";
  if (failure.kind === "network") return "发送失败：连不上后端（网络中断或服务未运行）";
  if (failure.status !== undefined && failure.status >= 500) return `发送失败：后端报错（HTTP ${failure.status}）`;
  const reason = failure.message === undefined || failure.message === "" ? "" : ` · ${failure.message}`;
  return `发送被拒绝（HTTP ${failure.status ?? "?"}${reason}）`;
}

/**
 * 成员管理操作（R2·W4 · 0019 添加/移出）的失败文案：写操作语境（同 sendFailureTextOf 的先例，
 * 与 failureTextOf 的"加载失败"分档）；problem 信封的服务端 message 原样带上（如「只有主人能管理成员」）。
 */
export function memberOpFailureTextOf(failure: { kind: "timeout" | "network" | "http"; status?: number; message?: string }): string {
  if (failure.kind === "timeout") return "操作超时：结果未确认，重试一次";
  if (failure.kind === "network") return "操作失败：连不上后端（网络中断或服务未运行）";
  const reason = failure.message === undefined || failure.message === "" ? "" : ` · ${failure.message}`;
  return `操作被拒绝（HTTP ${failure.status ?? "?"}${reason}）`;
}

// —— R2·0017 成员面板的纯逻辑（组件在 views/room-members-drawer.tsx，渲染不在这里）——

/** 面板顶部汇总：「N 位成员 · M 个 Agent」。 */
export function membersSummaryOf(members: readonly RoomMember[]): string {
  const agents = members.filter((member) => member.principalType === "agent").length;
  return `${members.length} 位成员 · ${agents} 个 Agent`;
}

/** 单人房（R2：只有房主自己）→ 空态「只有你」。0 或 1 个成员都算（防御空列表）。 */
export function isSoloRoomOf(members: readonly RoomMember[]): boolean {
  return members.length <= 1;
}
