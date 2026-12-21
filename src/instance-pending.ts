// 重启后主动回执（Task 0013 · #210）：**杀进程前**把"还有一件事没交代"落盘，新实例启动时主动唤醒。
//
// 为什么需要：`instance_restart` 的回执要等工具返回才发得出去，而工具调用栈随进程一起消失——
// 升级完"我完成了"永远发不出来，没人知道（用户只看到服务重启了）。
//
// 设计口径（与 01-background 对齐）：
// - 写法：**杀进程前**写 `state/instance-restarts.pending.json`（任务号 / 发起方 / 旧 pid / 时间）；
// - 读法：新实例启动时**扫一次**；有 pending 且不陈旧 → 唤醒 life agent；**只唤醒一次**（写 `wokeAt`）；
// - 删法：回执发出后删（`consume`），并把这一笔记进 `instance-restarts.jsonl`；
// - 陈旧：超过 `PENDING_TTL_MS` 未处理（进程没起来 / 唤醒失败）→ **标 stale 不重复唤醒**。
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * pending 的存活窗口。依据：0009 的 warm-up ≤20s、verify ≤120s，加上一次重启的构建时间
 * （实测一次完整 0→8 约 2 分钟）；取 15 分钟 = 仍能覆盖"构建很慢 + 重启一次"的情形，
 * 又能挡住"上次崩溃留下的垃圾 pending"整夜反复唤醒。
 */
export const PENDING_TTL_MS = 15 * 60_000;

export type PendingRestart = {
  schemaVersion: 1;
  /** 任务号（"0013"），发起方在哪个 Task 里按的按钮；拿不到就 null（不编）。 */
  task: string | null;
  /** 发起方：origin 的 agentId 或 user。 */
  initiator: { kind: "agent" | "user"; id: string };
  /** 被杀进程的 pid。 */
  oldPid: number | null;
  /** 写入时刻（ms）。 */
  at: number;
  /** 已唤醒过的时间（ms）；存在 = **已唤醒过一次**，任何重启都不再重复唤醒。 */
  wokeAt?: number;
};

export const pendingPath = (home: string): string => join(home, "state", "instance-restarts.pending.json");

export function writePendingRestart(home: string, input: Omit<PendingRestart, "schemaVersion">): PendingRestart {
  const pending: PendingRestart = { schemaVersion: 1, ...input };
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(pendingPath(home), JSON.stringify(pending, null, 2) + "\n");
  return pending;
}

export function readPendingRestart(home: string): PendingRestart | undefined {
  let text: string;
  try { text = readFileSync(pendingPath(home), "utf8"); } catch { return undefined; }
  try {
    const parsed = JSON.parse(text) as Partial<PendingRestart>;
    if (parsed.schemaVersion !== 1) return undefined;
    const initiator = parsed.initiator;
    if (typeof initiator !== "object" || initiator === null) return undefined;
    if (initiator.kind !== "agent" && initiator.kind !== "user") return undefined;
    if (typeof initiator.id !== "string" || initiator.id.trim() === "") return undefined;
    if (typeof parsed.at !== "number" || !Number.isFinite(parsed.at)) return undefined;
    return {
      schemaVersion: 1,
      task: typeof parsed.task === "string" && parsed.task.trim() !== "" ? parsed.task.trim() : null,
      initiator: { kind: initiator.kind, id: initiator.id.trim() },
      oldPid: typeof parsed.oldPid === "number" && Number.isInteger(parsed.oldPid) ? parsed.oldPid : null,
      at: parsed.at,
      ...(typeof parsed.wokeAt === "number" && Number.isFinite(parsed.wokeAt) ? { wokeAt: parsed.wokeAt } : {}),
    };
  } catch {
    return undefined;                              // 坏文件当没有（不猜、不阻塞启动）
  }
}

export type PendingDecision =
  | { action: "none"; reason: "missing" | "corrupt" }
  | { action: "skip"; reason: "already-woken" | "stale"; pending: PendingRestart }
  | { action: "wake"; pending: PendingRestart };

/**
 * 启动时**唯一的决策函数**（纯）：该不该唤醒。
 *
 * - 没有 / 坏文件 → `none`（正常启动不受影响，用例③）；
 * - 已经唤醒过（`wokeAt`）→ `skip already-woken`（**只唤醒一次**，幂等；用例①）；
 * - 超过 TTL → `skip stale`（用例④）；
 * - 否则 → `wake`。
 */
export function pendingDecision(pending: PendingRestart | undefined, now: number, ttlMs = PENDING_TTL_MS): PendingDecision {
  if (pending === undefined) return { action: "none", reason: "missing" };
  if (pending.wokeAt !== undefined) return { action: "skip", reason: "already-woken", pending };
  if (now - pending.at > ttlMs) return { action: "skip", reason: "stale", pending };
  return { action: "wake", pending };
}

/** 标记"已唤醒"（写回盘）——**唤醒前**写，进程在这次唤醒里崩掉也不会重来一轮。 */
export function markPendingWoken(home: string, pending: PendingRestart, now: number): void {
  writeFileSync(pendingPath(home), JSON.stringify({ ...pending, wokeAt: now }, null, 2) + "\n");
}

/** 回执发出后消费掉 pending（删文件）。幂等：文件不在也不报错。 */
export function consumePendingRestart(home: string): void {
  rmSync(pendingPath(home), { force: true });
}

/** 唤醒轮要做的事（写进给 life agent 的那段话；它是**指令文本**，不是模型输出）。 */
export function pendingWakeText(pending: PendingRestart): string {
  const who = pending.initiator.kind === "agent" ? `agent:${pending.initiator.id}` : "user";
  const task = pending.task ?? "（未记录）";
  return [
    "【系统唤醒】上一次重启（instance_restart）在进程被杀前留下了未完成的回执。",
    `- 任务：${task}`,
    `- 发起方：${who}`,
    `- 旧 pid：${pending.oldPid ?? "未知"}；写入时刻：${new Date(pending.at).toISOString()}`,
    "",
    "请做三件事：",
    "1) 跑 lifeos_instance_doctor，确认实例健康（D1 版本错版应为 ok）；",
    "2) 读 state/instance-restarts.jsonl 的最后一行，确认那次重启的终态（verify ok / failed）；",
    `3) 用 lifeos_send({session:{kind:"back"}}) 把结论回执给发起方（${who}）。`,
    "",
    "提醒：pending 只唤醒这一次；回执发出后系统会删除它。",
  ].join("\n");
}
