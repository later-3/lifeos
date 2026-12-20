// instance-restart-runner 的决策核心（Task 0009）：纯函数，便于穷举测试。
// 可执行体在 instance-restart-runner.mjs（轮询/spawn/写盘），这里只放判定。
import { SERVER_PATTERNS } from "../src/instance-doctor.ts";

/**
 * kill 安全闸（02-design §三；硬约束：不碰用户实例以外的任何进程）。
 * cwd 相等是**主判据**（== 仓根 realpath，大小写/尾斜杠归一）；命令行特征是辅判据（三选一即可）。
 * 任一不过 → 拒杀（refused_kill），宁可少杀不可错杀。
 */
export function killGate({ cwd, command, repoRoot, patterns = SERVER_PATTERNS }) {
  const norm = (p) => (typeof p === "string" ? p.replace(/\/+$/, "") : undefined);
  if (cwd === undefined || norm(cwd) !== norm(repoRoot)) {
    return { allow: false, reason: `refused_kill: cwd 不匹配（${cwd ?? "读不到"} ≠ ${repoRoot}）` };
  }
  if (command === undefined || !patterns.some((p) => command.includes(p))) {
    return { allow: false, reason: `refused_kill: 命令行不是本仓 server（${command ?? "读不到"}）` };
  }
  return { allow: true, reason: "cwd 与命令行均为本仓 server" };
}

/**
 * supervised 的 verify 四要素（02-design §六硬约束）：
 * 同一 supervisor + 新子 pid + 端口在听 + D1 ok——缺一即 fail（防旧子被拉回 + runner 新子双活的假成功）。
 */
export function verifySupervised({ supervisorPidBefore, supervisorPidAfter, childPidBefore, childPidAfter, portOk, d1Ok }) {
  const reasons = [];
  if (supervisorPidAfter !== supervisorPidBefore) reasons.push(`supervisor 变了（${supervisorPidBefore} → ${supervisorPidAfter}）`);
  if (childPidAfter === undefined || childPidAfter === childPidBefore) reasons.push(`子进程 pid 没换（${childPidBefore} → ${childPidAfter}）`);
  if (!portOk) reasons.push("端口没有恢复监听");
  if (!d1Ok) reasons.push("D1 不是 ok");
  return { ok: reasons.length === 0, reasons };
}

/**
 * bare 的 verify 两要素：新 pid 在监听 + D1 ok。
 */
export function verifyBare({ oldPid, newPid, portOk, d1Ok }) {
  const reasons = [];
  if (newPid === undefined) reasons.push("没有找到新实例进程");
  if (newPid !== undefined && newPid === oldPid) reasons.push("新 pid 与旧 pid 相同（旧进程没死？）");
  if (!portOk) reasons.push("端口没有恢复监听");
  if (!d1Ok) reasons.push("D1 不是 ok");
  return { ok: reasons.length === 0, reasons };
}

/** latest.json 的失败态（H3：不能静默退出——doctor 读到的必须反映真实结果）。 */
export function failedLatest({ mode, reason, startedAt, extra = {} }) {
  return { mode, state: "failed", reason, startedAt, finishedAt: Date.now(), ...extra };
}
