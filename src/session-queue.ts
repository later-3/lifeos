// 会话队列（用户 2026-11-30 拍板：我们自己的队列，不用 Pi 的 steer/followUp）。
//
// ## 为什么不用 Pi 的队列
//
// Pi 的 `_steeringMessages` / `_followUpMessages` 就是 `string[]`：
// 没有 id（无法"改第二条"而不错到第三条）、不能跨进程（重启丢）、不能调序。
// 而用户要的是"多条排队 + 单条改/删/调序 + 刷新可见 + 来源标注"，四个它都给不了。
//
// ## 绑定关系
//
// **一条队列 = 一条会话**（用户 2026-11-30：「要和具体的 session 绑定，不要错乱了」）：
// `state/queued/<agentId>/<sessionId>.json`，agent + session 两个键都在路径里。
//
// ## 落盘范式
//
// 与 `session-views.json` / `review-viewed` 同：`writeTextAtomic`（tmp+rename）；
// 目录 `AGENTS.md` 用 `wx` 写一次，不覆盖。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "./atomic-file.ts";
import { resolveHome } from "./home.ts";
import { isSafeSegment } from "./safe-segment.ts";
import { log } from "./logging.ts";
import type { TurnOrigin } from "./turn-origin.ts";

/**
 * 队列项的来源 = **完整的一轮发起者**（`TurnOrigin`），不是只有 kind。
 *
 * 为什么带全（而不是只留 `{kind, agentId}`）：`lifeos_send` 撞上目标在跑时进队，
 * 它的 `initiatorSessionId` + `callId` 是**唤醒发起方的唯一地址**。
 * 队列项稍后真正下发时，`runTurn` 必须拿到这一份完整 origin，否则
 * "完成 → 叫醒发起方"这条链在排队路径上断掉（发起方永远等不到回执）。
 */
export type QueueOrigin = TurnOrigin;

export type QueueItem = {
  /** 服务端生成（`q-` + 递增），**单条操作的唯一锚点**。 */
  id: string;
  text: string;
  from: QueueOrigin;
  createdAt: string;
};

export type SessionQueue = {
  schemaVersion: 1;
  agentId: string;
  sessionId: string;
  items: QueueItem[];
};

const STATE_NOTE = `# state/queued/

待发送消息队列（Task 0034 · E 阶段）。

- 一条队列 = 一条会话：\`queued/<agentId>/<sessionId>.json\`；
- 只有**会话正在跑**时才可能有队列；回合正常结束后自动下一条（手动打断/异常结束不自动发）；
- 运行数据，不进版本控制，不手工编辑（程序写）。
`;

/** 队列文件路径（agent + session 两段都过白名单：会进文件系统）。 */
export function queuePathOf(agentId: string, sessionId: string): string | undefined {
  if (!isSafeSegment(agentId) || !isSafeSegment(sessionId)) return undefined;
  return join(resolveHome(), "state", "queued", agentId, `${sessionId}.json`);
}

/** 读队列（不存在 / 坏文件 → 空队列；不猜、不报错）。 */
export async function readQueue(agentId: string, sessionId: string): Promise<SessionQueue> {
  const empty: SessionQueue = { schemaVersion: 1, agentId, sessionId, items: [] };
  const path = queuePathOf(agentId, sessionId);
  if (path === undefined) return empty;
  const raw = await readFile(path, "utf8").catch(() => undefined);
  if (raw === undefined) return empty;
  try {
    const data = JSON.parse(raw) as Partial<SessionQueue>;
    if (!Array.isArray(data.items)) return empty;
    const items = data.items.filter((item): item is QueueItem =>
      typeof item === "object" && item !== null
      && typeof (item as QueueItem).id === "string"
      && typeof (item as QueueItem).text === "string"
      && typeof (item as QueueItem).from === "object",
    );
    return { schemaVersion: 1, agentId, sessionId, items };
  } catch { return empty; }
}

