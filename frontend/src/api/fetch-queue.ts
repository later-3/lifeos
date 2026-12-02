/**
 * 按需取数的**并发闸 + 去重**（通用版，Task 0044 · P1 从 `thinking-queue` 抽出）。
 *
 * ## 为什么要有它
 *
 * 用户 2026-11-19 截图：进会话时一屏「正在取思考正文…」，页面像卡死。
 * 实测那时**同时**发出 9 条 `…/thinking` 请求，而每条在后端都要重读整个会话文件
 * （4.2MB，单条 21–23ms）。浏览器同源只有 **6 条**连接 → 切会话的详情请求全排队。
 *
 * 同一族问题会在"工具正文按需取"上重演（Task 0044 · P1）：一屏可能有几十个折叠的工具块，
 * 用户点开几个就会同时发几条。所以规则不是"thinking 专用"，而是**所有按需取数**都守。
 *
 * ## 规则
 *
 * - **必须** 同时不超过 `limit`（默认 3，= 一半连接额度；留 3 条给会话详情/列表）；
 * - **必须** 同一个 key 复用同一个 Promise（主对话 + 侧边栏同时展开只发一次）；
 * - **必须** 完成即释放槽位，**失败也释放**（否则一次失败永久占掉一条额度）；
 * - **必须** 纯逻辑、可单测（不碰 DOM / React）。
 *
 * ## 参考
 *
 * `specs/code/frontend/code.md` 2.38（按需取数必须有并发上限与去重）。
 * thinking 侧的原实现（`thinking-queue.ts`）现在直接复用它，行为不变。
 */

/** 同时在飞的取数请求上限。3 = 一半的连接额度。 */
export const DEFAULT_FETCH_LIMIT = 3;

type Waiter = { run: () => void };

export type FetchQueue = {
  /** 通过闸门执行一次取数；同 key 去重。 */
  run: <T>(key: string, task: () => Promise<T>) => Promise<T>;
  /** 诊断与测试用。 */
  state: () => { running: number; queued: number };
};

/**
 * 造一个队列。
 *
 * 用工厂而不是模块级单例：thinking 与工具正文的**额度应当各自独立** ——
 * 否则一屏思考展开会把工具正文的槽位吃光（反之亦然），而两者是互相独立的用户动作。
 */
export function createFetchQueue(limit: number = DEFAULT_FETCH_LIMIT): FetchQueue {
  let running = 0;
  const waiters: Waiter[] = [];
  const inflight = new Map<string, Promise<unknown>>();

  const acquire = (): Promise<void> => {
    if (running < limit) {
      running += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => { waiters.push({ run: resolve }); });
  };

  const release = (): void => {
    const next = waiters.shift();
    if (next !== undefined) { next.run(); return; }   // 槽位直接转交，running 不变
    running = Math.max(0, running - 1);
  };

  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const existing = inflight.get(key);
      if (existing !== undefined) return existing as Promise<T>;
      const promise = (async () => {
        await acquire();
        try {
          return await task();
        } finally {
          release();
          inflight.delete(key);
        }
      })();
      inflight.set(key, promise as Promise<unknown>);
      // 调用方各自 catch；这里再挂一次空 catch 只为避免"所有调用方都放弃"时的 unhandledRejection
      void promise.catch(() => undefined);
      return promise;
    },
    state() {
      return { running, queued: waiters.length };
    },
  };
}
