// 运行态登记（哪些会话正在跑）：独立成模块，避免 agents.ts 为了查"是否在跑"反向 import agent-host（循环）。
// 只放进程内的运行态；会话数据与 Pi 会话本身仍归 agent-host。
// 运行态是服务端事实：runTurn 的 try/finally 是唯一写入方，前端只读（快照与事件）。
import { randomUUID } from "node:crypto";
import { resolveHome } from "./home.ts";

export type RunSnapshot = { sessionId: string; startedAt: string; projectId?: string | undefined };
export type RunningEntry = RunSnapshot & { agentId: string };

const running = new Map<string, Map<string, RunSnapshot>>();
const keyOf = (agentId: string) => `${resolveHome()}\u0000${agentId}`;

function bucket(agentId: string): Map<string, RunSnapshot> {
  const key = keyOf(agentId);
  const existing = running.get(key);
  if (existing !== undefined) return existing;
  const created = new Map<string, RunSnapshot>();
  running.set(key, created);
  return created;
}

export function markRunning(agentId: string, snapshot: RunSnapshot): void {
  bucket(agentId).set(snapshot.sessionId, snapshot);
}

export function clearRunning(agentId: string, sessionId: string): void {
  bucket(agentId).delete(sessionId);
}

export function isRunning(agentId: string, sessionId: string): boolean {
  return bucket(agentId).has(sessionId);
}

export function runningOf(agentId: string): RunSnapshot[] {
  return [...bucket(agentId).values()];
}

/** 跨 Agent：当前家目录下所有正在跑的会话（全局快照用）。 */
export function runningAll(): RunningEntry[] {
  const prefix = `${resolveHome()}\u0000`;
  const out: RunningEntry[] = [];
  for (const [key, sessions] of running) {
    if (!key.startsWith(prefix)) continue;
    const agentId = key.slice(prefix.length);
    for (const snapshot of sessions.values()) out.push({ agentId, ...snapshot });
  }
  return out;
}

// —— 排空（drain）：开发 supervisor 要重启前先排空，不让新回合在重启瞬间开始（任务 0006 A2）——
let draining = false;
/** 排空开始的时刻：用于诊断与超时兜底。 */
let drainingSince: number | undefined;

/**
 * 排空多久之后自动失效。为什么需要：2026-10-26 实测，supervisor 请求排空后没有重启
 * （进程一直在跑、`/api/runtime` 里 running 为空，但 draining 一直是 true），
 * 结果所有发送都被 503 拒绝，人只能手动重启。排空本来只该存在几秒（等回合结束 + 重启），
 * 所以超过这个时长就认为"重启没发生"，恢复受理并留日志，绝不把用户卡死。
 */
export const DRAIN_TTL_MS = 60_000;

export function setDraining(value: boolean): void {
  draining = value;
  drainingSince = value ? Date.now() : undefined;
}

/** 纯查询：是否在排空（不做过期处理，过期由 expireDrainIfStale 统一处理，便于记录日志）。 */
export function isDraining(): boolean { return draining; }

/**
 * 排空超时兜底：超过 DRAIN_TTL_MS 仍在排空 → 清除并返回已排空时长（毫秒）。
 * 由 HTTP 中间件每请求调用一次，返回非 undefined 时调用方记日志。
 */
export function expireDrainIfStale(now = Date.now()): number | undefined {
  if (!draining || drainingSince === undefined) return undefined;
  const forMs = now - drainingSince;
  if (forMs <= DRAIN_TTL_MS) return undefined;
  draining = false;
  drainingSince = undefined;
  return forMs;
}

/** 排空的诊断信息（`/api/runtime` 用它说明"为什么在排空"）。 */
export function drainingForMs(): number | undefined {
  return draining && drainingSince !== undefined ? Date.now() - drainingSince : undefined;
}

