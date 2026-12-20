// instance-restart-runner 的决策核心（Task 0009）：纯函数，便于穷举测试。
// 可执行体在 instance-restart-runner.mjs（轮询/spawn/写盘），这里只放判定。
import { SERVER_PATTERNS } from "../src/instance-doctor.ts";

/**
 * kill 安全闸（02-design §三；硬约束：不碰用户实例以外的任何进程）。
 * cwd 相等是**主判据**（== 仓根 realpath）；身份证据二选一：
 *  - 命令行含本仓 server 特征（src/main.ts 优先）；
 *  - **bootId 自证**：旧实例 /api/runtime 亲口报出的 bootId 与编排方记录的一致（P4 补强——
 *    会话沙箱内 ps 的 execve 被平台拒（受限二进制），而 argv 本可被 exec -a 伪造，
 *    cwd+bootId 组合反而更严）。
 * 任一不过 → 拒杀（refused_kill），宁可少杀不可错杀。
 */
export function killGate({ cwd, command, repoRoot, patterns = SERVER_PATTERNS, bootId }) {
  const norm = (p) => (typeof p === "string" ? p.replace(/\/+$/, "") : undefined);
  if (cwd === undefined || norm(cwd) !== norm(repoRoot)) {
    return { allow: false, reason: `refused_kill: cwd 不匹配（${cwd ?? "读不到"} ≠ ${repoRoot}）` };
  }
  const commandOk = command !== undefined && patterns.some((p) => command.includes(p));
  if (commandOk) return { allow: true, reason: "cwd 与命令行均为本仓 server" };
  const bootIdOk = bootId?.expected !== undefined && bootId.expected === bootId.actual;
  if (bootIdOk) return { allow: true, reason: "cwd + bootId 自证（HTTP /api/runtime）——本仓 server" };
  if (command === undefined) {
    return { allow: false, reason: `refused_kill: 命令行读不到且 bootId 不匹配或缺失（expected=${bootId?.expected ?? "无"} actual=${bootId?.actual ?? "无"}）` };
  }
  return { allow: false, reason: `refused_kill: 命令行不是本仓 server（${command}）` };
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