async function writeQueue(queue: SessionQueue): Promise<void> {
  const path = queuePathOf(queue.agentId, queue.sessionId);
  if (path === undefined) throw new Error(`invalid_request: agentId/sessionId 不能用作路径`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(join(dirname(path), "AGENTS.md"), STATE_NOTE, { flag: "wx", mode: 0o600 }).catch(() => undefined);
  await writeTextAtomic(path, JSON.stringify(queue, null, 2) + "\n");
}

/**
 * 变更监听（由 agent-host 注入）：任何写法变完之后调一次，参数是**变完之后的整条队列**。
 *
 * 为什么放在"写"这一侧而不是各入口自己发事件：入队有 4 个调用点
 * （HTTP 发送 / send 撞运行 / 唤醒撞运行 / 下发失败回塞），
 * 让每个入口自己记得发事件 = 下一个入口必然漏（backend 2.1 的同一条理由）。
 */
type ChangeListener = (queue: SessionQueue) => void;
let onChange: ChangeListener | undefined;

export function setQueueChangeListener(fn: ChangeListener | undefined): void {
  onChange = fn;
}

function emit(queue: SessionQueue): void {
  try {
    onChange?.(queue);
  } catch {
    // 监听方抛错不影响队列本身（事件是通知，不是事务的一部分）
  }
}

/** 同一个 (agent, session) 上的队列写操作串行化：并发 append 不会互相覆盖。 */
const locks = new Map<string, Promise<unknown>>();

async function serial<T>(agentId: string, sessionId: string, work: () => Promise<T>): Promise<T> {
  const key = `${agentId}\u0000${sessionId}`;
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(work, work);
  locks.set(key, next.catch(() => undefined));
  try {
    return await next;
  } finally {
    // 队尾自己清理：没有人排在我后面时才删（避免 Map 无限增长）
    if (locks.get(key) === next) locks.delete(key);
  }
}

/** 追加一条（运行中发消息 / Agent send 撞运行）。 */
export async function enqueue(agentId: string, sessionId: string, input: { text: string; from: QueueOrigin }): Promise<QueueItem> {
  const text = input.text.trim();
  if (text === "") throw new Error("invalid_request: 队列消息不能为空");
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    // id 由"现有条数 + 1"递增；同一条被删过也不复用（用最大序号 + 1）
    const maxSeq = queue.items.reduce((max, item) => {
      const seq = Number(item.id.replace(/^q-/, ""));
      return Number.isFinite(seq) ? Math.max(max, seq) : max;
    }, 0);
    const item: QueueItem = { id: `q-${maxSeq + 1}`, text, from: input.from, createdAt: new Date().toISOString() };
    const next = { ...queue, items: [...queue.items, item] };
    await writeQueue(next);
    emit(next);
    return item;
  });
}

/**
 * 把一条**放回队首**（下发失败时用）。
 *
 * 为什么不是"再 enqueue 一次"：那会排到队尾，用户看到的是"我排的第三条突然跑到最后"。
 * 下发失败 = 这一条**根本没发出去**，它的位置就该还原。
 */
export async function restoreHead(agentId: string, sessionId: string, item: QueueItem): Promise<QueueItem[]> {
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    // 已经在队列里（别的原因塞回来了）→ 不重复插
    if (queue.items.some((existing) => existing.id === item.id)) return queue.items;
    const items = [item, ...queue.items];
    await writeQueue({ ...queue, items });
    emit({ ...queue, items });
    return items;
  });
}

/** 删除一条（`not_found` 是明确的失败，不是静默成功）。 */
export async function removeQueued(agentId: string, sessionId: string, itemId: string): Promise<{ ok: true; items: QueueItem[] } | { ok: false; code: "queue_item_not_found" }> {
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    const items = queue.items.filter((item) => item.id !== itemId);
    if (items.length === queue.items.length) return { ok: false, code: "queue_item_not_found" as const };
    await writeQueue({ ...queue, items });
    emit({ ...queue, items });
    return { ok: true as const, items };
  });
}

/** 改一条的文本。 */
export async function updateQueued(agentId: string, sessionId: string, itemId: string, text: string): Promise<{ ok: true; items: QueueItem[] } | { ok: false; code: "queue_item_not_found" | "invalid_request" }> {
  const next = text.trim();
  if (next === "") return { ok: false, code: "invalid_request" };
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    const index = queue.items.findIndex((item) => item.id === itemId);
    if (index < 0) return { ok: false, code: "queue_item_not_found" as const };
    const items = [...queue.items];
    items[index] = { ...items[index] as QueueItem, text: next };
    await writeQueue({ ...queue, items });
    emit({ ...queue, items });
    return { ok: true as const, items };
  });
}

/** 调序：把某条移到 `to` 位置（0-based；越界 → invalid_request，不夹取）。 */
export async function moveQueued(agentId: string, sessionId: string, itemId: string, to: number): Promise<{ ok: true; items: QueueItem[] } | { ok: false; code: "queue_item_not_found" | "invalid_request" }> {
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    const from = queue.items.findIndex((item) => item.id === itemId);
    if (from < 0) return { ok: false, code: "queue_item_not_found" as const };
    if (!Number.isInteger(to) || to < 0 || to >= queue.items.length) return { ok: false, code: "invalid_request" as const };
    if (from === to) return { ok: true as const, items: queue.items };
    const items = [...queue.items];
    const [moved] = items.splice(from, 1);
    if (moved === undefined) return { ok: false, code: "queue_item_not_found" as const };
    items.splice(to, 0, moved);
    await writeQueue({ ...queue, items });
    emit({ ...queue, items });
    return { ok: true as const, items };
  });
}

/** 取队首并移除（下发时用）。空队列 → undefined。 */
export async function shiftQueued(agentId: string, sessionId: string): Promise<QueueItem | undefined> {
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    const head = queue.items[0];
    if (head === undefined) return undefined;
    const next = { ...queue, items: queue.items.slice(1) };
    await writeQueue(next);
    emit(next);
    return head;
  });
}

/** 清空（用户明确要清，或会话被删）。 */
export async function clearQueued(agentId: string, sessionId: string): Promise<number> {
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    if (queue.items.length === 0) return 0;
    await writeQueue({ ...queue, items: [] });
    emit({ ...queue, items: [] });
    void log.info("queue", "clearQueued", "清空会话队列", { agentId, sessionId, details: { removed: queue.items.length } });
    return queue.items.length;
  });
}
