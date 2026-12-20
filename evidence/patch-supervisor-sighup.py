#!/usr/bin/env python3
# 0009 P2：给 dev-supervisor-core.mjs 追加 SIGHUP 纯函数（H1/H2）
from pathlib import Path

p = Path("scripts/dev-supervisor-core.mjs")
src = p.read_text()

addition = '''
// —— SIGHUP 控制通道（Task 0009 · 实例生命周期工具箱）——
//
// 为什么：restart 工具在 supervised 模式不能自己 kill/start（supervisor 会拉回旧子 → 双活），
// 必须让 supervisor 自己重启子进程。而 watch 触发不可靠（主区守卫的 srcChangeAction 对
// 用户实例只警告不重启），所以加显式通道：SIGHUP + 请求票据。
//
// 两条硬约束（architect 2026-12-20）：
// H2 来源验证——Node 信号不携带发送方 pid，getppid() 验不了"谁发的"；落地为**请求票据**：
//    只有过了双闸的 restart 工具才会先写
//    <LIFEOS_HOME>/state/instance-restart-request.json
//    （{supervisorPid, childPid, requestedAt}）；supervisor 收 SIGHUP 时核票
//    （pid 匹配 + 新鲜度），无票/过期/pid 不匹配 → 忽略 + warn。
// H1 幂等防抖——已置位再收 SIGHUP 只刷新时间戳，不排队第二次；等待 running 清零超过
//    deadline → 放弃 + warn，不强杀（回合比重启贵）。

/** 等待 running 清零的上限。依据：排空 TTL 是 60s（src/session-runtime.ts DRAIN_TTL_MS，
 *  排空态最多活这么久）；等待上限取它的 2 倍——比排空态寿命长的等待说明有超长回合，
 *  放弃比硬杀安全。不另造第三种数字（协议 §3.13）。 */
export const SIGHUP_WAIT_DEADLINE_MS = 2 * 60_000;

/**
 * 核验 SIGHUP 请求票据（纯函数）。
 */
export function sighupAccept({ ticket, selfPid, childPid, now, maxAgeMs = SIGHUP_WAIT_DEADLINE_MS }) {
  if (ticket === undefined || ticket === null || typeof ticket !== "object") {
    return { accept: false, reason: "no-ticket" };
  }
  if (Number(ticket.supervisorPid) !== selfPid) {
    return { accept: false, reason: "ticket-not-mine（票=" + String(ticket.supervisorPid) + " 我=" + selfPid + "）" };
  }
  if (childPid !== undefined && Number(ticket.childPid) !== childPid) {
    return { accept: false, reason: "ticket-child-mismatch（票=" + String(ticket.childPid) + " 现子=" + childPid + "）" };
  }
  if (typeof ticket.requestedAt !== "number" || !Number.isFinite(ticket.requestedAt) || now - ticket.requestedAt > maxAgeMs) {
    return { accept: false, reason: "ticket-stale" };
  }
  return { accept: true, reason: "ok" };
}

/**
 * SIGHUP 置位门（纯函数，H1）。
 * - 未置位 → "arm"（进入待重启态）；
 * - 已置位 → "refresh"（只刷新时间戳，不排队第二次）；
 * - 已置位且超过 deadline → "expired"（放弃 + warn，不强杀）。
 */
export function sighupGate({ pending, armedAt, now, deadlineMs = SIGHUP_WAIT_DEADLINE_MS }) {
  if (!pending) return { action: "arm" };
  if (armedAt !== undefined && now - armedAt > deadlineMs) return { action: "expired" };
  return { action: "refresh" };
}
'''

if "sighupAccept" in src:
    print("already patched, skip")
else:
    p.write_text(src.rstrip() + "\n" + addition)
    print("patched")
