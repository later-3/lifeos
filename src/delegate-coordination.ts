// delegate coordination（Task 0054）：一次多子任务派发 = 一条 call，回执核销，全部终态才单次汇合。
//
// ## 为什么需要它
//
// `lifeos_send` 是一比一派发：每个 child 完成后各自 back 回执，各自打断 supervisor 一轮。
// 多子任务场景下 supervisor 被 N 次打断，前 N-1 次它什么都做不了（其余 child 还没回）。
// 参考 ds-bot 的 calls 账本（`~/.lifeos/reference/ds-bot/ds-bot/src/host/coordination-db.js`）：
// calls 表一条派活一行（:312-314）、`openCallsForParent` 按 parent 查 open（:928）——
// 借"账本 + 按 parent 查 open、归零即汇合"的思路；不借 SQLite（JSON 规模够）、
// 不借 wait 表与五状态 work 机器（我们只有 open/done/failed）、不借 wait 循环自动仲裁
//（第一版循环依赖直接报错给人，task-brief D4）。
//
// ## 落盘
//
// `state/delegate-calls.json`（parent 的项目下；与 `state/notices/`、`state/queued/` 同族运行数据）。
// `writeTextAtomic` + 按项目串行锁（notices.ts 同手法）+ 目录说明 `AGENTS.md` 用 `wx`（backend 2.4/2.13）。
// 读侧坏 JSON 当空 + log.warn（`parseOrigin` 同纪律：宁可少，不猜）。
//
// ## 汇合语义（谁核销、谁唤醒）
//
// - child 回执（`lifeos_send kind=back`）→ `deliverBackReceipt` 按 origin.callId 精确核销（Task 0014 · L4：
//   不做"找不到就兜底"），**不投递**该条回执；
// - `openCallsForParent` 归零（全 done/failed）→ 恰一次汇合通知投给 parent 会话（busy→队列 / idle→起跑，
//   与 send 同一套投递链）；未归零 → 只落盘，不打扰。
// - "完成"以回执为准（0051 拍板：删自动唤醒，改工具回执）。child 不回执 → call 永远 open——
//   超时/budget 仲裁是明确的 todo（task-brief D5），不在这里发明第二种"完成"判定。
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { writeTextAtomic } from "./atomic-file.ts";
import { isSafeSegment } from "./safe-segment.ts";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";

// ---------- 形状 ----------

export type DelegateChildStatus = "open" | "done" | "failed";
export const DELEGATE_CHILD_STATUSES: readonly DelegateChildStatus[] = ["open", "done", "failed"];

/** 一个 child = 一条子派发（独立子 callId、独立会话、独立 scope）。 */
export type DelegateChild = {
  /** 子 id：`"<delegateToolCallId>#<n>"`——核销的精确锚点（同 delegate 的 N 次投递各自带自己的 origin.callId）。 */
  callId: string;
  childAgentId: string;
  childSessionId: string;
  /** 该 child 的 scope（校验与展示；未指定 scope 时 featureId/taskId 为 ""）。 */
  projectId: string;
  featureId: string;
  taskId: string;
  status: DelegateChildStatus;
  /** 投递受理时刻（ISO）。 */
  dispatchedAt?: string;
  /** 回执核销时刻（ISO）。 */
  receiptAt?: string;
  /** 回执全文（回执按共享规范是短文本；不截断、不自创上限——协议 §3.13）。 */
  summary?: string;
  /** failed 的原因（如实；可行动文案）。 */
  reason?: string;
};

/** 一条 delegate = 一个 call（含 N 个 children）。 */
export type DelegateCall = {
  id: string;
  /** 显式 roomIds 时记第一个（元数据；会话挂房间走 attachSession，不靠这里）。 */
  roomId?: string;
  parentAgentId: string;
  /** 汇合通知的投递地址。 */
  parentSessionId: string;
  /** parent 的项目 = 存储落点（children 可跨项目，各自记 projectId）。 */
  projectId: string;
  children: DelegateChild[];
  createdAt: string;
  /** 全部终态且汇合通知受理的时刻；汇合投递失败则缺（log.error 留痕，第一版不重试）。 */
  settledAt?: string;
};

