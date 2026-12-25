// 人的会话：**只追加、不跑模型**（T2 · 0061；T3 · 0062 增加"AI → owner 人投递"的 lane）。
//
// 背景（统一身份模型 T1/T2）：`agents/{id}/agent.json` 的实体分 `ai` / `human`（`agentKindOf`）。
// AI 会话 = 一轮 `prompt` 跑模型；**人的会话 = 透传**——消息落盘、能读回，历史与行对象沿用现有
// session 结构（`agents/{humanId}/projects/{pid}/sessions/*.jsonl`），**不另造一套存储**。
//
// ## 两条写入路径，一个实现
//
// - 人自己发（T2）：`appendHumanMessage`（origin 缺省 `{kind:"user"}`）；
// - AI 送给人（T3）：`deliverToOwner` —— 找到「该 Agent ↔ owner」的 lane，用**同一个** `appendHumanMessage`
//   追加（origin = `{kind:"agent", …}`），再记未读（`recordDeliveryUnread`）。
//
// 两条都**不**经过 `dispatchToSession`：不 `reserveTurn`、不 `runTurn`、不 `session.prompt`
// —— 所以天然没有回合事件、没有 running、没有 assistant、没有未读以外的终态。
//
// ## 与 AI 会话共用的东西
//
// 1. **作者投影**：先落一条 `lifeos_turn_origin`，读侧 `speaker/author` 与 AI 会话同一套投影
//    （`message-author.ts`）。`turnId` 只是"消息 ↔ origin"的关联 id，**不是回合**。
// 2. **首条消息即命名**：`nameSessionFromFirstMessage()` 与 AI 路径同一实现——不命名的话草稿不进列表。
// 3. **未读**：复用 `session-views`（`recordDeliveryUnread` 包既有的 `recordCompletion` + 行补丁），
//    清除仍走既有的 `PUT /api/events/focus` → `markSessionViewed`。**不新增第二套未读存储/端点**。
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { appendTurnOrigin, createSession, cwdForSession, findSessionFile, getSession, nameSessionFromFirstMessage, newTurnId, recordDeliveryUnread } from "./agent-host.ts";
import { agentKindOf, ensureOwnerEntity, readAgent } from "./agents.ts";
import { resolveHome } from "./home.ts";
import { cwdOfProject } from "./projects.ts";
import type { TurnOrigin } from "./turn-origin.ts";

/** 已装载的会话状态（与路由 `getSession()` 的返回同型；避免各处各写一份别名）。 */
export type LoadedSession = NonNullable<Awaited<ReturnType<typeof getSession>>>;

export type HumanSendInput = {
  /** 会话属主（这里是人的实体 id）。 */
  agentId: string;
  sessionId: string;
  text: string;
  /** 路由刚装载好的会话（不重复装载）。 */
  session: LoadedSession;
  /**
   * 这一条是谁说的。缺省 = 本人（T2 的透传路径）；AI 送达（T3）传 `{kind:"agent", …}`。
   * 读侧的 speaker/author 投影两种都认（`message-author.ts`）。
   */
  origin?: TurnOrigin;
};

export type HumanSendResult = {
  /** 消息 id = 会话条目 id（读侧 `displayMessagesOf` 的 `id` 就是它）。 */
  messageId: string;
  /** 关联 id（写在 origin 上）；**不是回合**——本会话没有回合账本。 */
  turnId: string;
};

/**
 * 往人的会话追加一条消息。同步完成，返回时已落盘/已进内存会话。
 * 不抛：只有 SessionManager 自身的写失败会抛出（那是真的写不进去，调用方按 500 处理）。
 */
export function appendHumanMessage(input: HumanSendInput): HumanSendResult {
  const manager = input.session.session.sessionManager;
  const turnId = newTurnId();
  // ① 作者：与 AI 会话同一投影（origin 是 plain custom 条目，不产生消息）
  appendTurnOrigin(manager, input.origin ?? { kind: "user" }, turnId);
  // ② 消息本体：与 Pi `prompt()` 写入的形状一致（user + text），读侧不需要第二个投影
  const messageId = manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: input.text }],
    timestamp: Date.now(),
  });
  // ③ 首条消息即命名（已有名字的不覆盖）
  nameSessionFromFirstMessage(input.agentId, input.sessionId, input.text);
  return { messageId, turnId };
}

