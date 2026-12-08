// 会话树异常的**消费**（Task 0006 · reviewer P1：`anomalies` 没人消费 = 死数据）。
//
// ## 为什么要单独一个模块
//
// `treeOf()` 把孤儿/环/不可达记进 `anomalies`，但如果没人读它，那三条断言就只是
// "纯函数自己开心" —— 上游给了错的父指针（实测真实数据里取"最后一条 origin"会产生 2 个真环，
// 见 Task 0006 `log.md`），界面上不会有任何信号。本模块是那三条记录的**唯一出口**。
//
// ## 分级（reviewer 定的口径）
//
// - `orphan`（父不在本列表）→ **info**：这是**常态**，不是错误（实测 28 条派活里 22–24 条的父
//   属于别的 Agent；跨 Agent 合并集合后还会减少）。info 只本地 + 采样上报，不用打扰人。
//   **同一 sessionId 只记第一次**：列表每次重建都会重新算出同一批孤儿，不设闸就是刷屏。
// - `cycle`（父子成环）→ **warn**：数据异常，必须可见。环不会自愈，每次都要报。
// - `unreachable`（从任何顶层都走不到）→ **warn**：同属异常；它意味着这一行是从"不可达兜底"
//   硬拉上来的，位置可能不是它真实的位置。
//
// ## 为什么判据里**不出现** `ownerAgentId`
//
// 树只认 `parentSessionId`（用户 2026-12-08 拍板：展示位置挪动，后端存储不变）。
// 合并集合（本 Agent 的行 + 跨 Agent 的子行）之后，"这条行属于哪个 Agent"与"它挂在谁下面"
// 是两件事 —— 拿 `ownerAgentId` 参与判据会让跨 Agent 子树在两边都成孤儿。

import type { TreeAnomaly } from "./session-tree.ts";

export type AnomalyLogEntry = {
  /** `info` = 常态信息（采样上报）；`warn` = 数据异常（必上报）。 */
  level: "info" | "warn";
  msg: string;
  details: Record<string, unknown>;
};

/**
 * 把一次 `treeOf()` 的 anomalies 过滤成"这次该记的几条"。
 *
 * **纯函数**（`seen` 由调用方持有并原地更新，测试里传一个新 Set 即可）：
 * - `orphan`：`seen` 里没有的才输出，同时写进 `seen`（**同一 sessionId 只记第一次**）；
 * - `cycle` / `unreachable`：每次都输出（异常不静默、也不"记过一次就算了"）。
 *
 * 为什么把 `seen` 放参数而不是模块级：模块级状态在测试里无法隔离，且热更新会重置 ——
 * 那会让"只记第一次"变成"每次热更新都记一次"。
 */
export function anomalyLogEntriesOf(
  anomalies: readonly TreeAnomaly[],
  seen: Set<string>,
): AnomalyLogEntry[] {
  const out: AnomalyLogEntry[] = [];
  for (const anomaly of anomalies) {
    if (anomaly.kind === "orphan") {
      if (seen.has(anomaly.sessionId)) continue;
      seen.add(anomaly.sessionId);
      out.push({
        level: "info",
        msg: "会话树：父不在当前列表（当作顶层，不隐藏）",
        details: {
          kind: anomaly.kind,
          sessionId: anomaly.sessionId,
          ...(anomaly.parentSessionId !== undefined ? { parentSessionId: anomaly.parentSessionId } : {}),
        },
      });
      continue;
    }
    out.push({
      level: "warn",
      msg: anomaly.kind === "cycle"
        ? "会话树：父子成环（已断边，行仍在）"
        : "会话树：节点不可达（已降级为顶层，位置可能不准）",
      details: {
        kind: anomaly.kind,
        sessionId: anomaly.sessionId,
        ...(anomaly.parentSessionId !== undefined ? { parentSessionId: anomaly.parentSessionId } : {}),
      },
    });
  }
  return out;
}