export type DelegateCallsFile = { schemaVersion: 1; calls: DelegateCall[] };

// ---------- 纯函数（backend 2.7：判定集中、可穷举） ----------

/** call 里还没回执的 child（汇合判据的数据源；ds-bot :928 的语义）。 */
export function openChildrenOf(call: DelegateCall): DelegateChild[] {
  return call.children.filter((c) => c.status === "open");
}

/**
 * 该 parent（agent + 会话）名下还有 open child 的 calls。
 * 归零（返回空数组）= 全部 children 终态 → 恰一次汇合。
 */
export function openCallsForParent(
  calls: readonly DelegateCall[],
  parentAgentId: string,
  parentSessionId: string,
): Array<{ call: DelegateCall; children: DelegateChild[] }> {
  const out: Array<{ call: DelegateCall; children: DelegateChild[] }> = [];
  for (const call of calls) {
    if (call.parentAgentId !== parentAgentId || call.parentSessionId !== parentSessionId) continue;
    const children = openChildrenOf(call);
    if (children.length > 0) out.push({ call, children });
  }
  return out;
}

/** 按子 callId 精确取 child（核销锚点；不做"最后一条"兜底——Task 0014 · L4）。 */
export function childByCallId(call: DelegateCall, childCallId: string): DelegateChild | undefined {
  return call.children.find((c) => c.callId === childCallId);
}

export type SettleVerdict = { ok: true; call: DelegateCall; child: DelegateChild } | { ok: false; reason: "unknown_child" | "already_terminal" };

/**
 * 核销一个 child（done）。纯函数：返回新 call，不改入参。
 * 已终态 → `already_terminal`（重复回执幂等：不覆盖第一次摘要——第一次回执是事实，第二次不比它更真）。
 */
export function settleChild(call: DelegateCall, childCallId: string, receiptText: string, at: string): SettleVerdict {
  const index = call.children.findIndex((c) => c.callId === childCallId);
  if (index < 0) return { ok: false, reason: "unknown_child" };
  const child = call.children[index]!;
  if (child.status !== "open") return { ok: false, reason: "already_terminal" };
  // 剔除可能残留的旧 reason（open 态不该有，容忍老数据），不写 undefined 键（exactOptionalPropertyTypes）
  const { reason: _droppedReason, ...rest } = child;
  const settled: DelegateChild = { ...rest, status: "done", receiptAt: at, summary: receiptText };
  const children = call.children.slice();
  children[index] = settled;
  return { ok: true, call: { ...call, children }, child: settled };
}

/**
 * 把一个 child 标 failed（派发受阻/校验失败——"没派出去且不可当前重试"；
 * 受阻但可重试的形态（对方在跑）不进这里，保持 open，task-brief D3）。
 */
export function failChild(call: DelegateCall, childCallId: string, reason: string, at: string): SettleVerdict {
  const index = call.children.findIndex((c) => c.callId === childCallId);
  if (index < 0) return { ok: false, reason: "unknown_child" };
  const child = call.children[index]!;
  if (child.status !== "open") return { ok: false, reason: "already_terminal" };
  const failed: DelegateChild = { ...child, status: "failed", receiptAt: at, reason };
  const children = call.children.slice();
  children[index] = failed;
  return { ok: true, call: { ...call, children }, child: failed };
}

/** 全部 children 终态？（含 failed——失败也是终态，汇合时如实列出。） */
export function allSettledOf(call: DelegateCall): boolean {
  return call.children.every((c) => c.status !== "open");
}

/**
 * 汇合通知文本：call 头行 + 每 child 一行（状态 + 摘要/原因如实）。
 * 文本进 parent 的会话正文，所以：结构化事实在 details 里（工具回执），这里只产人读文本——
 * 前端不解析这段文字（frontend 2.37：人读文案不是协议）。
 */
