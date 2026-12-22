// 重启后主动回执的**启动侧**（Task 0013）：扫 pending → 决定 → 唤醒 life agent（一次）。
//
// 依赖全部注入，便于在 UT 里把"唤醒"换成记录器（不跑模型）。
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  clearPendingWoken, consumePendingRestart, markPendingWoken, pendingDecision, pendingWakeText, readPendingRestart,
  type PendingRestart,
} from "./instance-pending.ts";

export type PendingWakeDeps = {
  home: string;
  now(): number;
  /** 被唤醒的 Agent（life agent）。 */
  lifeAgentId: string;
  /**
   * 新建会话（**只在发起会话不可用时**）：必须落在同一 project/feature/task 坐标上。
   * 第一个参数是 pending，调用方据此决定 cwd 与 scope。
   */
  createSession(lifeAgentId: string, pending: PendingRestart): Promise<string>;
  /** 发起会话还在不在（Task 0016）：在就复用它，上下文与坐标都现成。 */
  sessionExists?(lifeAgentId: string, sessionId: string): Promise<boolean>;
  /**
   * **把会话装载进内存**（Task 0004）。
   *
   * 为什么必需：`runTurn` 的**同步准入**要求会话已在 `state.sessions` 里（`agent-host.ts:1431`），
   * 未装载就直接返回 `{ok:false, reason:"not_found"}` 且**不打日志**；
   * 新进程刚启动时内存为空，所以“复用发起会话”这条路**永远** not_found。
   */
  loadSession?(lifeAgentId: string, sessionId: string): Promise<unknown>;
  /** 跑一轮（真实现 = `runTurn`）；返回 ok 与否要让调用方看见（不得静默）。 */
  runTurn(lifeAgentId: string, sessionId: string, text: string, input: { origin: { kind: "agent"; agentId: string } }): Promise<{ ok?: boolean; reason?: string } | void>;
  /** 记一行 `instance-restarts.jsonl`（与 runner 同一个文件）。 */
  record(entry: Record<string, unknown>): void;
};

export type PendingWakeResult =
  | { action: "none"; reason: "missing" | "corrupt" }
  | { action: "skip"; reason: "already-woken" | "stale" }
  | { action: "failed"; reason: string }
  | { action: "woke"; pending: PendingRestart; sessionId: string };

/**
 * 启动时**只调一次**。语义：
 * - 决定为 wake → **先**写 `wokeAt`（进程在这次唤醒里崩了也不会重来），再跑一轮，跑完**删 pending**；
 * - 其余情况什么都不做（正常启动不受影响）。
 */
