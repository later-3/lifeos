/**
 * 尾窗持久化缓存的 **IndexedDB 适配器**（T2）。
 *
 * 判据（版本 / TTL / 条数 / 项目归属）全部在 `session-store.ts` 的纯函数里，这里只做
 * "读写 + 事务 + 失败降级"。这样规则可以被 node 单测穷举，适配器只需在真浏览器里
 * 用 Playwright 验证（`frontend/test/cold-start-cache.mjs`）。
 *
 * ## 三条纪律
 *
 * 1. **失败不影响页面**：隐私模式 / 配额满 / 浏览器禁用 IndexedDB → 每个方法返回
 *    `undefined` / `0`，功能退化成"骨架 + 网络"（与 `freeze-watch.worker.ts` 同一条：
 *    "观测不能把被观测对象搞崩"）。只在"库打开了但操作失败"时留一条 warn 日志
 *    （`frontend/code.md` 2.33：失败必须留痕，但不刷屏）。
 * 2. **升级只加不改**：`onupgradeneeded` 里"缺什么建什么"。既有 store 的 keyPath 永远不改
 *    （IndexedDB 不支持改 keyPath，改了等于隐式删库）；记录形状变化走 `schemaVersion`。
 * 3. **写入时清掉同会话的旧项目键**：同一 `agent+session` 可能因为"写入时还不知道项目"
 *    先落过一条；一次事务里先删同索引的其他键，再 put——同一会话永远只有一条记录。
 */
import { logger } from "./logger";
import {
  chooseTail,
  isGroupsUsable,
  pruneKeysOf,
  type PersistedGroups,
  type PersistedTail,
  type TailQuery,
} from "./session-store";

const DB_NAME = "lifeos-cache";
const DB_VERSION = 1;
const TAILS = "tails";
const GROUPS = "groups";
const TAILS_BY_SESSION = "by_agent_session";

/** 读不到就是"没有缓存"；写失败就是"这次没写进去"。两者都不抛。 */
export type TailStore = {
  readTail: (query: TailQuery) => Promise<PersistedTail | undefined>;
  writeTail: (record: PersistedTail) => Promise<void>;
  deleteTails: (agentId: string, sessionId: string) => Promise<void>;
  /** 清理过期与超量记录；返回删除条数（测试与日志用）。 */
  pruneTails: (now?: number) => Promise<number>;
  readGroups: (agentId: string, now?: number) => Promise<unknown[] | undefined>;
  writeGroups: (record: PersistedGroups) => Promise<void>;
};

function requestOf<T>(request: IDBRequest<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(undefined);
  });
}

function txDone(tx: IDBTransaction): Promise<boolean> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  });
}

