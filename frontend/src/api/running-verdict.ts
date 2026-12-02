/**
 * 「这一轮还在跑吗」的**唯一判据**（Task 0047）。
 *
 * ## 为什么必须有这个模块
 *
 * 用户 2026-12-02 报（截图见 Task 0047 `evidence/用户截图-停止后仍在生成.png`）：
 * 点了停止、右上角写了「已请求打断」、聊天区已经有橙色「本轮已中断」卡，
 * 而**状态条**还写着 `3/4 · 模型处理 等待模型响应… 91s`、输入框按钮还是停止钮、
 * 过程组标题还写「执行中」。同时左侧列表**已经没有任何呼吸的数字**了 ——
 * 「就感觉这里状态乱掉了」。
 *
 * 根因不是"某处忘了清 busy"，而是**运行态有两个来源、收尾只写在一条路上**：
 *
 * | 消费者 | 来源 | 谁把它变 false |
 * |---|---|---|
 * | 左侧列表的数字/呼吸点 | `runFacts`（服务端快照 + `done` 事件） | 事件/快照，**准** |
 * | 状态条 / 停止钮 / 过程组「执行中」 | 组件里的 `busy` | `finishFocused`、`recoverLostRun`、`openSession` |
 *
 * `finishFocused` 收到 `done` 后先正确地 `setBusy(false)`，**紧接着**调 `loadMessages()`
 * 重新取一次消息；而 `loadMessages` 的缓存分支（`App.tsx:1863`）会按缓存里那份
 * `meta.running: true` 把 `busy` **又设回 true**。
 *
 * > `meta.running: true` 进缓存本身是**正确**的：Task 0044 · P2 为了让
 * > "每次切进长跑会话都等整份载荷"消失，让正在跑的会话也进缓存，代价是切回来时
 * > 先画一份可能旧的内容 —— 所以缓存带 `running` 标记，界面据此给"正在生成"的信号。
 * > 那条规则补了「读的时候给信号」，**没补「收尾的时候收回去」**。
 *
 * 于是本条只需要回答一件事：**手上这份"可能在跑"的证据，够不够把界面重新判成在跑？**
 *
 * ## 判据（三条，都可穷举）
 *
 * 1. **服务端刚说的压过缓存**：同一批取数里，`meta` 是刚拿到的真相，缓存是上一轮留下的
 *    快照。真相说不在跑 → 以真相为准（`false`）。
 * 2. **本地的终态事实压过缓存**：已经收到过这一轮的 `done`/`error`（或对账把它判成结束），
 *    缓存里的 `running: true` 就是**过期**的 —— 不许拿它复活运行态。
 * 3. **两样都没有才信缓存**：刚打开会话、什么都没收到过，缓存说在跑就是有信息量的信号
 *    （Task 0044 · P2 的收益），此时应当恢复生成态。
 */

/** 从 `runFacts.lastTurn` 里读到的这一轮终态（`undefined` = 没听说过）。 */
export type KnownTurnState = "running" | "done" | "error" | undefined;

export type RunningVerdictInput = {
  /** 缓存里的 `meta.running`（`true` = 写缓存那一刻在跑）。 */
  cachedRunning?: boolean | undefined;
  /** 这一次取数拿到的 `meta.running`（服务端此刻的真相；`undefined` = 响应里没这个字段）。 */
  serverRunning?: boolean | undefined;
  /** 本地对**这个会话**已有的终态事实（`runFacts.lastTurn[sid]?.state`）。 */
  knownTurn?: KnownTurnState;
};

/**
 * 缓存里的 `running: true` 还能不能用来恢复生成态？
 *
 * `true` 的语义严格限定为「把它摆出来」——调用方据此 `busy=true`；
 * 它**不是**"服务端说在跑"的替代品。
 */
export function shouldRestoreRunning(input: RunningVerdictInput): boolean {
  if (input.cachedRunning !== true) return false;
  // ① 真相优先：这一次取数已经说了"不在跑"
  if (input.serverRunning === false) return false;
  // ② 本地终态优先：这一轮已经结束过（done/error），缓存里的 running 是过期的
  if (input.knownTurn === "done" || input.knownTurn === "error") return false;
  return true;
}

/**
 * 取回真相之后，要不要**收尾**（把 `busy` 清成 false）？
 *
 * 与 `shouldRestoreRunning` 是同一件事的两面，但调用时机不同：
 * 前者决定"要不要开始显示在跑"，后者决定"要不要停止显示在跑"。
 *
 * 只有服务端**明确说不在跑**（`serverRunning === false`）才收尾：
 *  - `true` → 真的在跑，不能收；
 *  - `undefined`（响应里没这个字段）→ **没有证据**，不收尾 —— 宁可短暂多显示一次在跑，
 *    也不能把一个真在跑的回合从界面上收掉（那会让下一条消息被当成"新回合"）。
 * 本地正在收增量（`streaming`）时也不收：一次取数结果可能与推流交错，由 `done` 事件收尾。
 */
export function shouldSettleStopped(input: {
  /** 界面此刻是否认为自己还在跑（`busy`，且属于这个会话）。 */
  busy: boolean;
  /** 服务端此刻是否在跑（`meta.running`）。 */
  serverRunning?: boolean | undefined;
  /** 本地正在收这一轮的流式增量。 */
  streaming?: boolean | undefined;
}): boolean {
  if (!input.busy) return false;
  if (input.streaming === true) return false;
  return input.serverRunning === false;
}

/**
 * 打断请求的**回执语义**（Task 0047 第二个现象）。
 *
 * 用户点了停止，服务端说"打断了"，界面照写「已请求打断」；可那一轮其实 30 秒前就结束了，
 * 于是用户又点、又点 —— 每一次都得到同样的"成功"反馈（`evidence/backend-timeline.txt`：
 * 10:37:28 / :33 / :38 三次 200，之后没有任何新的 `runTurn`）。
 *
 * 判据：`aborted === true` 才是"真的打断了一个在跑的回合"；
 * `false` 的意思是"没有可打断的东西"，要给的是**事实**（这一轮已经结束），不是成功回执。
 */
export type AbortOutcome =
  | { kind: "aborted" }
  | { kind: "already-idle" }
  | { kind: "not-found" }
  | { kind: "failed" };

export function abortOutcomeOf(response: { ok: boolean; status?: number; aborted?: boolean } | undefined): AbortOutcome {
  if (response === undefined) return { kind: "failed" };
  if (response.ok && response.aborted === true) return { kind: "aborted" };
  if (response.status === 404) return { kind: "not-found" };
  if (response.ok && response.aborted !== true) return { kind: "already-idle" };
  return { kind: "failed" };
}

/** 回执文案（一处生成，前端只说这一句；避免"已请求打断"这类中间态谎报）。 */
export function abortOutcomeText(outcome: AbortOutcome): { text: string; tone: "success" | "error" } {
  switch (outcome.kind) {
    case "aborted": return { text: "已停止这一轮", tone: "success" };
    case "already-idle": return { text: "这一轮已经结束了，没有可打断的回复", tone: "error" };
    case "not-found": return { text: "这个会话已经不存在了", tone: "error" };
    case "failed": return { text: "打断失败：请求没有到达后端", tone: "error" };
  }
}
