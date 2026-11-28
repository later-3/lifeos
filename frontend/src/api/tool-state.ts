/**
 * 工具块的展示状态（纯函数，便于单测）。
 *
 * 关键区分：`result === undefined` 有两种含义——
 * - 这一轮**正在跑**（live）：真正的"执行中"；
 * - 这一轮**已经结束**（非 live）：没有拿到结果 = 未完成（被中断/失败），不能继续转圈。
 * 之前只按 `result === undefined` 判断，历史里没配到结果的调用会永远"执行中"（实测的 bug）。
 */
export type ToolState = "running" | "error" | "done" | "missing";

export function toolState(input: { hasResult: boolean; isError?: boolean; live: boolean }): ToolState {
  if (input.hasResult) return input.isError === true ? "error" : "done";
  return input.live ? "running" : "missing";
}

/**
 * 一个工具块"此刻算不算在跑"的唯一判定（Task 0034 · P2）。
 *
 * 为什么要单独一个函数而不是内联三元：这个判断有**三个输入**、每个都有"缺省"语义，
 * 写在 JSX 里没法穷举测试（`testing.md` 2.5：断言行为，不靠读码推断）。
 *
 * 三者的优先级：
 *
 * 1. `block.running === true` —— 后端 `messagesOf()` 明确说"这一轮在跑且这个块没结果"（历史路径）
 * 2. `block.running === false` —— 明确说不在跑（当前只有直播事件会给 false 之外的形状，防御性保留）
 * 3. `block.running === undefined` → 回落 `busy`（**老数据 / 直播路径**：后端没这个字段时的兜底）
 *
 * 为什么必须回落 `busy`：历史接口在 P2 之前从不给 `running`，
 * 而直播路径走的是 `tool_start` 事件（也不给）。只认 `block.running` 会让两种情况都判成"未完成"——
 * M1 真机实测：刷新后 `meta.running: true` 却显示「未完成」+「正在生成中（上一轮曾被中断）」。
 */
export function toolBlockLive(block: { running?: boolean }, busy: boolean): boolean {
  if (block.running === true) return true;
  if (block.running === false) return false;
  return busy;
}
