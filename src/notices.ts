// 通知中心（E2）：**通知要有历史**。
//
// ## 为什么需要它
//
// 用户 2026-11-30：「现在是通知了一会儿就消失了，没法查看历史的」。
// 代码事实：`design/toast.tsx` 的 toast 是**纯瞬时**（2.6s / 8s 后从数组里删掉），
// 而全仓没有任何通知存储 —— 于是"三小时前有一个后台会话失败了"这件事，
// 只要那一刻没盯着屏幕，就再也找不回来了。
//
// ## 与 toast 的关系
//
// toast 是**此刻的反馈**（还在原地，用户能看到），通知中心是**之后的查证**。
// 两者都要：一条通知发生时 toast 照常弹（用户正在看），同时**写进这里**（用户没在看）。
// 所以不是"用中心替换 toast"，是"给 toast 补一份可查的历史"。
//
// ## 落盘
//
// `state/notices/<agentId>.json`（与 `state/queued/` 同一族运行数据）。
// `writeTextAtomic` + 目录 `AGENTS.md` 用 `wx`（backend 2.4 / 2.13）。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "./atomic-file.ts";
import { resolveHome } from "./home.ts";
import { isSafeSegment } from "./safe-segment.ts";
import { log } from "./logging.ts";

/**
 * 通知的种类。
 *
 * 四个来源都是"用户可能不在看屏幕"的事件：
 * - `peer_done` / `peer_error`：Agent↔Agent，对方跑完了/失败了；
 * - `turn_error`：某一轮失败了；
 * - `queue_failed`：排队的那条发不出去（否则它会静默消失）。
 */
export type NoticeKind = "peer_done" | "peer_error" | "turn_error" | "queue_failed";

export type Notice = {
  id: string;
  /** ISO 时刻。 */
  at: string;
  kind: NoticeKind;
  /** 能跳过去的会话（有的通知没有归属会话，如"下发失败"仍带 sessionId）。 */
  sessionId?: string;
  agentId?: string;
  projectId?: string;
  /**
   * 关联的派活 callId（R1-126）：兜底回执送达时带，同 callId 去重用（同一次派活的兜底不重复留痕）。
   * 可选：既有通知没有这个字段，读侧（readNotices 的逐元素校验）不检查它、照常保留——
   * 缺字段容忍，不因读不到就丢通知（架构师拍板 c-①）。NoticeKind 仍四值，不加第五种（c-②）。
   */
  callId?: string;
  /** 人读的一句话（**不是**回复正文：正文让 Agent 自己去 `session_read` 读，用户 2026-11-29）。 */
  text: string;
  read: boolean;
};

export type NoticeFile = { schemaVersion: 1; items: Notice[] };

const STATE_NOTE = `# state/notices/

通知中心（Task 0034 · E2）。

- 一个 Agent 一份：\`notices/<agentId>.json\`；
- 只在"用户可能没在看屏幕"的时刻写入（对方跑完、回合失败、排队消息发不出去）；
- 正文**不写回复内容**（要读回复让 Agent 用 lifeos_session_read）；
- 运行数据，不进版本控制，不手工编辑（程序写）。
`;

function noticePathOf(agentId: string): string | undefined {
  if (!isSafeSegment(agentId)) return undefined;
  return join(resolveHome(), "state", "notices", `${agentId}.json`);
}

/** 同一 Agent 上的写操作串行化（并发 append 不互相覆盖，与 session-queue 同一手法）。 */
const locks = new Map<string, Promise<unknown>>();

async function serial<T>(agentId: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(agentId) ?? Promise.resolve();
  const next = previous.then(work, work);
  locks.set(agentId, next.catch(() => undefined));
  try {
    return await next;
  } finally {
    if (locks.get(agentId) === next) locks.delete(agentId);
  }
}