export function createTailStore(factory?: IDBFactory): TailStore {
  const idb = factory ?? (typeof indexedDB === "undefined" ? undefined : indexedDB);
  let dbPromise: Promise<IDBDatabase | undefined> | undefined;
  /** 只在"确实打开成功"之后记失败，避免隐私模式每次启动都刷一条日志。 */
  let warned = false;

  const warn = (msg: string, error?: unknown): void => {
    if (warned) return;
    warned = true;
    logger.warn("load", msg, {
      detail: error instanceof Error ? error.message : error === undefined ? undefined : String(error),
    });
  };

  function open(): Promise<IDBDatabase | undefined> {
    if (dbPromise !== undefined) return dbPromise;
    if (idb === undefined) { dbPromise = Promise.resolve(undefined); return dbPromise; }
    dbPromise = new Promise((resolve) => {
      let request: IDBOpenDBRequest;
      try {
        request = idb.open(DB_NAME, DB_VERSION);
      } catch {
        resolve(undefined);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        // 升级只加不改（见头注纪律 2）
        if (!db.objectStoreNames.contains(TAILS)) {
          const store = db.createObjectStore(TAILS, { keyPath: "key" });
          store.createIndex(TAILS_BY_SESSION, ["agentId", "sessionId"], { unique: false });
        }
        if (!db.objectStoreNames.contains(GROUPS)) {
          db.createObjectStore(GROUPS, { keyPath: "agentId" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(undefined);
      request.onblocked = () => resolve(undefined);
    });
    return dbPromise;
  }

  /** 按主键批量删（读路径顺手清理过期/异项目候选时用）。 */
  async function deleteByKeys(db: IDBDatabase, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    try {
      const tx = db.transaction(TAILS, "readwrite");
      for (const key of keys) tx.objectStore(TAILS).delete(key);
      await txDone(tx);
    } catch { /* 忽略：清理失败不影响读结果 */ }
  }

  async function deleteGroups(agentId: string): Promise<void> {
    const db = await open();
    if (db === undefined) return;
    try {
      const tx = db.transaction(GROUPS, "readwrite");
      tx.objectStore(GROUPS).delete(agentId);
      await txDone(tx);
    } catch { /* 忽略 */ }
  }

  return {
    async readTail(query) {
      const db = await open();
      if (db === undefined) return undefined;
      try {
        const tx = db.transaction(TAILS, "readonly");
        const index = tx.objectStore(TAILS).index(TAILS_BY_SESSION);
        const rows = await requestOf(index.getAll([query.agentId, query.sessionId]) as IDBRequest<PersistedTail[]>);
        const candidates = Array.isArray(rows) ? rows : [];
        const best = chooseTail(candidates, query);
        // 版本/过期/项目不符的候选：顺手清掉，避免下次再读一遍（不 await，不阻塞渲染）
        const drop = candidates.filter((record) => record !== best).map((record) => record.key);
        if (drop.length > 0) void deleteByKeys(db, drop);
        return best;
      } catch (error) {
        warn("IndexedDB 读缓存失败（降级为网络）", error);
        return undefined;
      }
    },
    async writeTail(record) {
      const db = await open();
      if (db === undefined) return;
      try {
        const tx = db.transaction(TAILS, "readwrite");
        const store = tx.objectStore(TAILS);
        const index = store.index(TAILS_BY_SESSION);
        const existing = await requestOf(index.getAll([record.agentId, record.sessionId]) as IDBRequest<PersistedTail[]>);
        for (const old of Array.isArray(existing) ? existing : []) {
          if (old.key !== record.key) store.delete(old.key);
        }
        store.put(record);
        const ok = await txDone(tx);
        if (!ok) warn("IndexedDB 写缓存事务失败", undefined);
      } catch (error) {
        warn("IndexedDB 写缓存失败", error);
      }
    },
    async deleteTails(agentId, sessionId) {
      const db = await open();
      if (db === undefined) return;
      try {
        const tx = db.transaction(TAILS, "readwrite");
        const store = tx.objectStore(TAILS);
        const rows = await requestOf(store.index(TAILS_BY_SESSION).getAll([agentId, sessionId]) as IDBRequest<PersistedTail[]>);
        for (const row of Array.isArray(rows) ? rows : []) store.delete(row.key);
        await txDone(tx);
      } catch (error) {
        warn("IndexedDB 删缓存失败", error);
      }
    },
    async pruneTails(now = Date.now()) {
      const db = await open();
      if (db === undefined) return 0;
      try {
        const rows = await requestOf(db.transaction(TAILS, "readonly").objectStore(TAILS).getAll() as IDBRequest<PersistedTail[]>);
        const keys = pruneKeysOf(Array.isArray(rows) ? rows : [], { now });
        if (keys.length === 0) return 0;
        await deleteByKeys(db, keys);
        return keys.length;
      } catch (error) {
        warn("IndexedDB 清理缓存失败", error);
        return 0;
      }
    },
    async readGroups(agentId, now = Date.now()) {
      const db = await open();
      if (db === undefined) return undefined;
      try {
        const store = db.transaction(GROUPS, "readonly").objectStore(GROUPS);
        const record = await requestOf(store.get(agentId) as IDBRequest<PersistedGroups | undefined>);
        if (record === undefined) return undefined;
        if (!isGroupsUsable(record, { agentId, now })) {
          void deleteGroups(agentId);
          return undefined;
        }
        return record.groups;
      } catch (error) {
        warn("IndexedDB 读列表快照失败", error);
        return undefined;
      }
    },
    async writeGroups(record) {
      const db = await open();
      if (db === undefined) return;
      try {
        const tx = db.transaction(GROUPS, "readwrite");
        tx.objectStore(GROUPS).put(record);
        await txDone(tx);
      } catch (error) {
        warn("IndexedDB 写列表快照失败", error);
      }
    },
  };
}
