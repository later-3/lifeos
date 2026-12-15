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
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "./atomic-file.ts";
import { resolveHome } from "./home.ts";
import { isSafeSegment } from "./safe-segment.ts";
import { settleScheduleCancelled } from "./schedule-settle.ts";
import { log } from "./logging.ts";
import { IMAGE_MIME_TYPES, type ImageMimeType } from "./image-input.ts";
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
  /**
   * 随消息排队的图片（用户在会话里附图发消息时）。
   *
   * **为什么存 base64 而不是磁盘路径**（2026-12-02 用户追问后定的）：
   * 入队那一刻图片**还没落盘** —— `storeAttachment()` 是下发时 `appendAttachmentRefs()`
   * 才调的。入队时能拿到的只有浏览器内存里的那份 base64。所以：
   * - 存 base64：下发时原样交给 `runTurn`（它本来就要 `{data, mimeType}`，零转换），
   *   刷新/重启后图还在（落盘了）；
   * - 存路径：无路径可存；先落盘则用户删队列项后孤儿附件没人清（GC 有 7 天年龄门槛）。
   *
   * 体积：单张压缩后有上限（`sessionImageBytesOf` 校验的会话字节预算），
   * 排队带图是低频场景，落盘体积可接受。
   *
   * 缺陷史：E 阶段第一版没有这个字段 —— 用户附图 + 会话在跑 → 图**静默丢失**
   * （前端 body 没带、服务端没存、下发没传、附件还被清了）。四层全丢，无任何报错。
   */
  images?: Array<{ data: string; mimeType: ImageMimeType }>;
};

/**
 * 已投递留痕（0043 · #142）：投递成功后写入 `delivered` 段，供事后诊断
 * "同一 text 多条"是**入队重复**（发起侧重放，看 createdAt 挤在一起）还是
 * **投递重复**（接收侧 bug，同 itemId 在 delivered 里出现两次）。
 *
 * 为什么是**裁剪形状**而不是整条 QueueItem：队列文件是待发送队列，不是消息历史；
 * 留痕只要能对账（itemId + 何时 + 谁 + 说了什么的开头），不存全文——
 * 上限 50 条（architect 2026-12-15 拍板），否则它会长成第二个无界日志。
 */
export type DeliveredQueueItem = {
  itemId: string;
  deliveredAt: string;
  from: QueueOrigin;
  /** 只留前 40 字（对账用，不是全文）。 */
  text: string;
};

/** delivered 段长度上限（architect 拍板；判据：投 60 条 → 长度 ≤ 50）。 */
const DELIVERED_KEEP = 50;
/** delivered 条目 text 留痕长度（对账够用，不存全文）。 */
const DELIVERED_TEXT_CHARS = 40;

export type SessionQueue = {
  schemaVersion: 1;
  agentId: string;
  sessionId: string;
  items: QueueItem[];
  /**
   * 最近投递留痕（0043，可选段：老文件没有 → undefined，读侧不猜）。
   * `items` 是"待发送"；`delivered` 是"已送出的近期历史"——两者不重叠
   * （条目被 take 移出 items 后才进 delivered；take/restore 一行没动）。
   */
  delivered?: DeliveredQueueItem[];
};