export async function readNotices(agentId: string): Promise<NoticeFile> {
  const empty: NoticeFile = { schemaVersion: 1, items: [] };
  const path = noticePathOf(agentId);
  if (path === undefined) return empty;
  const raw = await readFile(path, "utf8").catch(() => undefined);
  if (raw === undefined) return empty;
  try {
    const data = JSON.parse(raw) as Partial<NoticeFile>;
    if (!Array.isArray(data.items)) return empty;
    // 逐元素校验（与 room.json 同一条纪律：坏了一条不该整份作废，但形状不对的丢掉）
    const items = data.items.filter((item): item is Notice =>
      typeof item === "object" && item !== null
      && typeof (item as Notice).id === "string"
      && typeof (item as Notice).text === "string"
      && typeof (item as Notice).at === "string"
      && typeof (item as Notice).kind === "string",
    ).map((item) => ({ ...item, read: item.read === true }));
    return { schemaVersion: 1, items };
  } catch { return empty; }
}

async function writeNotices(agentId: string, file: NoticeFile): Promise<void> {
  const path = noticePathOf(agentId);
  if (path === undefined) throw new Error("invalid_request: agentId 不能用作路径");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(join(dirname(path), "AGENTS.md"), STATE_NOTE, { flag: "wx", mode: 0o600 }).catch(() => undefined);
  await writeTextAtomic(path, JSON.stringify(file, null, 2) + "\n");
}

/** 变更监听（由 agent-host 注入 → 发 `notices_changed`）。 */
type ChangeListener = (agentId: string, file: NoticeFile) => void;
let onChange: ChangeListener | undefined;
export function setNoticeChangeListener(fn: ChangeListener | undefined): void {
  onChange = fn;
}

function emit(agentId: string, file: NoticeFile): void {
  try { onChange?.(agentId, file); } catch { /* 通知是通知，不是事务 */ }
}

/** 写一条通知（**永不抛**：通知写失败不能影响产生它的那件事）。 */
export async function appendNotice(agentId: string, input: Omit<Notice, "id" | "at" | "read">): Promise<Notice | undefined> {
  return await serial(agentId, async () => {
    const file = await readNotices(agentId);
    // 时间倒序存（新的在前）：界面直接渲染，不需要每次排
    const item: Notice = { ...input, id: `n-${Date.now().toString(36)}-${file.items.length}`, at: new Date().toISOString(), read: false };
    const next: NoticeFile = { schemaVersion: 1, items: [item, ...file.items] };
    await writeNotices(agentId, next);
    emit(agentId, next);
    void log.info("notices", "appendNotice", "写入通知", { agentId, details: { kind: item.kind, sessionId: item.sessionId } });
    return item;
  }).catch((error: unknown) => {
    void log.warn("notices", "appendNotice", "写通知失败（不影响产生它的动作）", {
      agentId, details: { message: error instanceof Error ? error.message : String(error) },
    });
    return undefined;
  });
}

/** 标已读（不传 ids = 全部）。返回标完之后的那份。 */
export async function markNoticesRead(agentId: string, ids?: string[]): Promise<NoticeFile> {
  return await serial(agentId, async () => {
    const file = await readNotices(agentId);
    const target = ids === undefined ? undefined : new Set(ids);
    let changed = false;
    const items = file.items.map((item) => {
      if (item.read) return item;
      if (target !== undefined && !target.has(item.id)) return item;
      changed = true;
      return { ...item, read: true };
    });
    if (!changed) return file;
    const next: NoticeFile = { schemaVersion: 1, items };
    await writeNotices(agentId, next);
    emit(agentId, next);
    return next;
  });
}

/** 未读数（界面角标用它；不传就不算一遍）。 */
export function unreadCountOf(file: NoticeFile): number {
  return file.items.filter((item) => !item.read).length;
}

/** 同 callId 的通知是否已存在（R1-126 兜底通知去重用；callId 为空串返回 false，不拦截无 callId 的普通通知）。 */
export async function hasNoticeWithCallId(agentId: string, callId: string): Promise<boolean> {
  if (callId === "") return false;
  const file = await readNotices(agentId);
  return file.items.some((item) => item.callId === callId);
}
