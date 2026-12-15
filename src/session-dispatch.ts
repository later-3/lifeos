// 给**已存在**的会话派一轮（从 `room-routes.ts` 抽出的通用投递链，Task 0005 · A-1）。
//
// ## 它回答什么
//
// 「把这段文字交给某条会话跑一轮」——占位 → 命名 → 起跑 → 失败分类。
// 与 `POST …/sessions/:id/messages` 是**同一套语义**，差别只有一处：
// HTTP 那边多一个 `behavior` 参数（生成中投入输入 → 进队列），本模块没有队列能力。
//
// ## 为什么单独成模块（而不是留在路由里）
//
// `api 2.7`（同一判定一处实现）+ backend 2.6（业务动作在共享模块，路由/工具都只是外壳）。
// 它原来长在 `room-routes.ts` 的「@ 成员」分支里，而房间这一层已经停用；
// 这条投递链与房间无关（房间只是它**当时唯一的使用者**），所以先抽出来再删房间。
// 将来的 @ 功能与跨 Agent 派活都会是它的调用方 —— 它们需要的是"发到某条会话"，
// 不是"发到某个房间"。
//
// ## 三条必须守住的顺序（每条都踩过）
//
// ### ① 先装载，再占位
//
// `reserveTurn` 只看**内存**忙标记（`startingTurns` ∪ `isRunning`），`runTurn` 第一句也只查内存
//（`state.sessions.get(sessionId)`）。而"会话在磁盘上、本进程从没读过它"是**常态**
// —— 上一个进程建的会话就是这种。
//
// 那时：占位成功（内存里没人占）→ 调用方拿到 202 → `runTurn` 拿不到内存态 → 回 `not_found`
// → **那一轮根本没有跑**。用户看到「已受理」，被 @ 的人什么都没收到。
//
// 所以本模块在占位**之前**先 `getSession()`；装载失败 = 会话真的没了 → `session_not_found`（404 语义），
// **不是** `session_running`（409 语义）。两者混成一个码，调用方就没法给出正确的下一步
//（"等它跑完"对一个已删除的会话毫无意义）。
//
// ### ② 占位必须在第一个 `await` 之前完成
//
// 见 backend 2.18：只查 `isRunning` 会留出"两个并发请求都通过"的窗口，
// 而"已受理但还没开跑"本身也必须算忙。`reserveTurn` 内部是同步占位，这正是它的意义。
// 本模块的 `getSession` 在它之前 —— 那没问题：`getSession` 不写忙标记，它只装载。
//
// ### ③ 失败要可行动
//
// 占位失败时给出的文案必须写明三种出口（等它跑完 / 打断后重发），
// 与 `specs/review/review.md` §4 交互交付四问一致 —— 用户看到"被拒了"之后要能立刻行动。
// HTTP 版还有第三条"带 behavior 进队列"，本模块没有队列，所以只给两条。
import { getSession, nameSessionFromFirstMessage, reserveTurn, runTurn } from "./agent-host.ts";
import { isFrozen } from "./session-runtime.ts";
import { settleScheduleLaunchFailed } from "./schedule-settle.ts";
import type { ImageAttachment } from "./image-input.ts";
import { log } from "./logging.ts";
import type { TurnOrigin } from "./turn-origin.ts";

export type DispatchInput = {
  /** 会话属于谁（会话文件的 owner，不是发起方）。 */
  agentId: string;
  sessionId: string;
  text: string;
  /** 这一轮由谁发起。缺省 = 用户（`runTurn` 的既有默认，不在这里另造一个默认值）。 */
  origin?: TurnOrigin;
  /**
   * 调用方**刚装载好**的那份会话状态（HTTP 路由为了校验图片/取 cwd 已经 `getSession()` 过）。
   *
   * 给它是为了不重复装载（reviewer 第 5 轮 P2-7）；不给就自己装载。
   * 「先装载再占位」这条纪律不变：两种都保证占位时内存里已有这条会话 —— 区别只是谁去读的。
   */
  session?: Awaited<ReturnType<typeof getSession>>;
  /**
   * 随这一轮发出的图片（HTTP 的 `POST …/messages` 有这条通道）。
   *
   * 为什么放在这里而不是让每个调用方自己传：调用方一旦要"先占位再跑"，就必须把
   * `runTurn` 的全部载荷交给同一个地方 —— 漏一个字段就是"排队/直发两条路行为不同"。
   */
  images?: ImageAttachment[];
  /**
   * 只在调用方**刚建出**这条会话时为 true：同步命名，让 202 返回时标题已经生效（backend 2.16）。
   *
   * 为什么做成开关而不是每次都命名：`nameSessionFromFirstMessage` 只在会话还没有名字时才写，
   * 但给它传一段"这是第二条消息的正文"会让命名时机与语义都变模糊 —— 复用一条老会话不该改它的名字。
   */
  nameFromFirstMessage?: boolean;
};