const STATE_NOTE = `# state/queued/

待发送消息队列（Task 0034 · E 阶段；0019 起「一次吃完」）。

- 一条队列 = 一条会话：\`queued/<agentId>/<sessionId>.json\`；
- 只有**会话正在跑**时才可能有队列；回合正常结束后一次吃完（受上下文预算合并下发；手动打断/异常结束不自动发）；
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
    /*
     * `images` 不在过滤条件里：它是可选字段（老队列项没有），
     * 有则原样带过去（逐元素校验形状，坏元素丢掉不整条丢）。
     */
    const items = data.items.flatMap((raw0: unknown): QueueItem[] => {
      const item = raw0 as Partial<QueueItem> | null;
      if (typeof item !== "object" || item === null) return [];
      if (typeof item.id !== "string" || typeof item.text !== "string" || typeof item.from !== "object" || item.from === null) return [];
      const images = Array.isArray(item.images)
        ? item.images.flatMap((candidate: unknown): { data: string; mimeType: ImageMimeType }[] => {
          if (typeof candidate !== "object" || candidate === null) return [];
          const data = (candidate as { data?: unknown }).data;
          const mimeType = (candidate as { mimeType?: unknown }).mimeType;
          if (typeof data !== "string" || data === "") return [];
          if (typeof mimeType !== "string" || !(IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) return [];
          return [{ data, mimeType: mimeType as ImageMimeType }];
        })
        : undefined;
      return [{
        id: item.id, text: item.text, from: item.from,
        ...(typeof item.createdAt === "string" ? { createdAt: item.createdAt } : { createdAt: "" }),
        ...(images !== undefined && images.length > 0 ? { images } : {}),
      }];
    });
    return { schemaVersion: 1, agentId, sessionId, items, ...parseDelivered(data.delivered) };
  } catch { return empty; }
}

/**
 * 解析 delivered 段（0043）：可选；逐条形状校验，坏条目跳过不整段丢（与 images 同一条纪律）。
 * `itemId/deliveredAt/from/text` 四个字段都在（from 是对象）才收——
 * 老文件没有这段 → undefined；写坏了的条目 → 只丢那条，别的留痕还在。
 */
function parseDelivered(raw: unknown): { delivered?: DeliveredQueueItem[] } {
  if (!Array.isArray(raw)) return {};
  const rows = raw.flatMap((candidate: unknown): DeliveredQueueItem[] => {
    if (typeof candidate !== "object" || candidate === null) return [];
    const row = candidate as Partial<DeliveredQueueItem>;
    if (typeof row.itemId !== "string" || typeof row.deliveredAt !== "string" || typeof row.text !== "string") return [];
    if (typeof row.from !== "object" || row.from === null) return [];
    return [{ itemId: row.itemId, deliveredAt: row.deliveredAt, from: row.from, text: row.text }];
  });
  return rows.length > 0 ? { delivered: rows } : {};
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

/**
 * 入队去重（0043 · #142）：**只对 agent 来源生效**（user/guest 豁免）。
 *
 * ## 为什么豁免 user/guest
 *
 * 用户在 UI 连发两条一样的话（"好的"/"？"/催促连发"在吗"）是真实行为；
 * 吞掉第二条 = 前端已渲染"排队中"气泡（attemptEnqueue 拿到 202）、后端却没有这条——
 * **静默丢失**，用户无感知、难排查。事故（#142）源头在 agent 工具路径（宿主重放），
 * 用户路径没有自动重放源（浏览器 fetch 对 POST 无自动重试）。
 *
 * ## 键与窗口
 *
 * - 键 = `agent:<agentId>:<initiatorSessionId>` + trim 后正文。**不含 callId**：
 *   事故 8 条 callId 互不相同，含了永远拦不住；**含 initiatorSessionId**：
 *   不含会吞掉跨发起会话的合法双发，且第二发的回执地址（唤醒发起方的唯一地址）随条目一起丢。
 * - 窗口 5 秒（`DEDUPE_WINDOW_MS`）：事故 8 条挤在 146ms（34 倍余量）；agent 有意重发的
 *   最短间隔 = 回执周期（一轮几十秒到分钟级），远大于 5 秒。窗口参照**队列现存同类条目**
 *   的 createdAt——条目被投递移除后窗口随之失效，同正文可再次正常入队。
 *
 * ## 为什么必须在 serial 锁内判
 *
 * 事故形态是**并发** 8 连发（15–146ms 间隔）：锁外读-判-写会全部竞态通过、8 条全入队。
 * enqueue 本身在 serial 锁内执行，判重放在锁内 = 与写队列同一把锁，天然串行。
 *
 * 命中行为：不写文件，返回已保留的那条（调用方 `queueSessionInput` 仍回 `{queued:true}`，
 * 形状不变），写一条 warn 日志（agentId/sessionId/被丢弃的 callId/保留条 id）。
 */
const DEDUPE_WINDOW_MS = 5000;

/** agent 来源的去重键；非 agent 来源返回 undefined（豁免，不判重）。 */
function agentDedupeKeyOf(from: QueueOrigin): string | undefined {
  if (from.kind !== "agent") return undefined;
  return `agent:${from.agentId}:${from.initiatorSessionId ?? ""}`;
}

/** 追加一条（运行中发消息 / Agent send 撞运行）。 */
export async function enqueue(
  agentId: string,
  sessionId: string,
  input: { text: string; from: QueueOrigin; images?: Array<{ data: string; mimeType: ImageMimeType }> },
): Promise<QueueItem> {
  const text = input.text.trim();
  if (text === "") throw new Error("invalid_request: 队列消息不能为空");
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    // 去重判据（0043）：serial 锁内读-判-写（并发 8 连发只放行第一个）。
    const dedupeKey = agentDedupeKeyOf(input.from);
    if (dedupeKey !== undefined) {
      const now = Date.now();
      const twin = queue.items.find((existing) =>
        agentDedupeKeyOf(existing.from) === dedupeKey
        && existing.text === text
        // createdAt 解析失败（老数据空串）→ 不命中：宁可漏拦，不误杀
        && Number.isFinite(Date.parse(existing.createdAt))
        && now - Date.parse(existing.createdAt) <= DEDUPE_WINDOW_MS);
      if (twin !== undefined) {
        const droppedCallId = input.from.kind === "agent" ? input.from.callId : undefined;
        void log.warn("queue", "enqueue", "重复入队已去重（5 秒窗口内同发起方同正文）", {
          agentId, sessionId,
          details: { keptItemId: twin.id, keptCreatedAt: twin.createdAt, ...(droppedCallId !== undefined ? { droppedCallId } : {}) },
        });
        return twin;
      }
    }
    // id 由"现有条数 + 1"递增；同一条被删过也不复用（用最大序号 + 1）
    const maxSeq = queue.items.reduce((max, item) => {
      const seq = Number(item.id.replace(/^q-/, ""));
      return Number.isFinite(seq) ? Math.max(max, seq) : max;
    }, 0);
    // 图片随消息排队（缺陷修复 2026-12-02：之前入队时丢弃，用户附图排队后图静默丢失）
    const images = input.images !== undefined && input.images.length > 0
      ? input.images.map((image) => ({ data: image.data, mimeType: image.mimeType }))
      : undefined;
    const item: QueueItem = {
      id: `q-${maxSeq + 1}`, text, from: input.from, createdAt: new Date().toISOString(),
      ...(images !== undefined ? { images } : {}),
    };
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
  return await restoreAt(agentId, sessionId, item, 0);
}

/**
 * 取出**指定的一条**并移除（单条手动发送用，Task 0029）。
 *
 * 与 `shiftQueued` 的区别：shift 只能取队首；"立即发送"要发的是**用户点的那一条**
 * （可能是第 2 条），其余条目的顺序必须原样保留。
 *
 * 返回该条与它**原来的位置**：下发失败时要放回原处（不是队首 ——
 * 队首语义只适用于"本来就是下一条"的 shift 路径），所以一并带回 index。
 * 找不到 → undefined（调用方回 404，不静默）。
 */
export async function takeQueued(agentId: string, sessionId: string, itemId: string): Promise<{ item: QueueItem; index: number } | undefined> {
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    const index = queue.items.findIndex((item) => item.id === itemId);
    if (index < 0) return undefined;
    const item = queue.items[index] as QueueItem;
    const next = { ...queue, items: queue.items.filter((existing) => existing.id !== itemId) };
    await writeQueue(next);
    emit(next);
    return { item, index };
  });
}

/**
 * 把一条放回**指定位置**（单条手动发送失败时用，与 `restoreHead` 同一个道理：
 * 没发出去就该还原位置 —— 用户点的是第 2 条，失败后它还在第 2 条，不能变队首或队尾）。
 * index 超过现有条数 → 追加到队尾（队列在此期间可能变短，不夹取到中间造成错序）。
 */
export async function restoreAt(agentId: string, sessionId: string, item: QueueItem, index: number): Promise<QueueItem[]> {
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    // 已经在队列里（别的原因塞回来了）→ 不重复插
    if (queue.items.some((existing) => existing.id === item.id)) return queue.items;
    const items = [...queue.items];
    const at = Math.max(0, Math.min(index, items.length));
    items.splice(at, 0, item);
    await writeQueue({ ...queue, items });
    emit({ ...queue, items });
    return items;
  });
}

/** 删除一条（`not_found` 是明确的失败，不是静默成功）。 */
export async function removeQueued(agentId: string, sessionId: string, itemId: string): Promise<{ ok: true; items: QueueItem[] } | { ok: false; code: "queue_item_not_found" }> {
  const outcome = await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    const removed = queue.items.find((item) => item.id === itemId);
    const items = queue.items.filter((item) => item.id !== itemId);
    if (items.length === queue.items.length) return { ok: false as const, code: "queue_item_not_found" as const, removed: undefined };
    await writeQueue({ ...queue, items });
    emit({ ...queue, items });
    return { ok: true as const, items, removed };
  });
  /*
   * 定时项被删 = 那条唤醒**不会再有结局**（N3）：记 `cancelled`，否则该 seq 永远停在 dispatched。
   * 放在 serial 锁外：终态写者要读 runs（`schedules.ts`），不该占着队列的写锁做无关 IO。
   * `settleScheduleCancelled` 自己不抛（schedule-settle 吞异常并记日志）。
   */
  if (outcome.ok) {
    const from = outcome.removed?.from;
    if (from?.kind === "schedule") await settleScheduleCancelled(from, "queue_item_removed");
    return { ok: true, items: outcome.items };
  }
  return { ok: false, code: outcome.code };
}

/**
 * 所有**存在队列文件的**会话（兜底扫盘用，`schedule-runner.ts` 的 tick 第 ⑤ 段）。
 *
 * 为什么扫盘而不是扫内存：重启后带队列的会话不在内存里（`state.sessions` 是进程态）——
 * 只扫内存会漏的正是“上次进程 abort 后走开”的那一类（N1）。
 */
export async function listQueueOwners(): Promise<Array<{ agentId: string; sessionId: string }>> {
  const root = join(resolveHome(), "state", "queued");
  const agents = await readdir(root, { withFileTypes: true }).catch(() => []);
  const owners: Array<{ agentId: string; sessionId: string }> = [];
  for (const agent of agents) {
    if (!agent.isDirectory() || !isSafeSegment(agent.name)) continue;
    const dir = join(root, agent.name);
    const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const sessionId = file.name.slice(0, -".json".length);
      if (!isSafeSegment(sessionId)) continue;
      owners.push({ agentId: agent.name, sessionId });
    }
  }
  return owners;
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

/**
 * 取**队首前 count 条**并移除（批下发用，Task 0019「一次吃完」）。
 *
 * 为什么带 count 而不是总取全部：预算不够时要**按条顺延**——取多少是下发器的决策，
 * 这里只负责「原子地取走前 k 条」（同一个 serial 锁内读-删-写，不会取到中途被用户改过的形状）。
 * 返回实际取到的条目（队列比 count 短时就全取）；顺序 = 原队列顺序（拼装与失败放回都靠它）。
 */
export async function takeQueuedBatch(agentId: string, sessionId: string, count: number): Promise<QueueItem[]> {
  const take = Math.max(0, Math.floor(count));
  if (take === 0) return [];
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    if (queue.items.length === 0) return [];
    const taken = queue.items.slice(0, take);
    const next = { ...queue, items: queue.items.slice(taken.length) };
    await writeQueue(next);
    emit(next);
    return taken;
  });
}

/**
 * 把**一批**放回队首并保持原顺序（批下发失败时用，0019）。
 *
 * 与 `restoreHead`（单条）同一条纪律：没发出去就该还原位置——一批失败是**整批**没发出去，
 * 还原也必须整批按原顺序回队首（用户看到的排队顺序不能因一次失败而改变）。
 * 已在队列里的条目跳过不重复插（与 `restoreAt` 同一防重）；期间用户新入队的条目排在整批之后。
 */
export async function restoreBatch(agentId: string, sessionId: string, items: QueueItem[]): Promise<QueueItem[]> {
  if (items.length === 0) return await readQueue(agentId, sessionId).then((queue) => queue.items);
  return await serial(agentId, sessionId, async () => {
    const queue = await readQueue(agentId, sessionId);
    // 只还原真的不在队列里的（防重复插）；顺序保持传入顺序（= 原队列顺序）
    const missing = items.filter((item) => !queue.items.some((existing) => existing.id === item.id));
    if (missing.length === 0) return queue.items;
    const nextItems = [...missing, ...queue.items];
    await writeQueue({ ...queue, items: nextItems });
    emit({ ...queue, items: nextItems });
    return nextItems;
  });
}

/**
 * 投递留痕（0043 · #142）：一批条目**真的发出去之后**调用，把裁剪条目写进 `delivered` 段头部。
 *
 * ## 调用点与失败语义
 *
 * 调用点在 `queue-dispatch.ts` 的两处成功分支（单条 `dispatchWithFallback` / 批
 * `dispatchBatchWithFallback`），覆盖全部投递链路（回合单条、手动单条 0029、批 0019）。
 * **永不抛**（内部全 catch）：它若抛，dispatch 成功分支会落进外层 catch 走 restoreBatch——
 * 已发出的消息被放回队列 → 下轮再投 → **制造真正的重复投递**。留痕失败只写 warn，不影响投递。
 *
 * 与 take/restore 的关系：条目被 take 移出 items **之后**才进 delivered；
 * take/restore 一行没动（architect 拍板），items 与 delivered 不重叠。
 * 同一 itemId 出现两条 delivered = 投递重复的现场证据（这正是本段的可观测用途）。
 *
 * 上限 `DELIVERED_KEEP`（50，architect 拍板）：超出从尾部挤出（最旧的先丢）。
 */
export async function markDelivered(
  agentId: string,
  sessionId: string,
  items: ReadonlyArray<Pick<QueueItem, "id" | "text" | "from">>,
): Promise<void> {
  if (items.length === 0) return;
  try {
    await serial(agentId, sessionId, async () => {
      const queue = await readQueue(agentId, sessionId);
      const deliveredAt = new Date().toISOString();
      // 输入 items 按队列顺序（旧→新）；留痕段最新的排最前 → 输入先反转
      const rows = [...items].reverse().map((item) => ({
        itemId: item.id,
        deliveredAt,
        from: item.from,
        text: item.text.slice(0, DELIVERED_TEXT_CHARS),
      }));
      const next = { ...queue, delivered: [...rows, ...(queue.delivered ?? [])].slice(0, DELIVERED_KEEP) };
      await writeQueue(next);
      emit(next);
    });
  } catch (error) {
    void log.warn("queue", "markDelivered", "投递留痕写入失败（不影响投递本身）", {
      agentId, sessionId,
      details: { itemIds: items.map((item) => item.id), message: error instanceof Error ? error.message : String(error) },
    });
  }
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
