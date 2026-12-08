// 「这个会话下面挂了哪些子会话」——父会话里的一类 plain custom 条目（Task 0005 · 跨 Agent 子树）。
//
// ## 它解决什么
//
// 一个 Agent 派活给另一个 Agent，子会话建在**对方名下**（`agents/<B>/projects/<pid>/sessions/`）。
// A 的列表天然看不到它。而前端的会话树只认 `SessionRow.parentSessionId` ——
// 没有这条边，子树在 A 那边根本不存在。
//
// ## 为什么是"父会话登记"，不是"子会话声明父亲"
//
// 子会话的来历已经在它自己的文件里（第 1 轮 `lifeos_turn_origin`，见 `session-rows.ts` 的
// `parentSessionId` 解析）。但**"父是谁"回答不了"父想看哪些子"**：
//
// - 父要看的是**自己派出去的活**。这是一份**授权**：B 的会话被 A 看见，是因为 A 明确登记过它，
//   不是因为 B 的文件里恰好写着 A 的 id（那等于任何会话都能把自己挂到别人的树上）。
// - 用户"把之前创建的其他 session 显示在这里"（manual）也只能记在父这一侧。
//
// 所以边记在**父会话**里，读侧只跟着这些边走（architect 的四条护栏之一：边 = 授权）。
//
// ## 读侧必须两代都认
//
// 旧的 `lifeos_peer_call`（`src/peer-call.ts`）里已经含了「toolCallId → 对端 sessionId」，
// 那是 `lifeos_send` 从 2026-11 起就在写的事实。**只读新条目会让存量边静默消失**
// （architect 实测：26 条父边里 22 条父在别的 Agent 名下，全靠这些历史数据）。
// 所以 `childLinksOf()` 两种都收，新条目优先（它多带 projectId 与 origin）。
//
// ## 不写垃圾
//
// 与 `appendPeerCall` 同一条纪律：空 id、不存在的会话不落盘（配不上的条目没有意义）；
// 写失败只 warn，不打断派活（元数据失败 ≠ 主操作失败，api 2.3）。
//
// ## 回执不是子边（Task 0007，2026-12-08）
//
// 同一个 `lifeos_peer_call` 形状被两个方向的调用共用：
//
// | 写入口 | 目标 | 方向 |
// |---|---|---|
// | `lifeos_send` 派活（`agent-tools.ts`） | 子会话 | 向下 ✓ |
// | `deliverBackReceipt` 回执（`agent-tools.ts`） | **派活方**（父） | 向上 ✗ |
//
// 所以读侧有两条判据，互为兜底：
// 1. **结构**：`childLinksOf(entries, { ownParentSessionId })` —— 目标是自己的父的边一律丢（能医存量）；
// 2. **方向**：`childLinkFromEntry` 见到 `direction:"back"` 直接不成边（新数据显式，不靠父反推）。
//
// 反例（用户报的）：architect 的 `01a252b8`（被 coder 派活开出来）back 了 3 次 → 3 条边指向 coder 的
// 主会话 `01a21597` → 它被拉进 architect 的列表，又因环保护（父的父是我）没被挂父，变成顶层行。
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { log } from "./logging.ts";
import { PEER_CALL_ENTRY, peerCallOf } from "./peer-call.ts";

/** 父会话里登记子会话的条目类型。 */
export const CHILD_LINK_ENTRY = "lifeos_child_link";

/** 这条边是怎么登记的。 */
export type ChildOrigin = "tool" | "manual" | "backfill";

export type ChildLink = {
  /** 子会话 id。 */
  sessionId: string;
  /** 子会话所属 Agent（会话文件在谁名下）。 */
  agentId: string;
  /** 子会话所在 project（组装行时省一次反查；旧条目没有）。 */
  projectId?: string;
  origin: ChildOrigin;
  /** `origin: "tool"` 时有：发起那次工具调用的 id。 */
  toolCallId?: string;
  at?: string;
};

/** 落盘形状（读侧全部可选，容忍老数据与坏行）。 */
export type StoredChildLink = {
  sessionId?: unknown;
  agentId?: unknown;
  projectId?: unknown;
  origin?: unknown;
  toolCallId?: unknown;
  at?: unknown;
};

const ORIGINS: readonly ChildOrigin[] = ["tool", "manual", "backfill"];

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/** 把落盘的 data 解析成 `ChildLink`；拿不出必要字段 → undefined（**绝不猜**）。 */
export function childLinkOf(data: unknown): ChildLink | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const stored = data as StoredChildLink;
  const sessionId = nonEmpty(stored.sessionId);
  const agentId = nonEmpty(stored.agentId);
  if (sessionId === undefined || agentId === undefined) return undefined;
  const projectId = nonEmpty(stored.projectId);
  const origin = ORIGINS.find((candidate) => candidate === stored.origin) ?? "manual";
  const toolCallId = nonEmpty(stored.toolCallId);
  const at = nonEmpty(stored.at);
  return {
    sessionId,
    agentId,
    origin,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(at !== undefined ? { at } : {}),
  };
}