export async function wakePendingRestart(deps: PendingWakeDeps): Promise<PendingWakeResult> {
  const pending = readPendingRestart(deps.home);
  const decision = pendingDecision(pending, deps.now());
  if (decision.action === "none") return { action: "none", reason: decision.reason };
  if (decision.action === "skip") {
    deps.record({ step: "pending-skipped", reason: decision.reason, at: new Date(deps.now()).toISOString() });
    return { action: "skip", reason: decision.reason };
  }

  // 先落"已唤醒"（幂等闸），再唤醒。
  markPendingWoken(deps.home, decision.pending, deps.now());
  /*
   * Task 0016：**优先复用发起会话**（`initiatorSessionId`）。旧行为是新建一个 workspace 会话——
   * 上下文全空、project/feature/task 都不对，回执也落错地方。会话不可用才新建，且必须同坐标。
   */
  const wanted = decision.pending.initiatorSessionId;
  const reusable = wanted !== undefined && deps.sessionExists !== undefined
    ? await deps.sessionExists(deps.lifeAgentId, wanted).catch(() => false)
    : false;
  const sessionId = reusable ? wanted as string : await deps.createSession(deps.lifeAgentId, decision.pending);
  /*
   * Task 0004：**复用已有会话前必须先装载**。
   * 实测（2026-12-22）：新进程启动时内存里一个会话都没有，`runTurn` 直接 `not_found` 返回、不打日志；
   * 而调用方接着消费 pending —— 用户那边一句消息也没有，却看起来“已唤醒”。
   */
  if (reusable && deps.loadSession !== undefined) {
    const loaded = await deps.loadSession(deps.lifeAgentId, sessionId).catch(() => undefined);
    if (loaded === undefined) {
      clearPendingWoken(deps.home, decision.pending);
      deps.record({ step: "pending-wake-failed", reason: "session_not_loaded", sessionId, at: new Date(deps.now()).toISOString() });
      return { action: "failed", reason: "session_not_loaded" };
    }
  }
  const text = pendingWakeText(decision.pending);
  const origin = decision.pending.initiator.kind === "agent"
    ? { kind: "agent" as const, agentId: decision.pending.initiator.id }
    : { kind: "agent" as const, agentId: deps.lifeAgentId };
  const ran = await deps.runTurn(deps.lifeAgentId, sessionId, text, { origin });
  /*
   * Task 0004：**投递结果必须被看见**。`runTurn` 回报 `ok:false`（not_found / busy）时
   * 不能当作已唤醒：抬回 wokeAt 闸、记一行失败（带 reason），留给下一次启动重试。
   */
  if (ran !== undefined && ran.ok !== true) {
    clearPendingWoken(deps.home, decision.pending);
    deps.record({ step: "pending-wake-failed", reason: ran.reason ?? "unknown", sessionId, at: new Date(deps.now()).toISOString() });
    return { action: "failed", reason: ran.reason ?? "unknown" };
  }
  // 回执那一轮跑完 → 消费 pending（回执是否真发出，在会话里可查；这里只保证"不再重复唤醒"）。
  consumePendingRestart(deps.home);
  deps.record({
    step: "pending-consumed", at: new Date(deps.now()).toISOString(),
    task: decision.pending.task, initiator: decision.pending.initiator, oldPid: decision.pending.oldPid,
    sessionId,
  });
  return { action: "woke", pending: decision.pending, sessionId };
}

/** 真实现：主进程启动时调（sqlite 等重模块都在这里按需引入，避免 main 顶部循环）。 */
export async function wakePendingRestartAtStartup(home: string): Promise<void> {
  const { createSession, runTurn } = await import("./agent-host.ts");
  const { LIFE_AGENT_ID } = await import("./tool-policy.ts");
  const { resolveHome } = await import("./home.ts");
  const jsonl = join(home, "state", "instance-restarts.jsonl");
  await wakePendingRestart({
    home,
    now: () => Date.now(),
    lifeAgentId: LIFE_AGENT_ID,
    // 发起会话不可用才建：落在 pending 的坐标上（project/feature/task），不落到空 workspace。
    createSession: async (agentId, pending) => createSession(
      agentId,
      resolveHome(),
      pending.projectId ?? "workspace",
      undefined,
      // scope 要么两个都给、要么都不给（类型与坐标语义都要求成对）。
      pending.featureId !== undefined && pending.taskId !== undefined
        ? { featureId: pending.featureId, taskId: pending.taskId }
        : undefined,
    ),
    sessionExists: async (agentId, sessionId) => {
      const { sessionExists } = await import("./agent-host.ts");
      return sessionExists(agentId, sessionId);
    },
    // Task 0004：装载先于投递（`runTurn` 要求会话已在内存）。
    loadSession: async (agentId, sessionId) => {
      const { getSession } = await import("./agent-host.ts");
      return getSession(agentId, sessionId);
    },
    // 把 runTurn 的判决如实交回去（ok/reason），让上面能记账、能重试。
    runTurn: (agentId, sessionId, text, input) => runTurn(agentId, sessionId, text, input),
    record: (entry) => {
      try { appendFileSync(jsonl, JSON.stringify({ ts: Date.now(), task: "0013", ...entry }) + "\n"); } catch { /* 日志失败不阻断启动 */ }
    },
  });
}
