/**
 * 访客的实时帧（B1 追加）：**同一个 `/api/events`**，只留"属于自己会话"的帧。
 *
 * ## 为什么不是轮询
 *
 * 主人界面靠事件通道（WebSocket，`?transport=sse` 回退）拿到流式输出、工具过程与状态点；
 * 旧访客页用 3 秒轮询 `GET .../messages`，于是"发完要等刷新才看到回复"。
 * 用户拍板：访客的输入框/消息/工具过程/流式/状态点必须与主人一模一样——那就必须走同一条通道。
 *
 * ## 过滤（安全收口前唯一的一道闸）
 *
 * 后端事件通道目前**无鉴权**（todo #89/#92），访客会收到所有会话的帧。
 * 这里按"自己会话 id 集合"白名单过滤：不属于自己的帧**直接丢弃**，不渲染、不报错。
 *
 * ## 现在的状态（B1）
 *
 * 只做：连通道 + 过滤 + 收进 store。**对话区渲染是 B3**（用主人的 `MessageView` + 同一套流式状态机）。
 * store 的接口就是 B3 要消费的形状：`apply(event, own)` 返回是否收下，`textOf(sessionId)` 给最新正文。
 */

export type GuestFrame = {
  sessionId?: unknown;
  type?: unknown;
  segment?: unknown;
  delta?: unknown;
  text?: unknown;
  state?: unknown;
};

export type GuestLiveStore = {
  /** 收一帧：`own` 是访客自己的 sessionId 集合；返回是否收下（不属于自己 → false）。 */
  apply: (event: GuestFrame, own: ReadonlySet<string>) => boolean;
  /** 订阅**已被收下**的帧（B3 的对话区用它把流式/工具过程画出来）；返回取消订阅。 */
  subscribe: (listener: (event: GuestFrame) => void) => () => void;
  /** 某条会话的最新正文（没有则空串）。B3 会换成正式的块状态机。 */
  textOf: (sessionId: string) => string;
  /** 某条会话最近一次收到帧的时间（毫秒；没有则 undefined）。 */
  lastFrameAtOf: (sessionId: string) => number | undefined;
};

/** 纯判定：这一帧是否属于给定会话集合（导出便于测试与后续复用）。 */
export function isOwnSessionFrame(event: GuestFrame, own: ReadonlySet<string>): boolean {
  return typeof event.sessionId === "string" && own.has(event.sessionId);
}

/** 建一个访客实时存储（App 里一个实例；B3 的对话区订阅它）。 */
export function createGuestLiveStore(now: () => number = Date.now): GuestLiveStore {
  const texts = new Map<string, string>();
  const lastAt = new Map<string, number>();
  const listeners = new Set<(event: GuestFrame) => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    apply: (event, own) => {
      if (!isOwnSessionFrame(event, own)) return false;
      for (const listener of listeners) listener(event);
      const sessionId = event.sessionId as string;
      lastAt.set(sessionId, now());
      if (typeof event.delta === "string" && event.delta !== "") {
        texts.set(sessionId, (texts.get(sessionId) ?? "") + event.delta);
      } else if (typeof event.text === "string") {
        texts.set(sessionId, event.text);
      }
      return true;
    },
    textOf: (sessionId) => texts.get(sessionId) ?? "",
    lastFrameAtOf: (sessionId) => lastAt.get(sessionId),
  };
}