/* ───────────────── T3：AI → owner 的 lane（每个 Agent × 项目一条，Task 0008） ───────────────── */

/**
 * 「这个 Agent ↔ owner」的 lane 标记（T3 · 0062）。
 *
 * 与 `lifeos_peer` / `lifeos_room` 同一手法：**会话文件里的 custom entry 就是归属事实**，
 * 不引入第二份索引（删除会话即自然失效）。`by` = 发送方 Agent id。
 */
export const OWNER_LANE_ENTRY = "lifeos_owner_lane";

/**
 * lane 的项目维（Task 0008）：**存量 marker 没有 `projectId` → 视为 workspace**。
 * 这一句是"旧 lane 不被重建"的全部依据——不要在别处再判一次"有没有 projectId"。
 */
export const laneProjectOf = (marker: { projectId?: unknown }): string =>
  typeof marker.projectId === "string" && marker.projectId.trim() !== "" ? marker.projectId.trim() : "workspace";

/** 某会话文件里登记的 owner lane（by + 项目；坏行跳过）。 */
async function laneOwnerOf(file: string): Promise<{ by: string; projectId: string } | undefined> {
  let text: string;
  try { text = await readFile(file, "utf8"); } catch { return undefined; }
  for (const line of text.split("\n")) {
    if (line.trim() === "" || !line.includes(OWNER_LANE_ENTRY)) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; customType?: string; data?: { by?: unknown; projectId?: unknown } };
      if (entry.type !== "custom" || entry.customType !== OWNER_LANE_ENTRY) continue;
      const by = entry.data?.by;
      if (typeof by === "string" && by !== "") return { by, projectId: laneProjectOf(entry.data ?? {}) };
    } catch { /* 坏行跳过（append-only 有崩溃残行时） */ }
  }
  return undefined;
}

/**
 * 某会话的 owner lane 标记（T8′/T9 的判据入口）：带 `lifeos_owner_lane` → `{by, projectId}`；否则 undefined。
 * 文件不存在（Pi 延迟落盘 / 已删）→ undefined（＝“不是 lane”，按本人处理）。
 */
export async function laneMarkerOfSession(agentId: string, sessionId: string): Promise<{ by: string; projectId: string } | undefined> {
  const found = await findSessionFile(agentId, sessionId);
  if (found === undefined) return undefined;
  return laneOwnerOf(found.path);
}

/**
 * 找到（或创建）`senderAgentId → owner` 的常设 lane。
 *
 * 查找：扫 owner 实体 workspace 下的会话文件，**mtime 新→旧**，读到 `by === sender` 即停
 * （owner 的会话数量级是"个位数"，且命中通常在第一条；将来量大再引入索引，见 todo）。
 * 没有：`createSession(ownerId, cwd, "workspace")`（骨架由既有 ensure* 建，与 T2 同一路径）+ 写 lane 标记。
 */
async function ownerLaneOf(
  senderAgentId: string,
  projectId: string,
): Promise<{ ownerId: string; sessionId: string; created: boolean; projectId: string }> {
  const owner = await ensureOwnerEntity();
  /*
   * 搜索范围 = **目标项目目录**（Task 0008）。同一 Agent 在不同项目各有自己的一条 lane，
   * 因此不能跨项目找"最近那条"——那会把 A 项目写成 B 项目。
   */
  const dir = join(resolveHome(), "agents", owner.id, "projects", projectId, "sessions");
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.endsWith(".jsonl"));
  const files = await Promise.all(names.map(async (name) => {
    const path = join(dir, name);
    const mtime = await stat(path).then((info) => info.mtimeMs, () => 0);
    return { path, mtime };
  }));
  files.sort((a, b) => b.mtime - a.mtime);
  for (const file of files) {
    const marker = await laneOwnerOf(file.path);
    /*
     * 判据（docs/05 §7.3.3）：`by === sender` **且** 该项目与目标项目一致。
     * 即便已经按目录收窄了搜索范围，也**必须比较项目**——marker 是事实源，目录只是加速；
     * 两者不一致（手工搬过文件/旧数据）时以 marker 为准，宁可新建也不投错项目。
     */
    if (marker !== undefined && marker.by === senderAgentId && marker.projectId === projectId) {
      // 文件名形如 `<时间戳>_<sessionId>.jsonl`（Pi 的落盘命名）。
      const sessionId = file.path.slice(dir.length + 1).replace(/\.jsonl$/, "").split("_").at(-1);
      if (sessionId !== undefined && sessionId !== "") return { ownerId: owner.id, sessionId, created: false, projectId };
    }
  }
  const cwd = await cwdOfProject(owner.id, projectId);
  if (!cwd.ok) throw new Error(`project_not_found: 人的项目 ${projectId} 不可用（${cwd.message}）`);
  const sessionId = await createSession(owner.id, cwd.cwd, projectId);
  const state = await getSession(owner.id, sessionId);
  state?.session.sessionManager.appendCustomEntry(OWNER_LANE_ENTRY, { by: senderAgentId, projectId });
  return { ownerId: owner.id, sessionId, created: true, projectId };
}

