// 重启后主动回执的**启动侧**（Task 0013）：扫 pending → 决定 → 唤醒 life agent（一次）。
//
// 依赖全部注入，便于在 UT 里把"唤醒"换成记录器（不跑模型）。
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  consumePendingRestart, markPendingWoken, pendingDecision, pendingWakeText, readPendingRestart,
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
  /** 跑一轮（真实现 = `runTurn`）。 */
  runTurn(lifeAgentId: string, sessionId: string, text: string, input: { origin: { kind: "agent"; agentId: string } }): Promise<unknown>;
  /** 记一行 `instance-restarts.jsonl`（与 runner 同一个文件）。 */
  record(entry: Record<string, unknown>): void;
};

export type PendingWakeResult =
  | { action: "none"; reason: "missing" | "corrupt" }
  | { action: "skip"; reason: "already-woken" | "stale" }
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
  const text = pendingWakeText(decision.pending);
  const origin = decision.pending.initiator.kind === "agent"
    ? { kind: "agent" as const, agentId: decision.pending.initiator.id }
    : { kind: "agent" as const, agentId: deps.lifeAgentId };
  await deps.runTurn(deps.lifeAgentId, sessionId, text, { origin });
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
    runTurn: (agentId, sessionId, text, input) => runTurn(agentId, sessionId, text, input),
    record: (entry) => {
      try { appendFileSync(jsonl, JSON.stringify({ ts: Date.now(), task: "0013", ...entry }) + "\n"); } catch { /* 日志失败不阻断启动 */ }
    },
  });
}