/** 一个条目（`{type, customType, data}`）→ 边；不是这两种条目 → undefined。 */
export function childLinkFromEntry(entry: { type?: unknown; customType?: unknown; data?: unknown }): ChildLink | undefined {
  if (entry.type !== "custom") return undefined;
  if (entry.customType === CHILD_LINK_ENTRY) return childLinkOf(entry.data);
  /*
   * 旧代：`lifeos_peer_call` 的 `{toolCallId, sessionId, peerAgentId}`。
   * 它没有 projectId / origin —— 那两处由组装方补（projectId 从会话文件所在目录反推，
   * origin 恒 `tool`：这一代只可能是工具派活写下的）。
   */
  if (entry.customType === PEER_CALL_ENTRY) {
    const call = peerCallOf(entry.data);
    if (call === undefined) return undefined;
    /*
     * 方向（Task 0007）：`direction:"back"` 是**回执**——执行者发给派活方，是一条**向上**的边。
     * 把它当子边会让派活方出现在执行者的列表里（真实数据：coder 的主会话 `01a21597`
     * 出现在 architect 的列表且为顶层行，因为它反向指向的父正是那条 architect 会话）。
     *
     * 存量条目没有这个字段 → 靠 `childLinksOf` 的结构约束（父不可能是子）医。
     */
    if (call.direction === "back") return undefined;
    // 没有 peerAgentId 的老条目：不知道子会话在谁名下 → 不猜（这条边跳过，不是编一个 agentId）。
    if (call.peerAgentId === undefined) return undefined;
    return {
      sessionId: call.sessionId,
      agentId: call.peerAgentId,
      origin: "tool",
      toolCallId: call.toolCallId,
    };
  }
  return undefined;
}

/** 收边时的上下文（自己不知道这些时就不传——宁可不过滤，也不凭空造一条“父”）。 */
export type ChildLinksOptions = {
  /**
   * 本会话自己的父（第 1 轮 `lifeos_turn_origin.initiatorSessionId`）。
   *
   * 结构不变式：**一个会话的父，不可能是它的子**。目标是自己的父的边，方向反了
   * （回执就是这种）→ 一律丢弃。这条能消掉**存量**回执边（`append-only` 改不掉历史条目）。
   */
  ownParentSessionId?: string;
};

/**
 * 从条目列表里收边，**按 (agentId, sessionId) 去重、新条目优先**。
 *
 * 为什么要去重：同一个子会话可能既有一条 `lifeos_peer_call`（工具调用补位）
 * 又有一条 `lifeos_child_link`（本次新增）—— 那是一次派活写下的两份**同一个事实**。
 * 两条都留下会让前端把同一行挂两次。
 */
export function childLinksOf(
  entries: ReadonlyArray<{ type?: unknown; customType?: unknown; data?: unknown }>,
  options: ChildLinksOptions = {},
): ChildLink[] {
  const ownParent = nonEmpty(options.ownParentSessionId);
  const out = new Map<string, ChildLink>();
  for (const entry of entries) {
    const link = childLinkFromEntry(entry);
    if (link === undefined) continue;
    /*
     * 结构不变式（Task 0007）：一个会话的父，不可能是它的子。
     * 只看**直接父**：回执只会投向直接派活方（`receiptRouteOf` 取最近一次非回执 origin
     * 的 `initiatorSessionId`），所以直接父就是全部拿得到的事实；更深的祖先交给组装层的环保护（兜底）。
     *
     * 两代条目一视同仁：`lifeos_child_link` 指向自己的父同样方向反了（manual 挂载也挡）。
     */
    if (ownParent !== undefined && link.sessionId === ownParent) continue;
    const key = `${link.agentId}\u0000${link.sessionId}`;
    const existing = out.get(key);
    // 新条目（有 origin 的那一代）覆盖旧的；同代后写的覆盖先写的（后者是更新的事实）
    if (existing === undefined || link.projectId !== undefined || existing.projectId === undefined) out.set(key, link);
  }
  return [...out.values()];
}

/**
 * 从 `SessionManager` 的分支里收边（生产读路径）。
 *
 * 为什么用 `getBranch()` 而不是读文件：活会话在内存里可能比磁盘新（刚写的边还没落盘时
 * 也不能漏）—— 与 `originsOf()` 同一手法。
 */
export function childLinksFromBranch(
  branch: ReadonlyArray<{ type?: unknown; customType?: unknown; data?: unknown }>,
  options: ChildLinksOptions = {},
): ChildLink[] {
  return childLinksOf(branch, options);
}

/**
 * 「这条边是不是那次工具调用写的」——**唯一纯函数**（api 2.7）。
 *
 * 为什么要它：回执/去重/排查三处都要回答这个问题，各自写一遍就会漂
 * （`toolCallId` 在旧条目里可能是空串、在新条目里可能缺席，两处的"空"语义必须一致）。
 */
export function childLinkMatchesToolCall(link: ChildLink, toolCallId: string | undefined): boolean {
  const wanted = toolCallId?.trim() ?? "";
  if (wanted === "") return false;          // 没给调用 id 时不匹配任何边（不猜"唯一的那个"）
  return link.toolCallId === wanted;
}

/** 写一条边所需的 writer（与 `appendPeerCall` 同一结构类型，测试可直接传假 writer）。 */
export type ChildLinkWriter = Pick<SessionManager, "appendCustomEntry">;

/**
 * 往**父会话**里写一条边。**永不抛**（写失败只 warn）。
 *
 * @param writer  父会话的条目写入器（`ctx.sessionEntries`）
 * @param link    边；`sessionId` / `agentId` 为空时不写（配不上的条目没有意义）
 */
export function appendChildLink(writer: ChildLinkWriter | undefined, link: ChildLink): void {
  if (writer === undefined) return;
  const parsed = childLinkOf({ ...link, at: link.at ?? new Date().toISOString() });
  if (parsed === undefined) return;
  try {
    writer.appendCustomEntry(CHILD_LINK_ENTRY, parsed);
  } catch (error) {
    void log.warn("child-link", "appendChildLink", "写 lifeos_child_link 失败（不影响本次派活）", {
      details: { sessionId: parsed.sessionId, agentId: parsed.agentId, message: error instanceof Error ? error.message : String(error) },
    });
  }
}