export type OwnerDelivery = {
  ok: true;
  ownerId: string;
  sessionId: string;
  messageId: string;
  /** true = 本次新建了 lane（第一次给这个人发）。 */
  created: boolean;
  /** true = 主人此刻正停在该会话（已按既有规则标已读，不推假未读）。 */
  onSession: boolean;
  /** 实际落到的项目（Task 0008：回真实 projectId，不再写死 workspace）。 */
  projectId: string;
};
export type OwnerDeliveryError = { ok: false; code: "forbidden" | "invalid_request"; message: string };

/**
 * AI → owner 人实体的唯一投递实现（T3 · 0062）。
 *
 * - **发送者必须是同实例的 AI 实体**（`agentKindOf === "ai"`）：否则 forbidden（纵深防护——
 *   工具本身只挂在 Agent 工具集里，guest 轮被 tool-guard 挡；两层各自可测）；
 * - 落点：该 Agent ↔ owner 的 lane（每人一条常设会话；坐标固定 owner × workspace）；
 * - 写入：`appendHumanMessage`（**同一实现**，origin = `{kind:"agent"}`），**不跑模型**；
 * - 未读：`recordDeliveryUnread`（`session-views` + 终端行补丁）。
 */
export async function deliverToOwner(input: {
  fromAgentId: string;
  fromName: string;
  text: string;
  /** 目标项目（Task 0008）：lane 的第三维。工具侧传 `ctx.projectId`；必填，不给缺省。 */
  projectId: string;
}): Promise<OwnerDelivery | OwnerDeliveryError> {
  const text = input.text.trim();
  if (text === "") return { ok: false, code: "invalid_request", message: "text 不能为空" };
  const sender = await readAgent(input.fromAgentId).catch(() => undefined);
  if (sender === undefined || agentKindOf(sender) !== "ai") {
    return { ok: false, code: "forbidden", message: "只有同实例的 AI 实体能给主人投递消息" };
  }
  const projectId = input.projectId.trim() === "" ? "workspace" : input.projectId.trim();
  const lane = await ownerLaneOf(input.fromAgentId, projectId);
  // 刚建的会话已在内存（createSession 放进 stateOf）；已有 lane 要按会话自己的 cwd 装载。
  const state = lane.created
    ? await getSession(lane.ownerId, lane.sessionId)
    : await getSession(lane.ownerId, lane.sessionId, await cwdForSession(lane.ownerId, lane.sessionId));
  if (state === undefined) {
    // 文件在、但装载失败（损坏/并发删）：明确报错，不静默吞、不凭空再造一条 lane。
    throw new Error("session_unreadable: 主人的 lane 会话读不到（文件存在但装载失败）");
  }
  const appended = appendHumanMessage({
    agentId: lane.ownerId,
    sessionId: lane.sessionId,
    text,
    session: state,
    origin: { kind: "agent", agentId: input.fromAgentId, name: input.fromName, via: "lifeos_message_owner" },
  });
  const { onSession } = recordDeliveryUnread(lane.ownerId, lane.sessionId, lane.projectId);
  return { ok: true, ownerId: lane.ownerId, sessionId: lane.sessionId, messageId: appended.messageId, created: lane.created, onSession, projectId: lane.projectId };
}
