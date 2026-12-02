/**
 * 会话消息的内存缓存（Task 0016 · B1）。
 *
 * ## 为什么需要（实测）
 *
 * 三层都没缓存：退出会话再进去，**同一个会话重新下 490 KB、重新解析、重新渲染**。
 * 本机 40 ms 看不出痛，手机经 CF（300ms 延迟 + 4G）≈ 2.5 s —— 差 60 倍。
 *
 * ## 参考取舍（谁的做法、为什么不全抄）
 *
 * | 参考 | 做法 | 我们借什么 / 不借什么 |
 * |---|---|---|
 * | LibreChat `client/src/data-provider/Messages/queries.ts:269-275` | `refetchOnMount/OnWindowFocus/OnReconnect` 全 false → 命中缓存就不取 | **借**：命中即先用。<br>**不借**：它没有过期概念（文件级缓存永不到期，只靠 `getStableMessages` 兜竞态） |
 * | lobe-chat `store/chat/slices/message/actions/transcript.ts:40-46` | 流式期间 `skipFetch`（"a focus refetch doesn't clobber them with a stale DB snapshot"） | **借**：正在跑的会话不写缓存、不用缓存 |
 * | pi-web `hooks/useAgentSession.ts:219` | `cache: "no-store"`，不做任何客户端缓存 | **不借**：它靠 `deferThinking/deferMedia` 把载荷压小，但每次切会话仍要一次往返 |
 * | lobe-chat `libs/replica/prePaint.ts:3-12` | 先渲染缓存再校验，上限 50 ms | **借**思路，**不借** IndexedDB（只有"刷新页面"受益，成本是内存版的数倍；LibreChat 也没持久化） |
 *
 * ## 三条硬规则
 *
 * 1. **键必须带 agentId**（规范 2.12：跨作用域缓存要带归属）——同一个 sessionId 在
 *    两个 Agent 下是不同的事实。
 * 2. **正在跑的会话不进缓存**：流式内容一旦缓存，切回来看到的是"半句话"，
 *    而且 `meta.running` 也是旧的。这条与 lobe-chat 的 `skipFetch` 同一判据。
 * 3. **过期要靠"时间 + 服务端事实"两条**：时间（`TTL_MS`）防长期陈旧；
 *    `meta.running` 与服务端的 `turns/last` 是对账，切回来仍会走一次轻量对账（不只是读缓存）。
 *
 * ## 为什么是 Map + 上限，而不是无限增长
 *
 * 消息对象不小（一个 200 条的会话 ≈ 490 KB 的 JSON，堆里更大）。
 * 上限按条数而不是字节：条数是"用户切换过多少个会话"的直接度量，而字节数要逐条算（慢且无必要）。
 */
import type { Message } from "./views/Message";

/**
 * 缓存里带的 meta 只用到"能不能缓存"（`running`）与界面展示（原样透传）。
 * **不 import App.tsx 的 `SessionMeta`**：那是 App 的局部类型，反向依赖会把
 * 一个纯数据模块拖进整个页面 —— 用结构最小集，谁都能传。
 */
export type CachedMeta = { running?: boolean } & Record<string, unknown>;

/**
 * 缓存条目的存活上限（Task 0042 · P5：60s → 600s）。
 *
 * 为什么可以拉长：`loadMessages` 本来就是"先画缓存，再**后台**重取并覆盖"（Task 0016 · B1），
 * 所以 TTL 只决定"要不要立刻画"，不决定"内容是否正确"—— 画旧内容之后 200ms 内就被真相覆盖。
 * 丢内容的防线是"**先画缓存、再后台刷新**"（`loadMessages` 的既有行为）：画出来的旧内容
 * 会在一次往返内被真相覆盖。正在跑的会话**也进缓存**，但带 `running` 标记，
 * 页面据此给"正在生成"的信号（Task 0044 · P2 改了这条：全不缓存让长跑会话每次都等整份载荷）。
 *
 * 60s 的代价实测：切 Agent → 切回（先看别的助手、再回来）很容易超过 1 分钟，
 * 命中率低 = 每次回来都要先等一次往返，而这正是用户说的"还是有那种加载的感觉"。
 * 600s 对应"同一个工作段落内的来回切换"；超过 10 分钟基本是换了任务，重取是应该的。
 */
export const MESSAGE_CACHE_TTL_MS = 600_000;

/** 最多缓存多少个会话。8 个 = 手机抽屉一屏可见的行数，再多也记不住。 */
export const MESSAGE_CACHE_MAX = 8;

export type CachedSession = {
  messages: Message[];
  meta?: CachedMeta;
  total?: number;
  tailStart?: number;
  /** 写入时刻（ms）：用于 TTL 判定与 LRU 淘汰。 */
  at: number;
};