export function convergenceTextOf(call: DelegateCall): string {
  const done = call.children.filter((c) => c.status === "done");
  const failed = call.children.filter((c) => c.status === "failed");
  const lines: string[] = [
    `delegate 汇合（call ${call.id}）：${done.length}/${call.children.length} 完成${failed.length > 0 ? `，${failed.length} 失败` : ""}。`,
    "以下按子任务回执原文汇总（各子会话详情用 lifeos_session_read 查）：",
  ];
  for (const c of call.children) {
    const scope = c.taskId !== "" ? ` · task ${c.taskId}` : "";
    if (c.status === "done") {
      lines.push(`- [完成] ${c.childAgentId}（会话 ${c.childSessionId}${scope}）：${c.summary ?? "（回执无正文）"}`);
    } else {
      lines.push(`- [失败] ${c.childAgentId}${scope}：${c.reason ?? "（无原因记录）"}`);
    }
  }
  return lines.join("\n");
}

/**
 * 1 层环检测（task-brief D4）：delegate(P→C) 时，若本项目存在 open call 其 parent 是 C
 * 且某个 child 是 P —— C 正在等 P 汇合，P 再派 C 形成环。
 * 已知局限（写进 02-design §4）：跨项目不覆盖；≥3 节点环不覆盖（BFS 是 todo）。
 */
export function delegateSelfLoopOf(
  calls: readonly DelegateCall[],
  parentAgentId: string,
  childAgentId: string,
): boolean {
  return calls.some((call) =>
    call.settledAt === undefined
    && call.parentAgentId === childAgentId
    && call.children.some((c) => c.childAgentId === parentAgentId && c.status === "open"),
  );
}

/** 落盘形状解析：坏数据当空（log 交给 IO 层——纯函数不做副作用）。 */
export function parseCallsFile(raw: string): DelegateCallsFile {
  const empty: DelegateCallsFile = { schemaVersion: 1, calls: [] };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (typeof data !== "object" || data === null || !Array.isArray((data as { calls?: unknown }).calls)) return empty;
  const calls: DelegateCall[] = [];
  for (const rawCall of (data as { calls: unknown[] }).calls) {
    const parsed = parseCall(rawCall);
    if (parsed !== undefined) calls.push(parsed);
  }
  return { schemaVersion: 1, calls };
}

function parseCall(raw: unknown): DelegateCall | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const c = raw as Record<string, unknown>;
  const id = typeof c.id === "string" ? c.id : "";
  const parentAgentId = typeof c.parentAgentId === "string" ? c.parentAgentId : "";
  const parentSessionId = typeof c.parentSessionId === "string" ? c.parentSessionId : "";
  const projectId = typeof c.projectId === "string" ? c.projectId : "";
  const createdAt = typeof c.createdAt === "string" ? c.createdAt : "";
  if (id === "" || parentAgentId === "" || parentSessionId === "" || projectId === "" || createdAt === "") return undefined;
  if (!Array.isArray(c.children)) return undefined;
  const children: DelegateChild[] = [];
  for (const rawChild of c.children) {
    const child = parseChild(rawChild);
    if (child !== undefined) children.push(child);
  }
  const settledAt = typeof c.settledAt === "string" ? c.settledAt : undefined;
  const roomId = typeof c.roomId === "string" ? c.roomId : undefined;
  return {
    id, parentAgentId, parentSessionId, projectId, children, createdAt,
    ...(settledAt !== undefined ? { settledAt } : {}),
    ...(roomId !== undefined ? { roomId } : {}),
  };
}

