// 人的会话：**只追加、不跑模型**（T2 · 0061）。
//
// 背景（统一身份模型 T1/T2）：`agents/{id}/agent.json` 的实体分 `ai` / `human`（`agentKindOf`）。
// AI 会话 = 一轮 `prompt` 跑模型；**人的会话 = 透传**——消息落盘、能读回，历史与行对象沿用现有
// session 结构（`agents/{humanId}/projects/{pid}/sessions/*.jsonl`），**不另造一套存储**。
//
// ## 唯一实现（backend 2.6）
//
// `appendHumanMessage()` 是"人发一条消息"的全部业务动作；HTTP 路由只做外壳（判 kind、拒非法参数、
// 错误码转译）。它**不**经过 `dispatchToSession`：不 `reserveTurn`、不 `runTurn`、不 `session.prompt`
// —— 所以天然没有回合事件、没有 running、没有 assistant、没有未读（A2 的判据）。
//
// ## 与 AI 会话共用的两样东西
//
// 1. **作者投影**：先落一条 `lifeos_turn_origin {kind:"user"}`，读侧 `speaker/author` 与 AI 会话
//    同一套投影（`message-author.ts`）。`turnId` 只是"消息 ↔ origin"的关联 id，**不是回合**
//    （本会话的回合账本始终为空）。
// 2. **首条消息即命名**：`nameSessionFromFirstMessage()` 与 AI 路径同一实现——不命名的话草稿不进列表
//    （既有规则 `session-rows.ts` 的 pending 判定）。
import { appendTurnOrigin, getSession, nameSessionFromFirstMessage, newTurnId } from "./agent-host.ts";

/** 已装载的会话状态（与路由 `getSession()` 的返回同型；避免各处各写一份别名）。 */
export type LoadedSession = NonNullable<Awaited<ReturnType<typeof getSession>>>;

export type HumanSendInput = {
  /** 会话属主（这里是人的实体 id）。 */
  agentId: string;
  sessionId: string;
  text: string;
  /** 路由刚装载好的会话（不重复装载）。 */
  session: LoadedSession;
};

export type HumanSendResult = {
  /** 消息 id = 会话条目 id（读侧 `displayMessagesOf` 的 `id` 就是它）。 */
  messageId: string;
  /** 关联 id（写在 origin 上）；**不是回合**——本会话没有回合账本。 */
  turnId: string;
};

/**
 * 往人的会话追加一条消息（作者 = 本人）。同步完成，返回时已落盘/已进内存会话。
 * 不抛：只有 SessionManager 自身的写失败会抛出（那是真的写不进去，调用方按 500 处理）。
 */
export function appendHumanMessage(input: HumanSendInput): HumanSendResult {
  const manager = input.session.session.sessionManager;
  const turnId = newTurnId();
  // ① 作者：与 AI 会话同一投影（origin 是 plain custom 条目，不产生消息）
  appendTurnOrigin(manager, { kind: "user" }, turnId);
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