// —— 冻结（freeze）：发布窗口里的瞬时闸门（f-f3audtcicjkp/0001 · P0）——
//
// 与排空**并列、互不影响**：排空是 HTTP 入口的长闸（等 supervisor 重启那几秒），
// 冻结装在唯一的准入点 `reserveTurn` 上，把三条起回合的路径（HTTP 发送 / Agent 间投递 /
// 队列下发）一起盖住，且只存在毫秒到一两秒（宿主停进程前的一瞬）。
// 语义只一句话：**置位后不再有新回合被受理，在跑的照常跑完；解冻或自失效后恢复。**
let frozen = false;
/** 冻结开始的时刻：用于诊断与超时兜底。 */
let frozenSince: number | undefined;
/** 这一轮冻结的 TTL（默认借用排空的值；`0` = 不自动过期）。 */
let frozenTtl: number = 0;

/**
 * 冻结多久之后自动失效。**借用排空的值，不另造一个数**（协议 §3.13）：
 * 理由与 `DRAIN_TTL_MS` 完全相同——闸没解除会把人卡在 503（2026-10-26 排空那次事故），
 * 宿主若在冻结之后、停进程之前死掉，服务端最多这么久就自己恢复受理。
 */
export const FREEZE_TTL_MS = DRAIN_TTL_MS;

/**
 * 冻结。`ttlMs` 默认 `FREEZE_TTL_MS`（60s，发布窗口的旧语义不变）；**`0` = 不自动过期**。
 *
 * 为什么需要“不自动过期”（2026-12-18 · Task 0070 实测）：多端切换的单写者要求**非活跃端长期保持冻结**，
 * 而 60s 兜底会让它一分钟后自己恢复受理 → 回落到两个写者（日志：
 * `expireFreezeIfStale 冻结超时：没有进程来重启，已恢复受理 {ttlMs: 60000}`）。
 * 旧的“闸没解除会把人卡在 503”这个担忧仍然成立，所以**默认值不动**，只有明确传入 `0` 的调用方（切换工具）
 * 才承担“可能永远冻住”的责任——它同时提供了反序解冻（切回时 unfreeze）这条活路。
 */
export function setFrozen(value: boolean, ttlMs: number = FREEZE_TTL_MS): void {
  frozen = value;
  frozenSince = value ? Date.now() : undefined;
  frozenTtl = value ? ttlMs : 0;
}

/** 当前冻结批准时长（`/api/runtime` 诊断用；未冻结时为 `undefined`）。 */
export function frozenTtlMs(): number | undefined {
  return frozen ? frozenTtl : undefined;
}

/** 纯查询：是否冻结（不做过期处理，过期由 expireFreezeIfStale 统一处理，便于记录日志）。 */
export function isFrozen(): boolean { return frozen; }

/**
 * 冻结超时兜底：超过 FREEZE_TTL_MS 仍在冻结 → 清除并返回已冻结时长（毫秒）。
 * 由 HTTP 中间件每请求调用一次（与排空同一处），返回非 undefined 时调用方记 error 日志
 * （"说了冻结却没人来重启"是必须能被看见的事故）。
 */
export function expireFreezeIfStale(now = Date.now()): number | undefined {
  if (!frozen || frozenSince === undefined) return undefined;
  if (frozenTtl <= 0) return undefined; // 0 = 调用方明确要求“不自动过期”（切换工具冻非活跃端）
  const forMs = now - frozenSince;
  if (forMs <= frozenTtl) return undefined;
  frozen = false;
  frozenSince = undefined;
  return forMs;
}

/** 冻结的诊断时长（解冻日志与 `/api/runtime` 用）。 */
export function frozenForMs(): number | undefined {
  return frozen && frozenSince !== undefined ? Date.now() - frozenSince : undefined;
}

/** 本进程的启动标识：`/api/runtime` 自报，宿主用它区分重启前后（P2 的复验读它）。 */
export const bootId = randomUUID();

/**
 * 发布标识：**只回显，不参与任何判断**（由宿主在 P2 通过环境变量传入）。
 *
 * 每次调用读 env，而不是存成模块常量：同一进程里环境不变，两者真值相同；
 * 用时读取让"设了 LIFEOS_RELEASE_ID=x 就回显 x"能在同进程里被验证（P0 §3.1 只要求回显）。
 */
export function releaseId(): string | null {
  return process.env.LIFEOS_RELEASE_ID ?? null;
}