export type DispatchResult =
  | { ok: true; turnId: string }
  | { ok: false; code: "session_running"; message: string }
  | { ok: false; code: "backend_draining"; message: string }
  | { ok: false; code: "session_not_found"; message: string };

/**
 * 派一轮。**返回时这一轮已经在跑了**（不是跑完了）—— 与 HTTP 的 202 同一语义。
 *
 * 不抛：三种结局都在返回值里（backend 2.5：失败路径要与成功路径一样可断言）。
 */
export async function dispatchToSession(input: DispatchInput): Promise<DispatchResult> {
  const { agentId, sessionId, text } = input;

  // ① 先装载（顺序见头注）。装载失败 = 会话没了，不是"忙"。
  const loaded = input.session ?? await getSession(agentId, sessionId);
  if (loaded === undefined) {
    return {
      ok: false,
      code: "session_not_found",
      message: `"${agentId}" 的那条会话不存在了（${sessionId}）：先让它开一条新会话，或确认会话 id 没写错`,
    };
  }

  // ② 同步占位（backend 2.18：发言权只有一处判定）
  const slot = reserveTurn(agentId, sessionId);
  if (slot === undefined) {
    /*
     * 占位失败有两种原因，对调用方的下一步完全不同（P0 §3.4）：
     * - 冻结（服务正在重启）→ `backend_draining`（503）：等重启完重发；
     * - 这一轮还没结束 → `session_running`（409 的"打架"）：等它跑完 / 打断。
     * 所以这里只分类、不再判一次忙（判定仍是 `reserveTurn` 那一处）。
     */
    if (isFrozen()) {
      return {
        ok: false,
        code: "backend_draining",
        message: "后端正在重启，正在跑的回合不受影响，请稍后再发",
      };
    }
    return {
      ok: false,
      code: "session_running",
      message: `"${agentId}" 的这一轮还没结束，消息没有发出：等它跑完再发 / 打断后重发`,
    };
  }

  // ③ 命名（仅新建会话时，backend 2.16）
  if (input.nameFromFirstMessage === true) nameSessionFromFirstMessage(agentId, sessionId, text);

  // ④ 后台跑整轮。`await runTurn` 会等整轮结束（实测 300s 超时），所以只挂回调。
  const turn = runTurn(agentId, sessionId, text, {
    reserved: slot,
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
    ...(input.images !== undefined && input.images.length > 0 ? { images: input.images } : {}),
  });
  void turn.then((result) => {
    if (result.ok) return;
    slot.release();
    /*
     * 占位成功但回合没起来。两种 reason 分两级（与 `server.ts` 的 HTTP 版同一条判据）：
     * - `not_found` = 会话没装载 —— 上面 ① 刚装载过，走到这里说明这期间被删 → **缺陷级**；
     * - `busy` = 撞上"已受理未开跑"的窗口 → 一句 warn 就够（重发即可）。
     *
     * 上一版（room-routes）把两者一起记成"理论上不可达"，于是这类日志从诞生起就没被当真过。
     */
    const level = result.reason === "not_found" ? "error" as const : "warn" as const;
    void log[level]("dispatch", "dispatchToSession", `占位成功但 runTurn 回报 ${result.reason}`, {
      details: { agentId, sessionId, reason: result.reason },
    });
    /*
     * 第四条终态入口（T4 · v10 §4.3）：定时唤醒的 `runTurn` 没起来 → 这条 run 不能永远停在 dispatched。
     * `session_running` 会在 `deliver` 里被当成“忙”重入队（那里先判过 `sessionBusyOf`，走到这里是竞态）；
     * 到这里说明连入队都没成——如实记 failed_launch（不计失败、不暂停）。
     */
    if (input.origin?.kind === "schedule") {
      void settleScheduleLaunchFailed(input.origin, `run_turn_${result.reason}`);
    }
  }).catch((error: unknown) => {
    void log.error("dispatch", "dispatchToSession", "runTurn 抛出未捕获错误", {
      details: { agentId, sessionId, message: error instanceof Error ? error.message : String(error) },
    });
  });

  return { ok: true, turnId: slot.turnId };
}