/** 复合键：`<agentId>\u0000<sessionId>`（NUL 分隔，id 里不可能出现）。 */
export function messageCacheKey(agentId: string, sessionId: string): string {
  return `${agentId}\u0000${sessionId}`;
}

export type MessageCache = {
  get: (agentId: string, sessionId: string, now?: number) => CachedSession | undefined;
  set: (agentId: string, sessionId: string, value: Omit<CachedSession, "at">, now?: number) => void;
  /** 只更新 meta（流式收尾、对账之后），不动 messages —— 用于"内容没变但状态变了"。 */
  patchMeta: (agentId: string, sessionId: string, meta: CachedMeta | undefined, now?: number) => void;
  invalidate: (agentId: string, sessionId: string) => void;
  clear: () => void;
  /** 仅供测试/诊断。 */
  size: () => number;
};

/**
 * 造一个缓存实例（工厂而不是模块级单例：测试之间不串，Agent 切换时也可以整体清）。
 *
 * 淘汰策略：写入时若超上限，删掉**最旧**的那一条（`at` 最小）。这就是 LRU 的近似——
 * 读取不更新 `at`，因为我们要的是"最近打开过"，而读取发生在打开时（写缓存也在那一刻）。
 */
export function createMessageCache(options?: { ttlMs?: number; max?: number }): MessageCache {
  const ttlMs = options?.ttlMs ?? MESSAGE_CACHE_TTL_MS;
  const max = options?.max ?? MESSAGE_CACHE_MAX;
  const map = new Map<string, CachedSession>();

  const evictIfNeeded = () => {
    while (map.size > max) {
      let oldestKey: string | undefined;
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [key, value] of map) {
        if (value.at < oldestAt) { oldestAt = value.at; oldestKey = key; }
      }
      if (oldestKey === undefined) return;
      map.delete(oldestKey);
    }
  };

  return {
    get(agentId, sessionId, now = Date.now()) {
      const key = messageCacheKey(agentId, sessionId);
      const hit = map.get(key);
      if (hit === undefined) return undefined;
      if (now - hit.at > ttlMs) { map.delete(key); return undefined; }
      return hit;
    },
    set(agentId, sessionId, value, now = Date.now()) {
      map.set(messageCacheKey(agentId, sessionId), { ...value, at: now });
      evictIfNeeded();
    },
    patchMeta(agentId, sessionId, meta, now = Date.now()) {
      const key = messageCacheKey(agentId, sessionId);
      const hit = map.get(key);
      if (hit === undefined) return;
      // 只在没超过 TTL 时补：过期条目补了 meta 也没人会用
      if (now - hit.at > ttlMs) { map.delete(key); return; }
      map.set(key, { ...hit, ...(meta !== undefined ? { meta } : {}), at: hit.at });
    },
    invalidate(agentId, sessionId) {
      map.delete(messageCacheKey(agentId, sessionId));
    },
    clear() { map.clear(); },
    size() { return map.size; },
  };
}

/**
 * 这条会话的数据能不能进缓存（Task 0044 · P2 改了这条规则）。
 *
 * ## 改之前（0016 起）：正在跑的**完全不进**缓存，而且会把已有缓存删掉
 *
 * 初衷是对的：流式内容进缓存，切回来会看到"半句话"，`meta.running` 也是旧的。
 * 但代价在 Task 0044 实测暴露：`01a22ab7` 这种长时间 running 的会话（4383 条 / 18.5MB），
 * **每次切进去都走最慢路径** —— 重新下载整份载荷（改前 530KB）+ 解析 + 渲染。
 * 用户原话："这个对话我看每次都会有一个加载的过程。"
 *
 * ## 改之后：**进，但打标记**
 *
 * 缓存里记 `running: true`，切回时先画出来，同时：
 *  - 界面**必须**给"正在生成"的信号（不能静默显示旧内容 —— `frontend/code.md` 2.32 的同源要求）；
 *  - 后台立刻重取一次（`loadMessages` 本来就是"先画缓存、再后台刷新"）。
 *
 * 参考 lobe-chat `packages/tool-view-model/src/project.ts:88` 对 `contentLength` 的处理：
 * **用显式字段表达"这份内容是什么状态"，而不是把状态藏起来**。
 *
 * ## 仍然不进缓存的一种
 *
 * 没有 meta 的（`undefined`）：那说明这次响应连"跑没跑"都不知道，
 * 拿它当缓存只会让下一次进入显示一份来路不明的旧内容。宁可重取。
 */
export function cacheableOf(meta: CachedMeta | undefined): boolean {
  return meta !== undefined;
}

/** 这份缓存是不是"当时正在跑"的快照（页面据此给生成中信号）。 */
export function cachedRunningOf(cached: { meta?: CachedMeta } | undefined): boolean {
  return cached?.meta?.running === true;
}