function parseChild(raw: unknown): DelegateChild | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const c = raw as Record<string, unknown>;
  const callId = typeof c.callId === "string" ? c.callId : "";
  const childAgentId = typeof c.childAgentId === "string" ? c.childAgentId : "";
  // childSessionId 允许空串：failed child（没派出去）没有会话——不能让重启把它从账本里丢掉。
  const childSessionId = typeof c.childSessionId === "string" ? c.childSessionId : "";
  const projectId = typeof c.projectId === "string" ? c.projectId : "";
  const featureId = typeof c.featureId === "string" ? c.featureId : "";
  const taskId = typeof c.taskId === "string" ? c.taskId : "";
  const status = c.status === "open" || c.status === "done" || c.status === "failed" ? c.status : undefined;
  if (callId === "" || childAgentId === "" || projectId === "" || status === undefined) return undefined;
  const dispatchedAt = typeof c.dispatchedAt === "string" ? c.dispatchedAt : undefined;
  const receiptAt = typeof c.receiptAt === "string" ? c.receiptAt : undefined;
  const summary = typeof c.summary === "string" ? c.summary : undefined;
  const reason = typeof c.reason === "string" ? c.reason : undefined;
  return {
    callId, childAgentId, childSessionId, projectId, featureId, taskId, status,
    ...(dispatchedAt !== undefined ? { dispatchedAt } : {}),
    ...(receiptAt !== undefined ? { receiptAt } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

// ---------- IO（原子写 + 串行锁；notices.ts 同手法） ----------

const STATE_NOTE = `# state/delegate-calls/

delegate coordination（Task 0054）：多子任务派发的账本。

- 一个项目一份：parent 的项目下 \`delegate-calls.json\`；
- 一条 delegate = 一个 call（含 N 个 children）；child 回执核销对应条目；全部终态 → 一次汇合通知；
- **运行数据**：程序写（lifeos_delegate 工具），不进版本控制，不手工编辑；
- 查看某个 supervisor 还在等谁：读这份文件的 open 条目（openCallsForParent 的落盘事实）。
`;

function callsPathOf(projectId: string): string | undefined {
  if (!isSafeSegment(projectId)) return undefined;
  return join(resolveHome(), "projects", projectId, "state", "delegate-calls.json");
}

/** 同一项目上的写操作串行化（并发 append 不互相覆盖；notices.ts 同一套）。 */
const locks = new Map<string, Promise<unknown>>();

async function serial<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(projectId) ?? Promise.resolve();
  const next = previous.then(work, work);
  locks.set(projectId, next.catch(() => undefined));
  try {
    return await next;
  } finally {
    if (locks.get(projectId) === next) locks.delete(projectId);
  }
}

export async function readCalls(projectId: string): Promise<DelegateCallsFile> {
  const path = callsPathOf(projectId);
  if (path === undefined) return { schemaVersion: 1, calls: [] };
  const raw = await readFile(path, "utf8").catch(() => undefined);
  if (raw === undefined) return { schemaVersion: 1, calls: [] };
  // 坏数据可见（backend 2.9）：解析不出合法形状就 warn 并当空——宁可少，不猜（parseOrigin 同纪律）。
  // 用原始 JSON.parse 探活区分"合法的空账本"（calls: []）与"坏数据"。
  let healthy = false;
  try {
    const probe = JSON.parse(raw) as { calls?: unknown };
    healthy = Array.isArray(probe?.calls);
  } catch {
    healthy = false;
  }
  if (!healthy) {
    void log.warn("delegate-coordination", "readCalls", "delegate-calls.json 解析失败（坏数据当空处理）", { projectId });
    return { schemaVersion: 1, calls: [] };
  }
  return parseCallsFile(raw);
}

async function writeCalls(projectId: string, file: DelegateCallsFile): Promise<void> {
  const path = callsPathOf(projectId);
  if (path === undefined) throw new Error(`invalid_request: projectId 不能用作路径（${projectId}）`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(join(dirname(path), "AGENTS.md"), STATE_NOTE, { flag: "wx", mode: 0o600 }).catch(() => undefined);
  await writeTextAtomic(path, JSON.stringify(file, null, 2) + "\n");
}

/** 新 call id（与 r-xxxx / f-xxxx 同风格：前缀 + 随机段）。 */
export function newCallId(): string {
  return `dc-${randomBytes(5).toString("hex")}`;
}

/** 建 call 并落盘（串行；返回登记后的完整文件便于调用方断言）。 */
export async function registerCall(projectId: string, call: DelegateCall): Promise<DelegateCallsFile> {
  return await serial(projectId, async () => {
    const file = await readCalls(projectId);
    const next: DelegateCallsFile = { schemaVersion: 1, calls: [...file.calls, call] };
    await writeCalls(projectId, next);
    return next;
  });
}

export type ApplyChildVerdict =
  | { ok: true; file: DelegateCallsFile; call: DelegateCall; child: DelegateChild }
  /**
   * `not_this_child` = callId 找到了，但那条 child 的会话**不是**当前会话
   * （reviewer P2-② 的"确认 vs 交付"分界）。
   */
  | { ok: false; reason: "call_not_found" | "unknown_child" | "already_terminal" | "not_this_child" };

/**
 * 核销/标失败一个 child 并落盘（串行）。按 call.id + child.callId 精确配对。
 *
 * ## `ownSessionId`：把"确认"与"交付"分开（reviewer P2-②，架构师裁决）
 *
 * 多跳链（architect → arch → coder）里，arch 收到**汇合通知**后调 `back`。
 * 那次 back 的 `delegateAnchorOf` 会往前找到「architect 派 arch」那条 origin
 * （它带 callId 与地址），于是看起来像"arch 在交付"。修前它真的会被当成交付核销 ——
 * 一句"收到汇合通知，我继续处理"就把 architect 的 call 结掉并触发一次汇合，
 * 链越长上层越早收到"完成"（reviewer `probe-0031r2-convergence-ledger.mjs` 实锤）。
 *
 * 判据不是"这条 origin 有没有 callId"（那是**派发时**的事实），而是
 * **"这条 callId 对应的 child 是不是本会话"**。传了 `ownSessionId` 就校验这一点；
 * 不传（老调用）不校验 —— 行为与之前一致，不悄悄改变调用方的语义。
 */
export async function applyChildVerdict(
  projectId: string,
  parentAgentId: string,
  parentSessionId: string,
  childCallId: string,
  verdict: { status: "done"; receiptText: string } | { status: "failed"; reason: string },
  ownSessionId?: string,
): Promise<ApplyChildVerdict> {
  return await serial(projectId, async () => {
    const file = await readCalls(projectId);
    const callIndex = file.calls.findIndex((c) =>
      c.parentAgentId === parentAgentId && c.parentSessionId === parentSessionId
      && c.children.some((ch) => ch.callId === childCallId),
    );
    if (callIndex < 0) return { ok: false as const, reason: "call_not_found" as const };
    /*
     * 归属校验：这条 child 必须**属于本会话**。
     * 不满足时返回 `not_this_child`（而不是 call_not_found）——
     * 调用方据此区分"这不是我的账"与"账本里压根没有"，并给出不同的处置。
     */
    if (ownSessionId !== undefined && ownSessionId !== "") {
      const child = file.calls[callIndex]!.children.find((ch) => ch.callId === childCallId);
      if (child === undefined || child.childSessionId !== ownSessionId) {
        return { ok: false as const, reason: "not_this_child" as const };
      }
    }
    const call = file.calls[callIndex]!;
    const applied = verdict.status === "done"
      ? settleChild(call, childCallId, verdict.receiptText, new Date().toISOString())
      : failChild(call, childCallId, verdict.reason, new Date().toISOString());
    if (!applied.ok) return { ok: false as const, reason: applied.reason };
    const calls = file.calls.slice();
    calls[callIndex] = applied.call;
    const next: DelegateCallsFile = { schemaVersion: 1, calls };
    await writeCalls(projectId, next);
    return { ok: true as const, file: next, call: applied.call, child: applied.child };
  });
}

/** 标记 call 已汇合（settledAt）并落盘。 */
export async function markCallSettled(projectId: string, callId: string, at: string): Promise<boolean> {
  return await serial(projectId, async () => {
    const file = await readCalls(projectId);
    const index = file.calls.findIndex((c) => c.id === callId);
    if (index < 0) return false;
    const calls = file.calls.slice();
    calls[index] = { ...calls[index]!, settledAt: at };
    await writeCalls(projectId, { schemaVersion: 1, calls });
    return true;
  });
}
